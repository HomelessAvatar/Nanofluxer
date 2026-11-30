// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { BadRequestError, NotFoundError, PayloadTooLargeError } from '../core/Errors';
import type {
  CreateUploadTargetInput,
  ReadStreamRange,
  ReadStreamResult,
  StorageDriver,
  StorageObjectMetadata,
  UploadTarget,
  WriteStreamOptions,
  WriteStreamResult,
} from './StorageDriver';

function isNodeError(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === code;
}

/** Local filesystem `StorageDriver` with path-traversal containment and chunked size enforcement. */
export class LocalStorageDriver implements StorageDriver {
  private readonly rootDir: string;
  private readonly rootPrefix: string;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
    this.rootPrefix = this.rootDir.endsWith(sep) ? this.rootDir : `${this.rootDir}${sep}`;
  }

  /** Resolves `storageKey` into an absolute path strictly contained inside `rootDir`. */
  resolveSafePath(storageKey: string): string {
    if (!storageKey || storageKey.includes('\0') || storageKey.includes('\\')) {
      throw new BadRequestError({ message: 'Invalid storage key' });
    }
    const segments = storageKey.split('/');
    for (const seg of segments) {
      if (!seg || seg === '.' || seg === '..') {
        throw new BadRequestError({ message: 'Invalid storage key segment' });
      }
    }
    const candidate = resolve(this.rootDir, ...segments);
    if (!candidate.startsWith(this.rootPrefix)) {
      throw new BadRequestError({ message: 'Storage path escapes root directory' });
    }
    return candidate;
  }

  createUploadTarget(input: CreateUploadTargetInput): UploadTarget {
    const targetPath = this.resolveSafePath(input.storageKey);
    return {
      uploadId: input.uploadId,
      storageKey: input.storageKey,
      targetPath,
      expiresAt: input.expiresAt,
    };
  }

  async writeStream(
    storageKey: string,
    stream: ReadableStream<Uint8Array>,
    options: WriteStreamOptions,
  ): Promise<WriteStreamResult> {
    const targetPath = this.resolveSafePath(storageKey);
    await mkdir(dirname(targetPath), { recursive: true });

    const tempPath = `${targetPath}.tmp-${randomUUID()}`;
    const handle = await open(tempPath, 'w');
    const reader = stream.getReader();
    const hasher = createHash('sha256');
    let totalBytes = 0;
    let closed = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        totalBytes += value.byteLength;
        if (totalBytes > options.maxBytes) {
          throw new PayloadTooLargeError(options.maxBytes);
        }

        hasher.update(value);
        let offset = 0;
        while (offset < value.byteLength) {
          const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset);
          offset += bytesWritten;
        }
      }

      await handle.close();
      closed = true;
      await rename(tempPath, targetPath);

      const sha256 = hasher.digest('hex');
      return {
        size: totalBytes,
        sha256,
        etag: `"${sha256}"`,
      };
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      if (!closed) {
        await handle.close().catch(() => undefined);
      }
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }

  async statObject(storageKey: string): Promise<StorageObjectMetadata | null> {
    const targetPath = this.resolveSafePath(storageKey);
    try {
      const info = await stat(targetPath);
      if (!info.isFile()) return null;
      return { size: info.size, lastModified: info.mtime };
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) return null;
      throw error;
    }
  }

  async openReadStream(storageKey: string, range?: ReadStreamRange): Promise<ReadStreamResult> {
    const targetPath = this.resolveSafePath(storageKey);
    const meta = await this.statObject(storageKey);
    if (!meta) {
      throw new NotFoundError({ message: 'Attachment file not found' });
    }

    if (range) {
      if (range.start < 0 || range.end < range.start || range.end >= meta.size) {
        throw new BadRequestError({ message: 'Invalid read byte range' });
      }
    }

    const nodeStream = createReadStream(targetPath, range ? { start: range.start, end: range.end } : undefined);
    const webStream = new ReadableStream<Uint8Array>({
      start(controller) {
        nodeStream.on('data', (chunk: string | Buffer) => {
          const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : new Uint8Array(chunk);
          controller.enqueue(bytes);
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            nodeStream.pause();
          }
        });
        nodeStream.on('end', () => {
          controller.close();
        });
        nodeStream.on('error', (err) => {
          controller.error(err);
        });
      },
      pull() {
        nodeStream.resume();
      },
      cancel() {
        nodeStream.destroy();
      },
    });

    return {
      stream: webStream,
      size: range ? range.end - range.start + 1 : meta.size,
    };
  }

  async deleteObject(storageKey: string): Promise<void> {
    const targetPath = this.resolveSafePath(storageKey);
    try {
      await unlink(targetPath);
    } catch (error) {
      if (!isNodeError(error, 'ENOENT')) {
        throw error;
      }
    }
  }
}
