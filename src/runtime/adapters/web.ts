import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { configManager, SUPPORTED_PROVIDERS } from "../config.js";
import type { DataConfig } from "../config.js";
import { resolveCommand } from "../commands/index.js";
import {
  ConversationService,
  DEFAULT_WEB_CHANNEL_ID,
} from "../services/conversation.js";
import { isWithinDirectory } from "../files/metadata.js";

import type {
  PlatformAdapter,
  AdapterContext,
  AgentEvent,
  IPackAgent,
  IpcBroadcaster,
} from "./types.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getPackConfig(rootDir: string): any {
  const raw = fs.readFileSync(path.join(rootDir, "skillpack.json"), "utf-8");
  return JSON.parse(raw);
}

function parseCommand(text: string) {
  return resolveCommand(text.trim().toLowerCase());
}

function sendWsEvent(ws: WebSocket, event: AgentEvent & { source?: "scheduler" }): void {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify(event));
}

export function getRuntimeConfigSignature(config: DataConfig): string {
  return JSON.stringify({
    apiKey: config.apiKey || "",
    provider: config.provider || "openai",
    baseUrl: config.baseUrl || "",
    modelId: config.modelId || "",
    apiProtocol: config.apiProtocol || "",
    reasoning: config.reasoning,
    telegramToken: config.adapters?.telegram?.token || "",
    slackBotToken: config.adapters?.slack?.botToken || "",
    slackAppToken: config.adapters?.slack?.appToken || "",
    feishuAppId: config.adapters?.feishu?.appId || "",
    feishuAppSecret: config.adapters?.feishu?.appSecret || "",
    feishuDomain: config.adapters?.feishu?.domain || "feishu",
  });
}

function parsePositiveInt(value: unknown, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

function resolveDownloadFilePath(
  rootDir: string,
  filePath: string,
): string | null {
  const resolvedPath = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(rootDir, filePath);

  return isWithinDirectory(rootDir, resolvedPath) ? resolvedPath : null;
}

// ---------------------------------------------------------------------------
// WebAdapter
// ---------------------------------------------------------------------------

interface OAuthLogin {
  provider: string;
  controller: AbortController;
  status: "pending" | "connected" | "error";
  authUrl?: string;
  error?: string;
  submitCode?: (code: string) => void;
  finished?: Promise<void>;
}

export class WebAdapter implements PlatformAdapter {
  readonly name = "web";

  private wss: WebSocketServer | null = null;
  private agent: IPackAgent | null = null;
  private ipcBroadcaster: IpcBroadcaster | null = null;
  private conversationService: ConversationService | null = null;
  private oauthLogin?: OAuthLogin;
  private socketsByChannel = new Map<string, Set<WebSocket>>();

  async start(ctx: AdapterContext): Promise<void> {
    const { agent, server, app, rootDir, lifecycle } = ctx;
    this.agent = agent;
    this.ipcBroadcaster = ctx.ipcBroadcaster ?? null;
    this.conversationService = new ConversationService(rootDir);

    // -- HTTP API routes ----------------------------------------------------

    app.get("/api/config", async (_req, res) => {
      const config = getPackConfig(rootDir);
      const conf = configManager.getConfig();
      const currentProvider = conf.provider || "openai";
      const providerMeta = SUPPORTED_PROVIDERS[currentProvider];

      const oauthConnected = providerMeta?.authType === "oauth"
        ? await agent.hasAuth(currentProvider, "oauth")
        : false;

      res.json({
        name: config.name,
        description: config.description,
        prompts: config.prompts || [],
        skills: config.skills || [],
        hasApiKey: !!conf.apiKey,
        apiKey: conf.apiKey || "",
        provider: currentProvider,
        baseUrl: conf.baseUrl || "",
        modelId: conf.modelId || "",
        apiProtocol: conf.apiProtocol || "",
        adapters: conf.adapters || {},
        supportedProviders: SUPPORTED_PROVIDERS,
        oauthConnected,
      });
    });

    app.get("/api/skills", (_req, res) => {
      const config = getPackConfig(rootDir);
      res.json(config.skills || []);
    });

    app.post("/api/config/update", async (req, res) => {
      const { key, provider, baseUrl, modelId, apiProtocol, reasoning, adapters } = req.body;
      const before = configManager.getConfig();
      await configManager.save(rootDir, {
        apiKey: key, provider, baseUrl, modelId, apiProtocol, reasoning, adapters,
      });
      const updated = configManager.getConfig();
      const nextProvider = updated.provider || "openai";
      await agent.updateAuth(nextProvider, SUPPORTED_PROVIDERS[nextProvider]?.authType === "oauth"
        ? undefined
        : updated.apiKey);
      res.json({
        ...updated,
        requiresRestart: getRuntimeConfigSignature(before) !== getRuntimeConfigSignature(updated),
      });
    });

    app.post("/api/oauth/login", async (req, res) => {
      const { provider } = req.body;
      if (SUPPORTED_PROVIDERS[provider]?.authType !== "oauth") {
        return res.status(400).json({ error: "Provider does not support OAuth" });
      }
      if (this.oauthLogin?.status === "pending") {
        return res.status(409).json({ error: "An OAuth login is already in progress." });
      }
      const flow: OAuthLogin = {
        provider,
        status: "pending",
        controller: new AbortController(),
      };
      this.oauthLogin = flow;
      const timeout = setTimeout(() => flow.controller.abort(new Error("OAuth login timed out.")), 300_000);
      const linkReady = new Promise<void>((resolve) => {
        flow.finished = agent.login(provider, {
          signal: flow.controller.signal,
          prompt: async (prompt) => {
            if (prompt.type === "select" && prompt.options.some((option) => option.id === "browser")) {
              return "browser";
            }
            if (prompt.type !== "manual_code") throw new Error("Unsupported OAuth prompt.");
            const signal = prompt.signal
              ? AbortSignal.any([prompt.signal, flow.controller.signal])
              : flow.controller.signal;
            signal.throwIfAborted();
            return new Promise<string>((accept, reject) => {
              const cancel = () => {
                flow.submitCode = undefined;
                reject(signal.reason);
              };
              signal.addEventListener("abort", cancel, { once: true });
              flow.submitCode = (code) => {
                signal.removeEventListener("abort", cancel);
                flow.submitCode = undefined;
                accept(code);
              };
            });
          },
          notify: (event) => {
            if (event.type === "auth_url") {
              flow.authUrl = event.url;
              resolve();
            }
          },
        }).then(() => {
          flow.status = "connected";
        }, (error) => {
          flow.status = "error";
          const reason = flow.controller.signal.aborted ? flow.controller.signal.reason : error;
          flow.error = reason instanceof Error ? reason.message : String(reason);
        }).finally(() => {
          clearTimeout(timeout);
          flow.submitCode = undefined;
          resolve();
        });
      });
      await linkReady;
      res.json(this.getOAuthLoginStatus(flow));
    });

    app.get("/api/oauth/status", async (req, res) => {
      const provider = typeof req.query.provider === "string"
        ? req.query.provider
        : configManager.getConfig().provider || "openai";
      const flow = this.oauthLogin?.provider === provider ? this.oauthLogin : undefined;
      if (flow?.status === "pending" || flow?.status === "error") {
        return res.json(this.getOAuthLoginStatus(flow));
      }
      const connected = SUPPORTED_PROVIDERS[provider]?.authType === "oauth" &&
        await agent.hasAuth(provider, "oauth");
      res.json({ connected, provider });
    });

    app.post("/api/oauth/code", (req, res) => {
      const { provider, code } = req.body;
      const flow = this.oauthLogin;
      if (flow?.provider !== provider || !flow?.submitCode || typeof code !== "string" || !code.trim()) {
        return res.status(400).json({ error: "No OAuth login is waiting for a redirect URL or code." });
      }
      flow.submitCode(code.trim());
      res.json({ success: true });
    });

    app.post("/api/oauth/cancel", async (req, res) => {
      const flow = this.oauthLogin;
      if (flow?.provider === req.body.provider && flow?.status === "pending") {
        flow.controller.abort(new Error("OAuth login cancelled."));
        await flow.finished;
      }
      res.json({ success: true });
    });

    app.post("/api/oauth/logout", async (req, res) => {
      const { provider } = req.body;
      if (SUPPORTED_PROVIDERS[provider]?.authType !== "oauth") {
        return res.status(400).json({ error: "Provider does not support OAuth" });
      }
      const flow = this.oauthLogin;
      if (flow && flow.provider === provider) {
        flow.controller.abort(new Error("OAuth login cancelled."));
        await flow.finished;
        this.oauthLogin = undefined;
      }
      await agent.logout(provider);
      res.json({ success: true });
    });

    app.post("/api/runtime/restart", async (_req, res) => {
      const result = await lifecycle.requestRestart("web");
      res.status(202).json(result);
    });

    app.delete("/api/chat", (_req, res) => {
      res.json({ success: true });
    });

    // -- Conversation API ---------------------------------------------------

    const getWebConversations = () => {
      const activeChannels = new Set(agent.getActiveChannelIds());
      return this.conversationService!.listConversations(activeChannels, {
        includeDefaultWeb: true,
        includeLegacyWeb: false,
        allowedPlatforms: ["web"],
      });
    };

    app.get("/api/conversations", (_req, res) => {
      res.json(getWebConversations());
    });

    app.post("/api/conversations", (_req, res) => {
      res.json({ channelId: DEFAULT_WEB_CHANNEL_ID });
    });

    app.get("/api/conversations/:channelId/messages", (req, res) => {
      if (req.params.channelId !== DEFAULT_WEB_CHANNEL_ID) {
        res.status(404).json({ error: "Conversation not found" });
        return;
      }

      res.json(
        this.conversationService!.getMessages(
          req.params.channelId,
          parsePositiveInt(req.query.limit, 100),
        ),
      );
    });

    // -- File download endpoint (for outbound attachments) -------------------

    app.get("/api/files", (req, res) => {
      const filePath = req.query.path as string;
      if (!filePath) {
        res.status(400).json({ error: "Missing 'path' query parameter" });
        return;
      }

      const resolvedPath = resolveDownloadFilePath(rootDir, filePath);
      if (!resolvedPath) {
        res.status(403).json({ error: "Access denied" });
        return;
      }

      if (!fs.existsSync(resolvedPath)) {
        res.status(404).json({ error: "File not found" });
        return;
      }

      const filename = path.basename(resolvedPath);
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${filename}"`,
      );
      fs.createReadStream(resolvedPath).pipe(res);
    });

    // -- Scheduler management API -------------------------------------------

    // Helper: get SchedulerAdapter from adapterMap
    const getScheduler = () => {
      const schedulerAdapter = ctx.adapterMap?.get("scheduler");
      if (!schedulerAdapter) return null;
      // Dynamic import type to avoid circular dep
      return schedulerAdapter as import("./scheduler.js").SchedulerAdapter;
    };

    app.get("/api/scheduler/jobs", (_req, res) => {
      const scheduler = getScheduler();
      if (!scheduler) {
        res.json([]);
        return;
      }
      res.json(scheduler.listJobs());
    });

    app.post("/api/scheduler/jobs", (req, res) => {
      const scheduler = getScheduler();
      if (!scheduler) {
        res.status(503).json({ success: false, message: "Scheduler not available" });
        return;
      }
      const {
        id,
        name,
        cron: cronExpr,
        prompt,
        promptExamples,
        notify,
        enabled,
        timezone,
      } = req.body;
      if (!name || !prompt || !notify?.adapter || !notify?.channelId) {
        res.status(400).json({
          success: false,
          message: "Required fields: name, prompt, notify.adapter, notify.channelId",
        });
        return;
      }
      const result = scheduler.addJob({
        id: typeof id === "string" && id.trim() ? id.trim() : randomUUID(),
        name,
        ...(typeof cronExpr === "string" ? { cron: cronExpr } : {}),
        prompt,
        ...(Array.isArray(promptExamples) ? { promptExamples } : {}),
        notify,
        ...(typeof enabled === "boolean" ? { enabled } : {}),
        ...(typeof timezone === "string" ? { timezone } : {}),
      });
      res.json(result);
    });

    app.delete("/api/scheduler/jobs/:jobId", (req, res) => {
      const scheduler = getScheduler();
      if (!scheduler) {
        res.status(503).json({ success: false, message: "Scheduler not available" });
        return;
      }
      const result = scheduler.removeJob(req.params.jobId);
      res.json(result);
    });

    app.post("/api/scheduler/jobs/:jobId/trigger", async (req, res) => {
      const scheduler = getScheduler();
      if (!scheduler) {
        res.status(503).json({ success: false, message: "Scheduler not available" });
        return;
      }
      const result = await scheduler.triggerJob(req.params.jobId);
      res.json(result);
    });

    app.patch("/api/scheduler/jobs/:jobId", (req, res) => {
      const scheduler = getScheduler();
      if (!scheduler) {
        res.status(503).json({ success: false, message: "Scheduler not available" });
        return;
      }
      const { enabled } = req.body;
      if (typeof enabled !== "boolean") {
        res.status(400).json({ success: false, message: "Field 'enabled' (boolean) is required" });
        return;
      }
      const result = scheduler.setEnabled(req.params.jobId, enabled);
      res.json(result);
    });

    app.post("/api/chat/abort", async (req, res) => {
      const { runId, channelId = DEFAULT_WEB_CHANNEL_ID } = req.body ?? {};
      if (channelId !== DEFAULT_WEB_CHANNEL_ID || typeof runId !== "string" || !runId.trim()) {
        return res.status(400).json({ error: "A web runId is required" });
      }
      res.json({ aborted: await agent.abort(channelId, runId) });
    });

    // -- WebSocket ----------------------------------------------------------

    this.wss = new WebSocketServer({ noServer: true });

    server.on("upgrade", (request, socket, head) => {
      if (request.url?.startsWith("/api/chat")) {
        this.wss!.handleUpgrade(request, socket, head, (ws) => {
          this.wss!.emit("connection", ws, request);
        });
      } else {
        socket.destroy();
      }
    });

    this.wss.on("connection", (ws: WebSocket, request) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      const config = configManager.getConfig();
      const provider = url.searchParams.get("provider") || config.provider || "openai";
      const type = SUPPORTED_PROVIDERS[provider]?.authType ?? "api_key";

      // A server-owned turn sends its prompt as soon as the handshake completes.
      // Buffer it until the authentication check has installed the message handler.
      ws.pause();
      void agent.hasAuth(provider, type).then((hasAuth) => {
        if (!hasAuth) {
          ws.send(JSON.stringify({ error: "Please configure authentication first" }));
          ws.close();
          return;
        }
        if (ws.readyState === ws.OPEN) {
          this.handleWsConnection(ws, DEFAULT_WEB_CHANNEL_ID, agent);
          ws.resume();
        }
      }).catch(() => {
        ws.send(JSON.stringify({ error: "Could not check authentication" }));
        ws.close();
      });
    });

    console.log("[WebAdapter] Started");
  }

  private getOAuthLoginStatus(flow: OAuthLogin) {
    return {
      status: flow.status,
      connected: flow.status === "connected",
      provider: flow.provider,
      authUrl: flow.status === "pending" ? flow.authUrl : undefined,
      canSubmitCode: !!flow.submitCode,
      error: flow.error,
    };
  }

  async stop(): Promise<void> {
    const flow = this.oauthLogin;
    flow?.controller.abort(new Error("The SkillPack runtime is shutting down."));
    await flow?.finished;
    if (this.wss) {
      for (const client of this.wss.clients) {
        client.close();
      }
      this.wss.close();
      this.wss = null;
    }
    this.socketsByChannel.clear();
    console.log("[WebAdapter] Stopped");
  }

  async sendMessage(channelId: string, text: string): Promise<void> {
    const sockets = this.socketsByChannel.get(channelId);
    const activeSockets = [...(sockets || [])].filter(
      (socket) => socket.readyState === socket.OPEN,
    );

    if (activeSockets.length === 0) {
      throw new Error(`[Web] No active WebSocket clients for channelId: ${channelId}`);
    }

    for (const socket of activeSockets) {
      sendWsEvent(socket, { source: "scheduler", type: "message_start", role: "assistant" });
      sendWsEvent(socket, { source: "scheduler", type: "text_delta", delta: text });
      sendWsEvent(socket, { source: "scheduler", type: "message_end", role: "assistant" });
      socket.send(JSON.stringify({ source: "scheduler", done: true }));
    }
  }

  // -------------------------------------------------------------------------
  // WebSocket message handler
  // -------------------------------------------------------------------------

  private handleWsConnection(
    ws: WebSocket,
    channelId: string,
    agent: IPackAgent,
  ): void {
    this.addSocket(channelId, ws);

    ws.on("message", async (data) => {
      try {
        const payload = JSON.parse(data.toString());
        if (!payload.text) return;

        const text: string = payload.text;

        // Check for bot commands
        const command = parseCommand(text);
        if (command) {
          const result = await agent.handleCommand(command, channelId);

          // sendWsEvent(ws, { type: "agent_start" });
          // sendWsEvent(ws, { type: "message_start", role: "assistant" });

          if (result.message) {
            sendWsEvent(ws, { type: "text_delta", delta: result.message });
          }

          // sendWsEvent(ws, { type: "message_end", role: "assistant" });
          // sendWsEvent(ws, { type: "agent_end" });
          ws.send(JSON.stringify({ done: true }));
          return;
        }

        // Regular message → stream events via WebSocket
        const onEvent = (event: AgentEvent) => {
          sendWsEvent(ws, event);
          this.ipcBroadcaster?.broadcastAgentEvent(channelId, event);
        };

        const runId = typeof payload.runId === "string" ? payload.runId.trim() : "";
        const result = await agent.handleMessage(
          "web", channelId, text, onEvent, undefined, runId ? { runId } : undefined,
        );

        if (result.errorMessage) {
          ws.send(JSON.stringify({ error: result.errorMessage }));
          return;
        }

        ws.send(JSON.stringify({ done: true }));
      } catch (err) {
        ws.send(JSON.stringify({ error: String(err) }));
      }
    });

    ws.on("close", () => {
      this.removeSocket(channelId, ws);
      if (channelId !== DEFAULT_WEB_CHANNEL_ID) {
        void agent.dispose(channelId);
      }
    });
  }

  private addSocket(channelId: string, ws: WebSocket): void {
    const sockets = this.socketsByChannel.get(channelId) ?? new Set<WebSocket>();
    sockets.add(ws);
    this.socketsByChannel.set(channelId, sockets);
  }

  private removeSocket(channelId: string, ws: WebSocket): void {
    const sockets = this.socketsByChannel.get(channelId);
    if (!sockets) {
      return;
    }

    sockets.delete(ws);
    if (sockets.size === 0) {
      this.socketsByChannel.delete(channelId);
    }
  }
}
