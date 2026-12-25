import { randomUUID } from "node:crypto";
import { Type, type Static } from "@sinclair/typebox";

import type {
  ToolDefinition,
  AgentToolResult,
} from "@earendil-works/pi-coding-agent";
import type { SchedulerAdapter } from "../adapters/scheduler.js";
import type {
  NotifyTargetPlatform,
  RuntimePlatform,
} from "../adapters/types.js";
import type { ScheduledJobConfig } from "../../job-config.js";

// ---------------------------------------------------------------------------
// Parameter schema (TypeBox)
// ---------------------------------------------------------------------------

const ManageScheduleParams = Type.Object({
  action: Type.Union(
    [
      Type.Literal("add"),
      Type.Literal("list"),
      Type.Literal("update"),
      Type.Literal("remove"),
      Type.Literal("trigger"),
      Type.Literal("enable"),
      Type.Literal("disable"),
    ],
    { description: "The action to perform." },
  ),
  id: Type.Optional(
    Type.String({
      description: "Existing task ID from list. Only for update.",
    }),
  ),
  name: Type.Optional(
    Type.String({
      description:
        "Display name for add or a new name for update. For remove/trigger/enable/disable use the ID or a unique name.",
    }),
  ),
  cron: Type.Optional(
    Type.String({
      description:
        "Optional cron expression (5 fields: minute hour day month weekday). For add, omit or leave empty for manual runs. For update, blank values keep the existing schedule.",
    }),
  ),
  clearSchedule: Type.Optional(
    Type.Boolean({
      description:
        "Only for update. Set true only to explicitly switch a scheduled task to manual runs.",
    }),
  ),
  prompt: Type.Optional(
    Type.String({
      description:
        "The work prompt to execute when the task triggers. Required for add. Describe only what to do each run; do not repeat timing, cron, or 'every N minutes' instructions here.",
    }),
  ),
  timezone: Type.Optional(
    Type.String({
      description:
        "Optional timezone for the cron schedule, e.g. 'Asia/Shanghai', 'America/New_York'.",
    }),
  ),
  notifyAdapter: Type.Optional(
    Type.String({
      description:
        "Optional target adapter for notifications. If omitted, the current chat is used when supported (Telegram, Slack, Feishu, or Web).",
    }),
  ),
  notifyChannelId: Type.Optional(
    Type.String({
      description:
        "Optional target channelId for notifications. Must be provided together with notifyAdapter when overriding the default target.",
    }),
  ),
});

type ManageScheduleInput = Static<typeof ManageScheduleParams>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function textResult(text: string): AgentToolResult<undefined> {
  return { content: [{ type: "text", text }], details: undefined };
}

function resolveJobId(
  scheduler: SchedulerAdapter,
  nameOrId: string,
): { ok: true; jobId: string } | { ok: false; message: string } {
  const jobs = scheduler.listJobs();
  const byId = jobs.find((job) => job.id === nameOrId);
  if (byId) {
    return { ok: true, jobId: byId.id };
  }

  const byName = jobs.filter((job) => job.name === nameOrId);
  if (byName.length === 1) {
    return { ok: true, jobId: byName[0].id };
  }

  if (byName.length > 1) {
    return {
      ok: false,
      message: `Error: Multiple scheduled tasks share the name '${nameOrId}'. Rename one of them before using this action.`,
    };
  }

  return {
    ok: false,
    message: `Error: Scheduled task '${nameOrId}' was not found.`,
  };
}

function getDefaultNotifyTarget(
  adapter: RuntimePlatform,
  channelId: string,
): { adapter: NotifyTargetPlatform; channelId: string } | null {
  if (adapter === "telegram" && channelId.startsWith("telegram-")) {
    return { adapter: "telegram", channelId };
  }

  if (adapter === "slack" && channelId.startsWith("slack-")) {
    return { adapter: "slack", channelId };
  }

  if (adapter === "feishu" && channelId.startsWith("feishu-")) {
    return { adapter: "feishu", channelId };
  }

  if (adapter === "web") {
    return { adapter: "web", channelId };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Tool Definition
// ---------------------------------------------------------------------------

/**
 * Create the manage_scheduled_task tool definition for the Agent.
 *
 * The tool allows the Agent to create, list, update, remove, enable/disable,
 * or manually trigger scheduled tasks through natural language conversation.
 */
export function createManageScheduleTool(
  schedulerRef: { current: SchedulerAdapter | null },
  adapter: RuntimePlatform,
  channelId: string,
  generateJobId: () => string = randomUUID,
): ToolDefinition<typeof ManageScheduleParams> {
  let lastFailure:
    | { signal: AbortSignal; key: string; count: number }
    | undefined;

  return {
    name: "manage_scheduled_task",
    label: "Manage Scheduled Task",
    description: [
      "Manage scheduled and one-time tasks that execute prompts and push results to IM channels.",
      "",
      "Actions:",
      "- add: Pass only name and prompt for a manual task. Returns JSON with job.id generated by the scheduler. Only pass cron for a requested schedule. Notifications default to the current Telegram, Slack, Feishu, or Web chat. You can override the destination with notifyAdapter + notifyChannelId. The prompt must describe only the work for each run, not the schedule itself.",
      "- list: Returns JSON with jobs including IDs, prompts, schedules and status. Reuse the exact IDs for app bindings.",
      "- update: Pass id and only the changed name, prompt, cron or timezone. Blank fields keep their previous values. Only pass clearSchedule: true to switch to manual runs. Do not override notifications or retry an unchanged failed request. Returns the updated job with the same ID.",
      "- remove: Remove a scheduled task by ID or unique name.",
      "- trigger: Manually trigger a scheduled task by ID or unique name (runs immediately).",
      "- enable: Enable a disabled scheduled task by ID or unique name.",
      "- disable: Disable a scheduled task without removing it.",
      "",
      "Cron expression format when provided: '* * * * *' (minute hour day month weekday)",
      "Examples:",
      "  '0 9 * * 1-5'  = every weekday at 9:00 AM",
      "  '0 18 * * 5'   = every Friday at 6:00 PM",
      "  '*/30 * * * *'  = every 30 minutes",
    ].join("\n"),
    parameters: ManageScheduleParams,
    async execute(
      _toolCallId,
      params: ManageScheduleInput,
      signal,
      _onUpdate,
      _ctx,
    ): Promise<AgentToolResult<undefined>> {
      // Pi reuses the tool across turns but gives each run its own abort signal.
      const previous = lastFailure;
      lastFailure = undefined;
      const fail = (message: string): AgentToolResult<undefined> => {
        const result = { ...textResult(message), isError: true };
        if (!signal) return result;
        const key =
          JSON.stringify(params, Object.keys(params).sort()) + message;
        const count =
          previous?.signal === signal && previous.key === key
            ? previous.count + 1
            : 1;
        lastFailure = { signal, key, count };
        return { ...result, terminate: count >= 3 };
      };
      const scheduler = schedulerRef.current;
      if (!scheduler) {
        return fail(
          "Error: Scheduler is not available. The scheduled task system may not be initialized.",
        );
      }

      const taskResult = (
        id: string,
        result: { success: boolean; message: string },
      ) => {
        if (!result.success) return fail(result.message);
        const job = scheduler.listJobs().find((item) => item.id === id);
        return textResult(JSON.stringify({ job }));
      };

      const notifyAdapter = params.notifyAdapter?.trim();
      const notifyChannelId = params.notifyChannelId?.trim();
      switch (params.action) {
        case "list":
          return textResult(JSON.stringify({ jobs: scheduler.listJobs() }));

        case "add": {
          if (!params.name?.trim() || !params.prompt?.trim()) {
            return fail(
              "Error: 'name' and 'prompt' are required for adding a task.",
            );
          }

          if (Boolean(notifyAdapter) !== Boolean(notifyChannelId)) {
            return fail(
              "Error: 'notifyAdapter' and 'notifyChannelId' must be provided together when overriding the notification target.",
            );
          }

          const notify =
            notifyAdapter && notifyChannelId
              ? { adapter: notifyAdapter, channelId: notifyChannelId }
              : getDefaultNotifyTarget(adapter, channelId);

          if (!notify) {
            return fail(
              "Error: No default notification target is available for this chat. Provide 'notifyAdapter' and 'notifyChannelId'.",
            );
          }

          const jobConfig: ScheduledJobConfig = {
            id: generateJobId(),
            name: params.name,
            cron: params.cron,
            prompt: params.prompt,
            notify,
            enabled: true,
            timezone: params.timezone,
          };

          return taskResult(jobConfig.id, scheduler.addJob(jobConfig));
        }

        case "update": {
          if (!params.id) return fail("Error: 'id' is required for update.");
          const job = scheduler
            .listJobs()
            .find((item) => item.id === params.id);
          if (!job)
            return fail("Error: Scheduled task ID not found. Use list first.");
          if (job.running)
            return fail(
              "Error: Wait until the task finishes before updating it.",
            );
          if (notifyAdapter || notifyChannelId) {
            return fail(
              "Error: Notification overrides are only available for add.",
            );
          }
          // Some providers fill every omitted optional string with "".
          const name = params.name?.trim();
          const prompt = params.prompt?.trim() ? params.prompt : undefined;
          const cron = params.cron?.trim();
          const timezone = params.timezone?.trim();
          if (params.clearSchedule && (cron || timezone)) {
            return fail(
              "Error: Do not set cron or timezone when clearing the schedule.",
            );
          }
          if (!name && !prompt && !cron && !timezone && !params.clearSchedule) {
            return fail(
              "Error: Provide a name, prompt, cron, timezone or clearSchedule to update.",
            );
          }
          const result = scheduler.updateJob(job.id, {
            name: name || job.name,
            prompt: prompt ?? job.prompt,
            cron: params.clearSchedule ? undefined : cron || job.cron,
            timezone: params.clearSchedule
              ? undefined
              : timezone || job.timezone,
            notify: job.notify,
            enabled: job.enabled,
            promptExamples: job.promptExamples,
          });
          return taskResult(job.id, result);
        }

        case "remove": {
          if (!params.name) {
            return fail("Error: 'name' is required for removing a task.");
          }
          const resolved = resolveJobId(scheduler, params.name);
          if (!resolved.ok) {
            return fail(resolved.message);
          }
          const result = scheduler.removeJob(resolved.jobId);
          return result.success
            ? textResult(result.message)
            : fail(result.message);
        }

        case "trigger": {
          if (!params.name) {
            return fail("Error: 'name' is required for triggering a task.");
          }
          const resolved = resolveJobId(scheduler, params.name);
          if (!resolved.ok) {
            return fail(resolved.message);
          }
          const result = await scheduler.triggerJob(resolved.jobId);
          return result.success
            ? textResult(result.message)
            : fail(result.message);
        }

        case "enable": {
          if (!params.name) {
            return fail("Error: 'name' is required for enabling a task.");
          }
          const resolved = resolveJobId(scheduler, params.name);
          if (!resolved.ok) {
            return fail(resolved.message);
          }
          const result = scheduler.setEnabled(resolved.jobId, true);
          return result.success
            ? textResult(result.message)
            : fail(result.message);
        }

        case "disable": {
          if (!params.name) {
            return fail("Error: 'name' is required for disabling a task.");
          }
          const resolved = resolveJobId(scheduler, params.name);
          if (!resolved.ok) {
            return fail(resolved.message);
          }
          const result = scheduler.setEnabled(resolved.jobId, false);
          return result.success
            ? textResult(result.message)
            : fail(result.message);
        }

        default:
          return fail(
            `Error: Unknown action '${params.action}'. Use: add, list, update, remove, trigger, enable, disable.`,
          );
      }
    },
  };
}
