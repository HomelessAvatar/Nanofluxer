// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AppConfig } from '../config/Config';
import { APIErrorCodes, PermissionBits, THREAD_ONLY_CHANNEL_TYPES } from '../core/Constants';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  MissingAccessError,
  MissingPermissionsError,
  NotFoundError,
  PayloadTooLargeError,
  UnauthorizedError,
} from '../core/Errors';
import type { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import {
  assertNotTimedOut,
  assertThreadMutable,
  isTextCapableChannelType,
  resolveChannelAccess,
} from '../message/MessageService';
import { hasPermission } from '../permissions/Permissions';
import { baseContentType, type Dimensions, readDimensions } from './MediaDimensions';
import { extractVideoStill } from './VideoStill';
import type { ReadStreamRange, ReadStreamResult, StorageDriver } from '../storage/StorageDriver';

const MAX_FILENAME_LENGTH = 200;
const CONTROL_AND_UNSAFE_FILENAME_CHARS_RE = /[\u0000-\u001f\u007f<>:"|?*]/g;
const SNOWFLAKE_RE = /^\d+$/;
const ATTACHMENT_PATH_RE = /^\/(?:media\/files|channels(?=\/\d+\/attachments\/))\/(\d+)\/(?:attachments\/)?(\d+)\/([^/]+)$/;
const FILE_TOKEN_TTL_MS = 5 * 60 * 1000;
const MAX_REMEMBERED_FAILURES = 10_000;

const stillKey = (storageKey: string) => `${storageKey}.still.webp`;
const MIME_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

const EXTENSION_MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.zip': 'application/zip',
};

const DANGEROUS_INLINE_MIME_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/xml',
  'text/xml',
]);

export interface AttachmentRow {
  id: string;
  message_id: string | null;
  channel_id: string;
  uploader_id: string | null;
  filename: string;
  content_type: string | null;
  size: number;
  storage_key: string;
  sha256: string | null;
  width: number | null;
  height: number | null;
  description: string | null;
  flags: number;
  status: string;
  expires_at: string | null;
  created_at: string;
}

export interface AttachmentServiceDeps {
  db: AppDatabase;
  config: AppConfig;
  snowflakes: SnowflakeGenerator;
  storage: StorageDriver;
}

export interface PresignedUploadRequestItem {
  id: number | string;
  filename: string;
  file_size: number;
  content_type?: string;
}

export interface PresignedUploadResponseItem {
  id: number | string;
  attachment_id: string;
  upload_mode: 'singlepart';
  filename: string;
  upload_filename: string;
  upload_url: string;
  file_size: number;
  content_type: string;
  expires_at: string;
}

export interface CompleteUploadRequestItem {
  upload_filename: string;
  upload_id?: string;
}

export interface CompleteUploadResponseItem {
  upload_filename: string;
  attachment_id: string;
  filename: string;
  content_type: string | null;
  size: number;
  sha256: string | null;
  url: string;
}

export interface FormattedAttachmentUrl {
  url: string;
  proxy_url: string;
  expires_at: string | null;
}

export interface SerializedAttachment {
  id: string;
  filename: string;
  description?: string;
  content_type: string | null;
  content_hash: string | null;
  size: number;
  url: string;
  proxy_url: string;
  width: number | null;
  height: number | null;
  flags: number;
  expires_at: string | null;
}

export interface ReadableAttachment {
  row: AttachmentRow;
  size: number;
  etag: string;
  contentType: string;
  disposition: string;
  cacheControl: string;
  openStream: (range?: ReadStreamRange) => Promise<ReadStreamResult>;
}

interface UploadTokenPayload {
  p: 'upload';
  id: string;
  ch: string;
  u: string;
  exp: number;
}

/** Strips path traversal segments, separators, and control characters from untrusted filenames. */
export function sanitizeFilename(raw: string): string {
  const withoutControls = raw.replace(CONTROL_AND_UNSAFE_FILENAME_CHARS_RE, '');
  const segments = withoutControls
    .split(/[\\/]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.' && s !== '..');
  let base = segments.length > 0 ? segments[segments.length - 1]! : '';
  base = base.replace(/\.{2,}/g, '.').replace(/^\.+/, '').trim();
  if (!base || base === '.' || base === '..') {
    return 'file';
  }
  if (base.length > MAX_FILENAME_LENGTH) {
    const dotIndex = base.lastIndexOf('.');
    if (dotIndex > 0 && base.length - dotIndex <= 16) {
      const ext = base.slice(dotIndex);
      base = `${base.slice(0, MAX_FILENAME_LENGTH - ext.length)}${ext}`;
    } else {
      base = base.slice(0, MAX_FILENAME_LENGTH);
    }
  }
  return base;
}

/** Validates whether a raw route/URL filename segment is strictly a safe single basename. */
export function isSafeRouteFilename(filename: string): boolean {
  if (!filename || filename.length > MAX_FILENAME_LENGTH) return false;
  if (filename === '.' || filename === '..' || filename.includes('..')) return false;
  if (filename.includes('/') || filename.includes('\\') || filename.includes('\0')) return false;
  if (/[\u0000-\u001f\u007f]/.test(filename)) return false;
  return true;
}

export function inferContentType(filename: string, explicit?: string | null): string {
  if (explicit) {
    const trimmed = explicit.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (MIME_TYPE_RE.test(trimmed)) {
      return trimmed;
    }
  }
  const dotIdx = filename.lastIndexOf('.');
  if (dotIdx >= 0) {
    const ext = filename.slice(dotIdx).toLowerCase();
    const mapped = EXTENSION_MIME_MAP[ext];
    if (mapped) return mapped;
  }
  return 'application/octet-stream';
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Manages attachment upload presigning, streaming disk persistence, HMAC tokens, URL refresh, and access-checked reads. */
export class AttachmentService {
  private readonly db: AppDatabase;
  private readonly config: AppConfig;
  private readonly snowflakes: SnowflakeGenerator;
  private readonly storage: StorageDriver;
  private readonly signingSecret: string;
  private readonly publicBaseUrl: string;
  private readonly pendingStills = new Map<string, Promise<boolean>>();
  private readonly videosWithoutStill = new Set<string>();

  constructor(deps: AttachmentServiceDeps) {
    this.db = deps.db;
    this.config = deps.config;
    this.snowflakes = deps.snowflakes;
    this.storage = deps.storage;
    const configuredSecret = deps.config.media.signingSecret.trim();
    this.signingSecret = configuredSecret.length > 0 ? configuredSecret : randomBytes(32).toString('hex');
    this.publicBaseUrl = deps.config.server.publicUrl.replace(/\/+$/, '');
  }

  private signHmac(message: string): string {
    return createHmac('sha256', this.signingSecret).update(message).digest('base64url');
  }

  private createUploadToken(payload: UploadTokenPayload): string {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = this.signHmac(`upload:${encoded}`);
    return `${encoded}.${sig}`;
  }

  private verifyUploadToken(token: string | undefined, expectedAttachmentId: string): UploadTokenPayload {
    if (!token) {
      throw new UnauthorizedError({ code: APIErrorCodes.INVALID_TOKEN, message: 'Missing upload token' });
    }
    const dot = token.indexOf('.');
    if (dot <= 0 || dot === token.length - 1) {
      throw new ForbiddenError({ code: APIErrorCodes.INVALID_TOKEN, message: 'Invalid upload token' });
    }
    const encoded = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expectedSig = this.signHmac(`upload:${encoded}`);
    if (!constantTimeEquals(sig, expectedSig)) {
      throw new ForbiddenError({ code: APIErrorCodes.INVALID_TOKEN, message: 'Invalid upload token signature' });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    } catch {
      throw new ForbiddenError({ code: APIErrorCodes.INVALID_TOKEN, message: 'Malformed upload token' });
    }

    const record = parsed as Partial<UploadTokenPayload> | null;
    if (
      !record ||
      record.p !== 'upload' ||
      typeof record.id !== 'string' ||
      typeof record.ch !== 'string' ||
      typeof record.u !== 'string' ||
      typeof record.exp !== 'number' ||
      record.id !== expectedAttachmentId
    ) {
      throw new ForbiddenError({ code: APIErrorCodes.INVALID_TOKEN, message: 'Invalid upload token payload' });
    }

    if (Date.now() > record.exp) {
      throw new ForbiddenError({ code: APIErrorCodes.INVALID_TOKEN, message: 'Upload token expired' });
    }

    return record as UploadTokenPayload;
  }

  private signReadParams(channelId: string, attachmentId: string, filename: string): { ex: number; hm: string } {
    const ex = Math.floor(Date.now() / 1000) + this.config.media.readUrlTtlSeconds;
    const hm = this.signHmac(`read:${channelId}:${attachmentId}:${filename}:${ex}`);
    return { ex, hm };
  }

  private verifyReadSignature(
    channelId: string,
    attachmentId: string,
    filename: string,
    exRaw: string | undefined,
    hmRaw: string | undefined,
  ): void {
    if (!exRaw || !hmRaw || !/^\d+$/.test(exRaw)) {
      throw new ForbiddenError({ code: APIErrorCodes.INVALID_TOKEN, message: 'Missing or invalid media signature' });
    }
    const ex = Number(exRaw);
    const expected = this.signHmac(`read:${channelId}:${attachmentId}:${filename}:${ex}`);
    if (!constantTimeEquals(hmRaw, expected)) {
      throw new ForbiddenError({ code: APIErrorCodes.INVALID_TOKEN, message: 'Invalid media signature' });
    }
    if (Math.floor(Date.now() / 1000) > ex) {
      throw new ForbiddenError({ code: APIErrorCodes.INVALID_TOKEN, message: 'Media signature expired' });
    }
  }

  private assertCanUploadToChannel(userId: string, channelId: string): void {
    const access = resolveChannelAccess(this.db, channelId, userId);
    // Files for a new post are uploaded to its forum or media channel, which holds no messages itself.
    if (!isTextCapableChannelType(access.channel.type) && !THREAD_ONLY_CHANNEL_TYPES.has(access.channel.type)) {
      throw new BadRequestError({
        code: APIErrorCodes.CANNOT_SEND_MESSAGES_IN_NON_TEXT_CHANNEL,
        message: 'Cannot send messages in a non-text channel',
      });
    }
    assertNotTimedOut(access);
    assertThreadMutable(access);
    if (access.isGuild && !access.isOwner) {
      if (
        !hasPermission(access.permissions, PermissionBits.SEND_MESSAGES) ||
        !hasPermission(access.permissions, PermissionBits.ATTACH_FILES)
      ) {
        throw new MissingPermissionsError();
      }
    }
  }

  /** Creates pending attachment rows and signed singlepart PUT upload URLs for a channel. */
  async requestUploadTargets(
    userId: string,
    channelId: string,
    items: PresignedUploadRequestItem[],
  ): Promise<PresignedUploadResponseItem[]> {
    this.assertCanUploadToChannel(userId, channelId);

    const maxBytes = this.config.media.maxFileSizeBytes;
    for (const item of items) {
      if (item.file_size > maxBytes) {
        throw new PayloadTooLargeError(maxBytes);
      }
    }

    const expiresAtMs = Date.now() + this.config.media.uploadUrlTtlSeconds * 1000;
    const expiresAtIso = new Date(expiresAtMs).toISOString();
    const results: PresignedUploadResponseItem[] = [];

    for (const item of items) {
      const safeFilename = sanitizeFilename(item.filename);
      const attachmentId = this.snowflakes.generateString();
      const contentType = inferContentType(safeFilename, item.content_type);
      const storageKey = `attachments/${channelId}/${attachmentId}/${safeFilename}`;

      await this.storage.createUploadTarget({
        uploadId: attachmentId,
        storageKey,
        contentType,
        maxBytes,
        expiresAt: expiresAtIso,
      });

      this.db.sqlite
        .query(
          `INSERT INTO attachments (
            id, message_id, channel_id, uploader_id, filename, content_type,
            size, storage_key, status, expires_at
          ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .run(attachmentId, channelId, userId, safeFilename, contentType, item.file_size, storageKey, expiresAtIso);

      const token = this.createUploadToken({
        p: 'upload',
        id: attachmentId,
        ch: channelId,
        u: userId,
        exp: expiresAtMs,
      });

      results.push({
        id: item.id,
        attachment_id: attachmentId,
        upload_mode: 'singlepart',
        filename: safeFilename,
        upload_filename: attachmentId,
        upload_url: `${this.publicBaseUrl}/media/upload/${attachmentId}?token=${encodeURIComponent(token)}`,
        file_size: item.file_size,
        content_type: contentType,
        expires_at: expiresAtIso,
      });
    }

    return results;
  }

  /** Streams an incoming binary PUT payload directly to disk while enforcing `maxFileSizeBytes`. */
  async handleStreamingUpload(params: {
    attachmentId: string;
    token: string | undefined;
    contentLengthHeader: string | undefined;
    bodyStream: ReadableStream<Uint8Array> | null;
    authenticatedUserId?: string;
  }): Promise<{
    id: string;
    attachment_id: string;
    upload_filename: string;
    filename: string;
    size: number;
    sha256: string;
    etag: string;
    status: 'uploaded';
  }> {
    let tokenPayload: UploadTokenPayload;
    try {
      tokenPayload = this.verifyUploadToken(params.token, params.attachmentId);
    } catch (error) {
      await params.bodyStream?.cancel().catch(() => undefined);
      throw error;
    }

    if (params.authenticatedUserId && params.authenticatedUserId !== tokenPayload.u) {
      await params.bodyStream?.cancel().catch(() => undefined);
      throw new MissingAccessError();
    }

    const row = this.db.sqlite
      .query('SELECT * FROM attachments WHERE id = ? AND channel_id = ?')
      .get(params.attachmentId, tokenPayload.ch) as AttachmentRow | null;
    if (!row) {
      await params.bodyStream?.cancel().catch(() => undefined);
      throw new NotFoundError({ message: 'Attachment upload target not found' });
    }
    if (row.uploader_id !== tokenPayload.u) {
      await params.bodyStream?.cancel().catch(() => undefined);
      throw new MissingAccessError();
    }
    if (row.status !== 'pending') {
      await params.bodyStream?.cancel().catch(() => undefined);
      throw new ConflictError({ message: 'Attachment upload already finalized' });
    }

    const maxBytes = this.config.media.maxFileSizeBytes;
    if (params.contentLengthHeader !== undefined) {
      const declaredLength = Number(params.contentLengthHeader);
      if (!Number.isFinite(declaredLength) || declaredLength < 0 || !Number.isInteger(declaredLength)) {
        await params.bodyStream?.cancel().catch(() => undefined);
        throw new BadRequestError({ message: 'Invalid Content-Length header' });
      }
      if (declaredLength > maxBytes) {
        await params.bodyStream?.cancel().catch(() => undefined);
        throw new PayloadTooLargeError(maxBytes);
      }
    }

    const stream =
      params.bodyStream ??
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });

    const written = await this.storage.writeStream(row.storage_key, stream, { maxBytes });

    const dimensions = await this.measure(row.storage_key, row.content_type, written.size);

    this.db.sqlite
      .query(
        `UPDATE attachments SET size = ?, sha256 = ?, width = ?, height = ?, status = 'uploaded'
         WHERE id = ? AND status = 'pending'`,
      )
      .run(written.size, written.sha256, dimensions?.width ?? null, dimensions?.height ?? null, row.id);

    return {
      id: row.id,
      attachment_id: row.id,
      upload_filename: row.id,
      filename: row.filename,
      size: written.size,
      sha256: written.sha256,
      etag: written.etag,
      status: 'uploaded',
    };
  }

  private measure(storageKey: string, contentType: string | null, size: number): Promise<Dimensions | null> {
    return readDimensions(contentType ?? '', size, async (start, length) => {
      const end = Math.min(start + length, size) - 1;
      if (end < start) return Buffer.alloc(0);
      const { stream } = await this.storage.openReadStream(storageKey, { start, end });
      return Buffer.from(await new Response(stream).arrayBuffer());
    });
  }

  /** Stores a file that arrived together with its message and returns the attachment ID. */
  async storeFile(input: {
    /** `null` for webhooks. */
    userId: string | null;
    channelId: string;
    filename: string;
    contentType: string | undefined;
    stream: ReadableStream<Uint8Array>;
  }): Promise<string> {
    if (input.userId !== null) this.assertCanUploadToChannel(input.userId, input.channelId);
    const id = this.snowflakes.generateString();
    const filename = sanitizeFilename(input.filename);
    // Some clients label every file as binary; the extension says more then.
    const declared = input.contentType?.startsWith('application/octet-stream') ? null : input.contentType;
    const contentType = inferContentType(filename, declared);
    const storageKey = `attachments/${input.channelId}/${id}/${filename}`;
    const written = await this.storage.writeStream(storageKey, input.stream, {
      maxBytes: this.config.media.maxFileSizeBytes,
    });
    const dimensions = await this.measure(storageKey, contentType, written.size);
    this.db.sqlite
      .query(
        `INSERT INTO attachments (
          id, message_id, channel_id, uploader_id, filename, content_type,
          size, storage_key, sha256, width, height, status, expires_at
        ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?)`,
      )
      .run(
        id,
        input.channelId,
        input.userId,
        filename,
        contentType,
        written.size,
        storageKey,
        written.sha256,
        dimensions?.width ?? null,
        dimensions?.height ?? null,
        new Date(Date.now() + this.config.media.uploadUrlTtlSeconds * 1000).toISOString(),
      );
    return id;
  }

  /** Deletes those of the given attachments that no message uses. */
  async discardUnused(ids: string[]): Promise<void> {
    const storageKeys = ids.flatMap((id) => {
      const row = this.db.sqlite
        .query('DELETE FROM attachments WHERE id = ? AND message_id IS NULL RETURNING storage_key')
        .get(id) as { storage_key: string } | null;
      return row ? [row.storage_key] : [];
    });
    if (storageKeys.length > 0) await this.deleteAttachmentFiles(storageKeys);
  }

  /** Finalizes uploaded attachments so they can be linked to a message. */
  async completeUploads(
    userId: string,
    channelId: string,
    uploads: CompleteUploadRequestItem[],
  ): Promise<CompleteUploadResponseItem[]> {
    this.assertCanUploadToChannel(userId, channelId);

    const results: CompleteUploadResponseItem[] = [];
    for (const item of uploads) {
      const row = this.db.sqlite
        .query('SELECT * FROM attachments WHERE id = ? AND channel_id = ?')
        .get(item.upload_filename, channelId) as AttachmentRow | null;
      if (!row) {
        throw new NotFoundError({ message: 'Uploaded attachment not found' });
      }
      if (row.uploader_id !== userId) {
        throw new MissingAccessError();
      }
      if (row.status !== 'uploaded' && row.status !== 'completed') {
        throw new BadRequestError({ message: 'Attachment upload has not received data yet' });
      }
      if (this.storage.statObject) {
        const meta = await this.storage.statObject(row.storage_key);
        if (!meta) {
          throw new NotFoundError({ message: 'Uploaded attachment object missing from storage' });
        }
      }

      if (row.status !== 'completed') {
        this.db.sqlite
          .query("UPDATE attachments SET status = 'completed' WHERE id = ? AND status = 'uploaded'")
          .run(row.id);
      }

      const formatted = this.formatAttachmentUrl(row);
      results.push({
        upload_filename: row.id,
        attachment_id: row.id,
        filename: row.filename,
        content_type: row.content_type,
        size: row.size,
        sha256: row.sha256,
        url: formatted.url,
      });
    }
    return results;
  }

  /** Files are read through the API with the access checks of their message, as announced to clients in discovery. */
  private get servedThroughApi(): boolean {
    return !this.config.media.publicCaddyServe;
  }

  /** Formats the API, public or signed read URL for an attachment row. */
  formatAttachmentUrl(
    row: Pick<AttachmentRow, 'id' | 'channel_id' | 'filename'> & { message_id?: string | null },
  ): FormattedAttachmentUrl {
    const filename = encodeURIComponent(row.filename);
    if (this.servedThroughApi) {
      // Clients only send credentials for exactly this path.
      const path = `${this.publicBaseUrl}/v1/channels/${row.channel_id}/attachments/${row.id}/${filename}`;
      const url = row.message_id ? `${path}?mid=${row.message_id}` : path;
      return { url, proxy_url: url, expires_at: null };
    }
    const base = `${this.publicBaseUrl}/media/files/${row.channel_id}/${row.id}/${filename}`;
    if (!this.config.media.signedReadUrls) {
      return { url: base, proxy_url: base, expires_at: null };
    }
    const { ex, hm } = this.signReadParams(row.channel_id, row.id, row.filename);
    const signed = `${base}?ex=${ex}&hm=${hm}`;
    return {
      url: signed,
      proxy_url: signed,
      expires_at: new Date(ex * 1000).toISOString(),
    };
  }

  /** Re-signs authorized instance attachment URLs and returns non-instance URLs unchanged. */
  refreshUrls(userId: string, urls: string[]): Array<{ original: string; refreshed: string }> {
    let publicOrigin: string | null = null;
    let publicPathPrefix = '';
    try {
      const parsedBase = new URL(this.publicBaseUrl);
      publicOrigin = parsedBase.origin;
      publicPathPrefix = parsedBase.pathname.replace(/\/+$/, '');
    } catch {
      publicOrigin = null;
    }

    return urls.map((original) => {
      let target: URL;
      let isRelative = false;
      try {
        target = new URL(original);
      } catch {
        if (!original.startsWith('/')) {
          return { original, refreshed: original };
        }
        isRelative = true;
        target = new URL(original, this.publicBaseUrl);
      }

      if (!isRelative && publicOrigin && target.origin !== publicOrigin) {
        return { original, refreshed: original };
      }

      let pathname = target.pathname;
      if (publicPathPrefix && pathname.startsWith(`${publicPathPrefix}/`)) {
        pathname = pathname.slice(publicPathPrefix.length);
      }
      pathname = pathname.replace(/^\/v\d+(?=\/)/, '');

      const match = ATTACHMENT_PATH_RE.exec(pathname);
      if (!match) {
        return { original, refreshed: original };
      }

      const channelId = match[1]!;
      const attachmentId = match[2]!;
      let decodedFilename: string;
      try {
        decodedFilename = decodeURIComponent(match[3]!);
      } catch {
        throw new BadRequestError({ message: 'Invalid attachment filename' });
      }
      if (!SNOWFLAKE_RE.test(channelId) || !SNOWFLAKE_RE.test(attachmentId) || !isSafeRouteFilename(decodedFilename)) {
        throw new BadRequestError({ message: 'Invalid attachment filename' });
      }

      this.assertCanRead(userId, channelId);

      const row = this.db.sqlite
        .query('SELECT id, channel_id, uploader_id, filename, status FROM attachments WHERE id = ? AND channel_id = ?')
        .get(attachmentId, channelId) as Pick<
        AttachmentRow,
        'id' | 'channel_id' | 'uploader_id' | 'filename' | 'status'
      > | null;
      if (!row || row.filename !== decodedFilename) {
        throw new NotFoundError({ message: 'Attachment not found' });
      }
      const canRefreshStatus =
        row.status === 'attached' ||
        (row.uploader_id === userId && (row.status === 'uploaded' || row.status === 'completed'));
      if (!canRefreshStatus) {
        throw new NotFoundError({ message: 'Attachment not found' });
      }

      const refreshed = new URL(this.formatAttachmentUrl(row).url);
      for (const [k, v] of target.searchParams.entries()) {
        if (!['ex', 'hm', 'mid', 'mt'].includes(k)) refreshed.searchParams.append(k, v);
      }
      return { original, refreshed: refreshed.toString() };
    });
  }

  /** Issues a token that opens one file for a few minutes in requests that cannot send credentials, such as video players. */
  createFileToken(userId: string, sessionId: string, url: string): { token: string; expires_at: string } {
    const match = this.servedThroughApi && this.parseOwnUrl(url);
    const row =
      match &&
      (this.db.sqlite
        .query("SELECT channel_id FROM attachments WHERE id = ? AND channel_id = ? AND status = 'attached'")
        .get(match.attachmentId, match.channelId) as { channel_id: string } | null);
    if (!row) throw new NotFoundError({ message: 'Attachment not found' });
    this.assertCanRead(userId, row.channel_id);
    const expiresAt = Date.now() + FILE_TOKEN_TTL_MS;
    const payload = `${sessionId}.${expiresAt}`;
    return {
      token: `${payload}.${this.signHmac(`file:${match.attachmentId}:${payload}`)}`,
      expires_at: new Date(expiresAt).toISOString(),
    };
  }

  /** Returns the user behind a file token while the session it was issued to is still signed in. */
  resolveFileToken(attachmentId: string, token: string): string {
    const [sessionId = '', expiresAt = '', signature = ''] = token.split('.');
    const valid =
      constantTimeEquals(signature, this.signHmac(`file:${attachmentId}:${sessionId}.${expiresAt}`)) &&
      Number(expiresAt) > Date.now();
    const session = valid
      ? (this.db.sqlite
          .query(
            `SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
             WHERE s.id = ? AND s.revoked_at IS NULL AND u.disabled = 0`,
          )
          .get(sessionId) as { user_id: string } | null)
      : null;
    if (!session) {
      throw new UnauthorizedError({ code: APIErrorCodes.INVALID_TOKEN, message: 'Invalid or expired attachment token' });
    }
    return session.user_id;
  }

  private parseOwnUrl(url: string): { channelId: string; attachmentId: string } | null {
    if (!url.startsWith(`${this.publicBaseUrl}/`) || !URL.canParse(url)) return null;
    const path = new URL(url).pathname.slice(new URL(this.publicBaseUrl).pathname.replace(/\/+$/, '').length);
    const match = ATTACHMENT_PATH_RE.exec(path.replace(/^\/v\d+(?=\/)/, ''));
    return match && { channelId: match[1]!, attachmentId: match[2]! };
  }

  private assertCanRead(userId: string, channelId: string): void {
    const access = resolveChannelAccess(this.db, channelId, userId);
    if (access.isGuild && !access.isOwner && !hasPermission(access.permissions, PermissionBits.READ_MESSAGE_HISTORY)) {
      throw new MissingAccessError();
    }
  }

  /** Resolves an attachment for reading: by channel/DM access through the API, by signature when served publicly. */
  async resolveReadableAttachment(params: {
    userId?: string;
    channelId: string;
    attachmentId: string;
    filename: string;
    ex?: string;
    hm?: string;
    download?: boolean;
  }): Promise<ReadableAttachment> {
    if (!isSafeRouteFilename(params.filename)) {
      throw new BadRequestError({ message: 'Invalid attachment filename' });
    }

    if (this.servedThroughApi) {
      if (!params.userId) {
        throw new UnauthorizedError({ code: APIErrorCodes.UNAUTHORIZED });
      }
      this.assertCanRead(params.userId, params.channelId);
    } else if (this.config.media.signedReadUrls) {
      this.verifyReadSignature(params.channelId, params.attachmentId, params.filename, params.ex, params.hm);
    }

    const row = this.db.sqlite
      .query('SELECT * FROM attachments WHERE id = ? AND channel_id = ?')
      .get(params.attachmentId, params.channelId) as AttachmentRow | null;
    if (!row || row.filename !== params.filename) {
      throw new NotFoundError({ message: 'Attachment not found' });
    }

    const isReadableStatus =
      row.status === 'attached' ||
      (!this.config.media.publicCaddyServe &&
        params.userId !== undefined &&
        row.uploader_id === params.userId &&
        (row.status === 'uploaded' || row.status === 'completed'));
    if (!isReadableStatus) {
      throw new NotFoundError({ message: 'Attachment not found' });
    }

    const stat = this.storage.statObject ? await this.storage.statObject(row.storage_key) : null;
    const size = stat ? stat.size : row.size;
    if (this.storage.statObject && !stat) {
      throw new NotFoundError({ message: 'Attachment file not found' });
    }

    const etag = `"${row.sha256 ?? `${row.id}-${size}`}"`;
    const contentType = row.content_type || inferContentType(row.filename);
    const baseMime = baseContentType(contentType);
    const dispositionType = params.download || DANGEROUS_INLINE_MIME_TYPES.has(baseMime) ? 'attachment' : 'inline';
    const headerFilename = row.filename.replace(/["\\\r\n]/g, '_');
    const disposition = `${dispositionType}; filename="${headerFilename}"; filename*=UTF-8''${encodeURIComponent(row.filename)}`;
    const cacheVisibility = this.config.media.publicCaddyServe ? 'public' : 'private';
    const cacheControl = `${cacheVisibility}, max-age=${this.config.media.readUrlTtlSeconds}`;

    return {
      row,
      size,
      etag,
      contentType,
      disposition,
      cacheControl,
      openStream: (range?: ReadStreamRange) => this.storage.openReadStream(row.storage_key, range),
    };
  }

  /** Opens the still image of a video. It is made when first asked for and kept next to the video. */
  async openVideoStill(row: AttachmentRow, contentType: string): Promise<ReadStreamResult | null> {
    const key = stillKey(row.storage_key);
    if (await this.storage.statObject?.(key)) return this.storage.openReadStream(key);
    if (this.videosWithoutStill.has(key)) return null;
    let made = this.pendingStills.get(key);
    if (!made) {
      made = this.makeVideoStill(row.storage_key, contentType).finally(() => this.pendingStills.delete(key));
      this.pendingStills.set(key, made);
    }
    return (await made) ? this.storage.openReadStream(key) : null;
  }

  private async makeVideoStill(storageKey: string, contentType: string): Promise<boolean> {
    const file = this.storage.resolveSafePath?.(storageKey);
    const still = file && (await extractVideoStill(this.config.media.ffmpegPath, baseContentType(contentType), file));
    if (!still) {
      if (this.videosWithoutStill.size >= MAX_REMEMBERED_FAILURES) this.videosWithoutStill.clear();
      this.videosWithoutStill.add(stillKey(storageKey));
      return false;
    }
    await this.storage.writeStream(stillKey(storageKey), new Blob([still as Uint8Array<ArrayBuffer>]).stream(), { maxBytes: still.byteLength });
    // The message may have been deleted in the meantime.
    await this.deleteAttachmentFiles([storageKey]);
    return true;
  }

  /** Measures files that were uploaded before their size could be read. */
  async measureOlderFiles(): Promise<number> {
    const rows = this.db.sqlite
      .query(
        `SELECT id, storage_key, content_type, size FROM attachments
         WHERE width IS NULL AND status = 'attached' AND content_type <> 'image/svg+xml'
           AND (content_type LIKE 'image/%' OR content_type LIKE 'video/%')`,
      )
      .all() as Array<Pick<AttachmentRow, 'id' | 'storage_key' | 'content_type' | 'size'>>;
    let measured = 0;
    for (const row of rows) {
      const dimensions = await this.measure(row.storage_key, row.content_type, row.size);
      if (!dimensions) continue;
      this.db.sqlite
        .query('UPDATE attachments SET width = ?, height = ? WHERE id = ?')
        .run(dimensions.width, dimensions.height, row.id);
      measured += 1;
    }
    return measured;
  }

  /** Deletes physical media objects from storage (best-effort for message/channel cleanup). */
  async deleteAttachmentFiles(storageKeys: string[]): Promise<void> {
    // Published announcement copies share files with their source.
    const unused = storageKeys.filter(
      (key) => !this.db.sqlite.query('SELECT 1 FROM attachments WHERE storage_key = ? LIMIT 1').get(key),
    );
    await Promise.allSettled(unused.flatMap((key) => [this.storage.deleteObject(key), this.storage.deleteObject(stillKey(key))]));
  }
}
