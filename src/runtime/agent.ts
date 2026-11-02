import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  AuthStorage,
  createAgentSession,
  createSyntheticSourceInfo,
  getAgentDir,
  ModelRegistry,
  SessionManager,
  SettingsManager,
  DefaultResourceLoader,
  type Skill,
} from "@earendil-works/pi-coding-agent";
import { ConfigFileAuthBackend, SUPPORTED_PROVIDERS } from "./config.js";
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
} from "./adapters/types.js";
import { detectPlatformFromChannelId } from "./adapters/types.js";

const DEBUG = true;
const log = (...args: unknown[]) => DEBUG && console.log(...args);
const write = (data: string) => DEBUG && process.stdout.write(data);

const BUILTIN_SKILL_CREATOR_NAME = "skill-creator";
const BUILTIN_SKILL_CREATOR_DESCRIPTION =
  "Create new skills, modify and improve existing skills, and measure skill performance. Use when users want to create a skill from scratch, edit, or optimize an existing skill, run evals to test a skill, benchmark skill performance with variance analysis, or optimize a skill's description for better triggering accuracy.";
const BUILTIN_SKILL_CREATOR_TEMPLATE_DIR = fileURLToPath(
  new URL("../templates/builtin-skills/skill-creator", import.meta.url),
);
const PACK_AGENTS_FILE = "AGENTS.md";
const PACK_SOUL_FILE = "SOUL.md";
const BUILTIN_TOOL_NAMES = ["read", "bash", "edit", "write"];
const FREVANA_SYSTEM_PROMPTS_ENV = "FREVANA_SYSTEM_PROMPTS";
const SKILLPACK_ADDITIONAL_SKILL_PATHS_ENV = "SKILLPACK_ADDITIONAL_SKILL_PATHS";
const SKILLPACK_HTTP_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_REQUEST_HEADER_COUNT = 20;
const MAX_REQUEST_HEADER_BYTES = 8 * 1024;
const FORBIDDEN_REQUEST_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "host",
  "content-length",
  "content-type",
  "connection",
  "transfer-encoding",
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type CustomProviderModelConfig = NonNullable<
  Parameters<ModelRegistry["registerProvider"]>[1]["models"]
>[number];

interface AssistantDiagnostics {
  stopReason: string;
  errorMessage: string;
  hasText: boolean;
  toolCalls: number;
}

interface PackPromptFiles {
  agentsPath: string;
  soulPath: string;
  agentsContent?: string;
  soulContent?: string;
  promptBlock?: string;
}

export function sanitizeRequestHeaders(input: unknown): Record<string, string> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};

  const output: Record<string, string> = {};
  let totalBytes = 0;
  for (const [name, value] of Object.entries(input)) {
    if (Object.keys(output).length >= MAX_REQUEST_HEADER_COUNT) break;
    const normalizedName = name.trim();
    if (
      !normalizedName ||
      !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(normalizedName) ||
      FORBIDDEN_REQUEST_HEADERS.has(normalizedName.toLowerCase()) ||
      typeof value !== "string" ||
      /[\r\n]/.test(value)
    ) {
      continue;
    }
    const bytes = Buffer.byteLength(normalizedName) + Buffer.byteLength(value);
    if (totalBytes + bytes > MAX_REQUEST_HEADER_BYTES) continue;
    output[normalizedName] = value;
    totalBytes += bytes;
  }
  return output;
}

export function applyRequestHeadersToModel(
  model: unknown,
  headers: Record<string, string>,
): () => void {
  if (
    !model ||
    typeof model !== "object" ||
    Object.keys(headers).length === 0
  ) {
    return () => undefined;
  }

  const target = model as { headers?: Record<string, string> };
  const hadHeaders = Object.prototype.hasOwnProperty.call(target, "headers");
  const previousHeaders = target.headers;
  try {
    target.headers = { ...(previousHeaders || {}), ...headers };
  } catch (error) {
    log("[PackAgent] Could not apply request headers:", error);
    return () => undefined;
  }

  return () => {
    try {
      if (hadHeaders) target.headers = previousHeaders;
      else delete target.headers;
    } catch (error) {
      log("[PackAgent] Could not restore model request headers:", error);
    }
  };
}

export function createCustomProviderModelConfig(
  options: Pick<
    PackAgentOptions,
    "provider" | "modelId" | "apiProtocol" | "reasoning"
  >,
  modelRegistry?: Pick<ModelRegistry, "find">,
): CustomProviderModelConfig {
  const api = (options.apiProtocol ??
    "openai-completions") as CustomProviderModelConfig["api"];
  const registryModel = modelRegistry?.find(options.provider, options.modelId);
  if (registryModel) {
    const customModel: CustomProviderModelConfig = {
      id: registryModel.id,
      name: registryModel.name,
      api,
      reasoning: api === "openai-completions" ? false : registryModel.reasoning,
      input: [...registryModel.input],
      cost: { ...registryModel.cost },
      contextWindow: registryModel.contextWindow,
      maxTokens: registryModel.maxTokens,
    };

    if (registryModel.thinkingLevelMap) {
      customModel.thinkingLevelMap = { ...registryModel.thinkingLevelMap };
    }
    if (registryModel.headers) {
      customModel.headers = { ...registryModel.headers };
    }
    if (registryModel.compat) {
      customModel.compat = {
        ...registryModel.compat,
      } as CustomProviderModelConfig["compat"];
    }

    return customModel;
  }

  return {
    id: options.modelId,
    name: options.modelId,
    api,
    reasoning: options.reasoning ?? false,
    input: ["text", "image"] as Array<"text" | "image">,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  };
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
    log(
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
    log(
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
  base: { skills: Skill[]; diagnostics: any[] },
  materializedSkill: Skill | null,
): { skills: Skill[]; diagnostics: any[] } {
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

function buildPackPromptBlock(rootDir: string): PackPromptFiles {
  const agentsPath = path.resolve(rootDir, PACK_AGENTS_FILE);
  const soulPath = path.resolve(rootDir, PACK_SOUL_FILE);
  const agentsContent = readOptionalPackPromptFile(agentsPath);
  const soulContent = readOptionalPackPromptFile(soulPath);

  if (!agentsContent && !soulContent) {
    return {
      agentsPath,
      soulPath,
    };
  }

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

  return {
    agentsPath,
    soulPath,
    agentsContent,
    soulContent,
    promptBlock: sections.join("\n\n"),
  };
}

function getAssistantDiagnostics(message: any): AssistantDiagnostics | null {
  if (!message || message.role !== "assistant") {
    return null;
  }

  const stopReason = message.stopReason ?? "unknown";
  const errorMessage =
    message.errorMessage ||
    (stopReason === "error" || stopReason === "aborted"
      ? `Request ${stopReason}`
      : "");

  const content = Array.isArray(message.content) ? message.content : [];
  const text = content
    .filter((item: any) => item?.type === "text")
    .map((item: any) => item.text || "")
    .join("")
    .trim();
  const toolCalls = content.filter(
    (item: any) => item?.type === "toolCall",
  ).length;

  return { stopReason, errorMessage, hasText: text.length > 0, toolCalls };
}

function getLifecycleTrigger(channelId: string): LifecycleTrigger {
  const platform = detectPlatformFromChannelId(channelId);
  return platform === "scheduler" ? "web" : platform;
}

// ---------------------------------------------------------------------------
// ChannelSession – per-channel agent session wrapper
// ---------------------------------------------------------------------------

interface ChannelSession {
  session: any; // AgentSession from @earendil-works/pi-coding-agent
  running: boolean;
  pending: Promise<void>;
  fileOutputCallbackRef: { current: FileOutputCallback | null };
  delegatedToolRunContextRef: DelegatedToolRunContextRef;
}

// ---------------------------------------------------------------------------
// PackAgent
// ---------------------------------------------------------------------------

export class PackAgent implements IPackAgent {
  private options: PackAgentOptions;
  private channels = new Map<string, ChannelSession>();
  private pendingSessionCreations = new Map<string, Promise<ChannelSession>>();
  private pendingAbortChannels = new Set<string>();
  private schedulerRef: { current: SchedulerAdapter | null } = {
    current: null,
  };
  private authStorage: AuthStorage;
  private readonly delegatedCustomToolClient = new DelegatedCustomToolClient();
  private readonly hostIpcClient = new HostIpcClient();
  private readonly delegatedMcpToolClient: DelegatedMcpToolClient;

  constructor(options: PackAgentOptions) {
    this.options = options;
    this.delegatedMcpToolClient = new DelegatedMcpToolClient(
      this.hostIpcClient,
      options.hostMcpToolsEnabled === true,
    );

    // Use ConfigFileAuthBackend to persist OAuth credentials in config.json._auth
    const configPath = path.resolve(options.rootDir, "data", "config.json");
    const backend = new ConfigFileAuthBackend(configPath);
    this.authStorage = AuthStorage.fromStorage(backend);

    // For API Key providers, set runtime key (not persisted to _auth)
    const providerMeta = SUPPORTED_PROVIDERS[options.provider];
    if (providerMeta?.authType === "api_key" && options.apiKey) {
      this.authStorage.setRuntimeApiKey(options.provider, options.apiKey);
    }
  }

  /** Get the shared AuthStorage instance (used by OAuth API endpoints) */
  getAuthStorage(): AuthStorage {
    return this.authStorage;
  }

  private async resolveRequestHeaders(
    context: AgentExecutionContext,
  ): Promise<Record<string, string>> {
    if (this.options.requestHeadersProvider) {
      return this.options.requestHeadersProvider(context);
    }
    if (this.options.hostRequestHeadersEnabled) {
      return this.hostIpcClient.getRequestHeaders(context);
    }
    return {};
  }

  /** Update runtime auth when provider/apiKey changes */
  updateAuth(provider: string, apiKey?: string): void {
    // Remove old runtime key
    this.authStorage.removeRuntimeApiKey(this.options.provider);
    this.options.provider = provider;
    this.options.apiKey = apiKey ?? "";
    if (apiKey) {
      this.authStorage.setRuntimeApiKey(provider, apiKey);
    }
  }

  /**
   * Inject scheduler reference (called by server.ts after adapter init).
   */
  setScheduler(scheduler: SchedulerAdapter): void {
    this.schedulerRef.current = scheduler;
  }

  private async createCustomTools(
    adapter: RuntimePlatform,
    channelId: string,
    fileOutputCallbackRef: { current: FileOutputCallback | null },
    delegatedToolRunContextRef: DelegatedToolRunContextRef,
  ): Promise<any[]> {
    const delegatedDefinitions =
      await this.delegatedCustomToolClient.listDefinitions();
    const mcpDefinitions = await this.delegatedMcpToolClient
      .listDefinitions()
      .catch((error) => {
        log("[PackAgent] Could not load delegated MCP tools:", error);
        return [];
      });
    const tools = [
      createSendFileTool(fileOutputCallbackRef) as any,
      ...createDelegatedCustomTools(
        delegatedDefinitions,
        this.delegatedCustomToolClient,
        delegatedToolRunContextRef,
      ),
      ...createDelegatedMcpTools(
        mcpDefinitions,
        this.delegatedMcpToolClient,
        delegatedToolRunContextRef,
      ),
    ];
    if (adapter !== "scheduler") {
      tools.push(
        createManageScheduleTool(this.schedulerRef, adapter, channelId) as any,
      );
    }
    return tools;
  }

  /**
   * Lazily create (or return existing) session for a channel.
   */
  private async getOrCreateSession(
    adapter: RuntimePlatform,
    channelId: string,
  ): Promise<ChannelSession> {
    const existing = this.channels.get(channelId);
    if (existing) return existing;

    const pendingCreation = this.pendingSessionCreations.get(channelId);
    if (pendingCreation) return pendingCreation;

    const createSessionPromise = (async () => {
      const { rootDir, provider, modelId, baseUrl } = this.options;

      // Use the shared AuthStorage instance (supports both API Key and OAuth)
      const authStorage = this.authStorage;

      const modelRegistry = ModelRegistry.create(authStorage);

      // When a custom base URL is provided, register a custom model entry with the
      // correct API protocol. Most proxies/local endpoints use the Completions API,
      // so default to "openai-completions" unless the user explicitly chose "openai-responses".
      if (baseUrl && modelId) {
        const customModel = createCustomProviderModelConfig(
          this.options,
          modelRegistry,
        );
        log(
          `[PackAgent] Registering custom model: `,
          JSON.stringify(customModel),
        );
        modelRegistry.registerProvider(provider, {
          baseUrl,
          apiKey: this.options.apiKey,
          models: [customModel],
        });
      }

      const resolvedModel = modelRegistry.find(provider, modelId);
      const model =
        resolvedModel && baseUrl && !this.options.apiProtocol
          ? { ...resolvedModel, baseUrl }
          : resolvedModel;
      if (resolvedModel && baseUrl) {
        log(
          `[PackAgent] Resolved ${provider}/${modelId} api=${resolvedModel.api} baseUrl=${baseUrl}`,
        );
      }

      const sessionDir = path.resolve(rootDir, "data", "sessions", channelId);
      fs.mkdirSync(sessionDir, { recursive: true });
      const sessionManager = SessionManager.continueRecent(rootDir, sessionDir);
      log(`[PackAgent] Session dir: ${sessionDir}`);

      const { cwd: workspaceDir, stateDir } = resolveAgentDirectories(
        rootDir,
        channelId,
        this.options.workspaceDir,
      );
      log(`[PackAgent] Workspace dir: ${workspaceDir}`);

      const settingsManager = SettingsManager.create(
        stateDir,
        getAgentDir(),
      );
      settingsManager.applyOverrides({
        httpIdleTimeoutMs: SKILLPACK_HTTP_REQUEST_TIMEOUT_MS,
        retry: {
          provider: {
            timeoutMs: SKILLPACK_HTTP_REQUEST_TIMEOUT_MS,
          },
        },
      });
      log(
        `[PackAgent] HTTP request timeout: ${SKILLPACK_HTTP_REQUEST_TIMEOUT_MS}ms`,
      );

      const skillsPath = path.resolve(rootDir, "skills");
      log(`[PackAgent] Loading skills from: ${skillsPath}`);
      const additionalSkillPaths = readAdditionalSkillPaths();
      for (const additionalSkillPath of additionalSkillPaths) {
        log(
          `[PackAgent] Loading additional skills from: ${additionalSkillPath}`,
        );
      }
      const materializedSkillCreator = materializeBuiltinSkillCreator(
        rootDir,
        skillsPath,
      );
      if (materializedSkillCreator) {
        log(
          `[PackAgent] Materialized built-in skill-creator to: ${materializedSkillCreator.filePath}`,
        );
      }

      const packPromptFiles = buildPackPromptBlock(rootDir);
      if (packPromptFiles.agentsContent) {
        log(
          `[PackAgent] Loaded pack policy from: ${packPromptFiles.agentsPath}`,
        );
      } else {
        log(
          `[PackAgent] No pack policy file found at: ${packPromptFiles.agentsPath}`,
        );
      }
      if (packPromptFiles.soulContent) {
        log(
          `[PackAgent] Loaded pack persona from: ${packPromptFiles.soulPath}`,
        );
      } else {
        log(
          `[PackAgent] No pack persona file found at: ${packPromptFiles.soulPath}`,
        );
      }
      log(
        `[PackAgent] Pack prompt injection: ${packPromptFiles.promptBlock ? "enabled" : "disabled"}`,
      );
      log(
        `[PackAgent] Frevana system prompt injection: ${readFrevanaSystemPrompts() ? "enabled" : "disabled"}`,
      );

      const resourceLoader = new DefaultResourceLoader({
        cwd: rootDir,
        agentDir: getAgentDir(),
        noSkills: true,
        additionalSkillPaths: [skillsPath, ...additionalSkillPaths],
        skillsOverride: (base) =>
          overrideBuiltinSkillCreator(base, materializedSkillCreator),
        agentsFilesOverride: () => ({ agentsFiles: [] }),
        systemPromptOverride: () => undefined,
        appendSystemPromptOverride: () =>
          buildSystemPromptOverrides(packPromptFiles.promptBlock),
      });
      await resourceLoader.reload();

      const fileOutputCallbackRef: { current: FileOutputCallback | null } = {
        current: null,
      };
      const delegatedToolRunContextRef: DelegatedToolRunContextRef = {
        current: null,
      };
      const customTools = await this.createCustomTools(
        adapter,
        channelId,
        fileOutputCallbackRef,
        delegatedToolRunContextRef,
      );
      const activeToolNames = buildActiveToolNames(customTools);

      const { session } = await createAgentSession({
        cwd: workspaceDir,
        authStorage,
        modelRegistry,
        sessionManager,
        resourceLoader,
        settingsManager,
        model,
        tools: activeToolNames,
        customTools,
      });

      const channelSession: ChannelSession = {
        session,
        running: false,
        pending: Promise.resolve(),
        fileOutputCallbackRef,
        delegatedToolRunContextRef,
      };
      this.channels.set(channelId, channelSession);
      return channelSession;
    })();

    this.pendingSessionCreations.set(channelId, createSessionPromise);

    try {
      return await createSessionPromise;
    } finally {
      this.pendingSessionCreations.delete(channelId);
    }
  }

  async handleMessage(
    adapter: RuntimePlatform,
    channelId: string,
    text: string,
    onEvent: (event: AgentEvent) => void,
    attachments?: ChannelAttachment[],
  ): Promise<HandleResult> {
    const cs = await this.getOrCreateSession(adapter, channelId);
    const run = async (): Promise<HandleResult> => {
      cs.running = true;

      let turnHadVisibleOutput = false;
      let agentRunOpen = false;
      const runId = randomUUID();
      const executionContext: AgentExecutionContext = {
        runId,
        channelId,
        triggerType: adapter,
        ...(adapter === "scheduler"
          ? { jobId: channelId.replace(/^scheduler-/, "") }
          : {}),
      };
      let restoreRequestHeaders: () => void = () => undefined;
      let unsubscribe = () => undefined;
      const waitForQueuedAgentEvents = async (): Promise<void> => {
        const maybeQueue = (cs.session as { _agentEventQueue?: unknown })
          ._agentEventQueue;
        if (
          !maybeQueue ||
          typeof (maybeQueue as Promise<unknown>).then !== "function"
        ) {
          return;
        }

        try {
          await maybeQueue;
        } catch (error) {
          log("[PackAgent] Waiting for queued agent events failed:", error);
        }
      };

      try {
        if (this.pendingAbortChannels.delete(channelId)) {
          return { stopReason: "aborted" };
        }

        if (
          this.options.requestHeadersProvider ||
          this.options.hostRequestHeadersEnabled
        ) {
          try {
            const suppliedHeaders =
              await this.resolveRequestHeaders(executionContext);
            const requestHeaders = sanitizeRequestHeaders(suppliedHeaders);
            restoreRequestHeaders = applyRequestHeadersToModel(
              cs.session.model,
              requestHeaders,
            );
          } catch (error) {
            log("[PackAgent] Request headers provider failed:", error);
          }
        }

        const forwardAgentEvent = (event: AgentEvent): void => {
          if (event.type === "agent_start") {
            agentRunOpen = true;
          } else if (event.type === "agent_end") {
            if (!agentRunOpen) {
              return;
            }
            agentRunOpen = false;
          }

          onEvent(event);
        };

        // Wire up file output callback for this run
        cs.fileOutputCallbackRef.current = (event) => {
          forwardAgentEvent(event);
        };
        cs.delegatedToolRunContextRef.current = {
          runId,
          channelId,
          adapter,
        };

        // Subscribe to agent events and forward to adapter
        unsubscribe = cs.session.subscribe((event: any) => {
          switch (event.type) {
            case "agent_start":
              log("\n=== [AGENT SESSION START] ===");
              log("System Prompt:\n", cs.session.systemPrompt);
              log("============================\n");
              forwardAgentEvent({ type: "agent_start" });
              break;

            case "message_start":
              log(`\n--- [Message Start: ${event.message?.role}] ---`);
              if (event.message?.role === "user") {
                log(JSON.stringify(event.message.content, null, 2));
              }
              forwardAgentEvent({
                type: "message_start",
                role: event.message?.role ?? "",
              });
              break;

            case "message_update":
              if (event.assistantMessageEvent?.type === "text_delta") {
                turnHadVisibleOutput = true;
                write(event.assistantMessageEvent.delta);
                forwardAgentEvent({
                  type: "text_delta",
                  delta: event.assistantMessageEvent.delta,
                });
              } else if (
                event.assistantMessageEvent?.type === "thinking_delta"
              ) {
                turnHadVisibleOutput = true;
                forwardAgentEvent({
                  type: "thinking_delta",
                  delta: event.assistantMessageEvent.delta,
                });
              }
              break;

            case "message_end":
              log(`\n--- [Message End: ${event.message?.role}] ---`);
              if (event.message?.role === "assistant") {
                const diagnostics = getAssistantDiagnostics(event.message);
                if (diagnostics) {
                  log(
                    `[Assistant Diagnostics] stopReason=${diagnostics.stopReason} text=${diagnostics.hasText ? "yes" : "no"} toolCalls=${diagnostics.toolCalls}`,
                  );
                  if (diagnostics.errorMessage) {
                    log(`[Assistant Error] ${diagnostics.errorMessage}`);
                  }
                }
              }
              forwardAgentEvent({
                type: "message_end",
                role: event.message?.role ?? "",
              });
              break;

            case "tool_execution_start":
              turnHadVisibleOutput = true;
              log(`\n>>> [Tool Start: ${event.toolName}] >>>`);
              log("Args:", JSON.stringify(event.args, null, 2));
              forwardAgentEvent({
                type: "tool_start",
                toolCallId: event.toolCallId ?? "",
                toolName: event.toolName,
                toolInput: event.args,
              });
              break;

            case "tool_execution_end":
              turnHadVisibleOutput = true;
              log(`<<< [Tool End: ${event.toolName}] <<<`);
              log(`Error: ${event.isError ? "Yes" : "No"}`);
              forwardAgentEvent({
                type: "tool_end",
                toolCallId: event.toolCallId ?? "",
                toolName: event.toolName,
                isError: event.isError,
                result: event.result,
              });
              break;

            case "agent_end":
              log("\n=== [AGENT SESSION END] ===\n");
              forwardAgentEvent({ type: "agent_end" });
              break;
          }
        });

        // Build prompt with attachments
        let promptText = text;
        const promptOptions: {
          images?: Array<{ type: "image"; data: string; mimeType: string }>;
        } = {};

        if (attachments && attachments.length > 0) {
          // Separate image vs non-image attachments
          const imageAttachments = attachments.filter((a) =>
            isImageMime(a.mimeType),
          );
          const nonImageAttachments = attachments.filter(
            (a) => !isImageMime(a.mimeType),
          );

          // Images → ImageContent[] for direct LLM vision
          if (imageAttachments.length > 0) {
            promptOptions.images = attachmentsToImageContent(imageAttachments);
            log(
              `[PackAgent] Passing ${imageAttachments.length} image(s) to LLM`,
            );
          }

          // Non-images → text description prepended to prompt
          if (nonImageAttachments.length > 0) {
            const attachmentPrompt =
              formatAttachmentsPrompt(nonImageAttachments);
            promptText = `${attachmentPrompt}\n\n${text}`;
            log(
              `[PackAgent] Injecting ${nonImageAttachments.length} non-image attachment(s) into prompt`,
            );
          }
        }

        await cs.session.prompt(promptText, promptOptions);

        const lastMessage = cs.session.state.messages.at(-1);
        const diagnostics = getAssistantDiagnostics(lastMessage);

        if (diagnostics?.errorMessage) {
          return {
            stopReason: diagnostics.stopReason,
            errorMessage: diagnostics.errorMessage,
          };
        }

        if (
          diagnostics &&
          !diagnostics.hasText &&
          diagnostics.toolCalls === 0 &&
          !turnHadVisibleOutput
        ) {
          const errorMessage =
            "Assistant returned no visible output. Check the server logs for details.";
          return {
            stopReason: diagnostics.stopReason,
            errorMessage,
          };
        }

        return { stopReason: diagnostics?.stopReason ?? "unknown" };
      } finally {
        await waitForQueuedAgentEvents();
        if (agentRunOpen) {
          agentRunOpen = false;
          log(`[PackAgent] Synthesizing terminal agent_end for ${channelId}`);
          onEvent({ type: "agent_end" });
        }
        cs.running = false;
        cs.fileOutputCallbackRef.current = null;
        cs.delegatedToolRunContextRef.current = null;
        restoreRequestHeaders();
        unsubscribe();
      }
    };

    const resultPromise = cs.pending.catch(() => undefined).then(run);
    cs.pending = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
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
        const cs = this.channels.get(channelId);
        if (cs) {
          cs.session.dispose();
          this.channels.delete(channelId);
        }
        const { rootDir } = this.options;
        const sessionDir = path.resolve(rootDir, "data", "sessions", channelId);
        if (fs.existsSync(sessionDir)) {
          fs.rmSync(sessionDir, { recursive: true, force: true });
          log(`[PackAgent] Cleared session dir: ${sessionDir}`);
        }

        await this.hostIpcClient.notifyChannelSessionCleared({ channelId });

        return {
          success: true,
          message:
            command === "new" ? "New session started." : "Session cleared.",
        };
      }

      case "restart":
        log("[PackAgent] Restart requested");
        return this.options.lifecycleHandler.requestRestart(
          getLifecycleTrigger(channelId),
        );

      case "shutdown":
        log("[PackAgent] Shutdown requested");
        return this.options.lifecycleHandler.requestShutdown(
          getLifecycleTrigger(channelId),
        );

      default:
        return { success: false, message: `Unknown command: ${command}` };
    }
  }

  abort(channelId: string): void {
    const cs = this.channels.get(channelId);
    if (cs?.running) {
      cs.session.abort?.();
      return;
    }

    if (cs || this.pendingSessionCreations.has(channelId)) {
      this.pendingAbortChannels.add(channelId);
    }
  }

  isRunning(channelId: string): boolean {
    return this.channels.get(channelId)?.running ?? false;
  }

  dispose(channelId: string): void {
    const cs = this.channels.get(channelId);
    if (cs) {
      cs.session.dispose();
      this.channels.delete(channelId);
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
