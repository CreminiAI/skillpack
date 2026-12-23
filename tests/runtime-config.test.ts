import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  configManager,
  resolveRuntimeConfig,
  SKILLPACK_RUNTIME_ENV,
} from "../src/runtime/config.js";
import { getRuntimeConfigSignature } from "../src/runtime/adapters/web.js";
import { PiRuntimeManager } from "../src/runtime/pi/pi-runtime-manager.js";

function createTempRootDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "skillpack-config-"));
}

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => T | Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  try {
    return await fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

test("config manager can clear feishu adapter settings with null", async () => {
  const rootDir = createTempRootDir();

  configManager.load(rootDir);
  await configManager.save(rootDir, {
    adapters: {
      telegram: { token: "tg-token" },
      feishu: { appId: "cli_test", appSecret: "secret_test" },
    },
  });

  await configManager.save(rootDir, {
    adapters: {
      feishu: null,
    },
  });

  const saved = JSON.parse(
    fs.readFileSync(path.join(rootDir, "data", "config.json"), "utf-8"),
  );

  assert.deepEqual(saved.adapters, {
    telegram: { token: "tg-token" },
  });
});

test("runtime config signature changes when feishu credentials change", () => {
  const before = getRuntimeConfigSignature({
    adapters: {
      feishu: {
        appId: "cli_test_a",
        appSecret: "secret_a",
      },
    },
  });

  const after = getRuntimeConfigSignature({
    adapters: {
      feishu: {
        appId: "cli_test_b",
        appSecret: "secret_a",
      },
    },
  });

  assert.notEqual(before, after);
});

test("runtime config signature changes when feishu domain changes", () => {
  const before = getRuntimeConfigSignature({
    adapters: {
      feishu: {
        appId: "cli_test_a",
        appSecret: "secret_a",
        domain: "feishu",
      },
    },
  });

  const after = getRuntimeConfigSignature({
    adapters: {
      feishu: {
        appId: "cli_test_a",
        appSecret: "secret_a",
        domain: "lark",
      },
    },
  });

  assert.notEqual(before, after);
});

test("skillpack runtime env overrides file config for pack agent options", async () => {
  const rootDir = createTempRootDir();
  const configPath = path.join(rootDir, "data", "config.json");
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      apiKey: "file-key",
      provider: "anthropic",
      baseUrl: "https://old.example.com",
      modelId: "claude-file-model",
      apiProtocol: "openai-responses",
      reasoning: false,
    }),
    "utf-8",
  );

  const loaded = await withEnv(
    {
      [SKILLPACK_RUNTIME_ENV.apiKey]: "frevana-token",
      [SKILLPACK_RUNTIME_ENV.provider]: "openai",
      [SKILLPACK_RUNTIME_ENV.baseUrl]: "http://localhost:8001/openai/v1",
      [SKILLPACK_RUNTIME_ENV.modelId]: "gpt-env-model",
      [SKILLPACK_RUNTIME_ENV.apiProtocol]: "openai-completions",
      [SKILLPACK_RUNTIME_ENV.reasoning]: "true",
      OPENAI_API_KEY: undefined,
      ANTHROPIC_API_KEY: undefined,
      GOOGLE_API_KEY: undefined,
    },
    () => configManager.load(rootDir),
  );

  assert.equal(loaded.apiKey, "frevana-token");
  assert.equal(loaded.provider, "openai");
  assert.equal(loaded.baseUrl, "http://localhost:8001/openai/v1");
  assert.equal(loaded.modelId, "gpt-env-model");
  assert.equal(loaded.apiProtocol, "openai-completions");
  assert.equal(loaded.reasoning, true);
});

test("SKILLPACK_MODEL_ID overrides file model config only when explicitly set", async () => {
  const fileConfig = {
    provider: "openai",
    modelId: "gpt-file-model",
  };

  const inherited = await withEnv(
    {
      [SKILLPACK_RUNTIME_ENV.modelId]: undefined,
    },
    () => resolveRuntimeConfig(fileConfig),
  );
  const overridden = await withEnv(
    {
      [SKILLPACK_RUNTIME_ENV.modelId]: "  gpt-env-model  ",
    },
    () => resolveRuntimeConfig(fileConfig),
  );
  const cleared = await withEnv(
    {
      [SKILLPACK_RUNTIME_ENV.modelId]: "",
    },
    () => resolveRuntimeConfig(fileConfig),
  );

  assert.equal(inherited.modelId, "gpt-file-model");
  assert.equal(overridden.modelId, "gpt-env-model");
  assert.equal(cleared.modelId, undefined);
});

test("explicit empty SKILLPACK_API_KEY overrides file config and provider env fallback", async () => {
  const resolved = await withEnv(
    {
      [SKILLPACK_RUNTIME_ENV.apiKey]: "",
      OPENAI_API_KEY: "fallback-key",
    },
    () =>
      resolveRuntimeConfig({
        apiKey: "file-key",
        provider: "anthropic",
      }),
  );

  assert.equal(resolved.apiKey, "");
  assert.equal(resolved.provider, "anthropic");
});

test("SKILLPACK_REASONING parses true and false values", async () => {
  const enabled = await withEnv(
    {
      [SKILLPACK_RUNTIME_ENV.reasoning]: "true",
    },
    () => resolveRuntimeConfig({}),
  );
  const disabled = await withEnv(
    {
      [SKILLPACK_RUNTIME_ENV.reasoning]: "false",
    },
    () => resolveRuntimeConfig({ reasoning: true }),
  );

  assert.equal(enabled.reasoning, true);
  assert.equal(disabled.reasoning, false);
});

test("saving unrelated config does not persist skillpack runtime env overrides", async () => {
  const rootDir = createTempRootDir();

  await withEnv(
    {
      [SKILLPACK_RUNTIME_ENV.apiKey]: "frevana-token",
      [SKILLPACK_RUNTIME_ENV.provider]: "openai",
      [SKILLPACK_RUNTIME_ENV.baseUrl]: "http://localhost:8001/openai/v1",
      [SKILLPACK_RUNTIME_ENV.modelId]: "gpt-env-model",
      [SKILLPACK_RUNTIME_ENV.apiProtocol]: "openai-completions",
      [SKILLPACK_RUNTIME_ENV.reasoning]: "true",
    },
    async () => {
      configManager.load(rootDir);
      await configManager.save(rootDir, {
        adapters: {
          telegram: { token: "tg-token" },
        },
      });
    },
  );

  const saved = JSON.parse(
    fs.readFileSync(path.join(rootDir, "data", "config.json"), "utf-8"),
  );

  assert.deepEqual(saved, {
    adapters: {
      telegram: { token: "tg-token" },
    },
  });
});

test("runtime disposal waits for a rotated OAuth credential to survive a concurrent config save", async (t) => {
  const rootDir = createTempRootDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  await withEnv({ PI_CODING_AGENT_DIR: path.join(rootDir, "pi") }, async () => {
    configManager.load(rootDir);
    await configManager.save(rootDir, { amazonAeo: { brandName: "Initial" } });
    const manager = new PiRuntimeManager({
      apiKey: "", provider: "fixture", modelId: "fixture", rootDir,
      lifecycleHandler: {
        requestRestart: async () => ({ success: true }),
        requestShutdown: async () => ({ success: true }),
      },
    });
    const runtime = await manager.initialize();
    let releaseRefresh: () => void = () => {};
    let beginRefresh: () => void = () => {};
    const started = new Promise<void>((resolve) => { beginRefresh = resolve; });
    const finish = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    const provider = "fixture-oauth";
    runtime.registerNativeProvider({
      id: provider, name: "Fixture OAuth",
      getModels: () => [],
      stream: () => { throw new Error("No model request expected"); },
      streamSimple: () => { throw new Error("No model request expected"); },
      auth: {
        oauth: {
          name: "Fixture OAuth",
          login: async () => ({ type: "oauth", access: "old-access", refresh: "old-refresh", expires: 0 }),
          refresh: async () => {
            beginRefresh();
            await finish;
            return { type: "oauth", access: "new-access", refresh: "new-refresh", expires: Date.now() + 3600_000 };
          },
          toAuth: async (credential) => ({ apiKey: credential.access }),
        },
      },
    });
    await manager.login(provider, { prompt: async () => "", notify: () => {} });
    const auth = runtime.getAuth(provider).catch(() => undefined);
    await started;
    const save = configManager.save(rootDir, { amazonAeo: { brandName: "Edited" } });
    const disposing = manager.dispose();
    releaseRefresh();
    await Promise.all([auth, save, disposing]);

    const stored = JSON.parse(fs.readFileSync(path.join(rootDir, "data", "config.json"), "utf-8"));
    assert.equal(stored._auth[provider].refresh, "new-refresh");
    assert.deepEqual(stored.amazonAeo, { brandName: "Edited" });
    assert.equal("_auth" in configManager.getConfig(), false);
  });
});
