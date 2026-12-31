import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  AgentSession,
  AgentSessionEvent,
  NormalizedBuildSystemPromptOptions,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { createGatewayModel } from "../src/runtime/pi/pi-model-resolver.js";
import {
  buildTruncationGuidance,
  collapseTruncatedAssistantContent,
  formatTruncationErrorMessage,
  isContextExhausted,
  TruncationGuardState,
} from "../src/runtime/pi/pi-truncation-guard.js";
import { sanitizeSystemPromptOptions } from "../src/runtime/pi/pi-prompt-builder.js";
import { RunHandle, runPiTurn, sanitizeRequestHeaders } from "../src/runtime/pi/pi-turn-runner.js";

import {
  PackAgent,
  buildActiveToolNames,
  buildSystemPromptOverrides,
  isBuiltinSkillCreatorDisabled,
  readAdditionalSkillPaths,
  readFrevanaSystemPrompts,
} from "../src/runtime/agent.js";

test("request headers preserve business metadata and protect provider auth and affinity", () => {
  const sanitized = sanitizeRequestHeaders({
    "X-Frevana-Agent-Run-Id": "run-1",
    Authorization: "must-not-override-auth",
    "X-Session-Id": "must-not-override-affinity",
    "Bad Header": "ignored",
    "X-Injection": "one\r\ntwo",
  });
  assert.deepEqual(sanitized, { "X-Frevana-Agent-Run-Id": "run-1" });
});

test("one run encloses retries, discards the failed partial attempt and retains committed tool text", async () => {
  const forwarded: string[] = [];
  let listener: (event: AgentSessionEvent) => void;
  const run = new RunHandle(event => forwarded.push(
    event.type === "text_delta" ? event.delta : event.type,
  ));
  const emit = (event: unknown) => listener(event as AgentSessionEvent);
  const delta = (text: string) => emit({
    type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text },
  });
  const end = (text: string, stopReason: string) => emit({
    type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason },
  });
  const session = {
    subscribe(next: typeof listener) {
      listener = next;
      return () => {};
    },
    async prompt() {
      emit({ type: "agent_start" });
      emit({ type: "agent_end", willRetry: true });
      emit({ type: "auto_retry_start" });
      emit({ type: "agent_start" });
      delta("Checked. ");
      end("Checked. ", "toolUse");
      delta("STALE-");
      end("STALE-", "error");
      emit({ type: "agent_end", willRetry: true });
      emit({ type: "auto_retry_start" });
      emit({ type: "agent_start" });
      delta("VALID");
      end("VALID", "stop");
      emit({ type: "agent_end", willRetry: false });
      emit({ type: "agent_settled", aborted: false });
    },
  } as unknown as AgentSession;
  const result = await runPiTurn(session, run, "test", {});
  run.finish();
  assert.deepEqual(result, { stopReason: "stop", finalText: "Checked. VALID" });
  assert.deepEqual(forwarded, [
    "agent_start", "message_start", "Checked. ", "message_end",
    "message_start", "STALE-", "stream_reset",
    "message_start", "VALID", "message_end", "agent_end",
  ]);
});

test("an abort seals the run when the SDK cannot settle within the cancellation budget", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const types: string[] = [];
  const run = new RunHandle((event) => types.push(event.type));
  run.emit({ type: "agent_start" });
  const cancelling = run.abort();
  t.mock.timers.tick(1_500);
  assert.equal(await cancelling, true);
  run.emit({ type: "text_delta", delta: "late" });
  run.finish();
  assert.deepEqual(types, ["agent_start", "agent_end"]);
});

test("standalone run headers are opt-in, isolated and sanitized", async (t) => {
  const rootDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "skillpack-run-header-"),
  );
  const original = process.env.SKILLPACK_RUN_ID_HEADER;
  t.after(() => {
    if (original === undefined) delete process.env.SKILLPACK_RUN_ID_HEADER;
    else process.env.SKILLPACK_RUN_ID_HEADER = original;
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  const headers = async (name: string, runId: string) => {
    process.env.SKILLPACK_RUN_ID_HEADER = name;
    const agent = new PackAgent({
      apiKey: "",
      rootDir,
      provider: "openai",
      modelId: "gpt-5.4",
      runtimeMode: "standalone",
      lifecycleHandler: {} as never,
    });
    try {
      return await agent["resolveRequestHeaders"]({
        runId,
        channelId: "web",
        triggerType: "web",
      });
    } finally {
      await agent.shutdown();
    }
  };
  assert.deepEqual(await headers("", "one"), {});
  assert.deepEqual(await headers("X-Run-Id", "one"), { "X-Run-Id": "one" });
  assert.deepEqual(await headers("X-Run-Id", "two"), { "X-Run-Id": "two" });
  assert.deepEqual(await headers("Authorization", "one"), {});
  assert.deepEqual(await headers("X-Run-Id", "bad\r\nvalue"), {});
});

test("PackAgent reuses its host IPC client for request headers", async () => {
  const rootDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "skillpack-agent-host-headers-"),
  );
  const agent = new PackAgent({
    apiKey: "",
    rootDir,
    provider: "openai",
    modelId: "gpt-5.4",
    hostRequestHeadersEnabled: true,
    lifecycleHandler: {
      requestRestart: async () => ({ success: true }),
      requestShutdown: async () => ({ success: true }),
    },
  });
  const context = {
    runId: "run-1",
    channelId: "web",
    triggerType: "web" as const,
  };
  let receivedContext: typeof context | undefined;
  const hostIpcClient = (agent as any).hostIpcClient;
  hostIpcClient.getRequestHeaders = async (input: typeof context) => {
    receivedContext = input;
    return { "X-Host-Run-Id": input.runId };
  };

  try {
    const headers = await (agent as any).resolveRequestHeaders(context);
    assert.deepEqual(receivedContext, context);
    assert.deepEqual(headers, { "X-Host-Run-Id": "run-1" });
  } finally {
    await agent.shutdown();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("only a Web host advertising send_file replaces the local channel tool", async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillpack-delivery-"));
  const agent = new PackAgent({
    apiKey: "",
    rootDir,
    provider: "openai",
    modelId: "gpt-5.4",
    lifecycleHandler: {
      requestRestart: async () => ({ success: true }),
      requestShutdown: async () => ({ success: true }),
    },
  });
  const runtime = agent as any;
  const host = runtime.delegatedCustomToolClient;
  const definition = {
    name: "send_file",
    label: "Cloud",
    description: "Cloud delivery",
    parameters: { type: "object" },
  };
  try {
    const model = await runtime.runtime.prepareRequest();
    for (const [adapter, advertised] of [
      ["web", true],
      ["telegram", true],
      ["slack", true],
      ["feishu", true],
      ["scheduler", true],
      ["web", false],
    ] as const) {
      const delegated = adapter === "web" && advertised;
      host.listDefinitions = async () => (advertised ? [definition] : []);
      const run = new RunHandle(() => {});
      const context = {
        runId: run.runId,
        channelId: adapter,
        triggerType: adapter,
      };
      const { session, delegatedToolRunContextRef, fileOutputCallbackRef } =
        await runtime.createSession(context, model, run);
      try {
        assert.equal(
          session._customTools.filter((tool: any) => tool.name === "send_file")
            .length,
          1,
        );
        const tool = session.getToolDefinition("send_file");
        assert.equal(tool.label, delegated ? "Cloud" : "Send File");
        if (delegated) {
          delegatedToolRunContextRef.current = {
            runId: run.runId,
            channelId: "web",
            adapter,
          };
          host.executeTool = async () => {
            throw new Error("Confirmation rejected");
          };
          await assert.rejects(
            tool.execute("call", { filePath: "/x" }),
            /Confirmation rejected/,
          );
        } else {
          const events: unknown[] = [];
          const local = path.join(rootDir, "sample.txt");
          fs.writeFileSync(local, "sample");
          fileOutputCallbackRef.current = (event: unknown) =>
            events.push(event);
          const result = await tool.execute("call", { filePath: local });
          assert.equal(events.length, 1);
          assert.match(
            result.content[0].text,
            adapter === "web" ? /unconfirmed/i : /has been sent/,
          );
        }
      } finally {
        session.dispose();
      }
    }
  } finally {
    await agent.shutdown();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("gateway enables explicit reasoning and budgets unlisted models", () => {
  const model = createGatewayModel({
    provider: "openai",
    modelId: "unlisted-reasoning-model",
    apiProtocol: "openai-completions",
    reasoning: true,
  });
  assert.equal(model.api, "openai-completions");
  assert.equal(model.reasoning, true);
  assert.deepEqual(model.input, ["text", "image"]);
  assert.equal(model.maxTokens, 16_384);
});

test("gateway bounds catalog output and keeps protocol-specific mappings isolated", () => {
  const catalog = {
    id: "deepseek-v4.1-flash-1214",
    name: "DeepSeek",
    api: "openai-completions",
    reasoning: true,
    thinkingLevelMap: { medium: "enabled" },
    input: ["text"],
    contextWindow: 1_000_000,
    maxTokens: 943_718,
    compat: { maxTokensField: "max_tokens" },
    headers: { Authorization: "catalog-token" },
  } as Model<Api>;
  const model = createGatewayModel({
    provider: "openai",
    modelId: catalog.id,
    apiProtocol: "openai-responses",
    reasoning: false,
  }, catalog);
  assert.equal(model.reasoning, false);
  assert.equal(model.maxTokens, 16_384);
  assert.equal(model.contextWindow, catalog.contextWindow);
  assert.equal(model.thinkingLevelMap, undefined);
  assert.deepEqual(model.compat, {
    supportsStrictMode: false,
    supportsAdditionalTools: false,
    supportsToolSearch: false,
    supportsMaxOutputTokens: false,
  });
  assert.equal("headers" in model, false);
});

test("truncation guard collapses oversized tool arguments while preserving metadata", () => {
  const hugeContent = "<div>hello</div>".repeat(300);
  const { changed, content } = collapseTruncatedAssistantContent([
    {
      type: "toolCall",
      id: "call_1",
      name: "write",
      arguments: { path: "../../../app.html", content: hugeContent },
    },
  ]);
  assert.equal(changed, true);
  assert.equal(content.length, 1);
  assert.equal(content[0].type, "toolCall");
  if (content[0].type === "toolCall") {
    assert.equal(content[0].id, "call_1");
    assert.equal(content[0].name, "write");
    assert.equal(content[0].arguments.path, "../../../app.html");
    assert.equal(content[0].arguments._truncated, true);
    assert.equal("content" in content[0].arguments, false);
  }
});

test("truncation guard tailors downgrade guidance by truncated tool name", () => {
  const writeGuidance = buildTruncationGuidance([
    { type: "toolCall", id: "c1", name: "write", arguments: {} },
  ]);
  assert.match(writeGuidance, /skeleton/i);
  assert.match(writeGuidance, /edit/i);

  const bashGuidance = buildTruncationGuidance([
    { type: "toolCall", id: "c2", name: "bash", arguments: {} },
  ]);
  assert.doesNotMatch(bashGuidance, /save_app_html/);
  assert.match(bashGuidance, /bash/);
  assert.match(bashGuidance, /smaller/i);
});

test("truncation guard detects context exhaustion including cached input tokens", () => {
  const message = {
    role: "assistant",
    content: [],
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5.6-sol",
    usage: {
      input: 10_000,
      output: 2_000,
      cacheRead: 240_000,
      cacheWrite: 0,
      totalTokens: 252_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "length",
    timestamp: Date.now(),
  } as any;
  assert.equal(isContextExhausted(message, 272_000), true);
  assert.equal(isContextExhausted(message, 1_000_000), false);

  const guard = new TruncationGuardState();
  assert.match(formatTruncationErrorMessage(guard), /output token limit/i);
  guard.consecutiveTruncations = 2;
  guard.tripped = true;
  guard.tripReason = "consecutive_limit";
  assert.match(formatTruncationErrorMessage(guard), /2 times/i);
  guard.tripReason = "context_exhausted";
  assert.match(formatTruncationErrorMessage(guard), /context window/i);
});

test("system prompt overrides preserve existing behavior without Frevana prompts", () => {
  assert.deepEqual(buildSystemPromptOverrides("pack prompt", {}), [
    "pack prompt",
  ]);
  assert.deepEqual(buildSystemPromptOverrides(undefined, {}), []);
});

test("system prompt overrides ignore blank Frevana prompts", () => {
  const env = { FREVANA_SYSTEM_PROMPTS: " \n\t " };

  assert.equal(readFrevanaSystemPrompts(env), undefined);
  assert.deepEqual(buildSystemPromptOverrides("pack prompt", env), [
    "pack prompt",
  ]);
});

test("system prompt overrides prepend Frevana prompts before pack prompts", () => {
  const env = { FREVANA_SYSTEM_PROMPTS: "host prompt" };

  assert.deepEqual(buildSystemPromptOverrides("pack prompt", env), [
    "host prompt",
    "pack prompt",
  ]);
});

test("system prompt overrides can inject only Frevana prompts", () => {
  const env = { FREVANA_SYSTEM_PROMPTS: "host prompt" };

  assert.deepEqual(buildSystemPromptOverrides(undefined, env), ["host prompt"]);
});

test("Frevana system prompts trim outer whitespace and preserve internal newlines", () => {
  const env = {
    FREVANA_SYSTEM_PROMPTS: "\n# Host Policy\n\nLine one\nLine two\n",
  };

  assert.equal(
    readFrevanaSystemPrompts(env),
    "# Host Policy\n\nLine one\nLine two",
  );
});

test("additional skill paths are empty when env is unset", () => {
  assert.deepEqual(readAdditionalSkillPaths({}), []);
});

test("additional skill paths parse valid directories and ignore invalid entries", () => {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "skillpack-extra-skills-"),
  );
  const validDir = path.join(tempDir, "valid");
  const duplicateDir = path.join(tempDir, "valid");
  const filePath = path.join(tempDir, "file.txt");
  const missingDir = path.join(tempDir, "missing");

  fs.mkdirSync(validDir);
  fs.writeFileSync(filePath, "not a directory", "utf-8");

  try {
    assert.deepEqual(
      readAdditionalSkillPaths({
        SKILLPACK_ADDITIONAL_SKILL_PATHS: [
          validDir,
          filePath,
          missingDir,
          duplicateDir,
          "",
        ].join(path.delimiter),
      }),
      [validDir],
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("active tool allowlist includes SDK custom tools", () => {
  assert.deepEqual(
    buildActiveToolNames([
      { name: "send_file" },
      { name: "save_artifacts" },
      { name: "send_file" },
      { name: "" },
      { name: undefined },
    ]),
    ["read", "bash", "edit", "write", "send_file", "save_artifacts"],
  );
});

test("sanitizeSystemPromptOptions puts stable tools/rules before cwd and appends runtime_facts at the tail for Prompt Cache reuse", async () => {
  const { buildSystemPrompt } = await import(
    "../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js"
  );
  const makeOptions = (cwd: string): NormalizedBuildSystemPromptOptions => ({
    customPrompt: undefined,
    forceSystemPrompt: undefined,
    selectedTools: ["read", "bash", "write", "save_app_html"],
    hiddenTools: [],
    toolSnippets: {
      read: "Read files",
      bash: "Run commands",
      write: "Write files",
      save_app_html: "Save app.html",
    },
    toolGuidelines: {
      save_app_html: ["Call save_app_html once.", "Call save_app_html once."],
    },
    promptGuidelines: [],
    appendSystemPrompt: "# Host Contract\nBuild cleanly.",
    sections: {},
    model: undefined,
    cwd,
    contextFiles: [],
    skills: [],
  });

  const optA = makeOptions("/tmp/vibe-aaa/data/workspaces/web");
  const optB = makeOptions("/tmp/vibe-bbb/data/workspaces/web");
  sanitizeSystemPromptOptions(optA, { SKILLPACK_RUNTIME_FACTS: "# Project Runtime Facts\n- exists: false" });
  sanitizeSystemPromptOptions(optB, { SKILLPACK_RUNTIME_FACTS: "# Project Runtime Facts\n- exists: true" });

  assert.equal(optA.forceSystemPrompt, undefined);
  assert.equal(optA.sections.docs, undefined);
  assert.equal(optA.sections.tools, undefined);
  assert.equal(optA.sections.rules, undefined);
  assert.ok(optA.customPrompt?.includes("SkillPack"));
  assert.ok(optA.customPrompt?.includes("- save_app_html: Save app.html"));
  assert.ok(optA.customPrompt?.includes("- Call save_app_html once."));
  assert.equal(
    optA.customPrompt?.split("Call save_app_html once.").length,
    2,
    "duplicate tool guidelines should be deduplicated",
  );

  const renderedA = buildSystemPrompt(optA);
  const renderedB = buildSystemPrompt(optB);
  const cwdIdxA = renderedA.indexOf("<cwd>");
  const cwdIdxB = renderedB.indexOf("<cwd>");
  assert.ok(cwdIdxA > 0 && cwdIdxA === cwdIdxB);
  // Every byte before <cwd> (preamble + tools + rules + addendum + skills + model) must match across sessions.
  assert.equal(renderedA.slice(0, cwdIdxA), renderedB.slice(0, cwdIdxB));
  // <tools> and <rules> must appear before <cwd>; <runtime_facts> must appear after <cwd>.
  assert.ok(renderedA.indexOf("<tools>") < cwdIdxA);
  assert.ok(renderedA.indexOf("<rules>") < cwdIdxA);
  assert.ok(renderedA.indexOf("<runtime_facts>") > cwdIdxA);
  assert.equal(renderedA.includes("<docs>"), false);
});

test("isBuiltinSkillCreatorDisabled reads SKILLPACK_DISABLE_BUILTIN_SKILL_CREATOR", () => {
  assert.equal(isBuiltinSkillCreatorDisabled({}), false);
  assert.equal(
    isBuiltinSkillCreatorDisabled({ SKILLPACK_DISABLE_BUILTIN_SKILL_CREATOR: "0" }),
    false,
  );
  assert.equal(
    isBuiltinSkillCreatorDisabled({ SKILLPACK_DISABLE_BUILTIN_SKILL_CREATOR: "1" }),
    true,
  );
});
