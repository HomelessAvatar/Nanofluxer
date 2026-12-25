// SPDX-License-Identifier: AGPL-3.0-or-later

import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, PayloadTooLargeError } from '../core/Errors';

const MAX_HEADER_BYTES = 16 * 1024;
const MAX_FIELD_BYTES = 1024 * 1024;
const MAX_PARTS = 100;

export interface MultipartFile {
  field: string;
  filename: string;
  contentType: string | undefined;
  stream: ReadableStream<Uint8Array>;
}

export interface MultipartHandlers {
  onField(name: string, value: string): void;
  /** Must read the stream to its end; the next part only follows after it. */
  onFile(file: MultipartFile): Promise<void>;
}

function malformed(): BadRequestError {
  return new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Invalid multipart request body' });
}

/** Reads a parameter such as `name="..."`. Quotes and line breaks arrive percent-encoded from browsers. */
function parameter(header: string, name: string): string | undefined {
  const extended = new RegExp(`;\\s*${name}\\*=UTF-8''([^;\\s]+)`, 'i').exec(header)?.[1];
  if (extended) {
    try {
      return decodeURIComponent(extended);
    } catch {
      return undefined;
    }
  }
  const match = new RegExp(`;\\s*${name}=(?:"((?:\\\\.|[^"\\\\])*)"|([^;\\s]+))`, 'i').exec(header);
  if (!match) return undefined;
  return (match[1]?.replace(/\\(["\\])/g, '$1') ?? match[2]!).replace(/%22/g, '"');
}

/** Walks through a byte stream without ever holding more than one chunk and a delimiter in memory. */
class DelimitedReader {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly source: ReadableStreamDefaultReader<Uint8Array>;

  constructor(body: ReadableStream<Uint8Array>) {
    this.source = body.getReader();
  }

  private async fill(): Promise<void> {
    const { done, value } = await this.source.read();
    if (done) throw malformed();
    this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, value]) : Buffer.from(value);
  }

  /** Yields everything before `delimiter` and moves past it. */
  async *until(delimiter: Buffer): AsyncGenerator<Buffer, void> {
    while (true) {
      const index = this.buffer.indexOf(delimiter);
      if (index >= 0) {
        const last = this.buffer.subarray(0, index);
        this.buffer = this.buffer.subarray(index + delimiter.length);
        if (last.length > 0) yield last;
        return;
      }
      // The end of the buffer could be the beginning of the delimiter.
      const safe = this.buffer.length - delimiter.length + 1;
      if (safe > 0) {
        const chunk = this.buffer.subarray(0, safe);
        this.buffer = this.buffer.subarray(safe);
        yield chunk;
      }
      await this.fill();
    }
  }

  async textUntil(delimiter: Buffer, maxBytes: number): Promise<string> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of this.until(delimiter)) {
      size += chunk.length;
      if (size > maxBytes) throw new PayloadTooLargeError(maxBytes);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  async take(count: number): Promise<string> {
    while (this.buffer.length < count) await this.fill();
    const text = this.buffer.toString('latin1', 0, count);
    this.buffer = this.buffer.subarray(count);
    return text;
  }

  async cancel(): Promise<void> {
    await this.source.cancel().catch(() => undefined);
  }
}

export function isMultipart(contentType: string | undefined): boolean {
  return /^multipart\/form-data\s*(;|$)/i.test(contentType ?? '');
}

/** Parses `multipart/form-data` part by part, so that uploads go to disk instead of into memory. */
export async function readMultipart(
  body: ReadableStream<Uint8Array> | null,
  contentType: string,
  handlers: MultipartHandlers,
): Promise<void> {
  const boundary = parameter(contentType, 'boundary');
  if (!body || !boundary || boundary.length > 200) throw malformed();
  const reader = new DelimitedReader(body);
  const delimiter = Buffer.from(`\r\n--${boundary}`, 'latin1');
  const headerEnd = Buffer.from('\r\n\r\n');
  try {
    // Anything before the first boundary is ignored; it has no line break in front of it.
    await reader.textUntil(delimiter.subarray(2), MAX_HEADER_BYTES);
    for (let part = 0; (await reader.take(2)) !== '--'; part += 1) {
      if (part >= MAX_PARTS) throw malformed();
      const headers = new Map(
        (await reader.textUntil(headerEnd, MAX_HEADER_BYTES)).split('\r\n').map((line) => {
          const colon = line.indexOf(':');
          return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()] as const;
        }),
      );
      const disposition = headers.get('content-disposition') ?? '';
      const name = parameter(disposition, 'name');
      if (name === undefined) throw malformed();
      const filename = parameter(disposition, 'filename');
      if (filename === undefined) {
        handlers.onField(name, await reader.textUntil(delimiter, MAX_FIELD_BYTES));
        continue;
      }

      const content = reader.until(delimiter);
      let finished = false;
      let failure: unknown;
      await handlers.onFile({
        field: name,
        filename,
        contentType: headers.get('content-type'),
        stream: new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await content.next();
              if (done) {
                finished = true;
                controller.close();
              } else {
                controller.enqueue(new Uint8Array(value));
              }
            } catch (error) {
              failure = error;
              controller.error(error);
            }
          },
        }),
      });
      if (failure) throw failure;
      if (!finished) throw malformed();
    }
  } catch (error) {
    await reader.cancel();
    throw error;
  }
}
