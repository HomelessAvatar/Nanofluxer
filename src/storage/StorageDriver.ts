// SPDX-License-Identifier: AGPL-3.0-or-later

export interface CreateUploadTargetInput {
  uploadId: string;
  storageKey: string;
  contentType?: string;
  maxBytes: number;
  expiresAt: string;
}

export interface UploadTarget {
  uploadId: string;
  storageKey: string;
  targetPath: string;
  expiresAt: string;
}

export interface WriteStreamOptions {
  maxBytes: number;
}

export interface WriteStreamResult {
  size: number;
  sha256: string;
  etag: string;
}

export interface ReadStreamRange {
  start: number;
  end: number;
}

export interface ReadStreamResult {
  stream: ReadableStream<Uint8Array>;
  size: number;
}

export interface StorageObjectMetadata {
  size: number;
  lastModified: Date;
}

/** Abstract object storage driver for streaming media uploads and range-capable reads. */
export interface StorageDriver {
  createUploadTarget(input: CreateUploadTargetInput): Promise<UploadTarget> | UploadTarget;
  writeStream(
    storageKey: string,
    stream: ReadableStream<Uint8Array>,
    options: WriteStreamOptions,
  ): Promise<WriteStreamResult>;
  openReadStream(storageKey: string, range?: ReadStreamRange): Promise<ReadStreamResult>;
  deleteObject(storageKey: string): Promise<void>;
  /** Path of an object for programs that read files themselves, where the driver keeps objects as files. */
  resolveSafePath?(storageKey: string): string;
  statObject?(storageKey: string): Promise<StorageObjectMetadata | null>;
}
