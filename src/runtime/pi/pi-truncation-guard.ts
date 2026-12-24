import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  BoundaryResult,
  SessionBoundaryDraft,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";

export const MAX_CONSECUTIVE_TRUNCATIONS = 2;
export const CONTEXT_EXHAUSTION_RATIO = 0.9;
export const TRUNCATED_ARG_COLLAPSE_THRESHOLD_CHARS = 2_000;
export const TRUNCATION_GUIDANCE_CUSTOM_TYPE = "skillpack_truncation_guidance";

const PRESERVED_ARG_KEYS = [
  "path",
  "filePath",
  "file_path",
  "target",
  "command",
  "name",
  "title",
] as const;
const MAX_PRESERVED_ARG_VALUE_CHARS = 200;
const FILE_WRITE_TOOL_NAMES = new Set(["write", "save_app_html"]);

export type TruncationTripReason = "consecutive_limit" | "context_exhausted";

export class TruncationGuardState {
  consecutiveTruncations = 0;
  tripped = false;
  tripReason?: TruncationTripReason;
  truncatedToolNames: string[] = [];

  reset(): void {
    this.consecutiveTruncations = 0;
    this.tripped = false;
    this.tripReason = undefined;
    this.truncatedToolNames = [];
  }
}

export interface TruncationGuardHolder {
  readonly truncationGuard: TruncationGuardState;
}

function getTotalInputTokens(message: AssistantMessage): number {
  const usage = message.usage;
  if (!usage) return 0;
  return (
    (usage.input || 0) +
    (usage.cacheRead || 0) +
    (usage.cacheWrite || 0)
  );
}

export function isContextExhausted(
  message: AssistantMessage,
  contextWindow?: number,
): boolean {
  if (!contextWindow || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return false;
  }
  const inputTokens = getTotalInputTokens(message);
  if (inputTokens <= 0) return false;
  return inputTokens >= Math.floor(contextWindow * CONTEXT_EXHAUSTION_RATIO);
}

function collapseOversizedArguments(
  args: ToolCall["arguments"],
): { changed: boolean; arguments: ToolCall["arguments"] } {
  let serializedLength = 0;
  try {
    serializedLength = JSON.stringify(args).length;
  } catch {
    return { changed: false, arguments: args };
  }
  if (serializedLength <= TRUNCATED_ARG_COLLAPSE_THRESHOLD_CHARS) {
    return { changed: false, arguments: args };
  }

  const collapsed: ToolCall["arguments"] = {};
  for (const key of PRESERVED_ARG_KEYS) {
    const value = args[key];
    if (
      typeof value === "string" &&
      value.length > 0 &&
      value.length <= MAX_PRESERVED_ARG_VALUE_CHARS
    ) {
      collapsed[key] = value;
    }
  }
  collapsed._truncated = true;
  collapsed.originalChars = serializedLength;
  return { changed: true, arguments: collapsed };
}

/**
 * Collapse oversized arguments inside truncated tool calls so subsequent turns
 * keep valid tool call IDs while avoiding re-sending tens of thousands of
 * broken characters back into the context window.
 */
export function collapseTruncatedAssistantContent(
  content: AssistantMessage["content"],
): { changed: boolean; content: AssistantMessage["content"] } {
  let changed = false;
  const nextContent = content.map((part) => {
    if (part.type !== "toolCall") return part;
    const collapsed = collapseOversizedArguments(part.arguments);
    if (!collapsed.changed) return part;
    changed = true;
    return {
      ...part,
      arguments: collapsed.arguments,
    };
  });
  return { changed, content: nextContent };
}

export function buildTruncationGuidance(toolCalls: readonly ToolCall[]): string {
  const names = toolCalls.map((call) => call.name);
  const includesFileWrite = names.some((name) =>
    FILE_WRITE_TOOL_NAMES.has(name),
  );
  if (includesFileWrite) {
    return [
      "The previous file-writing tool call hit the output token limit before finishing and was not executed.",
      "Do NOT rewrite the entire large file in a single `write` call again.",
      "Instead, downgrade to incremental writing:",
      "1. Use `write` to create a compact, valid skeleton first (layout shell, core styles, and clear placeholder sections).",
      "2. Use multiple small, focused `edit` calls to fill in each functional module step by step.",
      "3. Once all sections are complete, run final save/validation (such as `save_app_html` for `app.html`).",
    ].join("\n");
  }

  const toolList = [...new Set(names)].filter(Boolean).join(", ");
  const scope = toolList ? ` (${toolList})` : "";
  return [
    `The previous tool call${scope} hit the output token limit before finishing and was not executed.`,
    "Do not repeat the same oversized tool payload.",
    "Reduce the payload size or split the work into smaller sequential tool calls.",
  ].join("\n");
}

export function handleTruncationTurnEnd(
  event: TurnEndEvent,
  guard: TruncationGuardState,
  contextWindow?: number,
): BoundaryResult | undefined {
  if (event.message.role !== "assistant") return undefined;
  const message = event.message as AssistantMessage;

  if (message.stopReason !== "length") {
    guard.consecutiveTruncations = 0;
    return undefined;
  }

  const toolCalls = message.content.filter(
    (part): part is ToolCall => part.type === "toolCall",
  );
  guard.consecutiveTruncations += 1;
  guard.truncatedToolNames = toolCalls.map((call) => call.name);

  if (toolCalls.length === 0) {
    // Pure text truncation ends the turn naturally without another tool loop.
    return undefined;
  }

  const entries: SessionBoundaryDraft[] = [];
  const collapsed = collapseTruncatedAssistantContent(message.content);
  if (collapsed.changed) {
    entries.push({
      type: "context_edit",
      targetId: event.messageEntryId,
      replacement: { content: collapsed.content },
    });
  }

  if (isContextExhausted(message, contextWindow)) {
    guard.tripped = true;
    guard.tripReason = "context_exhausted";
    return entries.length > 0 ? { entries } : undefined;
  }

  if (guard.consecutiveTruncations >= MAX_CONSECUTIVE_TRUNCATIONS) {
    guard.tripped = true;
    guard.tripReason = "consecutive_limit";
    return entries.length > 0 ? { entries } : undefined;
  }

  entries.push({
    type: "custom_message",
    customType: TRUNCATION_GUIDANCE_CUSTOM_TYPE,
    content: buildTruncationGuidance(toolCalls),
    display: false,
  });
  return { entries };
}

/**
 * Wrap `session.agent.finishTurn` after Pi installs its own boundary hook so a
 * tripped truncation guard can end the tool loop cleanly without polluting the
 * `aborted` cancellation state.
 */
export function installTruncationFinishTurnGuard(
  session: AgentSession,
  activeRun: () => TruncationGuardHolder | null,
): void {
  const previousFinishTurn = session.agent.finishTurn;
  session.agent.finishTurn = async (turn, signal) => {
    const decision = (await previousFinishTurn?.(turn, signal)) ?? undefined;
    if (decision?.action === "end") return decision;
    if (activeRun()?.truncationGuard.tripped) {
      return { action: "end" };
    }
    return decision;
  };
}

export function formatTruncationErrorMessage(
  guard: TruncationGuardState,
): string {
  if (guard.tripped && guard.tripReason === "context_exhausted") {
    return "Model output was truncated because the conversation approached the model context window limit. Start a new conversation or break the task into smaller steps.";
  }
  if (guard.tripped) {
    return `Model output hit the token limit ${guard.consecutiveTruncations} times in a row and stopped to prevent an infinite retry loop. Please ask the assistant to continue in smaller steps.`;
  }
  return "Model response was truncated because it reached the output token limit. Ask the assistant to continue if needed.";
}
