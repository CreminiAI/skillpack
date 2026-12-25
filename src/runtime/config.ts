import { ConfigFileStore, isConfigObject } from "./config/config-file-store.js";

// ---------------------------------------------------------------------------
// Provider Metadata
// ---------------------------------------------------------------------------

export interface ProviderMeta {
  label: string;
  defaultModelId: string;
  authType: "api_key" | "oauth";
  /** Environment variable name for API key fallback (api_key mode only) */
  envKey?: string;
  /** Input placeholder hint (api_key mode only) */
  placeholder?: string;
  /** Custom base URL placeholder hint (providers that support proxying only) */
  baseUrlPlaceholder?: string;
  /** OAuth provider ID registered in SDK (oauth mode only) */
  oauthProviderId?: string;
  /** Whether this provider supports custom base URL (for proxying) */
  supportsBaseUrl: boolean;
}

export const SUPPORTED_PROVIDERS: Record<string, ProviderMeta> = {
  openai: {
    label: "OpenAI",
    defaultModelId: "gpt-5.4",
    authType: "api_key",
    envKey: "OPENAI_API_KEY",
    placeholder: "sk-proj-...",
    baseUrlPlaceholder: "https://api.openai.com/v1",
    supportsBaseUrl: true,
  },
  anthropic: {
    label: "Anthropic",
    defaultModelId: "claude-opus-4-6",
    authType: "api_key",
    envKey: "ANTHROPIC_API_KEY",
    placeholder: "sk-ant-api03-...",
    baseUrlPlaceholder: "https://api.anthropic.com",
    supportsBaseUrl: true,
  },
  google: {
    label: "Google (Gemini)",
    defaultModelId: "gemini-2.5-pro",
    authType: "api_key",
    envKey: "GOOGLE_API_KEY",
    placeholder: "AIza...",
    supportsBaseUrl: false,
  },
  "openai-codex": {
    label: "OpenAI Codex",
    defaultModelId: "gpt-5.4",
    authType: "oauth",
    oauthProviderId: "openai-codex",
    supportsBaseUrl: false,
  },
};

// ---------------------------------------------------------------------------
// Data Config
// ---------------------------------------------------------------------------

export interface DataConfig {
  apiKey?: string;
  provider?: string;
  baseUrl?: string;
  modelId?: string;
  apiProtocol?: "openai-responses" | "openai-completions";
  reasoning?: boolean;
  adapters?: {
    telegram?: { token?: string };
    slack?: {
      botToken?: string;
      appToken?: string;
    };
    feishu?: {
      appId?: string;
      appSecret?: string;
      domain?: "feishu" | "lark";
    };
    [key: string]: any;
  };
  [key: string]: unknown;
}

export type RuntimeMode = "embedded" | "standalone";

export const SKILLPACK_RUNTIME_ENV = {
  apiKey: "SKILLPACK_API_KEY",
  provider: "SKILLPACK_PROVIDER",
  baseUrl: "SKILLPACK_BASE_URL",
  modelId: "SKILLPACK_MODEL_ID",
  apiProtocol: "SKILLPACK_API_PROTOCOL",
  reasoning: "SKILLPACK_REASONING",
} as const;

const TRUE_ENV_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_ENV_VALUES = new Set(["0", "false", "no", "off"]);

function hasEnvOverride(env: NodeJS.ProcessEnv, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(env, key);
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed || undefined;
}

function parseBooleanEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }

  const normalized = value.trim().toLowerCase();
  if (TRUE_ENV_VALUES.has(normalized)) {
    return true;
  }
  if (FALSE_ENV_VALUES.has(normalized)) {
    return false;
  }
  return undefined;
}

function normalizeFeishuAdapterConfig(
  value: unknown,
): { appId?: string; appSecret?: string; domain?: "feishu" | "lark" } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  const raw = value as Record<string, unknown>;

  return {
    appId: typeof raw.appId === "string" ? raw.appId : undefined,
    appSecret: typeof raw.appSecret === "string" ? raw.appSecret : undefined,
    domain: raw.domain === "lark" ? "lark" : "feishu",
  };
}

function normalizeDataConfig(value: unknown): DataConfig {
  if (!isConfigObject(value)) return {};
  const { _auth, apiKey, provider, baseUrl, modelId, apiProtocol, reasoning, adapters, ...extra } = value;
  const normalized: DataConfig = {
    ...extra,
    apiKey: typeof apiKey === "string" ? apiKey : undefined,
    provider: typeof provider === "string" ? provider : undefined,
    baseUrl: typeof baseUrl === "string" ? baseUrl : undefined,
    modelId: typeof modelId === "string" ? modelId : undefined,
    apiProtocol: apiProtocol === "openai-responses" || apiProtocol === "openai-completions"
      ? apiProtocol
      : undefined,
    reasoning: typeof reasoning === "boolean" ? reasoning : undefined,
  };
  if (isConfigObject(adapters)) {
    normalized.adapters = { ...adapters };
    const feishu = normalizeFeishuAdapterConfig(adapters.feishu);
    if (feishu) normalized.adapters.feishu = feishu;
  }
  return normalized;
}

export function resolveRuntimeConfig(
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
  mode: RuntimeMode = env.SKILLPACK_RUNTIME_MODE === "embedded" ? "embedded" : "standalone",
): DataConfig {
  const normalized = normalizeDataConfig(value);
  let { apiKey = "", provider = "openai", baseUrl = "" } = normalized;
  let { apiProtocol, reasoning, modelId } = normalized;

  if (mode === "embedded") {
    apiKey = env.FREVANA_TOKEN ?? env.SKILLPACK_API_KEY ?? "";
  } else if (!apiKey && SUPPORTED_PROVIDERS[provider]?.authType !== "oauth") {
    if (env.OPENAI_API_KEY) {
      apiKey = env.OPENAI_API_KEY;
      provider = "openai";
    } else if (env.ANTHROPIC_API_KEY) {
      apiKey = env.ANTHROPIC_API_KEY;
      provider = "anthropic";
    } else if (env.GOOGLE_API_KEY) {
      apiKey = env.GOOGLE_API_KEY;
      provider = "google";
    }
  }

  if (mode === "standalone" && hasEnvOverride(env, SKILLPACK_RUNTIME_ENV.apiKey)) {
    apiKey = env[SKILLPACK_RUNTIME_ENV.apiKey] ?? "";
  }

  if (hasEnvOverride(env, SKILLPACK_RUNTIME_ENV.provider)) {
    const providerOverride = normalizeOptionalString(env[SKILLPACK_RUNTIME_ENV.provider]);
    if (providerOverride) {
      provider = providerOverride;
    }
  }

  if (hasEnvOverride(env, SKILLPACK_RUNTIME_ENV.baseUrl)) {
    baseUrl = env[SKILLPACK_RUNTIME_ENV.baseUrl] ?? "";
  }

  if (hasEnvOverride(env, SKILLPACK_RUNTIME_ENV.modelId)) {
    modelId = normalizeOptionalString(env[SKILLPACK_RUNTIME_ENV.modelId]);
  }

  if (hasEnvOverride(env, SKILLPACK_RUNTIME_ENV.apiProtocol)) {
    const apiProtocolOverride = env[SKILLPACK_RUNTIME_ENV.apiProtocol];
    if (
      apiProtocolOverride === "openai-responses" ||
      apiProtocolOverride === "openai-completions"
    ) {
      apiProtocol = apiProtocolOverride;
    } else if ((apiProtocolOverride ?? "").trim() === "") {
      apiProtocol = undefined;
    }
  }

  if (hasEnvOverride(env, SKILLPACK_RUNTIME_ENV.reasoning)) {
    const reasoningOverride = parseBooleanEnv(env[SKILLPACK_RUNTIME_ENV.reasoning]);
    if (reasoningOverride !== undefined) {
      reasoning = reasoningOverride;
    }
  }

  return {
    ...normalized,
    apiKey,
    provider,
    baseUrl: baseUrl?.trim() || undefined,
    modelId: modelId?.trim() || undefined,
    apiProtocol,
    reasoning,
  };
}

export class ConfigManager {
  private static instance: ConfigManager;
  private fileConfigData: DataConfig = {};
  private mode: RuntimeMode = "standalone";

  private constructor() {}

  public static getInstance(): ConfigManager {
    if (!ConfigManager.instance) {
      ConfigManager.instance = new ConfigManager();
    }
    return ConfigManager.instance;
  }

  public load(
    rootDir: string,
    mode: RuntimeMode = process.env.SKILLPACK_RUNTIME_MODE === "embedded" ? "embedded" : "standalone",
  ): DataConfig {
    this.mode = mode;
    this.fileConfigData = {};
    try {
      const parsed = new ConfigFileStore(rootDir).read();
      if ("scheduledJobs" in parsed) {
        console.warn(
          '  Warning: data/config.json contains deprecated "scheduledJobs". Move them to job.json at the pack root; the old field is ignored.',
        );
      }
      this.fileConfigData = normalizeDataConfig(parsed);
    } catch (err) {
      console.warn("  Warning: Failed to parse data/config.json:", err);
    }
    return this.getConfig();
  }

  public getConfig(): DataConfig {
    return resolveRuntimeConfig(this.fileConfigData, process.env, this.mode);
  }

  public async save(rootDir: string, updates: Partial<DataConfig>): Promise<void> {
    const store = new ConfigFileStore(rootDir);
    await store.modify((config) => {
      const { _auth, adapters, ...fields } = updates;
      const normalized = normalizeDataConfig(fields);
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) continue;
        const next = normalized[key];
        Object.defineProperty(config, key, {
          value: key === "baseUrl" || key === "modelId"
            ? normalizeOptionalString(typeof next === "string" ? next : undefined)
            : next,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      if (isConfigObject(adapters)) {
        const current = isConfigObject(config.adapters) ? config.adapters : {};
        const merged = { ...current, ...adapters };
        for (const [key, value] of Object.entries(adapters)) {
          if (value == null) delete merged[key];
        }
        config.adapters = merged;
      }
    });
    this.fileConfigData = normalizeDataConfig(store.read());
  }
}

export const configManager = ConfigManager.getInstance();
