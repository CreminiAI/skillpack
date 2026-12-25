import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { PackAgentOptions } from "../adapters/types.js";

const GATEWAY_MAX_OUTPUT_TOKENS = 16_384;
type GatewayOptions = Pick<
  PackAgentOptions,
  "provider" | "modelId" | "apiProtocol" | "reasoning"
>;

export function createGatewayModel(
  options: GatewayOptions,
  catalogModel?: Model<Api>,
) {
  const api = options.apiProtocol ?? "openai-completions";
  const sameProtocol = catalogModel?.api === api;
  return {
    id: options.modelId,
    name: catalogModel?.name ?? options.modelId,
    api,
    reasoning: options.reasoning ?? catalogModel?.reasoning ?? false,
    input:
      catalogModel?.input ?? (["text", "image"] as Array<"text" | "image">),
    cost: catalogModel?.cost ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    contextWindow: catalogModel?.contextWindow ?? 128_000,
    maxTokens: Math.min(
      catalogModel?.maxTokens ?? GATEWAY_MAX_OUTPUT_TOKENS,
      GATEWAY_MAX_OUTPUT_TOKENS,
    ),
    thinkingLevelMap: sameProtocol ? catalogModel.thinkingLevelMap : undefined,
    compat: {
      ...(sameProtocol ? catalogModel.compat : undefined),
      supportsStrictMode: false,
      ...(api === "openai-responses"
        ? {
            supportsAdditionalTools: false,
            supportsToolSearch: false,
            supportsMaxOutputTokens: false,
          }
        : {}),
    },
  };
}

export function registerGatewayModel(
  runtime: ModelRuntime,
  options: GatewayOptions & { baseUrl: string },
): void {
  const catalogModel = runtime.getModelOfType(
    "chat",
    options.provider,
    options.modelId,
  );
  runtime.registerProvider(options.provider, {
    baseUrl: options.baseUrl,
    models: [createGatewayModel(options, catalogModel)],
  });
}
