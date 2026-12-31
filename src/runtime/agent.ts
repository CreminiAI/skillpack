import path from "node:path";
import fs from "node:fs";
import type { AuthInteraction } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createSyntheticSourceInfo,
  getAgentDir,
  SettingsManager,
  DefaultResourceLoader,
  type AgentSession,
  type ModelRuntime,
  type Skill,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { packageRoot } from "../shared/package-paths.js";
import { PiRuntimeManager } from "./pi/pi-runtime-manager.js";
import { continueChannelSession } from "./pi/pi-session-reader.js";
import { RunHandle, runExtension, runPiTurn, sanitizeRequestHeaders } from "./pi/pi-turn-runner.js";
import { installTruncationFinishTurnGuard } from "./pi/pi-truncation-guard.js";
import { resolveAgentDirectories } from "./workspace.js";

import {
  formatAttachmentsPrompt,
  attachmentsToImageContent,
  isImageMime,
} from "./adapters/attachment-utils.js";
import {
  createDelegatedCustomTools,
  DelegatedCustomToolClient,
  type DelegatedToolRunContextRef,
} from "./custom-tools/index.js";
import { createDelegatedMcpTools, DelegatedMcpToolClient } from "./mcp-tools/index.js";
import { HostIpcClient } from "./host-ipc/host-ipc-client.js";
import {
  createSendFileTool,
  type FileOutputCallback,
} from "./tools/send-file-tool.js";
import { createManageScheduleTool } from "./tools/manage-schedule-tool.js";
import type { SchedulerAdapter } from "./adapters/scheduler.js";
import { handleHelpCommand } from "./commands/help-command.js";

import type {
  IPackAgent,
  PackAgentOptions,
  HandleResult,
  AgentEvent,
  BotCommand,
  CommandResult,
  ChannelAttachment,
  AgentExecutionContext,
  LifecycleTrigger,
  RuntimePlatform,
  SessionInfo,
  RunOptions,
} from "./adapters/types.js";
import { detectPlatformFromChannelId } from "./adapters/types.js";

const BUILTIN_SKILL_CREATOR_NAME = "skill-creator";
const BUILTIN_SKILL_CREATOR_DESCRIPTION =
  "Create new skills, modify and improve existing skills, and measure skill performance. Use when users want to create a skill from scratch, edit, or optimize an existing skill, run evals to test a skill, benchmark skill performance with variance analysis, or optimize a skill's description for better triggering accuracy.";
const BUILTIN_SKILL_CREATOR_TEMPLATE_DIR = path.join(packageRoot, "templates/builtin-skills/skill-creator");
const PACK_AGENTS_FILE = "AGENTS.md";
const PACK_SOUL_FILE = "SOUL.md";
const BUILTIN_TOOL_NAMES = ["read", "bash", "edit", "write"];
const FREVANA_SYSTEM_PROMPTS_ENV = "FREVANA_SYSTEM_PROMPTS";
const SKILLPACK_ADDITIONAL_SKILL_PATHS_ENV = "SKILLPACK_ADDITIONAL_SKILL_PATHS";
const SKILLPACK_DISABLE_BUILTIN_SKILL_CREATOR_ENV = "SKILLPACK_DISABLE_BUILTIN_SKILL_CREATOR";
const SKILLPACK_HTTP_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

export function isBuiltinSkillCreatorDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env[SKILLPACK_DISABLE_BUILTIN_SKILL_CREATOR_ENV]?.trim() === "1";
}
export function readFrevanaSystemPrompts(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const content = env[FREVANA_SYSTEM_PROMPTS_ENV]?.trim();
  return content ? content : undefined;
}

export function readAdditionalSkillPaths(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const rawValue = env[SKILLPACK_ADDITIONAL_SKILL_PATHS_ENV];
  if (!rawValue) {
    return [];
  }

  const paths: string[] = [];
  const seen = new Set<string>();

  for (const entry of rawValue.split(path.delimiter)) {
    const trimmed = entry.trim();
    if (!trimmed) {
      continue;
    }

    const resolvedPath = path.resolve(trimmed);
    if (seen.has(resolvedPath)) {
      continue;
    }

    try {
      if (
        !fs.existsSync(resolvedPath) ||
        !fs.statSync(resolvedPath).isDirectory()
      ) {
        console.warn(
          `[PackAgent] Warning: Ignoring missing additional skill path: ${resolvedPath}`,
        );
        continue;
      }
    } catch (error) {
      console.warn(
        `[PackAgent] Warning: Could not inspect additional skill path ${resolvedPath}:`,
        error,
      );
      continue;
    }

    seen.add(resolvedPath);
    paths.push(resolvedPath);
  }

  return paths;
}

export function buildSystemPromptOverrides(
  packPromptBlock?: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const prompts: string[] = [];
  const frevanaSystemPrompts = readFrevanaSystemPrompts(env);

  if (frevanaSystemPrompts) {
    prompts.push(frevanaSystemPrompts);
  }
  if (packPromptBlock) {
    prompts.push(packPromptBlock);
  }

  return prompts;
}

export function buildActiveToolNames(
  customTools: Array<{ name?: unknown }> = [],
): string[] {
  const toolNames = [...BUILTIN_TOOL_NAMES];

  for (const tool of customTools) {
    if (typeof tool.name === "string" && tool.name.length > 0) {
      toolNames.push(tool.name);
    }
  }

  return [...new Set(toolNames)];
}

function materializeBuiltinSkillCreator(
  rootDir: string,
  skillsPath: string,
): Skill | null {
  if (!fs.existsSync(BUILTIN_SKILL_CREATOR_TEMPLATE_DIR)) {
    console.warn(
      `[PackAgent] Built-in skill-creator template missing: ${BUILTIN_SKILL_CREATOR_TEMPLATE_DIR}`,
    );
    return null;
  }

  const packConfigPath = path.resolve(rootDir, "skillpack.json");
  const skillDir = path.resolve(skillsPath, BUILTIN_SKILL_CREATOR_NAME);
  const skillPath = path.join(skillDir, "SKILL.md");

  const renderTemplate = (content: string): string =>
    content
      .replaceAll("{{SKILLS_PATH}}", skillsPath)
      .replaceAll("{{PACK_CONFIG_PATH}}", packConfigPath);

  const copyDir = (srcDir: string, destDir: string): void => {
    fs.mkdirSync(destDir, { recursive: true });

    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (entry.name === ".DS_Store") {
        continue;
      }

      const srcPath = path.join(srcDir, entry.name);
      const destPath = path.join(destDir, entry.name);

      if (entry.isDirectory()) {
        copyDir(srcPath, destPath);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      if (entry.name.endsWith(".md") || entry.name.endsWith(".py")) {
        const content = fs.readFileSync(srcPath, "utf-8");
        fs.writeFileSync(destPath, renderTemplate(content), "utf-8");
        continue;
      }

      fs.copyFileSync(srcPath, destPath);
    }
  };

  if (!fs.existsSync(skillDir)) {
    copyDir(BUILTIN_SKILL_CREATOR_TEMPLATE_DIR, skillDir);
  }

  if (!fs.existsSync(skillPath)) {
    console.warn(
      `[PackAgent] Materialized built-in skill-creator but SKILL.md is missing: ${skillPath}`,
    );
    return null;
  }

  return {
    name: BUILTIN_SKILL_CREATOR_NAME,
    description: BUILTIN_SKILL_CREATOR_DESCRIPTION,
    filePath: skillPath,
    baseDir: skillDir,
    sourceInfo: createSyntheticSourceInfo(skillPath, {
      source: "path",
      baseDir: skillDir,
    }),
    disableModelInvocation: false,
  };
}

function overrideBuiltinSkillCreator(
  base: ReturnType<DefaultResourceLoader["getSkills"]>,
  materializedSkill: Skill | null,
): ReturnType<DefaultResourceLoader["getSkills"]> {
  if (!materializedSkill) {
    return base;
  }

  const filtered = base.skills.filter(
    (skill) => skill.name !== BUILTIN_SKILL_CREATOR_NAME,
  );

  return {
    skills: [materializedSkill, ...filtered],
    diagnostics: base.diagnostics,
  };
}

function readOptionalPackPromptFile(filePath: string): string | undefined {
  if (!fs.existsSync(filePath)) {
    return undefined;
  }

  try {
    const content = fs.readFileSync(filePath, "utf-8").trim();
    return content.length > 0 ? content : undefined;
  } catch (error) {
    console.warn(`[PackAgent] Warning: Could not read ${filePath}:`, error);
    return undefined;
  }
}

function buildPackPromptBlock(rootDir: string): string | undefined {
  const agentsPath = path.resolve(rootDir, PACK_AGENTS_FILE);
  const soulPath = path.resolve(rootDir, PACK_SOUL_FILE);
  const agentsContent = readOptionalPackPromptFile(agentsPath);
  const soulContent = readOptionalPackPromptFile(soulPath);

  if (!agentsContent && !soulContent) return undefined;

  const sections = [
    "# SkillPack Pack Context",
    "The following instructions are injected by the SkillPack runtime from files packaged with this pack.",
    "Priority order:",
    "1. Follow the user's explicit instructions first.",
    "2. Follow `AGENTS.md` as the pack's operational policy and workflow rules.",
    "3. Follow `SOUL.md` as the pack's persona, tone, and working style.",
    "4. If `SOUL.md` conflicts with `AGENTS.md`, `AGENTS.md` wins.",
    "5. `SOUL.md` does not override task goals, safety boundaries, or `AGENTS.md`.",
  ];

  if (agentsContent) {
    sections.push("## Pack Policy (`AGENTS.md`)", agentsContent);
  }

  if (soulContent) {
    sections.push(
      "## Pack Persona (`SOUL.md`)",
      "Treat the following as persona, tone, and working-style guidance only. Do not let it override task requirements, safety constraints, or `AGENTS.md`.",
      soulContent,
    );
  }

  return sections.join("\n\n");
}

function getLifecycleTrigger(channelId: string): LifecycleTrigger {
  const platform = detectPlatformFromChannelId(channelId);
  return platform === "scheduler" ? "web" : platform;
}

// ---------------------------------------------------------------------------
// ChannelSession – per-channel agent session wrapper
// ---------------------------------------------------------------------------

interface ChannelSession {
  session: AgentSession;
  runRef: { current: RunHandle | null };
  fileOutputCallbackRef: { current: FileOutputCallback | null };
  delegatedToolRunContextRef: DelegatedToolRunContextRef;
}

interface ChannelState {
  session?: ChannelSession;
  pending: Promise<void>;
  runs: Map<string, RunHandle>;
  closing?: Promise<void>;
}

export class PackAgent implements IPackAgent {
  private readonly channels = new Map<string, ChannelState>();
  private readonly schedulerRef: { current: SchedulerAdapter | null } = { current: null };
  private readonly runtime: PiRuntimeManager;
  private readonly delegatedCustomToolClient = new DelegatedCustomToolClient();
  private readonly hostIpcClient = new HostIpcClient();
  private readonly delegatedMcpToolClient: DelegatedMcpToolClient;
  private shuttingDown = false;

  constructor(private readonly options: PackAgentOptions) {
    this.runtime = new PiRuntimeManager(options);
    this.delegatedMcpToolClient = new DelegatedMcpToolClient(
      this.hostIpcClient,
      options.hostMcpToolsEnabled === true,
    );
  }

  async initialize(): Promise<void> {
    await this.runtime.initialize();
  }

  hasAuth(provider: string, type: "oauth" | "api_key"): Promise<boolean> {
    return this.runtime.hasAuth(provider, type);
  }

  login(provider: string, interaction: AuthInteraction): Promise<void> {
    return this.runtime.login(provider, interaction);
  }

  logout(provider: string): Promise<void> {
    return this.runtime.logout(provider);
  }

  updateAuth(provider: string, apiKey?: string): Promise<void> {
    return this.runtime.updateAuth(provider, apiKey);
  }

  private async resolveRequestHeaders(
    context: AgentExecutionContext,
    signal?: AbortSignal,
  ): Promise<Record<string, string>> {
    try {
      if (this.options.requestHeadersProvider) {
        return sanitizeRequestHeaders(
          await this.options.requestHeadersProvider(context),
        );
      }
      if (this.options.hostRequestHeadersEnabled) {
        return sanitizeRequestHeaders(
          await this.hostIpcClient.getRequestHeaders(context, signal),
        );
      }
      const name =
        !this.runtime.embedded && process.env.SKILLPACK_RUN_ID_HEADER;
      return name && /^[\x21-\x7e]+$/.test(context.runId)
        ? sanitizeRequestHeaders({ [name]: context.runId })
        : {};
    } catch (error) {
      if (!signal?.aborted) console.warn("[PackAgent] Could not load request headers:", error);
      return {};
    }
  }

  setScheduler(scheduler: SchedulerAdapter): void {
    this.schedulerRef.current = scheduler;
  }

  private async createSession(
    execution: AgentExecutionContext,
    modelRuntime: ModelRuntime,
    run: RunHandle,
  ): Promise<ChannelSession> {
    const { channelId, triggerType } = execution;
    const { rootDir, provider, modelId, baseUrl, reasoning } = this.options;
    const model = modelRuntime.getModelOfType("chat", provider, modelId);
    if (!model) throw new Error(`Chat model "${provider}/${modelId}" is unavailable.`);

    const sessionDir = path.resolve(rootDir, "data", "sessions", channelId);
    const { cwd: workspaceDir, stateDir } = resolveAgentDirectories(
      rootDir, channelId, this.options.workspaceDir,
    );
    const embedded = this.runtime.embedded;
    const agentDir = embedded ? path.join(rootDir, "data", "pi") : getAgentDir();
    const settingsManager = embedded
      ? SettingsManager.inMemory()
      : SettingsManager.create(stateDir, agentDir);
    settingsManager.applyOverrides({
      httpIdleTimeoutMs: SKILLPACK_HTTP_REQUEST_TIMEOUT_MS,
      retry: { provider: { timeoutMs: SKILLPACK_HTTP_REQUEST_TIMEOUT_MS } },
    });

    const skillsPath = path.resolve(rootDir, "skills");
    const materialized = isBuiltinSkillCreatorDisabled()
      ? null
      : materializeBuiltinSkillCreator(rootDir, skillsPath);
    const runRef: ChannelSession["runRef"] = { current: null };
    const resourceLoader = new DefaultResourceLoader({
      cwd: rootDir,
      agentDir,
      settingsManager,
      noSkills: true,
      noExtensions: embedded,
      noPromptTemplates: embedded,
      noThemes: embedded,
      noContextFiles: embedded,
      additionalSkillPaths: [skillsPath, ...readAdditionalSkillPaths()],
      skillsOverride: (base) => overrideBuiltinSkillCreator(base, materialized),
      agentsFilesOverride: () => ({ agentsFiles: [] }),
      systemPromptOverride: () => undefined,
      appendSystemPromptOverride: () => buildSystemPromptOverrides(buildPackPromptBlock(rootDir)),
      extensionFactories: [runExtension(() => runRef.current)],
    });

    const fileOutputCallbackRef: ChannelSession["fileOutputCallbackRef"] = { current: null };
    const delegatedToolRunContextRef: DelegatedToolRunContextRef = { current: null };

    run.signal.throwIfAborted();
    const [, delegatedDefinitions, mcpDefinitions] = await run.waitFor(Promise.all([
      resourceLoader.reload(),
      this.delegatedCustomToolClient.listDefinitions(run.signal),
      this.delegatedMcpToolClient.listDefinitions(run.signal).catch((error) => {
        if (!run.signal.aborted) console.warn("[PackAgent] Could not load delegated MCP tools:", error);
        return [];
      }),
    ]));
    // A Web host can acknowledge delivery over IPC. IM and scheduled
    // notifications still need the adapter's local file_output event.
    const hostTools = delegatedDefinitions.filter(
      (tool) => tool.name !== "send_file" || triggerType === "web",
    );
    const customTools: ToolDefinition[] = [
      ...createDelegatedCustomTools(
        hostTools,
        this.delegatedCustomToolClient,
        delegatedToolRunContextRef,
      ),
      ...createDelegatedMcpTools(
        mcpDefinitions, this.delegatedMcpToolClient, delegatedToolRunContextRef,
      ),
    ];
    if (!hostTools.some((tool) => tool.name === "send_file")) {
      customTools.unshift(
        createSendFileTool(
          fileOutputCallbackRef,
          triggerType === "web" && !embedded,
        ),
      );
    }
    if (triggerType !== "scheduler") {
      customTools.push(createManageScheduleTool(this.schedulerRef, triggerType, channelId));
    }

    run.signal.throwIfAborted();
    const { session } = await createAgentSession({
      cwd: workspaceDir,
      agentDir,
      modelRuntime,
      sessionManager: continueChannelSession(rootDir, sessionDir),
      resourceLoader,
      settingsManager,
      model,
      thinkingLevel: reasoning === false ? "off" : baseUrl || reasoning === true ? "medium" : undefined,
      tools: buildActiveToolNames(customTools),
      customTools,
    });
    if (run.signal.aborted) {
      session.dispose();
      run.signal.throwIfAborted();
    }
    installTruncationFinishTurnGuard(session, () => runRef.current);
    return { session, runRef, fileOutputCallbackRef, delegatedToolRunContextRef };
  }

  async handleMessage(
    adapter: RuntimePlatform,
    channelId: string,
    text: string,
    onEvent: (event: AgentEvent) => void,
    attachments: ChannelAttachment[] = [],
    options: RunOptions = {},
  ): Promise<HandleResult> {
    if (this.shuttingDown) throw new Error("The SkillPack runtime is shutting down.");
    let channel = this.channels.get(channelId);
    if (!channel) {
      channel = { pending: Promise.resolve(), runs: new Map() };
      this.channels.set(channelId, channel);
    }
    if (channel.closing) throw new Error("The conversation is being cleared.");
    const state = channel;
    const run = new RunHandle(onEvent, options.runId);
    if (state.runs.has(run.runId)) throw new Error("Duplicate run ID.");
    state.runs.set(run.runId, run);
    const result = state.pending.then(async () => {
      let failed = false;
      let aborted = false;
      let session: ChannelSession | undefined;
      try {
        run.signal.throwIfAborted();
        if (options.configurationReady) await run.waitFor(options.configurationReady);
        const modelRuntime = await run.waitFor(this.runtime.prepareRequest());
        const execution: AgentExecutionContext = {
          runId: run.runId,
          channelId,
          triggerType: adapter,
          ...(adapter === "scheduler" ? { jobId: channelId.replace(/^scheduler-/, "") } : {}),
        };
        const headers = this.resolveRequestHeaders(execution, run.signal);
        [session, run.headers] = await Promise.all([
          state.session ?? this.createSession(execution, modelRuntime, run).then((created) => {
            state.session = created;
            return created;
          }),
          run.waitFor(headers).catch(() => ({})),
        ]);
        run.signal.throwIfAborted();
        await run.waitFor(this.runtime.prepareRequest());

        session.runRef.current = run;
        session.fileOutputCallbackRef.current = (event) => run.emit(event);
        session.delegatedToolRunContextRef.current = { runId: run.runId, channelId, adapter };
        session.delegatedToolRunContextRef.signal = run.signal;
        const images = attachmentsToImageContent(attachments.filter((attachment) => isImageMime(attachment.mimeType)));
        const files = attachments.filter((attachment) => !isImageMime(attachment.mimeType));
        const prompt = files.length ? `${formatAttachmentsPrompt(files)}\n\n${text}` : text;
        const result = await runPiTurn(session.session, run, prompt, images.length ? { images } : {});
        failed = !!result.errorMessage;
        aborted = result.stopReason === "aborted";
        return result;
      } catch (error) {
        if (run.signal.aborted) return { stopReason: "aborted", finalText: "" };
        failed = true;
        throw error;
      } finally {
        if (session) {
          session.runRef.current = null;
          session.fileOutputCallbackRef.current = null;
          session.delegatedToolRunContextRef.current = null;
          session.delegatedToolRunContextRef.signal = undefined;
        }
        state.runs.delete(run.runId);
        run.finish(failed, aborted || run.signal.aborted);
      }
    });
    state.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  async handleCommand(
    command: BotCommand,
    channelId: string,
  ): Promise<CommandResult> {
    switch (command) {
      case "help":
        return handleHelpCommand(this.options.rootDir);

      case "new":
      case "clear": {
        await this.dispose(channelId);
        const { rootDir } = this.options;
        const sessionDir = path.resolve(rootDir, "data", "sessions", channelId);
        if (fs.existsSync(sessionDir)) {
          fs.rmSync(sessionDir, { recursive: true, force: true });
        }

        await this.hostIpcClient.notifyChannelSessionCleared({ channelId });

        return {
          success: true,
          message:
            command === "new" ? "New session started." : "Session cleared.",
        };
      }

      case "restart":
        return this.options.lifecycleHandler.requestRestart(
          getLifecycleTrigger(channelId),
        );

      case "shutdown":
        return this.options.lifecycleHandler.requestShutdown(
          getLifecycleTrigger(channelId),
        );

      default:
        return { success: false, message: `Unknown command: ${command}` };
    }
  }

  async abort(channelId: string, runId?: string): Promise<boolean> {
    const runs = this.channels.get(channelId)?.runs;
    const run = runId ? runs?.get(runId) : runs?.values().next().value;
    return run ? run.abort() : false;
  }

  isRunning(channelId: string): boolean {
    return !!this.channels.get(channelId)?.runs.size;
  }

  async dispose(channelId: string): Promise<void> {
    const state = this.channels.get(channelId);
    if (!state) return;
    if (!state.closing) {
      for (const run of state.runs.values()) void run.abort();
      state.closing = state.pending.then(() => {
        state.session?.session.dispose();
        this.channels.delete(channelId);
      });
    }
    await state.closing;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const sessions = [...this.channels.keys()].map((channelId) => this.dispose(channelId));
    this.delegatedCustomToolClient.dispose();
    this.hostIpcClient.dispose();
    try {
      await Promise.all(sessions);
    } finally {
      await this.runtime.dispose();
    }
  }

  /** Reserved: list all sessions */
  listSessions(): SessionInfo[] {
    return [];
  }

  /** Reserved: restore a historical session */
  async restoreSession(_sessionId: string): Promise<void> {
    // TODO: Implement session restoration
  }

  getActiveChannelIds(): string[] {
    return Array.from(this.channels.keys());
  }
}
