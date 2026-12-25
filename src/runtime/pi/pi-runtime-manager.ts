import {
  InMemoryCredentialStore,
  type AuthInteraction,
  type AuthOperationOptions,
  type Credential,
  type CredentialStore,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { PackAgentOptions } from "../adapters/types.js";
import {
  ConfigFileStore,
  isConfigObject,
} from "../config/config-file-store.js";
import { registerGatewayModel } from "./pi-model-resolver.js";

class ConfigCredentialStore implements CredentialStore {
  private readonly store: ConfigFileStore;

  constructor(rootDir: string) {
    this.store = new ConfigFileStore(rootDir);
  }

  private credential(value: unknown): Credential | undefined {
    if (
      isConfigObject(value) &&
      (value.type === "oauth" || value.type === "api_key")
    ) {
      return value as Credential;
    }
    return undefined;
  }

  async read(providerId: string, { signal }: AuthOperationOptions = {}) {
    signal?.throwIfAborted();
    const auth = this.store.read()._auth;
    return isConfigObject(auth) ? this.credential(auth[providerId]) : undefined;
  }

  async list({ signal }: AuthOperationOptions = {}) {
    signal?.throwIfAborted();
    const auth = this.store.read()._auth;
    if (!isConfigObject(auth)) return [];
    return Object.entries(auth).flatMap(([providerId, value]) => {
      const credential = this.credential(value);
      return credential ? [{ providerId, type: credential.type }] : [];
    });
  }

  modify(
    providerId: string,
    update: (
      current: Credential | undefined,
    ) => Promise<Credential | undefined>,
    { signal }: AuthOperationOptions = {},
  ) {
    return this.store.modify(async (config) => {
      const auth = isConfigObject(config._auth) ? config._auth : {};
      const current = this.credential(auth[providerId]);
      const next = await update(current);
      // An OAuth refresh that already received a rotated token must finish writing it.
      if (next) config._auth = { ...auth, [providerId]: next };
      return next ?? current;
    }, signal);
  }

  delete(providerId: string, { signal }: AuthOperationOptions = {}) {
    return this.store.modify((config) => {
      if (isConfigObject(config._auth)) delete config._auth[providerId];
    }, signal);
  }
}

export function isolateEmbeddedEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): void {
  for (const name of Object.keys(env)) {
    const key = name.toUpperCase();
    if (key === "SKILLPACK_API_KEY") continue;
    if (
      /(?:_API_KEYS?|_AUTH_TOKEN)$/.test(key) ||
      /^AWS_/.test(key) ||
      /^(GOOGLE_APPLICATION_CREDENTIALS|HF_TOKEN|GH_TOKEN|GITHUB_TOKEN|COPILOT_GITHUB_TOKEN)$/.test(
        key,
      )
    ) {
      delete env[name];
    }
  }
  env.PI_OFFLINE = "1";
}

export class PiRuntimeManager {
  readonly embedded: boolean;
  private runtimePromise?: Promise<ModelRuntime>;
  private authUpdate = Promise.resolve();
  private keyProvider?: string;
  private hostToken: string;

  constructor(private readonly options: PackAgentOptions) {
    this.embedded = options.runtimeMode === "embedded";
    this.hostToken = options.apiKey.trim();
  }

  initialize(): Promise<ModelRuntime> {
    return (this.runtimePromise ??= this.create());
  }

  private async create(): Promise<ModelRuntime> {
    if (this.embedded) isolateEmbeddedEnvironment();
    const runtime = await ModelRuntime.create(
      this.embedded
        ? {
            credentials: new InMemoryCredentialStore(),
            modelsPath: null,
            allowModelNetwork: false,
            refreshOnCreate: false,
          }
        : { credentials: new ConfigCredentialStore(this.options.rootDir) },
    );
    try {
      const { provider, baseUrl } = this.options;
      const original = runtime.getProvider(provider);
      if (this.embedded && (original ? !original.auth.apiKey : !baseUrl)) {
        throw new Error(
          `Embedded provider "${provider}" must support API key authentication.`,
        );
      }
      if (baseUrl) registerGatewayModel(runtime, { ...this.options, baseUrl });
      const configured = runtime.getProvider(provider);
      if (this.embedded && configured) {
        // Preserve the SDK's transport while restricting auth to the injected key.
        runtime.registerNativeProvider({
          id: provider,
          name: configured.name,
          baseUrl: configured.baseUrl,
          getModels: () => configured.getModels(),
          stream: (model, context, options) =>
            configured.stream(model, context, options),
          streamSimple: (model, context, options) =>
            configured.streamSimple(model, context, options),
          auth: {
            apiKey: {
              name: "Frevana host token",
              resolve: async ({ credential }) =>
                credential?.key
                  ? { auth: { apiKey: credential.key } }
                  : undefined,
            },
          },
        });
      }
      if (this.hostToken && configured?.auth.apiKey) {
        await runtime.setRuntimeApiKey(provider, this.hostToken);
        this.keyProvider = provider;
      }
      return runtime;
    } catch (error) {
      await runtime.dispose();
      throw error;
    }
  }

  private queueAuthUpdate(
    update: (runtime: ModelRuntime) => Promise<void>,
  ): Promise<void> {
    const pending = this.authUpdate
      .catch(() => undefined)
      .then(async () => update(await this.initialize()));
    this.authUpdate = pending;
    return pending;
  }

  updateAuth(provider: string, apiKey?: string): Promise<void> {
    return this.queueAuthUpdate(async (runtime) => {
      if (this.embedded && provider !== this.options.provider) {
        throw new Error(
          "Changing the embedded model provider requires a runtime restart.",
        );
      }
      const key = apiKey?.trim() ?? "";
      if (this.embedded) this.hostToken = key;
      if (this.keyProvider && (this.keyProvider !== provider || !key)) {
        await runtime.removeRuntimeApiKey(this.keyProvider);
        this.keyProvider = undefined;
      }
      if (key && runtime.getProvider(provider)?.auth.apiKey) {
        await runtime.setRuntimeApiKey(provider, key);
        this.keyProvider = provider;
      }
    });
  }

  async prepareRequest(): Promise<ModelRuntime> {
    const runtime = await this.initialize();
    await this.authUpdate;
    if (this.embedded && !this.hostToken) {
      throw new Error(
        "A Frevana host token is required to run the embedded agent.",
      );
    }
    return runtime;
  }

  async hasAuth(provider: string, type: "oauth" | "api_key"): Promise<boolean> {
    const runtime = await this.initialize();
    return (await runtime.checkAuth(provider))?.type === type;
  }

  async login(provider: string, interaction: AuthInteraction): Promise<void> {
    if (this.embedded)
      throw new Error("OAuth is only available in standalone mode.");
    await this.queueAuthUpdate(async (runtime) => {
      if (this.keyProvider) {
        await runtime.removeRuntimeApiKey(this.keyProvider);
        this.keyProvider = undefined;
      }
    });
    await (await this.initialize()).login(provider, "oauth", interaction);
  }

  async logout(provider: string): Promise<void> {
    if (this.embedded)
      throw new Error("OAuth is only available in standalone mode.");
    await (await this.initialize()).logout(provider);
  }

  async dispose(): Promise<void> {
    await this.authUpdate.catch(() => undefined);
    await (await this.runtimePromise)?.dispose();
  }
}
