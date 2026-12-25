// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Context } from 'hono';
import type { AppEnv } from '../auth/AuthMiddleware';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, ValidationError } from '../core/Errors';
import type { AttachmentService } from '../media/AttachmentService';
import { isMultipart, readMultipart } from '../media/MultipartReader';

const MAX_FILES = 10;

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parse(text: string, field?: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    if (field) throw ValidationError.fromPath(field, 'invalid_json', 'Invalid JSON');
    throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Invalid JSON request body' });
  }
}

/** Index of an uploaded file from its field name: `files[2]`, or the older `file2` and `file`. */
function fileIndex(field: string, next: number): number | null {
  const match = /^(?:files\[(\d+)\]|file(\d*))$/.exec(field);
  if (!match) return null;
  const digits = match[1] ?? match[2]!;
  return digits === '' ? next : Number(digits);
}

/** Points the attachment entries of a message at the files that came with it. */
function mergeAttachments(message: JsonObject, files: Map<number, string>): JsonObject {
  const entries = Array.isArray(message.attachments) ? message.attachments.filter(isObject) : [];
  const remaining = new Map([...files].sort(([a], [b]) => a - b));
  const merged = entries.map((entry) => {
    const id = Number(entry.id);
    const uploadId = remaining.get(id);
    if (uploadId === undefined) {
      if (entry.upload_filename !== undefined) return entry;
      throw ValidationError.fromPath('attachments', 'no_file_for_attachment', 'An attachment has no matching file');
    }
    remaining.delete(id);
    return { ...entry, upload_filename: uploadId };
  });
  const undescribed = [...remaining].map(([id, uploadId]) => ({ id, upload_filename: uploadId }));
  return { ...message, attachments: [...merged, ...undescribed] };
}

/**
 * Reads a request that creates a message, either as JSON or as a form with `payload_json` and files, and hands the
 * resulting JSON to `handle`. Files that end up without a message are deleted again.
 */
export async function withMessageBody<T>(
  ctx: Context<AppEnv>,
  options: {
    attachmentService: AttachmentService;
    userId: string;
    channelId: string;
    /** Where the message sits inside the payload; by default the payload is the message. */
    messageKey?: string;
  },
  handle: (payload: unknown) => T,
): Promise<T> {
  const contentType = ctx.req.header('content-type');
  if (!isMultipart(contentType)) return handle(parse(await ctx.req.text()));

  const { attachmentService, userId, channelId, messageKey } = options;
  const files = new Map<number, string>();
  let payload: unknown = {};
  let nextIndex = 0;
  try {
    const fields: JsonObject = {};
    await readMultipart(ctx.req.raw.body, contentType!, {
      onField(name, value) {
        if (name === 'payload_json') payload = parse(value, 'payload_json');
        else if (name === 'content' || name === 'nonce') fields[name] = value;
      },
      async onFile({ field, filename, contentType: type, stream }) {
        const index = fileIndex(field, nextIndex);
        if (index === null) {
          throw ValidationError.fromPath('files', 'invalid_file_field_name', `Unexpected file field ${field}`);
        }
        if (files.has(index)) {
          throw ValidationError.fromPath('files', 'duplicate_file_index', `File ${index} was sent twice`);
        }
        if (files.size >= MAX_FILES) {
          throw ValidationError.fromPath('files', 'too_many_files', `At most ${MAX_FILES} files can be sent`);
        }
        nextIndex = Math.max(nextIndex, index + 1);
        files.set(index, await attachmentService.storeFile({ userId, channelId, filename, contentType: type, stream }));
      },
    });
    if (isObject(payload)) {
      const message = messageKey ? payload[messageKey] : payload;
      const merged = mergeAttachments({ ...(isObject(message) ? message : {}), ...fields }, files);
      payload = messageKey ? { ...payload, [messageKey]: merged } : merged;
    }
    return handle(payload);
  } finally {
    await attachmentService.discardUnused([...files.values()]);
  }
}
