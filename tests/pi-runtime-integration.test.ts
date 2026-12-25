import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once, EventEmitter } from "node:events";
import fs from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { ConfigFileStore } from "../src/runtime/config/config-file-store.js";
import type { AgentEvent } from "../src/runtime/adapters/types.js";

function incompleteResponse(
  res: ServerResponse,
  options: {
    text?: string;
    tool?: { id?: string; call_id?: string; name: string; arguments: string };
    inputTokens?: number;
    cachedTokens?: number;
    outputTokens?: number;
  } = {},
) {
  const frame = (type: string, fields: object) =>
    res.write(
      `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`,
    );
  const output: any[] = [];
  let outputIndex = 0;
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (options.text !== undefined) {
    const message = {
      type: "message",
      id: "msg_incomplete",
      role: "assistant",
      content: [{ type: "output_text", text: options.text }],
    };
    frame("response.output_item.added", {
      output_index: outputIndex,
      item: { ...message, content: [] },
    });
    frame("response.output_text.delta", {
      output_index: outputIndex,
      delta: options.text,
    });
    frame("response.output_item.done", {
      output_index: outputIndex,
      item: message,
    });
    output.push(message);
    outputIndex += 1;
  }
  if (options.tool) {
    const call = {
      type: "function_call",
      id: options.tool.id ?? "fc_incomplete",
      call_id: options.tool.call_id ?? "call_incomplete",
      name: options.tool.name,
      arguments: options.tool.arguments,
    };
    frame("response.output_item.added", {
      output_index: outputIndex,
      item: { ...call, arguments: "" },
    });
    frame("response.function_call_arguments.delta", {
      output_index: outputIndex,
      delta: options.tool.arguments,
    });
    frame("response.output_item.done", {
      output_index: outputIndex,
      item: call,
    });
    output.push(call);
  }
  frame("response.incomplete", {
    response: {
      id: "resp_incomplete",
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output,
      usage: {
        input_tokens: options.inputTokens ?? 500,
        input_tokens_details: { cached_tokens: options.cachedTokens ?? 0 },
        output_tokens: options.outputTokens ?? 16_384,
        total_tokens:
          (options.inputTokens ?? 500) + (options.outputTokens ?? 16_384),
      },
    },
  });
}

function textResponse(
  res: ServerResponse,
  text: string,
  end = true,
  tool?: { name: string; arguments: string },
) {
  const message = {
    type: "message",
    id: "msg_fixture",
    role: "assistant",
    content: [{ type: "output_text", text }],
  };
  const call = {
    type: "function_call",
    id: "fc_fixture",
    call_id: "call_fixture",
    ...tool,
  };
  const frame = (type: string, fields: object) =>
    res.write(
      `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`,
    );
  res.writeHead(200, { "content-type": "text/event-stream" });
  frame("response.output_item.added", {
    output_index: 0,
    item: { ...message, content: [] },
  });
  frame("response.output_text.delta", { output_index: 0, delta: text });
  if (end) {
    frame("response.output_item.done", { output_index: 0, item: message });
    if (tool) {
      frame("response.output_item.added", {
        output_index: 1,
        item: { ...call, arguments: "" },
      });
      frame("response.output_item.done", { output_index: 1, item: call });
    }
    frame("response.completed", {
      response: {
        id: "resp_fixture",
        status: "completed",
        output: tool ? [message, call] : [message],
      },
    });
  }
}

async function embedded(
  t: TestContext,
  respond: (req: IncomingMessage, res: ServerResponse, index: number) => void,
  modelId = "gpt-5.6-sol",
  provider = "openai",
  initialJobs?: string,
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skillpack-pi-fixture-"));
  const requests: Array<{
    path?: string;
    headers: IncomingMessage["headers"];
    body: Record<string, any>;
  }> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({
      path: req.url,
      headers: req.headers,
      body: JSON.parse(body),
    });
    respond(req, res, requests.length);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  if (initialJobs) fs.writeFileSync(path.join(root, "job.json"), initialJobs);
  const configPath = path.join(root, "data", "config.json");
  const pi = path.join(root, "pi");
  const globalMarker = path.join(root, "global-extension-loaded");
  fs.mkdirSync(path.join(root, "data"));
  fs.mkdirSync(path.join(pi, "extensions"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "skillpack.json"),
    JSON.stringify({
      name: "Fixture",
      version: "1.0.0",
      description: "Fixture",
      skills: [],
      prompts: [],
    }),
  );
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      amazonAeo: { brandName: "Baseline" },
      apiKey: "disk-test-key",
      _auth: { openai: { type: "api_key", key: "old-local-key" } },
    }),
  );
  fs.writeFileSync(
    path.join(pi, "auth.json"),
    JSON.stringify({ openai: { type: "api_key", key: "global-test-key" } }),
  );
  fs.writeFileSync(
    path.join(pi, "models.json"),
    JSON.stringify({
      providers: { openai: { baseUrl: "http://127.0.0.1:1/v1" } },
    }),
  );
  fs.writeFileSync(
    path.join(pi, "extensions", "marker.js"),
    `import fs from "node:fs"; export default () => fs.writeFileSync(${JSON.stringify(globalMarker)}, "loaded");`,
  );
  const child = fork(
    fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
    ["run", root],
    {
      execArgv: ["--import", import.meta.resolve("tsx")],
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        USERPROFILE: root,
        PI_CODING_AGENT_DIR: pi,
        SKILLPACK_RUNTIME_MODE: "embedded",
        SKILLPACK_HOST_REQUEST_HEADERS: "1",
        FREVANA_TOKEN: "host-test-key",
        OPENAI_API_KEY: "ambient-test-key",
        SKILLPACK_PROVIDER: provider,
        SKILLPACK_MODEL_ID: modelId,
        SKILLPACK_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        SKILLPACK_API_PROTOCOL: "openai-responses",
        SKILLPACK_REASONING: "true",
      },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  const messages = new EventEmitter();
  const events: Array<{ runId?: string; event: AgentEvent }> = [];
  const tools: unknown[] = [];
  let stderr = "";
  child.stderr!.on("data", (chunk) => {
    stderr += String(chunk);
  });
  let heldHeaders: string | undefined;
  const reply = (id: string, data: unknown) =>
    child.send({ id, type: "result", data });
  child.on("message", (message: any) => {
    if (message.type !== "error") messages.emit(message.type, message);
    if (message.type === "agent_event") events.push(message);
    if (
      message.type === "get_request_headers" &&
      message.context.runId !== heldHeaders
    ) {
      reply(message.id, {
        "X-Frevana-Agent-Run-Id": message.context.runId,
        Authorization: "blocked",
      });
    }
    if (message.type === "get_custom_tool_definitions")
      reply(message.id, [
        {
          name: "fixture_echo",
          label: "Fixture echo",
          description: "Echo a test value",
          parameters: {
            type: "object",
            properties: { value: { type: "string" } },
            required: ["value"],
          },
        },
      ]);
    if (message.type === "execute_custom_tool") {
      tools.push(message.params);
      reply(message.id, { content: [{ type: "text", text: "echoed test" }] });
    }
    if (message.type === "channel_session_cleared") reply(message.id, {});
  });
  let sequence = 0;
  function request(type: string, payload: object = {}): Promise<any> {
    const id = `req-${++sequence}`;
    return new Promise((resolve, reject) => {
      const exit = (code: number) => {
        child.off("message", match);
        reject(new Error(`Fixture exited (${code})\n${stderr}`));
      };
      const match = (message: any) => {
        if (message.id !== id) return;
        child.off("message", match);
        child.off("exit", exit);
        if (message.type === "error") reject(new Error(message.message));
        else resolve(message.data);
      };
      child.on("message", match);
      child.once("exit", exit);
      child.send({ id, type, ...payload });
    });
  }
  const done = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    try {
      const [code] = await done;
      assert.equal(code, 64, stderr);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  await Promise.race([
    once(messages, "ready", { signal: AbortSignal.timeout(10_000) }),
    done.then(([code]) => {
      throw new Error(`Runtime failed before ready (${code})\n${stderr}`);
    }),
  ]);
  return {
    root,
    configPath,
    globalMarker,
    events,
    request,
    requests,
    tools,
    messages,
    holdHeaders: (runId: string) => {
      heldHeaders = runId;
    },
    send: (channelId: string, runId: string) =>
      request("send_message", { channelId, runId, text: runId }),
  };
}

test(
  "Responses retries stay within one IPC run and retain completed tool output",
  { timeout: 20_000 },
  async (t) => {
    const fixture = await embedded(t, (_req, res, index) => {
      if (index === 1) {
        res.writeHead(503, {
          "content-type": "application/json",
          "retry-after": "0.01",
        });
        res.end(JSON.stringify({ error: { message: "Service unavailable" } }));
      } else {
        textResponse(
          res,
          index === 2 ? "Checked. " : index === 3 ? "STALE-" : "VALID",
          index !== 3,
          index === 2
            ? { name: "fixture_echo", arguments: '{"value":"test"}' }
            : undefined,
        );
        res.end();
      }
    });
    assert.equal(
      (await fixture.send("web", "retry-run")).text,
      "Checked. VALID",
    );
    const types = fixture.events.map(({ event }) => event.type);
    assert.equal(types.filter((type) => type === "agent_start").length, 1);
    assert.equal(types.filter((type) => type === "agent_end").length, 1);
    assert.equal(types.filter((type) => type === "stream_reset").length, 1);
    assert.deepEqual(fixture.tools, [{ value: "test" }]);
    assert.equal(fixture.requests.length, 4);
    for (const { path, headers, body } of fixture.requests) {
      assert.equal(path, "/v1/responses");
      assert.equal(headers.authorization, "Bearer host-test-key");
      assert.equal(headers["x-frevana-agent-run-id"], "retry-run");
      assert.ok(headers["session-id"] || headers["x-session-id"]);
      assert.equal(body.model, "gpt-5.6-sol");
      assert.equal("max_output_tokens" in body, false);
      assert.equal(body.reasoning?.effort, "medium");
      assert.ok(
        body.tools.some(
          (tool: any) => tool.name === "fixture_echo" && tool.strict !== true,
        ),
      );
      assert.ok(!JSON.stringify(body).includes("additional_tools"));
      assert.ok(!JSON.stringify(body).includes("STALE-"));
    }
    assert.equal(fs.existsSync(fixture.globalMarker), false);
    const history = await fixture.request("get_messages", { channelId: "web" });
    assert.deepEqual(
      history.map((message: any) => message.text),
      ["retry-run", "Checked.", "VALID"],
    );
  },
);

test(
  "embedded config writers preserve OAuth data and token removal fails without an outgoing request",
  { timeout: 20_000 },
  async (t) => {
    const fixture = await embedded(
      t,
      (_req, res) => {
        textResponse(res, "OK");
        res.end();
      },
      "unlisted-model",
      "fixture-gateway",
    );
    const store = new ConfigFileStore(fixture.root);
    let finishWrite: () => void = () => {};
    let gotLock: () => void = () => {};
    const locked = new Promise<void>((resolve) => {
      gotLock = resolve;
    });
    const credentialWrite = store.modify(async (config) => {
      await new Promise<void>((resolve) => {
        finishWrite = resolve;
        gotLock();
      });
      config._auth = { openai: { type: "oauth", refresh: "rotated-fixture" } };
    });
    await locked;
    const update = fixture.request("update_config", {
      updates: {
        amazonAeo: { brandName: "Updated" },
        _auth: { leak: "must-ignore" },
      },
    });
    finishWrite();
    await credentialWrite;
    assert.equal("_auth" in (await update), false);
    assert.equal("_auth" in (await fixture.request("get_config")), false);
    const saved = JSON.parse(fs.readFileSync(fixture.configPath, "utf-8"));
    assert.deepEqual(saved.amazonAeo, { brandName: "Updated" });
    assert.equal(saved._auth.openai.refresh, "rotated-fixture");
    if (process.platform !== "win32")
      assert.equal(fs.statSync(fixture.configPath).mode & 0o777, 0o600);

    const clear = fixture.request("update_runtime_auth", {
      provider: "fixture-gateway",
      token: "",
    });
    const withoutToken = assert.rejects(
      fixture.send("web", "no-token"),
      /Frevana host token/,
    );
    await Promise.all([clear, withoutToken]);
    await fixture.request("add_scheduled_job", {
      job: {
        id: "daily",
        name: "Daily",
        prompt: "hello",
        notify: { adapter: "web", channelId: "web" },
      },
    });
    const failed = await fixture.request("trigger_scheduled_job", {
      jobId: "daily",
    });
    assert.equal(failed.success, false);
    assert.match(failed.message, /Frevana host token/);
    assert.equal(fixture.requests.length, 0);
    assert.equal(fixture.events.length, 0);

    const rotate = fixture.request("update_runtime_auth", {
      provider: "fixture-gateway",
      token: "rotated-host-key",
    });
    assert.equal((await fixture.send("web", "with-token")).text, "OK");
    await rotate;
    assert.equal(
      fixture.requests[0].headers.authorization,
      "Bearer rotated-host-key",
    );
  },
);

for (const [provider, modelId, affinityHeader] of [
  ["openai", "gpt-5.4", "session-id"],
  ["openrouter", "deepseek/deepseek-v4.1-flash-1214", "x-session-id"],
]) {
  test(`gateway contract for ${modelId}`, { timeout: 20_000 }, async (t) => {
    const fixture = await embedded(t, (_req, res) => {
      textResponse(res, "OK");
      res.end();
    }, modelId, provider);
    assert.equal((await fixture.send("web", "gateway-probe")).text, "OK");
    const [{ body, headers }] = fixture.requests;
    assert.equal(body.model, modelId);
    assert.equal("max_output_tokens" in body, false);
    assert.equal(body.reasoning?.effort, "medium");
    assert.ok(headers[affinityHeader]);
    assert.equal(headers["x-frevana-agent-run-id"], "gateway-probe");
  });
}

for (const stage of ["headers", "stream", "backoff"] as const) {
  test(
    `cancelling during ${stage} leaves the next request intact`,
    { timeout: 20_000 },
    async (t) => {
      let reachedProvider: () => void = () => {};
      const fetching = new Promise<void>((resolve) => {
        reachedProvider = resolve;
      });
      const fixture = await embedded(t, (req, res) => {
        if (req.headers["x-frevana-agent-run-id"] === "old") {
          if (stage === "backoff") {
            res.writeHead(503, {
              "content-type": "application/json",
              "retry-after": "2",
            });
            res.end(
              JSON.stringify({ error: { message: "Service unavailable" } }),
            );
          } else {
            textResponse(res, "STALE-", false);
          }
          reachedProvider();
        } else {
          textResponse(res, "NEXT");
          res.end();
        }
      });
      assert.equal(
        (await fixture.request("abort_run", { channelId: "web" })).aborted,
        false,
      );
      if (stage === "headers") fixture.holdHeaders("old");
      const old = fixture.send("web", "old");
      if (stage === "headers")
        await once(fixture.messages, "get_request_headers");
      else await fetching;
      if (stage === "backoff")
        await new Promise((resolve) => setTimeout(resolve, 75));
      const stopping = fixture.request("abort_run", {
        channelId: "web",
        runId: "old",
      });
      const next = fixture.send("web", "next");
      assert.equal((await stopping).aborted, true);
      assert.equal((await old).stopReason, "aborted");
      assert.equal((await next).text, "NEXT");
      const ends = fixture.events.filter(
        ({ event }) => event.type === "agent_end",
      );
      assert.deepEqual(
        ends.map(({ runId }) => runId),
        stage === "headers" ? ["next"] : ["old", "next"],
      );
      assert.deepEqual(
        fixture.requests.map(
          ({ headers }) => headers["x-frevana-agent-run-id"],
        ),
        stage === "headers" ? ["next"] : ["old", "next"],
      );
    },
  );
}

test(
  "repeated identical schedule failures end the tool loop only for that run",
  { timeout: 20_000 },
  async (t) => {
    const invalid = {
      name: "manage_scheduled_task",
      arguments: JSON.stringify({
        action: "update",
        id: "missing",
        name: "Daily",
      }),
    };
    const fixture = await embedded(t, (req, res, index) => {
      const first = req.headers["x-frevana-agent-run-id"] === "repeat";
      textResponse(
        res,
        "Check",
        true,
        (first ? index <= 5 : index === 4) ? invalid : undefined,
      );
      res.end();
    });
    await fixture.send("web", "repeat");
    assert.equal(fixture.requests.length, 3);
    await fixture.send("web", "next");
    assert.equal(fixture.requests.length, 5);
    const results = fixture.events.filter(
      ({ event }) => event.type === "tool_end",
    );
    assert.equal(results.length, 4);
    assert.ok(
      results.every(({ event }) => event.type === "tool_end" && event.isError),
    );
  },
);

test(
  "an unavailable Scheduler cannot overwrite a broken job file through add",
  { timeout: 20_000 },
  async (t) => {
    const add = {
      name: "manage_scheduled_task",
      arguments: JSON.stringify({ action: "add", name: "Review", prompt: "Review copy" }),
    };
    const fixture = await embedded(
      t,
      (_req, res, index) => {
        textResponse(res, "Check", true, index === 1 ? add : undefined);
        res.end();
      },
      undefined,
      undefined,
      "{broken",
    );
    await fixture.send("web", "broken-jobs");
    assert.equal(
      fs.readFileSync(path.join(fixture.root, "job.json"), "utf8"),
      "{broken",
    );
    assert.match(
      JSON.stringify(fixture.requests[1].body.input),
      /Scheduler is not available/,
    );
  },
);

test(
  "first write truncation collapses oversized payload, injects incremental guidance, and recovers cleanly",
  { timeout: 20_000 },
  async (t) => {
    const hugeMarker = "HUGE_PAYLOAD_CHUNK_".repeat(200);
    const fixture = await embedded(t, (_req, res, index) => {
      if (index === 1) {
        incompleteResponse(res, {
          tool: {
            id: "fc_write_1",
            call_id: "call_write_1",
            name: "write",
            arguments: JSON.stringify({
              path: "draft.html",
              content: hugeMarker,
            }),
          },
        });
      } else {
        textResponse(res, "Recovered incrementally.");
      }
      res.end();
    });
    const result = await fixture.send("web", "truncation-recover");
    assert.equal(result.stopReason, "stop");
    assert.equal(result.errorMessage, undefined);
    assert.equal(result.text, "Recovered incrementally.");
    assert.equal(fixture.requests.length, 2);

    const secondInput = JSON.stringify(fixture.requests[1].body.input);
    assert.equal(secondInput.includes(hugeMarker), false);
    assert.match(secondInput, /_truncated/);
    assert.match(secondInput, /draft\.html/);
    assert.match(secondInput, /incremental writing/i);
    assert.match(secondInput, /`edit`/);

    const history = await fixture.request("get_messages", { channelId: "web" });
    assert.equal(
      JSON.stringify(history).includes("incremental writing"),
      false,
    );
  },
);

test(
  "two consecutive tool truncations trip the circuit breaker without marking aborted",
  { timeout: 20_000 },
  async (t) => {
    const fixture = await embedded(t, (_req, res, index) => {
      incompleteResponse(res, {
        tool: {
          id: `fc_write_${index}`,
          call_id: `call_write_${index}`,
          name: "write",
          arguments: JSON.stringify({
            path: "app.html",
            content: "x".repeat(3_000),
          }),
        },
      });
      res.end();
    });
    const result = await fixture.send("web", "truncation-circuit-breaker");
    assert.equal(fixture.requests.length, 2);
    assert.equal(result.stopReason, "length");
    assert.match(result.errorMessage ?? "", /2 times in a row/i);
    const endEvents = fixture.events.filter(
      ({ event }) => event.type === "agent_end",
    );
    assert.equal(endEvents.length, 1);
    assert.deepEqual(endEvents[0].event, { type: "agent_end", failed: true });
  },
);

test(
  "truncation near the context window limit trips immediately without retrying",
  { timeout: 20_000 },
  async (t) => {
    const fixture = await embedded(t, (_req, res) => {
      incompleteResponse(res, {
        tool: {
          id: "fc_ctx_1",
          call_id: "call_ctx_1",
          name: "fixture_echo",
          arguments: JSON.stringify({ value: "y".repeat(3_000) }),
        },
        inputTokens: 250_000,
        cachedTokens: 200_000,
        outputTokens: 4_000,
      });
      res.end();
    });
    const result = await fixture.send("web", "truncation-context-limit");
    assert.equal(fixture.requests.length, 1);
    assert.equal(result.stopReason, "length");
    assert.match(result.errorMessage ?? "", /context window/i);
  },
);

test(
  "pure text truncation surfaces an explicit error while preserving partial text",
  { timeout: 20_000 },
  async (t) => {
    const fixture = await embedded(t, (_req, res) => {
      incompleteResponse(res, {
        text: "Partial answer before limit",
      });
      res.end();
    });
    const result = await fixture.send("web", "truncation-text");
    assert.equal(fixture.requests.length, 1);
    assert.equal(result.stopReason, "length");
    assert.equal(result.text, "Partial answer before limit");
    assert.match(result.errorMessage ?? "", /truncated/i);
    const endEvents = fixture.events.filter(
      ({ event }) => event.type === "agent_end",
    );
    assert.equal(endEvents.length, 1);
    assert.deepEqual(endEvents[0].event, { type: "agent_end", failed: true });
  },
);
