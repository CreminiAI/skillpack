import express from "express";
import path from "node:path";
import fs from "node:fs";
import { createServer } from "node:http";
import { exec } from "node:child_process";

import { PackAgent } from "./agent.js";
import { WebAdapter } from "./adapters/web.js";
import { IpcAdapter } from "./adapters/ipc.js";
import { configManager, SUPPORTED_PROVIDERS } from "./config.js";
import { Lifecycle } from "./lifecycle.js";
import {
  register as registryRegister,
  deregister as registryDeregister,
  canonicalizeDir,
} from "./registry.js";
import { loadConfig as loadPackConfig } from "../pack-config.js";
import { packageRoot } from "../shared/package-paths.js";

export interface ServerOptions {
  rootDir: string;
  workspaceDir?: string;
  host?: string;
  port?: number;
  runtimeMode?: "standalone" | "embedded";
}

type DisconnectEmitter = {
  on(event: "disconnect", listener: () => void): unknown;
};

export function registerEmbeddedParentDisconnectShutdown({
  runtimeMode,
  hasIpcChannel,
  lifecycle,
  proc = process,
}: {
  runtimeMode: "standalone" | "embedded";
  hasIpcChannel: boolean;
  lifecycle: Pick<Lifecycle, "requestShutdown">;
  proc?: DisconnectEmitter;
}): void {
  if (runtimeMode !== "embedded" || !hasIpcChannel) {
    return;
  }

  proc.on("disconnect", () => {
    console.warn("[Runtime] Parent IPC disconnected; shutting down embedded runtime.");
    void lifecycle.requestShutdown("parent_disconnect");
  });
}

/**
 * Start the SkillPack runtime server.
 * Reads skillpack.json plus pack/runtime config files from rootDir, starts
 * Express + WS, and loads adapters (Web always, IM adapters if configured).
 */
export async function startServer(options: ServerOptions): Promise<void> {
  const {
    rootDir,
    host = process.env.HOST || "127.0.0.1",
    port = Number(process.env.PORT) || 26313,
    runtimeMode = process.env.SKILLPACK_RUNTIME_MODE === "embedded"
      ? "embedded"
      : "standalone",
  } = options;
  // Validate when executing, so saved conversations remain readable if a user moves the folder.
  const workspaceDir = options.workspaceDir ?? process.env.SKILLPACK_WORKSPACE_DIR;

  // ---------------------------------------------------------------------------
  // Read runtime configuration: data/config.json first, env vars override
  // ---------------------------------------------------------------------------

  const dataConfig = configManager.load(rootDir, runtimeMode);
  const apiKey = dataConfig.apiKey || "";
  const provider = dataConfig.provider || "openai";
  const canonicalRootDir = canonicalizeDir(rootDir);
  const packConfig = loadPackConfig(canonicalRootDir);
  const baseUrl = dataConfig.baseUrl?.trim() || undefined;

  const modelId =
    dataConfig.modelId?.trim() ||
    (SUPPORTED_PROVIDERS[provider]?.defaultModelId ?? SUPPORTED_PROVIDERS.openai.defaultModelId);
  const apiProtocol = dataConfig.apiProtocol;
  const reasoning = dataConfig.reasoning;

  // ---------------------------------------------------------------------------
  // Create Express app & HTTP server
  // ---------------------------------------------------------------------------

  // Resolve web directory: prefer rootDir/web, fallback to package-distributed web/
  const webDir = fs.existsSync(path.join(rootDir, "web"))
    ? path.join(rootDir, "web")
    : path.join(packageRoot, "web");

  const app = express();
  app.use(express.json());
  app.use(express.static(webDir));

  const server = createServer(app);
  app.get("/api/health", (_req, res) => {
    const address = server.address();
    const actualPort = typeof address === "string" ? port : (address?.port ?? port);
    res.json({
      status: "ok",
      dir: canonicalRootDir,
      name: packConfig.name,
      version: packConfig.version,
      port: actualPort,
      pid: process.pid,
    });
  });

  const lifecycle = new Lifecycle(server);

  // ---------------------------------------------------------------------------
  // Create PackAgent (shared instance)
  // ---------------------------------------------------------------------------

  const agent = new PackAgent({
    apiKey,
    rootDir,
    workspaceDir,
    provider,
    modelId,
    baseUrl,
    apiProtocol,
    reasoning,
    runtimeMode,
    hostRequestHeadersEnabled:
      runtimeMode === "embedded" &&
      process.env.SKILLPACK_HOST_REQUEST_HEADERS === "1",
    hostMcpToolsEnabled:
      runtimeMode === "embedded" &&
      process.env.SKILLPACK_HOST_MCP_TOOLS === "1",
    lifecycleHandler: lifecycle,
  });
  await agent.initialize();
  lifecycle.registerRuntime(
    () => agent.shutdown(),
    () => {
      if (runtimeMode === "standalone") registryDeregister(canonicalRootDir, process.pid);
    },
  );

  // ---------------------------------------------------------------------------
  // Start adapters
  // ---------------------------------------------------------------------------

  const adapters: import("./adapters/types.js").PlatformAdapter[] = [];
  const adapterMap = new Map<string, import("./adapters/types.js").PlatformAdapter>();
  const hasIpcChannel = typeof process.send === "function";
  const ipcAdapter = new IpcAdapter();
  const webEnabled = runtimeMode === "standalone";
  console.log(
    `[Runtime] IPC channel ${hasIpcChannel ? "available" : "not available"} (mode=${runtimeMode})`,
  );

  if (hasIpcChannel) {
    await ipcAdapter.start({
      agent,
      server,
      app,
      rootDir,
      lifecycle,
      adapterMap,
    });
    adapters.push(ipcAdapter);
    adapterMap.set(ipcAdapter.name, ipcAdapter);
  }

  const ipcBroadcaster = hasIpcChannel ? ipcAdapter : undefined;

  if (webEnabled) {
    const webAdapter = new WebAdapter();
    await webAdapter.start({
      agent,
      server,
      app,
      rootDir,
      lifecycle,
      adapterMap,
      ipcBroadcaster,
    });
    adapters.push(webAdapter);
    adapterMap.set(webAdapter.name, webAdapter);
  }

  // Telegram adapter (conditional)
  if (dataConfig.adapters?.telegram?.token) {
    try {
      const { TelegramAdapter } = await import("./adapters/telegram.js");
      const telegramAdapter = new TelegramAdapter({
        token: dataConfig.adapters.telegram.token,
      });
      await telegramAdapter.start({
        agent,
        server,
        app,
        rootDir,
        lifecycle,
        adapterMap,
        ipcBroadcaster,
      });
      adapters.push(telegramAdapter);
      adapterMap.set(telegramAdapter.name, telegramAdapter);
    } catch (err) {
      console.error("[Telegram] Failed to start:", err);
    }
  }

  // Slack adapter (conditional)
  const slackConfig = dataConfig.adapters?.slack;
  if (slackConfig?.botToken || slackConfig?.appToken) {
    if (!slackConfig.botToken || !slackConfig.appToken) {
      console.warn(
        "[Slack] Skipped: both adapters.slack.botToken and adapters.slack.appToken are required.",
      );
    } else {
      try {
        const { SlackAdapter } = await import("./adapters/slack.js");
        const slackAdapter = new SlackAdapter({
          botToken: slackConfig.botToken,
          appToken: slackConfig.appToken,
        });
        await slackAdapter.start({
          agent,
          server,
          app,
          rootDir,
          lifecycle,
          adapterMap,
          ipcBroadcaster,
        });
        adapters.push(slackAdapter);
        adapterMap.set(slackAdapter.name, slackAdapter);
      } catch (err) {
        console.error("[Slack] Failed to start:", err);
      }
    }
  }

  // Feishu adapter (conditional)
  const feishuConfig = dataConfig.adapters?.feishu;
  if (feishuConfig?.appId || feishuConfig?.appSecret) {
    if (!feishuConfig.appId || !feishuConfig.appSecret) {
      console.warn(
        "[Feishu] Skipped: both adapters.feishu.appId and adapters.feishu.appSecret are required.",
      );
    } else {
      try {
        const { FeishuAdapter } = await import("./adapters/feishu.js");
        const feishuAdapter = new FeishuAdapter({
          appId: feishuConfig.appId,
          appSecret: feishuConfig.appSecret,
          domain: feishuConfig.domain,
        });
        await feishuAdapter.start({
          agent,
          server,
          app,
          rootDir,
          lifecycle,
          adapterMap,
          ipcBroadcaster,
        });
        adapters.push(feishuAdapter);
        adapterMap.set(feishuAdapter.name, feishuAdapter);
      } catch (err) {
        console.error("[Feishu] Failed to start:", err);
      }
    }
  }

  // Build the unified notify function for scheduler → IM push
  const { isMessageSender } = await import("./adapters/types.js");
  const notifyFn = async (adapterName: string, channelId: string, text: string) => {
    const adapter = adapterMap.get(adapterName);
    if (!adapter || !isMessageSender(adapter)) {
      console.warn(
        `[Scheduler] Target adapter "${adapterName}" not found or doesn't support sendMessage`,
      );
      return;
    }
    await adapter.sendMessage(channelId, text);
  };

  // Scheduler adapter (starts AFTER all IM adapters and loads job.json)
  // Always import scheduler so that the Agent tool can manage jobs dynamically
  try {
    const { SchedulerAdapter } = await import("./adapters/scheduler.js");
    const isDraft =
      runtimeMode === "embedded" &&
      process.env.FREVANA_AGENT_APP_INSTANCE_ID?.startsWith("vibe-") === true;
    const schedulerAdapter = new SchedulerAdapter(isDraft);
    await schedulerAdapter.start({
      agent,
      server,
      app,
      rootDir,
      lifecycle,
      notify: notifyFn,
      adapterMap,
      ipcBroadcaster,
    });
    adapters.push(schedulerAdapter);
    adapterMap.set(schedulerAdapter.name, schedulerAdapter);
    // A failed load leaves an empty map. Exposing it would overwrite the original jobs on add.
    agent.setScheduler(schedulerAdapter);
  } catch (err) {
    console.error("[Scheduler] Failed to start:", err);
  }

  lifecycle.registerAdapters(adapters);

  // ---------------------------------------------------------------------------
  // Ready / Listen
  // ---------------------------------------------------------------------------

  const announceReady = (actualPort: number) => {
    if (webEnabled) {
      const url = `http://${host}:${actualPort}`;
      console.log(`\n  Skills Pack Server`);
      console.log(`  Running at ${url}\n`);

      try {
        registryRegister({
          dir: canonicalRootDir,
          name: packConfig.name,
          version: packConfig.version,
          port: actualPort,
        });
      } catch (err) {
        console.warn("  [Registry] Could not register pack:", err);
      }

      const cmd =
        process.platform === "darwin"
          ? `open ${url}`
          : process.platform === "win32"
            ? `start ${url}`
            : `xdg-open ${url}`;
      exec(cmd, (err) => {
        if (err) console.warn(`  Could not open browser: ${err.message}`);
      });
    } else {
      console.log("\n  Skills Pack Server");
      console.log("  Running in embedded mode (IPC only)\n");
    }

    if (hasIpcChannel) {
      ipcAdapter.notifyReady(actualPort);
    }
  };

  process.on("SIGINT", () => {
    void lifecycle.requestShutdown("signal");
  });

  process.on("SIGTERM", () => {
    void lifecycle.requestShutdown("signal");
  });

  registerEmbeddedParentDisconnectShutdown({
    runtimeMode,
    hasIpcChannel,
    lifecycle,
  });

  if (webEnabled) {
    const actualPort = await new Promise<number>((resolve, reject) => {
      function tryListen(listenPort: number) {
        server.listen(listenPort, host);

        server.once("error", (err: NodeJS.ErrnoException) => {
          if (err.code === "EADDRINUSE") {
            console.log(`  Port ${listenPort} is in use, trying ${listenPort + 1}...`);
            server.close();
            tryListen(listenPort + 1);
          } else {
            reject(err);
          }
        });

        server.once("listening", () => {
          const address = server.address();
          resolve(typeof address === "string" ? listenPort : (address?.port ?? listenPort));
        });
      }

      tryListen(port);
    });

    announceReady(actualPort);
  } else {
    announceReady(0);
  }

  // Keep process alive
  await new Promise<void>(() => {});
}
