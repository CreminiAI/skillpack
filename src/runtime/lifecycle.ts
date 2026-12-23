import type { Server } from "node:http";

import type {
  CommandResult,
  LifecycleHandler,
  LifecycleInfo,
  LifecycleTrigger,
  PlatformAdapter,
} from "./adapters/types.js";

export const SHUTDOWN_EXIT_CODE = 64;
export const RESTART_EXIT_CODE = 75;
const STOP_TIMEOUT_MS = 4_500;

type StopReason = "restart" | "shutdown";
type ExitFn = (code: number) => never | void;



export class Lifecycle implements LifecycleHandler, LifecycleInfo {
  private readonly server: Server;
  private readonly exitFn: ExitFn;

  private adapters: PlatformAdapter[] = [];
  private shutdownRuntime?: () => Promise<void>;
  private deregister?: () => void;
  private stopReason: StopReason | null = null;

  constructor(server: Server, exitFn: ExitFn = (code) => process.exit(code)) {
    this.server = server;
    this.exitFn = exitFn;

  }

  registerAdapters(adapters: PlatformAdapter[]): void {
    this.adapters = adapters;
  }

  registerRuntime(shutdown: () => Promise<void>, deregister: () => void): void {
    this.shutdownRuntime = shutdown;
    this.deregister = deregister;
  }



  async requestRestart(trigger: LifecycleTrigger): Promise<CommandResult> {
    return this.requestStop("restart", trigger);
  }

  async requestShutdown(trigger: LifecycleTrigger): Promise<CommandResult> {
    return this.requestStop("shutdown", trigger);
  }

  private async requestStop(
    reason: StopReason,
    trigger: LifecycleTrigger,
  ): Promise<CommandResult> {
    if (this.stopReason) {
      const message =
        this.stopReason === "restart"
          ? "Restart already in progress."
          : "Shutdown already in progress.";
      return { success: true, message };
    }

    this.stopReason = reason;
    console.log(`[Lifecycle] ${reason} requested via ${trigger}`);

    setTimeout(() => {
      void this.gracefulStopAndExit(reason);
    }, 50);

    return {
      success: true,
      message: reason === "restart" ? "Restarting..." : "Shutting down...",
    };
  }

  private async gracefulStopAndExit(reason: StopReason): Promise<void> {
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.gracefulStop(),
        new Promise<void>((resolve) => {
          timeout = setTimeout(() => {
            console.warn("[Lifecycle] Graceful stop timed out, forcing exit.");
            resolve();
          }, STOP_TIMEOUT_MS);
        }),
      ]);
    } catch (err) {
      console.error("[Lifecycle] Error during graceful stop:", err);
    } finally {
      clearTimeout(timeout);
      try {
        this.deregister?.();
      } catch (error) {
        console.warn("[Lifecycle] Could not deregister SkillPack:", error);
      }
    }

    const exitCode =
      reason === "restart" ? RESTART_EXIT_CODE : SHUTDOWN_EXIT_CODE;
    this.exitFn(exitCode);
  }

  private async gracefulStop(): Promise<void> {
    for (const adapter of [...this.adapters].reverse()) {
      try {
        await adapter.stop();
      } catch (err) {
        console.error(`[Lifecycle] Failed to stop ${adapter.name}:`, err);
      }
    }

    await this.shutdownRuntime?.();
    if (!this.server.listening) {
      return;
    }

    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }
}
