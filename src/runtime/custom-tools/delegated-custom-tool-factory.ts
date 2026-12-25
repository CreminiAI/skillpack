import type {
  AgentToolResult,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "@sinclair/typebox";

import type {
  DelegatedCustomToolDefinition,
  DelegatedCustomToolExecutor,
  DelegatedCustomToolResult,
  DelegatedToolRunContextRef,
} from "./delegated-custom-tool.types.js";

function toAgentToolResult(
  result: DelegatedCustomToolResult,
): AgentToolResult<unknown> {
  return {
    content: result.content as AgentToolResult<unknown>["content"],
    details: result.details,
  };
}

export function createDelegatedCustomTools(
  definitions: readonly DelegatedCustomToolDefinition[],
  client: DelegatedCustomToolExecutor,
  runContextRef: DelegatedToolRunContextRef,
): ToolDefinition[] {
  return definitions.map((definition) => ({
    name: definition.name,
    label: definition.label,
    description: definition.description,
    promptSnippet: definition.promptSnippet,
    promptGuidelines: definition.promptGuidelines,
    parameters: definition.parameters as TSchema,
    async execute(toolCallId, params, toolSignal) {
      const runContext = runContextRef.current;
      if (!runContext) {
        throw new Error(
          `Delegated custom tool ${definition.name} is not available outside an active run.`,
        );
      }

      const signal = runContextRef.signal ?? toolSignal;
      signal?.throwIfAborted();
      return toAgentToolResult(
        await client.executeTool({
          toolName: definition.name,
          toolCallId,
          runContext,
          params,
        }, signal),
      );
    },
  }));
}
