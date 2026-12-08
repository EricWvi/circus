import { isDeepStrictEqual } from "node:util";
import type { Kind } from "./events.js";
import { dispositionOf } from "./triage.js";

const interruptAnnotations = new Set(["[Request interrupted by user]", "[Request interrupted by user for tool use]"]);

/** The CLI's own annotation of an interrupted turn ("[Request interrupted by user]"). */
export function isInterruptAnnotation(message: Record<string, unknown>): boolean {
  if (message.type !== "user" || message.parent_tool_use_id) return false;
  const content = (message.message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return interruptAnnotations.has(content);
  return Array.isArray(content) && content.length === 1 &&
    (content[0] as { type?: unknown }).type === "text" && interruptAnnotations.has((content[0] as { text?: unknown }).text as string);
}

/**
 * The view event an SDK message is forwarded as (its view in SDK_MESSAGES),
 * or undefined for messages the view does not show (system/init, system/thinking_tokens,
 * lifecycle, ...). The view gets a compact copy of the message. User
 * interrupts from the CLI are marked with the user_interrupt note.
 */
export function sdkEvent(
  message: Record<string, unknown>, options: { interruptNote?: boolean } = {},
): { kind: Kind; json: string; ephemeral: boolean } | undefined {
  const disposition = dispositionOf(message);
  const view = disposition === "ignored" ? undefined : disposition?.view;
  if (!view) return undefined;
  const note = message.type === "user" && (options.interruptNote ?? true) && isInterruptAnnotation(message);
  const payload = note ? { ...message, isSynthetic: true, circus_note: "user_interrupt" } : message;
  return { kind: view.kind, json: viewMessageJson(payload), ephemeral: view.ephemeral === true };
}

// Matches store.MaxEventPayloadBytes on the control plane.
export const VIEW_EVENT_BYTES = 256 << 10;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function deduplicateToolResult(message: Record<string, unknown>): Record<string, unknown> {
  const blocks = record(message.message)?.content;
  if (!Array.isArray(blocks)) return message;
  const results = blocks.filter((block: unknown) => record(block)?.type === "tool_result");
  if (!results.length) return message;
  let view = message;
  for (const field of ["tool_use_result", "toolUseResult"]) {
    const value = message[field];
    if (value === undefined) continue;
    if (results.some((block) => isDeepStrictEqual(block.content, value))) {
      if (view === message) view = { ...message };
      delete view[field];
    } else {
      const metadata = record(value);
      const file = record(metadata?.file);
      if (metadata?.type === "image" && typeof file?.base64 === "string") {
        const { base64: _data, ...rest } = file;
        if (view === message) view = { ...message };
        view[field] = { ...metadata, file: rest };
      }
    }
  }
  return view;
}

function viewMessageJson(message: Record<string, unknown>): string {
  const view = deduplicateToolResult(message);
  const images = new Map<object, { data: string; mediaType: string; count: number }>();
  const json = JSON.stringify(view, (_key, value: unknown) => {
    const image = record(value);
    if (image?.type !== "image") return value;
    const source = record(image.source);
    const data = source?.type === "base64" ? source.data : image.data;
    const mediaType = source?.type === "base64" ? source.media_type : image.mimeType;
    if (typeof data === "string" && typeof mediaType === "string") {
      const seen = images.get(image);
      if (seen) seen.count++;
      else images.set(image, { data, mediaType, count: 1 });
    }
    return value;
  });
  let size = Buffer.byteLength(json);
  if (size <= VIEW_EVENT_BYTES || images.size === 0) return json;
  const omitted = new Map<object, { type: string; media_type: string; bytes: number }>();
  const largest = [...images].sort(([, a], [, b]) => b.data.length * b.count - a.data.length * a.count);
  for (const [image, { data, mediaType, count }] of largest) {
    const marker = { type: "circus_image_omitted", media_type: mediaType, bytes: Buffer.byteLength(data, "base64") };
    size -= count * (Buffer.byteLength(JSON.stringify(image)) - Buffer.byteLength(JSON.stringify(marker)));
    omitted.set(image, marker);
    if (size <= VIEW_EVENT_BYTES) break;
  }
  return JSON.stringify(view, (_key, value) => omitted.get(value) ?? value);
}
