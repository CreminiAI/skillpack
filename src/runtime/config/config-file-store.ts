import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import lockfile from "proper-lockfile";

export function isConfigObject(
  value: unknown,
): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export class ConfigFileStore {
  private readonly configPath: string;

  constructor(rootDir: string) {
    this.configPath = path.resolve(rootDir, "data", "config.json");
  }

  read(): Record<string, unknown> {
    try {
      const parsed: unknown = JSON.parse(
        fs.readFileSync(this.configPath, "utf-8"),
      );
      if (!isConfigObject(parsed))
        throw new Error("Runtime config must be an object");
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }

  async modify<T>(
    change: (config: Record<string, unknown>) => T | Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const directory = path.dirname(this.configPath);
    await fs.promises.mkdir(directory, { recursive: true });
    const configPath = path.join(
      await fs.promises.realpath(directory),
      "config.json",
    );
    // The desktop's offline writer takes the same config.json.lock before reading.
    const release = await lockfile.lock(configPath, {
      realpath: false,
      retries: { retries: 25, factor: 1, minTimeout: 100 },
    });
    try {
      signal?.throwIfAborted();
      const config = this.read();
      const before = JSON.stringify(config, null, 2);
      const result = await change(config);
      const next = JSON.stringify(config, null, 2);
      if (next !== before) {
        const temporaryPath = `${configPath}.${randomUUID()}.tmp`;
        try {
          await fs.promises.writeFile(temporaryPath, `${next}\n`, {
            mode: 0o600,
            flag: "wx",
          });
          await fs.promises.rename(temporaryPath, configPath);
        } finally {
          await fs.promises.rm(temporaryPath, { force: true });
        }
      }
      return result;
    } finally {
      await release();
    }
  }
}
