// Texts the worker writes for the model. Each is pushed as a
// <system-reminder> block in front of the next user input (bgtaskStoppedText
// by itself, at once), and published as a USER view event with its
// circus_note kind.

export const previousTurnInterruptedText =
  "The previous turn was interrupted before it finished: the process running this session stopped. " +
  "Its last actions may be incomplete; check their effects before relying on them, and do not resume them unless asked.";

export const historyMissingText =
  "Part of the conversation history is missing: some earlier messages and tool results of this session could not be saved. " +
  "Do not assume you remember everything that happened before this point; ask the user or check the files when it matters.";

/** A task-notification-style failed notice for a background task lost with its worker. */
export function lostTaskText(taskId: string, toolUseId: string, description: string): string {
  const summary = `Background task ${taskId}${description ? ` (${description})` : ""} was lost: ` +
    "the process running this session stopped before the task finished, so its result will never arrive.";
  return [
    "<task-notification>",
    `<task-id>${taskId}</task-id>`,
    ...(toolUseId ? [`<tool-use-id>${toolUseId}</tool-use-id>`] : []),
    "<status>failed</status>",
    `<summary>${summary}</summary>`,
    "</task-notification>",
  ].join("\n");
}

export const lostTaskSummary = (taskId: string) =>
  `Background task ${taskId} was lost when the process running this session stopped.`;

export const systemReminder = (text: string) => `<system-reminder>\n${text}\n</system-reminder>`;

export function taskNotification(taskId: string, toolUseId: string, status: string | undefined, summary: string,
  { outputFile, result }: { outputFile?: string; result?: string } = {}): string {
  return [
    "<task-notification>",
    `<task-id>${taskId}</task-id>`,
    ...(toolUseId ? [`<tool-use-id>${toolUseId}</tool-use-id>`] : []),
    ...(outputFile ? [`<output-file>${outputFile}</output-file>`] : []),
    ...(status ? [`<status>${status}</status>`] : []),
    `<summary>${summary}</summary>`,
    ...(result ? [`<result>${result}</result>`] : []),
    "</task-notification>",
  ].join("\n");
}

/** A background task that ended while idle, whose notice the closed CLI never delivered. */
export function undeliveredTaskText(taskId: string, toolUseId: string, status: string, summary: string): string {
  return [
    "<task-notification>",
    `<task-id>${taskId}</task-id>`,
    ...(toolUseId ? [`<tool-use-id>${toolUseId}</tool-use-id>`] : []),
    `<status>${status || "completed"}</status>`,
    `<summary>${summary || `Background task ${taskId} ended.`}</summary>`,
    "</task-notification>",
  ].join("\n");
}

/** The user asked to stop a background task from the circus UI (StopBackgroundTask). */
export function bgtaskStoppedText(taskId: string, description: string): string {
  return `The user asked to stop background task ${taskId}${description ? ` ("${description}")` : ""} from the circus UI. ` +
    "Do not start it again unless the user asks.";
}
