import cron from "node-cron";

import type {
  PlatformAdapter,
  AdapterContext,
  IPackAgent,
  AgentEvent,
  IpcBroadcaster,
  RunOptions,
} from "./types.js";
import {
  loadJobFile,
  saveJobFile,
  normalizeScheduledJobConfig,
  type ScheduledJobConfig,
} from "../../job-config.js";
import { hasJobSchedule, normalizeJobCron } from "../../job-schedule.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Disallow path separators and line breaks because ids are reused in route params and channel ids. */
const INVALID_JOB_ID_CHARS = /[\\/\r\n]/;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ManagedJob {
  config: ScheduledJobConfig;
  /** null for manual, disabled or draft jobs */
  task: ReturnType<typeof cron.schedule> | null;
  lastRunAt?: string;
  lastResult?: string;
  lastError?: string;
  /** true while the agent is executing the prompt */
  running: boolean;
  /** true while notification delivery failed on the last run */
  notifyFailed: boolean;
}

export interface JobStatus {
  id: string;
  name: string;
  cron?: string;
  prompt: string;
  promptExamples?: string[];
  notify: { adapter: string; channelId: string };
  enabled: boolean;
  timezone?: string;
  lastRunAt?: string;
  lastError?: string;
  running: boolean;
  notifyFailed: boolean;
}

export type ScheduledJobUpdate = Omit<ScheduledJobConfig, "id" | "name"> & {
  name?: string;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Validate that a timezone string is recognised by the runtime.
 * Returns true if valid, false otherwise.
 */
function isValidTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate a job id with minimal safety constraints:
 * it must be non-empty, reasonably short, and must not contain
 * path separators or line breaks.
 */
function isValidJobId(id: string): boolean {
  return id.length > 0 && id.length <= 128 && !INVALID_JOB_ID_CHARS.test(id);
}

function isRecurringJob(jobConfig: ScheduledJobConfig): boolean {
  return hasJobSchedule(jobConfig);
}

// ---------------------------------------------------------------------------
// SchedulerAdapter
// ---------------------------------------------------------------------------

export class SchedulerAdapter implements PlatformAdapter {
  readonly name = "scheduler";

  private agent!: IPackAgent;
  private rootDir = "";
  private ipcBroadcaster: IpcBroadcaster | null = null;
  private notifyFn: (
    adapter: string,
    channelId: string,
    text: string,
  ) => Promise<void> = async () => {};
  private jobs = new Map<string, ManagedJob>();

  // Draft and installed runtimes can coexist. Only the installed app owns the timer.
  constructor(private readonly isDraft = false) {}

  // Cloud runtimes still expose jobs for manual runs. Only the server owns their clocks.
  private get runsCron(): boolean {
    return !this.isDraft && process.env.SKILLPACK_EXTERNAL_SCHEDULER !== "1";
  }

  async start(ctx: AdapterContext): Promise<void> {
    this.agent = ctx.agent;
    this.rootDir = ctx.rootDir;
    this.ipcBroadcaster = ctx.ipcBroadcaster ?? null;
    this.notifyFn = ctx.notify || (async () => {});
    console.log(
      `[Scheduler] IPC broadcaster ${this.ipcBroadcaster ? "attached" : "not available"} for agent events`,
    );

    const jobConfigs = loadJobFile(this.rootDir).jobs;

    let scheduledCount = 0;
    let disabledCount = 0;
    let oneTimeCount = 0;
    for (const jc of jobConfigs) {
      const result = this.registerJob(jc);
      // A draft edit persists the whole map. Never expose a partial list to the builder.
      if (this.isDraft && !result.registered) throw new Error(result.message);
      if (result.registered) {
        if (!isRecurringJob(jc)) {
          oneTimeCount++;
        } else if (jc.enabled === false) {
          disabledCount++;
        } else {
          scheduledCount++;
        }
      }
    }

    const parts: string[] = [];
    if (scheduledCount > 0)
      parts.push(`${scheduledCount} ${this.isDraft ? "draft" : "active"}`);
    if (disabledCount > 0) parts.push(`${disabledCount} disabled`);
    if (oneTimeCount > 0) parts.push(`${oneTimeCount} one-time`);
    if (parts.length > 0) {
      console.log(`[SchedulerAdapter] Started with ${parts.join(", ")} job(s)`);
    } else {
      console.log("[SchedulerAdapter] Started (no jobs configured)");
    }
  }

  // -------------------------------------------------------------------------
  // Core: register a job into the managed map
  // -------------------------------------------------------------------------

  /**
   * Register a job: validate, create cron task (if enabled), store in map.
   * Does NOT persist – callers decide when to persist.
   */
  private registerJob(
    jobConfig: ScheduledJobConfig,
  ): { registered: boolean; message: string } {
    const normalizedConfig = normalizeScheduledJobConfig(jobConfig);
    const normalizedCron = normalizeJobCron(normalizedConfig.cron);

    if (!isValidJobId(normalizedConfig.id)) {
      const msg = `[Scheduler] Invalid job id "${normalizedConfig.id}": must be non-empty, must not contain "/", "\\\\", or line breaks, and must be ≤128 chars`;
      console.error(msg);
      return { registered: false, message: msg };
    }

    if (normalizedCron) {
      // Validate cron expression
      if (!cron.validate(normalizedCron)) {
        const msg = `[Scheduler] Invalid cron expression for job "${normalizedConfig.name}": ${normalizedCron}`;
        console.error(msg);
        return { registered: false, message: msg };
      }

      // Validate timezone if provided
      if (normalizedConfig.timezone && !isValidTimezone(normalizedConfig.timezone)) {
        const msg = `[Scheduler] Invalid timezone for job "${normalizedConfig.name}": ${normalizedConfig.timezone}`;
        console.error(msg);
        return { registered: false, message: msg };
      }
    }

    // Stop/remove existing job with the same id if any
    this.removeFromMap(normalizedConfig.id);

    // Create cron task only for recurring enabled jobs
    let task: ReturnType<typeof cron.schedule> | null = null;
    if (normalizedCron && normalizedConfig.enabled !== false && this.runsCron) {
      task = this.createCronTask(normalizedConfig);
      console.log(
        `[Scheduler] Job "${normalizedConfig.name}" scheduled: ${normalizedCron}${normalizedConfig.timezone ? ` (${normalizedConfig.timezone})` : ""}`,
      );
    } else if (normalizedCron) {
      console.log(
        `[Scheduler] Job "${normalizedConfig.name}" registered (${this.isDraft ? "draft" : "disabled"})`,
      );
    } else {
      console.log(
        `[Scheduler] Job "${normalizedConfig.name}" registered as one-time (manual trigger only)`,
      );
    }

    this.jobs.set(normalizedConfig.id, {
      config: normalizedConfig,
      task,
      running: false,
      notifyFailed: false,
    });

    return { registered: true, message: "" };
  }

  // -------------------------------------------------------------------------
  // Job execution
  // -------------------------------------------------------------------------

  /**
   * Execute a scheduled job: call agent.handleMessage and push results.
   * Returns { text, notifyFailed } so callers can produce accurate status.
   */
  private async runJob(
    jobConfig: ScheduledJobConfig,
    options?: RunOptions,
  ): Promise<{ text: string; notifyFailed: boolean; agentFailed: boolean; errorMessage?: string }> {
    const channelId = `scheduler-${jobConfig.id}`;
    const job = this.jobs.get(jobConfig.id);

    if (job?.running) {
      console.warn(
        `[Scheduler] Job "${jobConfig.name}" is already running, skipping this trigger`,
      );
      return { text: "", notifyFailed: false, agentFailed: true, errorMessage: `Job "${jobConfig.name}" is already running.` };
    }

    if (job) job.running = true;

    console.log(`[Scheduler] Running job "${jobConfig.name}"`);

    let fullText = "";
    let errorMessage: string | undefined;
    let loggedFirstTextDelta = false;
    let sawAgentStart = false;
    let sawAgentEnd = false;
    const pendingFiles: Array<{ filePath: string; caption?: string }> = [];

    const onEvent = (event: AgentEvent) => {
      if (event.type === "agent_start") {
        sawAgentStart = true;
      } else if (event.type === "agent_end") {
        sawAgentEnd = true;
      }

      if (event.type === "agent_start" || event.type === "agent_end") {
        console.log(
          `[Scheduler] Forwarding ${event.type} for ${channelId} (ipc=${this.ipcBroadcaster ? "yes" : "no"})`,
        );
      } else if (event.type === "text_delta" && !loggedFirstTextDelta) {
        loggedFirstTextDelta = true;
        console.log(
          `[Scheduler] Forwarding first text_delta for ${channelId} (${event.delta.length} chars, ipc=${this.ipcBroadcaster ? "yes" : "no"})`,
        );
      }

      this.ipcBroadcaster?.broadcastAgentEvent(channelId, event, options?.runId);
      if (event.type === "file_output") {
        pendingFiles.push({
          filePath: event.filePath,
          caption: event.caption,
        });
      }
    };

    try {
      await this.clearJobContext(channelId);

      const result = await this.agent.handleMessage(
        "scheduler",
        channelId,
        jobConfig.prompt,
        onEvent,
        undefined,
        options,
      );

      errorMessage = result.errorMessage ??
        (result.stopReason === "aborted" ? "Scheduled run cancelled." :
          !sawAgentStart ? "Scheduled run did not start." : undefined);
      fullText = errorMessage
        ? `❌ 定时任务 "${jobConfig.name}" 执行失败：${errorMessage}`
        : result.finalText;
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
      fullText = `❌ 定时任务 "${jobConfig.name}" 异常：${errorMessage}`;
    } finally {
      if (sawAgentStart && !sawAgentEnd) {
        onEvent({ type: "agent_end", failed: !!errorMessage });
      }
    }

    // Update run timestamp
    if (job) {
      job.lastRunAt = new Date().toISOString();
      job.lastError = errorMessage;
      job.lastResult = fullText.slice(0, 200);
    }

    // Push text result to IM
    let notifyFailed = false;
    if (fullText.trim()) {
      try {
        await this.notifyFn(
          jobConfig.notify.adapter,
          jobConfig.notify.channelId,
          fullText,
        );
      } catch (err) {
        notifyFailed = true;
        const notifyErr = err instanceof Error ? err.message : String(err);
        console.error(
          `[Scheduler] Failed to notify for job "${jobConfig.name}":`,
          err,
        );
        // Append notify failure to lastError so it's visible via API
        if (job) {
          job.lastError = errorMessage
            ? `${job.lastError}; Notify also failed: ${notifyErr}`
            : `Notify failed: ${notifyErr}`;
        }
      }
    }

    if (job) {
      job.running = false;
      job.notifyFailed = notifyFailed;
    }

    return { text: fullText, notifyFailed, agentFailed: errorMessage !== undefined, errorMessage };
  }

  private async clearJobContext(channelId: string): Promise<void> {
    console.log(`[Scheduler] Clearing context for ${channelId}`);
    const result = await this.agent.handleCommand("clear", channelId);
    if (!result.success) {
      throw new Error(result.message || `Failed to clear context for ${channelId}`);
    }
    console.log(`[Scheduler] Context cleared for ${channelId}`);
  }

  // -------------------------------------------------------------------------
  // Dynamic management API
  // -------------------------------------------------------------------------

  /**
   * Add a new job, persist to job.json.
   */
  addJob(jobConfig: ScheduledJobConfig): { success: boolean; message: string } {
    if (this.jobs.has(jobConfig.id)) {
      return {
        success: false,
        message: `Job "${jobConfig.name}" already exists. Remove it first.`,
      };
    }

    const result = this.registerJob(jobConfig);
    if (!result.registered) {
      return { success: false, message: result.message };
    }

    this.persistJobs();

    const recurring = isRecurringJob(jobConfig);
    const enabled = recurring ? jobConfig.enabled !== false : true;
    return {
      success: true,
      message: recurring
        ? enabled
          ? this.isDraft
            ? `Job "${jobConfig.name}" saved with a schedule for the installed app.`
            : `Job "${jobConfig.name}" created and scheduled.`
          : `Job "${jobConfig.name}" created (disabled).`
        : `Job "${jobConfig.name}" created as a one-time task.`,
    };
  }

  /**
   * Remove a job and persist to job.json.
   */
  removeJob(id: string): { success: boolean; message: string } {
    const job = this.jobs.get(id);
    if (!job) {
      return { success: false, message: `Job "${id}" not found.` };
    }

    this.removeFromMap(id);
    this.persistJobs();

    return { success: true, message: `Job "${job.config.name}" removed.` };
  }

  updateJob(
    id: string,
    updates: ScheduledJobUpdate,
  ): { success: boolean; message: string } {
    const job = this.jobs.get(id);
    if (!job) {
      return { success: false, message: `Job "${id}" not found.` };
    }

    const nextConfig: ScheduledJobConfig = {
      id: job.config.id,
      name: updates.name ?? job.config.name,
      cron: updates.cron,
      prompt: updates.prompt,
      promptExamples: updates.promptExamples,
      notify: updates.notify,
      enabled: updates.enabled,
      timezone: updates.timezone,
    };

    const result = this.registerJob(nextConfig);
    if (!result.registered) {
      return { success: false, message: result.message };
    }

    this.persistJobs();
    return {
      success: true,
      message: `Job "${nextConfig.name}" updated.`,
    };
  }

  /**
   * Enable or disable a job and persist.
   */
  setEnabled(
    id: string,
    enabled: boolean,
  ): { success: boolean; message: string } {
    const job = this.jobs.get(id);
    if (!job) {
      return { success: false, message: `Job "${id}" not found.` };
    }

    if (!isRecurringJob(job.config)) {
      return {
        success: false,
        message: `Job "${job.config.name}" does not have a schedule and cannot be enabled or disabled.`,
      };
    }

    job.config.enabled = enabled;

    if (enabled && !job.task && this.runsCron) {
      // Create a new cron task for a previously disabled job
      job.task = this.createCronTask(job.config);
    } else if (enabled && job.task) {
      job.task.start();
    } else if (!enabled && job.task) {
      job.task.stop();
    }

    this.persistJobs();

    return {
      success: true,
      message: `Job "${job.config.name}" ${enabled ? "enabled" : "disabled"}.`,
    };
  }

  /**
   * Manually trigger a job (runs immediately, ignoring cron schedule).
   */
  async triggerJob(id: string, options?: RunOptions): Promise<{ success: boolean; message: string }> {
    const job = this.jobs.get(id);
    if (!job) {
      return { success: false, message: `Job "${id}" not found.` };
    }

    const { text, notifyFailed, agentFailed, errorMessage } = await this.runJob(job.config, options);
    if (agentFailed) {
      return { success: false, message: errorMessage || `Job "${job.config.name}" failed.` };
    }

    if (!text) {
      return {
        success: true,
        message: `Job "${job.config.name}" triggered but produced no output.`,
      };
    }
    if (notifyFailed) {
      return {
        success: true,
        message: `Job "${job.config.name}" executed, but notification to ${job.config.notify.adapter} failed. Check logs.`,
      };
    }
    return {
      success: true,
      message: `Job "${job.config.name}" triggered. Result sent to ${job.config.notify.adapter}.`,
    };
  }

  /**
   * List all jobs with their current status.
   */
  listJobs(): JobStatus[] {
    const result: JobStatus[] = [];
    for (const [, job] of this.jobs) {
      result.push({
        id: job.config.id,
        name: job.config.name,
        ...(job.config.cron ? { cron: job.config.cron } : {}),
        prompt: job.config.prompt,
        ...(job.config.promptExamples ? { promptExamples: job.config.promptExamples } : {}),
        notify: job.config.notify,
        enabled: isRecurringJob(job.config) ? job.config.enabled !== false : true,
        ...(job.config.timezone ? { timezone: job.config.timezone } : {}),
        ...(job.lastRunAt ? { lastRunAt: job.lastRunAt } : {}),
        ...(job.lastError ? { lastError: job.lastError } : {}),
        running: job.running,
        notifyFailed: job.notifyFailed,
      });
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  /**
   * Stop the cron task and remove a job from the map (does NOT persist).
   */
  private removeFromMap(id: string): void {
    const existing = this.jobs.get(id);
    if (existing) {
      existing.task?.stop();
      this.jobs.delete(id);
    }
  }

  /**
   * Persist all current jobs to job.json.
   */
  private persistJobs(): void {
    const configs: ScheduledJobConfig[] = [];
    for (const [, job] of this.jobs) {
      configs.push(job.config);
    }
    saveJobFile(this.rootDir, { jobs: configs });
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  async stop(): Promise<void> {
    for (const [, job] of this.jobs) {
      job.task?.stop();
    }
    this.jobs.clear();
    console.log("[SchedulerAdapter] All jobs stopped.");
  }

  private createCronTask(jobConfig: ScheduledJobConfig): ReturnType<typeof cron.schedule> {
    const cronExpr = normalizeJobCron(jobConfig.cron);
    if (!cronExpr) {
      throw new Error(`Job "${jobConfig.name}" does not have a valid cron expression`);
    }

    return cron.schedule(
      cronExpr,
      () => {
        void this.runJob(jobConfig);
      },
      {
        timezone: jobConfig.timezone,
      },
    );
  }
}
