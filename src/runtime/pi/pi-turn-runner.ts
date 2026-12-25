import { randomUUID } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  AgentSessionEvent,
  ExtensionFactory,
  PromptOptions,
} from "@earendil-works/pi-coding-agent";
import type { AgentEvent, HandleResult } from "../adapters/types.js";
import { sanitizeSystemPromptOptions } from "./pi-prompt-builder.js";
import {
  formatTruncationErrorMessage,
  handleTruncationTurnEnd,
  TruncationGuardState,
} from "./pi-truncation-guard.js";

const ABORT_SETTLE_TIMEOUT_MS = 1_500;
const FORBIDDEN_REQUEST_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "host",
  "content-length",
  "content-type",
  "connection",
  "transfer-encoding",
  "session-id",
  "x-session-id",
]);

export function sanitizeRequestHeaders(
  input: Record<string, string>,
): Record<string, string> {
  const output = new Map<string, string>();
  let totalBytes = 0;
  for (const [name, value] of Object.entries(input)) {
    if (output.size >= 20) break;
    const normalizedName = name.trim();
    if (
      !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(normalizedName) ||
      FORBIDDEN_REQUEST_HEADERS.has(normalizedName.toLowerCase()) ||
      typeof value !== "string" ||
      /[\x00-\x1f\x7f]/.test(value)
    )
      continue;
    const bytes = Buffer.byteLength(normalizedName) + Buffer.byteLength(value);
    if (totalBytes + bytes > 8 * 1024) continue;
    output.set(normalizedName, value);
    totalBytes += bytes;
  }
  return Object.fromEntries(output);
}

export class RunHandle {
  private readonly controller = new AbortController();
  private resolveCompletion: () => void = () => {};
  private readonly completion = new Promise<void>((resolve) => {
    this.resolveCompletion = resolve;
  });
  private started = false;
  private sealed = false;
  private cancellation?: Promise<void>;
  readonly signal = this.controller.signal;
  readonly truncationGuard = new TruncationGuardState();
  headers: Record<string, string> = {};

  constructor(
    private readonly onEvent: (event: AgentEvent) => void,
    readonly runId: string = randomUUID(),
  ) {}

  emit(event: AgentEvent): void {
    if (this.sealed || this.signal.aborted) return;
    if (event.type === "agent_start") {
      if (this.started) return;
      this.started = true;
    }
    this.onEvent(event);
  }

  async waitFor<T>(pending: Promise<T>): Promise<T> {
    let onAbort = () => {};
    const abort = new Promise<never>((_, reject) => {
      onAbort = () => reject(this.signal.reason);
      if (this.signal.aborted) onAbort();
      else this.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const result = await Promise.race([pending, abort]);
      this.signal.throwIfAborted();
      return result;
    } finally {
      this.signal.removeEventListener("abort", onAbort);
    }
  }

  async abort(): Promise<boolean> {
    if (this.sealed) return false;
    this.controller.abort();
    this.cancellation ??= this.waitForClose();
    await this.cancellation;
    return true;
  }

  private async waitForClose(): Promise<void> {
    const timeout = setTimeout(() => this.finish(), ABORT_SETTLE_TIMEOUT_MS);
    try {
      await this.completion;
    } finally {
      clearTimeout(timeout);
    }
  }

  finish(failed = false, aborted = this.signal.aborted): void {
    if (this.sealed) return;
    this.sealed = true;
    try {
      if (this.started) {
        this.onEvent({
          type: "agent_end",
          ...(aborted ? { aborted: true } : {}),
          ...(failed ? { failed: true } : {}),
        });
      }
    } finally {
      this.resolveCompletion();
    }
  }
}

export function runExtension(
  activeRun: () => RunHandle | null,
): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", (event, ctx) => {
      // Pi catches extension exceptions. Its abort guard runs before provider dispatch.
      if (activeRun()?.signal.aborted) {
        ctx.abort();
        return;
      }
      sanitizeSystemPromptOptions(event.systemPromptOptions);
    });
    pi.on("before_provider_headers", ({ headers }, ctx) => {
      const run = activeRun();
      if (run?.signal.aborted) ctx.abort();
      else if (run) Object.assign(headers, run.headers);
    });
    pi.on("turn_end", (event, ctx) => {
      const run = activeRun();
      if (!run || run.signal.aborted) return;
      return handleTruncationTurnEnd(
        event,
        run.truncationGuard,
        ctx.model?.contextWindow,
      );
    });
  };
}

export async function runPiTurn(
  session: AgentSession,
  run: RunHandle,
  prompt: string,
  options: PromptOptions,
): Promise<HandleResult> {
  let attemptHasDeltas = false;
  let assistantStarted = false;
  let aborted = false;
  let lastAssistant: AssistantMessage | undefined;
  const committedText: string[] = [];

  const startAssistant = () => {
    if (!assistantStarted)
      run.emit({ type: "message_start", role: "assistant" });
    assistantStarted = true;
  };
  const resetAttempt = () => {
    if (attemptHasDeltas) run.emit({ type: "stream_reset" });
    attemptHasDeltas = false;
    assistantStarted = false;
  };
  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    if (run.signal.aborted) return;
    switch (event.type) {
      case "agent_start":
        run.emit({ type: "agent_start" });
        if (process.env.SKILLPACK_DEBUG_PROMPTS === "1") {
          console.log("[PackAgent] System prompt:\n", session.systemPrompt);
        }
        break;
      case "message_start":
        if (event.message.role === "user")
          run.emit({ type: "message_start", role: "user" });
        break;
      case "message_update": {
        const delta = event.assistantMessageEvent;
        if (delta?.type === "text_delta" || delta?.type === "thinking_delta") {
          startAssistant();
          attemptHasDeltas = true;
          run.emit({ type: delta.type, delta: delta.delta });
        }
        break;
      }
      case "message_end": {
        const message = event.message;
        if (message.role === "assistant" && "stopReason" in message) {
          lastAssistant = message;
          if (
            message.stopReason === "error" ||
            message.stopReason === "aborted"
          )
            break;
          startAssistant();
          committedText.push(
            message.content
              .flatMap((part) => (part.type === "text" ? [part.text] : []))
              .join(""),
          );
          attemptHasDeltas = false;
          assistantStarted = false;
          run.emit({ type: "message_end", role: "assistant" });
        } else if (message.role === "user") {
          run.emit({ type: "message_end", role: "user" });
        }
        break;
      }
      case "tool_execution_start":
        run.emit({
          type: "tool_start",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          toolInput: event.args,
        });
        break;
      case "tool_execution_end":
        run.emit({
          type: "tool_end",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          isError: event.isError,
          result: event.result,
        });
        break;
      case "auto_retry_start":
        resetAttempt();
        break;
      case "compaction_end":
        if (event.willRetry) resetAttempt();
        break;
      case "agent_settled":
        aborted = event.aborted;
        break;
    }
  });
  const onAbort = () => {
    void session
      .abort()
      .catch((error) => console.warn("[PackAgent] Abort failed:", error));
  };
  run.signal.addEventListener("abort", onAbort, { once: true });
  try {
    run.signal.throwIfAborted();
    await session.prompt(prompt, options);
    const finalText = committedText.join("");
    if (aborted || run.signal.aborted)
      return { stopReason: "aborted", finalText };
    const stopReason = lastAssistant?.stopReason ?? "unknown";
    if (stopReason === "error") {
      resetAttempt();
      return {
        stopReason,
        finalText,
        errorMessage: lastAssistant?.errorMessage || "Model request failed.",
      };
    }
    if (stopReason === "length" || run.truncationGuard.tripped) {
      return {
        stopReason: "length",
        finalText,
        errorMessage: formatTruncationErrorMessage(run.truncationGuard),
      };
    }
    if (
      lastAssistant &&
      !finalText.trim() &&
      !lastAssistant.content.some(
        (part) => part.type === "toolCall" || part.type === "thinking",
      )
    ) {
      return {
        stopReason,
        finalText,
        errorMessage:
          "Assistant returned no visible output. Check the server logs for details.",
      };
    }
    return { stopReason, finalText };
  } finally {
    run.signal.removeEventListener("abort", onAbort);
    unsubscribe();
  }
}
