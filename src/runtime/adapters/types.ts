import type { Server } from "node:http";
import type { Express } from "express";
import type { AuthInteraction } from "@earendil-works/pi-ai";
import type { RuntimeMode } from "../config.js";

// ---------------------------------------------------------------------------
// Bot Commands
// ---------------------------------------------------------------------------

/** Unified bot commands supported by all adapters */
export type BotCommand = "new" | "clear" | "restart" | "shutdown" | "help";

/** Result of a command execution */
export interface CommandResult {
  success: boolean;
  message?: string;
}

export type RuntimePlatform =
  | "telegram"
  | "slack"
  | "feishu"
  | "web"
  | "scheduler";

export type NotifyTargetPlatform = Exclude<RuntimePlatform, "scheduler">;

export type LifecycleTrigger =
  | Exclude<RuntimePlatform, "scheduler">
  | "signal"
  | "parent_disconnect";

export function detectPlatformFromChannelId(channelId: string): RuntimePlatform {
  if (channelId.startsWith("telegram-")) return "telegram";
  if (channelId.startsWith("slack-")) return "slack";
  if (channelId.startsWith("feishu-")) return "feishu";
  if (channelId.startsWith("scheduler-")) return "scheduler";
  return "web";
}


export interface LifecycleHandler {
  requestRestart(trigger: LifecycleTrigger): Promise<CommandResult>;
  requestShutdown(trigger: LifecycleTrigger): Promise<CommandResult>;
}

export interface LifecycleInfo {
}

// ---------------------------------------------------------------------------
// Channel & Message
// ---------------------------------------------------------------------------

export interface ChannelAttachment {
  /** Original filename */
  filename: string;
  /** Local path (relative to channel dir) */
  localPath: string;
  /** MIME type if known */
  mimeType?: string;
  /** File size in bytes */
  size?: number;
}

export interface ChannelMessage {
  /** Unique ID within the channel */
  id: string;
  /** Channel/conversation ID */
  channelId: string;
  /** Timestamp (ISO 8601) */
  timestamp: string;
  /** Sender info */
  sender: {
    id: string;
    username: string;
    displayName?: string;
    isBot: boolean;
  };
  /** Message content */
  text: string;
  /** Attachments */
  attachments: ChannelAttachment[];
  /** Is this a direct mention/trigger of the bot? */
  isMention: boolean;
  /** Reply-to message ID (for threaded conversations) */
  replyTo?: string;
  /** Platform-specific metadata */
  metadata?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Session (reserved for future expansion)
// ---------------------------------------------------------------------------

export interface SessionInfo {
  id: string;
  channelId: string;
  createdAt: string;
  lastMessageAt: string;
  messageCount: number;
}

// ---------------------------------------------------------------------------
// Agent
// ---------------------------------------------------------------------------

export interface HandleResult {
  stopReason: string;
  finalText: string;
  errorMessage?: string;
}

export interface RunOptions {
  runId?: string;
  configurationReady?: Promise<void>;
}

export interface AgentExecutionContext {
  runId: string;
  channelId: string;
  jobId?: string;
  triggerType: RuntimePlatform;
}

export type RequestHeadersProvider = (
  context: AgentExecutionContext,
) => Record<string, string> | Promise<Record<string, string>>;

export interface PackAgentOptions {
  apiKey: string;
  rootDir: string;
  workspaceDir?: string;
  provider: string;
  modelId: string;
  baseUrl?: string;
  apiProtocol?: "openai-responses" | "openai-completions";
  reasoning?: boolean;
  runtimeMode?: RuntimeMode;
  requestHeadersProvider?: RequestHeadersProvider;
  hostRequestHeadersEnabled?: boolean;
  hostMcpToolsEnabled?: boolean;
  lifecycleHandler: LifecycleHandler;
}

/**
 * PackAgent interface – platform-agnostic agent layer.
 * Each adapter calls these methods; the agent handles session state internally.
 */
export interface IPackAgent {
  /** Handle an incoming message with streaming events */
  handleMessage(
    adapter: RuntimePlatform,
    channelId: string,
    text: string,
    onEvent: (event: AgentEvent) => void,
    attachments?: ChannelAttachment[],
    options?: RunOptions,
  ): Promise<HandleResult>;

  /** Handle a built-in bot command */
  handleCommand(command: BotCommand, channelId: string): Promise<CommandResult>;

  /** Abort the current run for a channel */
  abort(channelId: string, runId?: string): Promise<boolean>;

  /** Check if a channel is currently running */
  isRunning(channelId: string): boolean;

  /** Dispose the session for a channel */
  dispose(channelId: string): Promise<void>;

  /** Reserved: list all sessions */
  listSessions(): SessionInfo[];

  /** Reserved: restore a historical session */
  restoreSession(sessionId: string): Promise<void>;

  /** Get in-memory active channel IDs */
  getActiveChannelIds(): string[];

  hasAuth(provider: string, type: "api_key" | "oauth"): Promise<boolean>;
  login(provider: string, interaction: AuthInteraction): Promise<void>;
  logout(provider: string): Promise<void>;

  /** Update runtime auth when provider/apiKey changes */
  updateAuth(provider: string, apiKey?: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Agent Events (subset forwarded to adapters)
// ---------------------------------------------------------------------------

export type AgentEvent =
  | { type: "agent_start" }
  | { type: "agent_end"; aborted?: boolean; failed?: boolean }
  | { type: "stream_reset" }
  | { type: "message_start"; role: string }
  | { type: "message_end"; role: string }
  | { type: "text_delta"; delta: string }
  | { type: "thinking_delta"; delta: string }
  | {
    type: "tool_start";
    toolCallId: string;
    toolName: string;
    toolInput: unknown;
  }
  | {
    type: "tool_end";
    toolCallId: string;
    toolName: string;
    isError: boolean;
    result: unknown;
  }
  | {
    type: "file_output";
    filePath: string;
    filename: string;
    mimeType?: string;
    caption?: string;
  };

// ---------------------------------------------------------------------------
// IPC Broadcast
// ---------------------------------------------------------------------------

/** IPC broadcast interface used by platform adapters to notify Electron */
export interface IpcBroadcaster {
  broadcastInbound(
    channelId: string,
    platform: string,
    sender: { id: string; username: string },
    text: string,
  ): void;
  broadcastAgentEvent(channelId: string, event: AgentEvent, runId?: string): void;
}

// ---------------------------------------------------------------------------
// Platform Adapter
// ---------------------------------------------------------------------------

export interface AdapterContext {
  agent: IPackAgent;
  server: Server;
  app: Express;
  rootDir: string;
  lifecycle: LifecycleInfo & LifecycleHandler;
  /** Unified notify function for pushing messages via a named adapter */
  notify?: (adapter: string, channelId: string, text: string) => Promise<void>;
  /** Map of running adapters by name, for cross-adapter access */
  adapterMap?: Map<string, PlatformAdapter>;
  /** IPC broadcaster (desktop mode only) */
  ipcBroadcaster?: IpcBroadcaster;
}

export interface PlatformAdapter {
  /** Adapter name, e.g. "web", "telegram" */
  name: string;

  /** Start the adapter */
  start(ctx: AdapterContext): Promise<void>;

  /** Stop the adapter gracefully */
  stop(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Message Sender (for adapters that support proactive message sending)
// ---------------------------------------------------------------------------

/**
 * Adapter that supports proactive message sending
 * (e.g. pushing scheduled job results to IM channels).
 */
export interface MessageSender {
  /** Send a text message to a specific channel/chat */
  sendMessage(channelId: string, text: string): Promise<void>;
  /** Send a file to a specific channel/chat */
  sendFile?(channelId: string, filePath: string, caption?: string): Promise<void>;
}

/** Type guard to check if an adapter supports proactive message sending */
export function isMessageSender(
  adapter: PlatformAdapter,
): adapter is PlatformAdapter & MessageSender {
  return typeof (adapter as any).sendMessage === "function";
}
