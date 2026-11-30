export interface ThreadOrganization {
  pinned: boolean
  settledAt?: number
  snoozedUntil?: number
  unread: boolean
  userArchived: boolean
}

export type ThreadOrganizeAction = "pin" | "unpin" | "snooze" | "unsnooze" |
  "settle" | "unsettle" | "archive" | "unarchive" | "mark_unread" | "mark_read"

export interface ThreadOrganizeInput {
  action: ThreadOrganizeAction
  snoozedUntil?: string
}

export type LifecycleEvent = { type: "thread.organization"; sessionId: string; organization: ThreadOrganization }

export type TaskSchedule =
  | { type: "interval"; everyMs: number }
  | { type: "fixed_time"; timeOfDay: string; weekdays?: number[]; tz?: string }
  | { type: "once"; runAt: string }
  | { type: "webhook"; secret?: string | null; dedupeSeconds?: number }

export type ScheduledTarget =
  | { mode: "bound"; sessionId: string }
  | { mode: "new_thread"; provider?: string; model?: string; effort?: string; persona?: string; workspace?: string }

export interface ScheduledTaskInput {
  title: string
  prompt: string
  schedule: TaskSchedule
  target: ScheduledTarget
  enabled?: boolean
}

export interface ScheduledTask extends Omit<ScheduledTaskInput, "enabled"> {
  id: string
  enabled: boolean
  nextRunAt: number | null
  lastRunAt: number | null
  lastStatus: "never" | "running" | "succeeded" | "failed"
  lastSessionId: string | null
  webhookUrl?: string
  webhookSigned?: boolean
  createdBy: string | null
  createdAt: number
}
