import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import type { AuthInteraction } from "@earendil-works/pi-ai";

import { WebAdapter } from "../src/runtime/adapters/web.js";
import { configManager } from "../src/runtime/config.js";
import type { IPackAgent } from "../src/runtime/adapters/types.js";

test("web adapter can proactively send a scheduled result to active web clients", async () => {
  const adapter = new WebAdapter();
  const sent: string[] = [];
  const fakeSocket = {
    OPEN: 1,
    readyState: 1,
    send(payload: string) {
      sent.push(payload);
    },
  };

  (adapter as any).socketsByChannel.set("web", new Set([fakeSocket]));

  await adapter.sendMessage("web", "Scheduled report ready");

  assert.deepEqual(
    sent.map((payload) => JSON.parse(payload)),
    [
      { type: "message_start", role: "assistant" },
      { type: "text_delta", delta: "Scheduled report ready" },
      { type: "message_end", role: "assistant" },
      { done: true },
    ],
  );
});

test("web OAuth selects browser login, exposes manual fallback and reports cancellation", async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillpack-web-oauth-"));
  fs.writeFileSync(path.join(rootDir, "skillpack.json"), JSON.stringify({ name: "Fixture" }));
  configManager.load(rootDir);
  await configManager.save(rootDir, { provider: "openai-codex" });
  const app = express();
  app.use(express.json());
  const server = createServer(app);
  const adapter = new WebAdapter();
  let connected = false;
  const agent = {
    hasAuth: async () => connected,
    async login(_provider: string, interaction: AuthInteraction) {
      assert.equal(await interaction.prompt({
        type: "select", message: "Select login method",
        options: [{ id: "device", label: "Device" }, { id: "browser", label: "Browser" }],
      }), "browser");
      interaction.notify({ type: "auth_url", url: "https://example.invalid/authorize" });
      const code = await interaction.prompt({ type: "manual_code", message: "Paste redirect" });
      assert.equal(code, "test-redirect");
      connected = true;
    },
    async logout() { connected = false; },
  } as unknown as IPackAgent;
  await adapter.start({
    app, server, rootDir, agent,
    lifecycle: {} as never,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}/api`;
  const provider = "openai-codex";
  const call = async (route: string, body?: object) => {
    const response = await fetch(base + route, body ? {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    } : undefined);
    assert.ok(response.ok);
    return response.json() as Promise<Record<string, unknown>>;
  };
  t.after(async () => {
    await adapter.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const pending = await call("/oauth/login", { provider });
  assert.equal(pending.authUrl, "https://example.invalid/authorize");
  assert.equal(pending.canSubmitCode, true);
  await call("/oauth/cancel", { provider });
  assert.equal((await call("/oauth/status")).error, "OAuth login cancelled.");

  await call("/oauth/login", { provider });
  await call("/oauth/code", { provider, code: "test-redirect" });
  assert.equal((await call("/oauth/status")).connected, true);
  assert.equal((await call("/config")).oauthConnected, true);
  await call("/oauth/logout", { provider });
  assert.equal((await call("/oauth/status")).connected, false);
});
