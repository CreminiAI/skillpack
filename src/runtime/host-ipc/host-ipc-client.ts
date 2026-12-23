import { randomUUID } from "node:crypto";
export type HostIpcRequestType =
  | "channel_session_cleared"
  | "get_request_headers"
  | "get_mcp_tool_definitions"
  | "execute_mcp_tool";

type HostIpcResultMessage = {
  id: string;
  type: "result";
  data: unknown;
};

type HostIpcErrorMessage = {
  id: string;
  type: "error";
  message: string;
};

type HostIpcResponseMessage = HostIpcResultMessage | HostIpcErrorMessage;

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

export interface HostIpcTransport {
  connected?: boolean;
  send?: (message: unknown) => boolean;
  on(event: "message", listener: (message: unknown) => void): unknown;
  off(event: "message", listener: (message: unknown) => void): unknown;
}

export interface HostIpcClientOptions {
  timeoutMs?: number;
}

export interface HostIpcRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export class HostIpcRequestTimeoutError extends Error {
  constructor(type: HostIpcRequestType) {
    super(`Host IPC request timed out: ${type}`);
    this.name = "HostIpcRequestTimeoutError";
  }
}

export interface ChannelSessionClearedInput {
  channelId: string;
}

export interface RequestHeadersInput {
  runId: string;
  channelId: string;
  jobId?: string;
  triggerType: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export class HostIpcClient {
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private readonly timeoutMs: number;
  private disposed = false;

  constructor(
    private readonly transport: HostIpcTransport = process as unknown as HostIpcTransport,
    options: HostIpcClientOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 30 * 60 * 1000;
    this.transport.on("message", this.handleMessage);
  }

  isAvailable(): boolean {
    return (
      !this.disposed && typeof this.transport.send === "function" &&
      this.transport.connected !== false
    );
  }

  async notifyChannelSessionCleared(
    input: ChannelSessionClearedInput,
  ): Promise<void> {
    if (!this.isAvailable()) {
      return;
    }

    await this.request("channel_session_cleared", input, { timeoutMs: 20_000 });
  }

  async getRequestHeaders(
    input: RequestHeadersInput,
    signal?: AbortSignal,
  ): Promise<Record<string, string>> {
    if (!this.isAvailable()) {
      return {};
    }

    const data = await this.request("get_request_headers", { context: input }, { timeoutMs: 20_000, signal });
    if (!isObject(data)) {
      return {};
    }

    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(data)) {
      if (typeof value === "string") {
        headers[name] = value;
      }
    }
    return headers;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }

    this.disposed = true;
    this.transport.off("message", this.handleMessage);
    this.rejectAllPending(new Error("Host IPC client disposed"));
  }

  request(
    type: HostIpcRequestType,
    payload?: object,
    options: HostIpcRequestOptions = {},
  ): Promise<unknown> {
    const { signal } = options;
    signal?.throwIfAborted();
    if (!this.isAvailable()) {
      throw new Error("Host IPC channel is not available");
    }

    const id = randomUUID();
    const request = {
      id,
      type,
      ...(payload || {}),
    };

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.pendingRequests.delete(id);
        clearTimeout(timer);
        reject(signal?.reason);
      };
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      const timer = setTimeout(() => {
        cleanup();
        this.pendingRequests.delete(id);
        reject(new HostIpcRequestTimeoutError(type));
      }, options.timeoutMs ?? this.timeoutMs);

      this.pendingRequests.set(id, {
        resolve: (data) => { cleanup(); resolve(data); },
        reject: (error) => { cleanup(); reject(error); },
        timer,
      });
      signal?.addEventListener("abort", onAbort, { once: true });

      try {
        this.transport.send!(request);
      } catch (error) {
        cleanup();
        clearTimeout(timer);
        this.pendingRequests.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private readonly handleMessage = (message: unknown) => {
    if (!isObject(message)) {
      return;
    }

    const payload = message as HostIpcResponseMessage;
    if (
      typeof payload.id !== "string" ||
      (payload.type !== "result" && payload.type !== "error")
    ) {
      return;
    }

    const pending = this.pendingRequests.get(payload.id);
    if (!pending) {
      return;
    }

    clearTimeout(pending.timer);
    this.pendingRequests.delete(payload.id);

    if (payload.type === "error") {
      pending.reject(new Error(payload.message));
      return;
    }

    pending.resolve(payload.data);
  };

  private rejectAllPending(error: Error): void {
    for (const [id, pending] of this.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pendingRequests.delete(id);
    }
  }
}
