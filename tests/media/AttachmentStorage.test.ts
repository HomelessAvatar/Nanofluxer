// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttpApp } from '../../src/app';
import { loadConfig, type AppConfig } from '../../src/config/Config';
import { APIErrorCodes, ChannelOverwriteTypes, ChannelTypes, PermissionBits } from '../../src/core/Constants';
import { PayloadTooLargeError } from '../../src/core/Errors';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase, type AppDatabase } from '../../src/db/Database';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';
import { EventBus } from '../../src/runtime/EventBus';
import { LocalStorageDriver } from '../../src/storage/LocalStorageDriver';

interface MediaTestHarness {
  db: AppDatabase;
  store: EphemeralStore;
  bus: EventBus;
  snowflakes: SnowflakeGenerator;
  config: AppConfig;
  mediaDir: string;
  app: ReturnType<typeof createHttpApp>;
}

const harnesses: MediaTestHarness[] = [];

function createHarness(overrides: {
  maxFileSizeBytes?: number;
  signedReadUrls?: boolean;
  readUrlTtlSeconds?: number;
  uploadUrlTtlSeconds?: number;
  publicCaddyServe?: boolean;
  signingSecret?: string;
} = {}): MediaTestHarness {
  const mediaDir = mkdtempSync(join(tmpdir(), 'nanofluxer-media-test-'));
  const config = loadConfig({
    server: { publicUrl: 'https://chat.example.com' },
    email: { driver: 'none' },
    media: {
      dataDir: mediaDir,
      maxFileSizeBytes: overrides.maxFileSizeBytes ?? 1024 * 1024,
      signingSecret: overrides.signingSecret ?? 'test-media-signing-secret-0123456789',
      signedReadUrls: overrides.signedReadUrls ?? true,
      readUrlTtlSeconds: overrides.readUrlTtlSeconds ?? 3600,
      uploadUrlTtlSeconds: overrides.uploadUrlTtlSeconds ?? 900,
      publicCaddyServe: overrides.publicCaddyServe ?? false,
    },
  });
  const db = openDatabase(':memory:');
  const snowflakes = new SnowflakeGenerator({ workerId: 1 });
  const store = new EphemeralStore({ cleanupIntervalMs: 0 });
  const bus = new EventBus();
  const app = createHttpApp({ config, db, snowflakes, store, bus });
  const harness = { db, store, bus, snowflakes, config, mediaDir, app };
  harnesses.push(harness);
  return harness;
}

afterEach(() => {
  while (harnesses.length > 0) {
    const h = harnesses.pop()!;
    h.store.dispose();
    h.db.close();
    rmSync(h.mediaDir, { recursive: true, force: true });
  }
});

async function registerUser(
  app: ReturnType<typeof createHttpApp>,
  username: string,
): Promise<{ token: string; userId: string }> {
  const res = await app.request('/v1/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: `${username}@example.com`,
      username,
      password: 'Password123!',
      consent: true,
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string; user_id: string };
  return { token: body.token, userId: body.user_id };
}

async function createDmChannel(
  app: ReturnType<typeof createHttpApp>,
  token: string,
  recipientId: string,
): Promise<string> {
  const res = await app.request('/v1/users/@me/channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: token },
    body: JSON.stringify({ recipient_id: recipientId }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { id: string };
  return body.id;
}

function listFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

function toRequestPath(fullUrl: string): string {
  const parsed = new URL(fullUrl);
  return `${parsed.pathname}${parsed.search}`;
}

describe('Local Media Storage & API-Proxied Attachments', () => {
  test('presigned upload -> streaming PUT -> /complete -> message attachment link -> GET with Range + ETag + 304', async () => {
    const { app, mediaDir } = createHarness();
    const alice = await registerUser(app, 'alice');

    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ name: 'Media Guild' }),
    });
    expect(guildRes.status).toBe(200);
    const guild = (await guildRes.json()) as { id: string; channels: Array<{ id: string; type: number }> };
    const channelId = guild.channels.find((c) => c.type === ChannelTypes.GUILD_TEXT)!.id;

    const payload = new TextEncoder().encode('Hello Nanofluxer media streaming!');

    // 1. Request upload target
    const presignRes = await app.request(`/v1/channels/${channelId}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        attachments: [
          {
            id: 0,
            filename: 'hello.txt',
            file_size: payload.byteLength,
            content_type: 'text/plain',
          },
        ],
      }),
    });
    expect(presignRes.status).toBe(200);
    const presignBody = (await presignRes.json()) as {
      attachments: Array<{
        id: number;
        filename: string;
        upload_filename: string;
        upload_url: string;
        file_size: number;
        content_type: string;
      }>;
    };
    expect(presignBody.attachments).toHaveLength(1);
    const uploadItem = presignBody.attachments[0]!;
    expect(uploadItem.filename).toBe('hello.txt');
    expect(uploadItem.upload_url).toContain('/media/upload/');

    // 2. Streaming PUT directly to disk
    const putStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload.slice(0, 10));
        controller.enqueue(payload.slice(10));
        controller.close();
      },
    });
    const putRes = await app.request(toRequestPath(uploadItem.upload_url), {
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain' },
      body: putStream,
    });
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as { size: number; sha256: string; status: string };
    expect(putBody.size).toBe(payload.byteLength);
    expect(putBody.status).toBe('uploaded');
    expect(listFilesRecursive(mediaDir).length).toBe(1);

    // 3. Complete upload
    const completeRes = await app.request(`/v1/channels/${channelId}/attachments/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        uploads: [{ upload_filename: uploadItem.upload_filename, upload_id: uploadItem.upload_filename }],
      }),
    });
    expect(completeRes.status).toBe(200);
    const completeBody = (await completeRes.json()) as {
      uploads: Array<{ upload_filename: string; url: string }>;
    };
    expect(completeBody.uploads).toHaveLength(1);
    expect(completeBody.uploads[0]!.upload_filename).toBe(uploadItem.upload_filename);

    // 4. Send message linking finalized attachment (with empty text content allowed when attachment present)
    const msgRes = await app.request(`/v1/channels/${channelId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        content: '',
        attachments: [
          {
            id: 0,
            upload_filename: uploadItem.upload_filename,
            filename: 'hello.txt',
            description: 'greeting file',
          },
        ],
      }),
    });
    expect(msgRes.status).toBe(200);
    const msgBody = (await msgRes.json()) as {
      id: string;
      attachments: Array<{
        id: string;
        filename: string;
        description?: string;
        size: number;
        content_type: string;
        content_hash: string;
        url: string;
        proxy_url: string;
        expires_at: string;
      }>;
    };
    expect(msgBody.attachments).toHaveLength(1);
    const att = msgBody.attachments[0]!;
    expect(att.filename).toBe('hello.txt');
    expect(att.description).toBe('greeting file');
    expect(att.size).toBe(payload.byteLength);
    expect(att.url).toContain(`/v1/channels/${channelId}/attachments/${att.id}/hello.txt?mid=`);

    // 5. Authorized GET /media/files/... full body + ETag + Cache-Control
    const readPath = toRequestPath(att.url);
    const getRes = await app.request(readPath, {
      method: 'GET',
      headers: { Authorization: alice.token },
    });
    expect(getRes.status).toBe(200);
    const etag = getRes.headers.get('ETag');
    expect(etag).toBeTruthy();
    expect(getRes.headers.get('Accept-Ranges')).toBe('bytes');
    expect(getRes.headers.get('Cache-Control')).toContain('private');
    expect(getRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(await getRes.text()).toBe('Hello Nanofluxer media streaming!');

    // 6. Conditional If-None-Match -> 304 Not Modified
    const notModRes = await app.request(readPath, {
      method: 'GET',
      headers: { Authorization: alice.token, 'If-None-Match': etag! },
    });
    expect(notModRes.status).toBe(304);

    // 7. Range request -> 206 Partial Content
    const rangeRes = await app.request(readPath, {
      method: 'GET',
      headers: { Authorization: alice.token, Range: 'bytes=6-15' },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('Content-Range')).toBe(`bytes 6-15/${payload.byteLength}`);
    expect(rangeRes.headers.get('Content-Length')).toBe('10');
    expect(await rangeRes.text()).toBe('Nanofluxer');

    // 8. Out-of-bounds Range -> 416
    const badRangeRes = await app.request(readPath, {
      method: 'GET',
      headers: { Authorization: alice.token, Range: 'bytes=9999-10000' },
    });
    expect(badRangeRes.status).toBe(416);

    // 9. HEAD request -> 200 with empty body
    const headRes = await app.request(readPath, {
      method: 'HEAD',
      headers: { Authorization: alice.token },
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('Content-Length')).toBe(String(payload.byteLength));
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);
  });

  test('Review Focus #2: payload exceeding max_file_size aborts stream with 413 and cleans up partial temp file', async () => {
    const maxBytes = 64;
    const { app, mediaDir } = createHarness({ maxFileSizeBytes: maxBytes });
    const alice = await registerUser(app, 'alice');
    const bob = await registerUser(app, 'bob');
    const dmId = await createDmChannel(app, alice.token, bob.userId);

    // Declared file_size > maxBytes rejected at presign
    const tooBigPresign = await app.request(`/v1/channels/${dmId}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        attachments: [{ id: 0, filename: 'big.bin', file_size: maxBytes + 1, content_type: 'application/octet-stream' }],
      }),
    });
    expect(tooBigPresign.status).toBe(413);
    const err1 = (await tooBigPresign.json()) as { code: string };
    expect(err1.code).toBe(APIErrorCodes.FILE_SIZE_TOO_LARGE);

    // Valid presign within limit
    const presignRes = await app.request(`/v1/channels/${dmId}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        attachments: [{ id: 0, filename: 'stream.bin', file_size: 32, content_type: 'application/octet-stream' }],
      }),
    });
    expect(presignRes.status).toBe(200);
    const { attachments } = (await presignRes.json()) as { attachments: Array<{ upload_url: string }> };
    const uploadPath = toRequestPath(attachments[0]!.upload_url);

    // Case A: Content-Length exceeds maxBytes -> immediate 413
    const clOversizeRes = await app.request(uploadPath, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(maxBytes + 10),
      },
      body: new Uint8Array(maxBytes + 10),
    });
    expect(clOversizeRes.status).toBe(413);
    expect(listFilesRecursive(mediaDir)).toEqual([]);

    // Case B: Chunked stream WITHOUT Content-Length exceeding maxBytes mid-stream -> aborts with 413 and cleans temp file
    let chunksPulled = 0;
    const chunkedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled <= 4) {
          controller.enqueue(new Uint8Array(32).fill(0x41));
        } else {
          controller.close();
        }
      },
    });

    const streamOversizeRes = await app.request(uploadPath, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: chunkedStream,
    });
    expect(streamOversizeRes.status).toBe(413);
    const err2 = (await streamOversizeRes.json()) as { code: string; max_size: number };
    expect(err2.code).toBe(APIErrorCodes.FILE_SIZE_TOO_LARGE);
    expect(err2.max_size).toBe(maxBytes);
    // Verify no leftover .tmp or target file on disk
    expect(listFilesRecursive(mediaDir)).toEqual([]);

    // Direct driver test: writeStream throws PayloadTooLargeError and leaves no partial files
    const driver = new LocalStorageDriver(mediaDir);
    const overflowStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(40));
        controller.enqueue(new Uint8Array(40));
        controller.close();
      },
    });
    await expect(driver.writeStream('attachments/1/2/test.bin', overflowStream, { maxBytes })).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );
    expect(listFilesRecursive(mediaDir)).toEqual([]);
  });

  test('Review Focus #2: ../../etc/passwd filename sanitizes to safe basename and traversal paths are rejected', async () => {
    const { app, mediaDir } = createHarness();
    const alice = await registerUser(app, 'alice');
    const bob = await registerUser(app, 'bob');
    const dmId = await createDmChannel(app, alice.token, bob.userId);

    const payload = new TextEncoder().encode('safe content');
    const presignRes = await app.request(`/v1/channels/${dmId}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        attachments: [
          {
            id: 0,
            filename: '../../etc/passwd\x00.txt',
            file_size: payload.byteLength,
            content_type: 'text/plain',
          },
        ],
      }),
    });
    expect(presignRes.status).toBe(200);
    const { attachments } = (await presignRes.json()) as {
      attachments: Array<{ filename: string; upload_filename: string; upload_url: string }>;
    };
    const item = attachments[0]!;
    expect(item.filename).not.toContain('..');
    expect(item.filename).not.toContain('/');
    expect(item.filename).not.toContain('\\');
    expect(item.filename).not.toContain('\x00');
    expect(item.filename).toBe('passwd.txt');

    // Also test pure ../../etc/passwd
    const presignRes2 = await app.request(`/v1/channels/${dmId}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        attachments: [{ id: 1, filename: '../../etc/passwd', file_size: payload.byteLength, content_type: 'text/plain' }],
      }),
    });
    expect(presignRes2.status).toBe(200);
    const body2 = (await presignRes2.json()) as {
      attachments: Array<{ filename: string; upload_filename: string; upload_url: string }>;
    };
    expect(body2.attachments[0]!.filename).toBe('passwd');

    const putRes = await app.request(toRequestPath(body2.attachments[0]!.upload_url), {
      method: 'PUT',
      body: payload,
    });
    expect(putRes.status).toBe(200);

    const filesOnDisk = listFilesRecursive(mediaDir);
    expect(filesOnDisk).toHaveLength(1);
    expect(filesOnDisk[0]!.startsWith(mediaDir)).toBe(true);

    await app.request(`/v1/channels/${dmId}/attachments/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ uploads: [{ upload_filename: body2.attachments[0]!.upload_filename }] }),
    });
    await app.request(`/v1/channels/${dmId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        attachments: [{ id: 0, upload_filename: body2.attachments[0]!.upload_filename }],
      }),
    });

    // Traversal attempt on GET route
    const traversalGet = await app.request(
      `/v1/media/files/${dmId}/${body2.attachments[0]!.upload_filename}/..%2F..%2Fetc%2Fpasswd`,
      {
        method: 'GET',
        headers: { Authorization: alice.token },
      },
    );
    expect([400, 403, 404]).toContain(traversalGet.status);

    // Direct storage driver traversal guard
    const driver = new LocalStorageDriver(mediaDir);
    await expect(
      driver.writeStream('../outside.txt', new ReadableStream({ start(c) { c.close(); } }), { maxBytes: 100 }),
    ).rejects.toThrow();
    await expect(driver.openReadStream('../outside.txt')).rejects.toThrow();
  });

  test('Review Focus #2: unauthorized user requesting another user private DM attachment receives 403/404', async () => {
    const { app } = createHarness();
    const alice = await registerUser(app, 'alice');
    const bob = await registerUser(app, 'bob');
    const charlie = await registerUser(app, 'charlie');

    const dmId = await createDmChannel(app, alice.token, bob.userId);
    const secretBytes = new TextEncoder().encode('top secret DM attachment');

    const presignRes = await app.request(`/v1/channels/${dmId}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        attachments: [{ id: 0, filename: 'secret.txt', file_size: secretBytes.byteLength, content_type: 'text/plain' }],
      }),
    });
    expect(presignRes.status).toBe(200);
    const { attachments } = (await presignRes.json()) as {
      attachments: Array<{ upload_filename: string; upload_url: string }>;
    };

    expect(
      (await app.request(toRequestPath(attachments[0]!.upload_url), { method: 'PUT', body: secretBytes })).status,
    ).toBe(200);
    expect(
      (
        await app.request(`/v1/channels/${dmId}/attachments/complete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: alice.token },
          body: JSON.stringify({ uploads: [{ upload_filename: attachments[0]!.upload_filename }] }),
        })
      ).status,
    ).toBe(200);

    const msgRes = await app.request(`/v1/channels/${dmId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        content: 'for bob only',
        attachments: [{ id: 0, upload_filename: attachments[0]!.upload_filename }],
      }),
    });
    expect(msgRes.status).toBe(200);
    const msg = (await msgRes.json()) as { attachments: Array<{ url: string }> };
    const signedReadPath = toRequestPath(msg.attachments[0]!.url);

    // Bob (DM recipient) can read it
    const bobRead = await app.request(signedReadPath, {
      method: 'GET',
      headers: { Authorization: bob.token },
    });
    expect(bobRead.status).toBe(200);
    expect(await bobRead.text()).toBe('top secret DM attachment');

    // Charlie (non-participant) with valid signed URL is rejected with 403 or 404
    const charlieRead = await app.request(signedReadPath, {
      method: 'GET',
      headers: { Authorization: charlie.token },
    });
    expect([403, 404]).toContain(charlieRead.status);

    // Unauthenticated request is rejected with 401
    const anonRead = await app.request(signedReadPath, { method: 'GET' });
    expect(anonRead.status).toBe(401);
  });

  test('enforces HMAC upload/read tokens, guild ATTACH_FILES/VIEW_CHANNEL permissions, refresh-urls, publicCaddyServe, and delete cleanup', async () => {
    const { app, db, mediaDir } = createHarness();
    const owner = await registerUser(app, 'owner');
    const member = await registerUser(app, 'member');

    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ name: 'Perm Guild' }),
    });
    const guild = (await guildRes.json()) as { id: string; channels: Array<{ id: string; type: number }> };
    const channelId = guild.channels.find((c) => c.type === ChannelTypes.GUILD_TEXT)!.id;

    const invRes = await app.request(`/v1/channels/${channelId}/invites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({}),
    });
    const inv = (await invRes.json()) as { code: string };
    await app.request(`/v1/invites/${inv.code}`, { method: 'POST', headers: { Authorization: member.token } });

    // Deny ATTACH_FILES for member
    await app.request(`/v1/channels/${channelId}/permissions/${member.userId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({
        type: ChannelOverwriteTypes.MEMBER,
        allow: '0',
        deny: PermissionBits.ATTACH_FILES.toString(),
      }),
    });

    const deniedPresign = await app.request(`/v1/channels/${channelId}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: member.token },
      body: JSON.stringify({
        attachments: [{ id: 0, filename: 'pic.png', file_size: 10, content_type: 'image/png' }],
      }),
    });
    expect(deniedPresign.status).toBe(403);

    // Owner uploads attachment
    const data = new TextEncoder().encode('guild file');
    const ownerPresign = await app.request(`/v1/channels/${channelId}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({
        attachments: [{ id: 0, filename: 'note.txt', file_size: data.byteLength, content_type: 'text/plain' }],
      }),
    });
    const { attachments } = (await ownerPresign.json()) as {
      attachments: Array<{ upload_filename: string; upload_url: string }>;
    };

    // Tampered upload token rejected
    const tamperedUploadUrl = new URL(attachments[0]!.upload_url);
    tamperedUploadUrl.searchParams.set('token', 'invalid.signature');
    const tamperedPut = await app.request(`${tamperedUploadUrl.pathname}${tamperedUploadUrl.search}`, {
      method: 'PUT',
      body: data,
    });
    expect([401, 403]).toContain(tamperedPut.status);

    // Real upload + complete + send
    expect((await app.request(toRequestPath(attachments[0]!.upload_url), { method: 'PUT', body: data })).status).toBe(
      200,
    );
    await app.request(`/v1/channels/${channelId}/attachments/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({ uploads: [{ upload_filename: attachments[0]!.upload_filename }] }),
    });
    const sentMsg = await app.request(`/v1/channels/${channelId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({
        content: 'with file',
        attachments: [{ id: 0, upload_filename: attachments[0]!.upload_filename }],
      }),
    });
    const msg = (await sentMsg.json()) as { id: string; attachments: Array<{ url: string }> };
    const signedUrl = msg.attachments[0]!.url;

    const readUrl = new URL(signedUrl);
    const legacyPath = readUrl.pathname.replace('/v1/channels/', '/media/files/').replace('/attachments/', '/');

    // POST /attachments/refresh-urls renews instance URLs, including the old form, and leaves external URLs unchanged
    const refreshRes = await app.request('/v1/attachments/refresh-urls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: owner.token },
      body: JSON.stringify({
        attachment_urls: [
          `${readUrl.origin}${legacyPath}?ex=1&hm=old`,
          'https://cdn.other.example/img.png',
        ],
      }),
    });
    expect(refreshRes.status).toBe(200);
    const refreshed = (await refreshRes.json()) as {
      refreshed_urls: Array<{ original: string; refreshed: string }>;
    };
    expect(refreshed.refreshed_urls).toHaveLength(2);
    expect(refreshed.refreshed_urls[1]!.refreshed).toBe('https://cdn.other.example/img.png');
    const freshReadRes = await app.request(toRequestPath(refreshed.refreshed_urls[0]!.refreshed), {
      method: 'GET',
      headers: { Authorization: owner.token },
    });
    expect(freshReadRes.status).toBe(200);
    expect(await freshReadRes.text()).toBe('guild file');

    // Deleting message cleans up DB row and disk file
    expect(listFilesRecursive(mediaDir)).toHaveLength(1);
    const delRes = await app.request(`/v1/channels/${channelId}/messages/${msg.id}`, {
      method: 'DELETE',
      headers: { Authorization: owner.token },
    });
    expect(delRes.status).toBe(204);
    expect(listFilesRecursive(mediaDir)).toHaveLength(0);
    expect(db.sqlite.query('SELECT COUNT(*) AS cnt FROM attachments').get()).toEqual({ cnt: 0 });
  });

  test('publicCaddyServe awareness updates discovery and serves signed public URLs without auth header', async () => {
    const { app } = createHarness({ publicCaddyServe: true, signedReadUrls: true });
    const disc = await app.request('/.well-known/fluxer');
    expect(disc.status).toBe(200);
    const discBody = (await disc.json()) as { features: { proxy_attachments_through_api: boolean } };
    expect(discBody.features.proxy_attachments_through_api).toBe(false);

    const alice = await registerUser(app, 'alice');
    const bob = await registerUser(app, 'bob');
    const dmId = await createDmChannel(app, alice.token, bob.userId);
    const bytes = new TextEncoder().encode('public caddy content');

    const presignRes = await app.request(`/v1/channels/${dmId}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        attachments: [{ id: 0, filename: 'caddy.txt', file_size: bytes.byteLength, content_type: 'text/plain' }],
      }),
    });
    const { attachments } = (await presignRes.json()) as {
      attachments: Array<{ upload_filename: string; upload_url: string }>;
    };
    await app.request(toRequestPath(attachments[0]!.upload_url), { method: 'PUT', body: bytes });
    await app.request(`/v1/channels/${dmId}/attachments/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ uploads: [{ upload_filename: attachments[0]!.upload_filename }] }),
    });
    const msgRes = await app.request(`/v1/channels/${dmId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        attachments: [{ id: 0, upload_filename: attachments[0]!.upload_filename }],
      }),
    });
    const msg = (await msgRes.json()) as { attachments: Array<{ url: string }> };

    // Valid signed URL works without Authorization when publicCaddyServe=true
    const pubGet = await app.request(toRequestPath(msg.attachments[0]!.url), { method: 'GET' });
    expect(pubGet.status).toBe(200);
    expect(pubGet.headers.get('Cache-Control')).toContain('public');
    expect(await pubGet.text()).toBe('public caddy content');

    // Unsigned or tampered request still rejected
    const tampered = new URL(msg.attachments[0]!.url);
    tampered.searchParams.set('hm', '0000000000000000');
    expect((await app.request(tampered.pathname + tampered.search)).status).toBe(403);
    const badPubGet = await app.request(new URL(msg.attachments[0]!.url).pathname, { method: 'GET' });
    expect([401, 403]).toContain(badPubGet.status);
  });

  test('Round 1 fix: handles filenames containing literal % (e.g. 100%.txt) without double-decoding', async () => {
    const { app } = createHarness();
    const alice = await registerUser(app, 'alice');
    const bob = await registerUser(app, 'bob');
    const dmId = await createDmChannel(app, alice.token, bob.userId);
    const bytes = new TextEncoder().encode('100 percent valid payload');

    const presignRes = await app.request(`/v1/channels/${dmId}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        attachments: [{ id: 0, filename: '100%.txt', file_size: bytes.byteLength, content_type: 'text/plain' }],
      }),
    });
    expect(presignRes.status).toBe(200);
    const { attachments } = (await presignRes.json()) as {
      attachments: Array<{ filename: string; upload_filename: string; upload_url: string }>;
    };
    expect(attachments[0]!.filename).toBe('100%.txt');

    expect(
      (await app.request(toRequestPath(attachments[0]!.upload_url), { method: 'PUT', body: bytes })).status,
    ).toBe(200);
    expect(
      (
        await app.request(`/v1/channels/${dmId}/attachments/complete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: alice.token },
          body: JSON.stringify({ uploads: [{ upload_filename: attachments[0]!.upload_filename }] }),
        })
      ).status,
    ).toBe(200);

    const msgRes = await app.request(`/v1/channels/${dmId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        content: 'percent filename',
        attachments: [{ id: 0, upload_filename: attachments[0]!.upload_filename }],
      }),
    });
    expect(msgRes.status).toBe(200);
    const msg = (await msgRes.json()) as { attachments: Array<{ url: string; filename: string }> };
    expect(msg.attachments[0]!.filename).toBe('100%.txt');
    expect(msg.attachments[0]!.url).toContain('100%25.txt');

    const readRes = await app.request(toRequestPath(msg.attachments[0]!.url), {
      method: 'GET',
      headers: { Authorization: bob.token },
    });
    expect(readRes.status).toBe(200);
    expect(await readRes.text()).toBe('100 percent valid payload');

    const refreshRes = await app.request('/v1/attachments/refresh-urls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: bob.token },
      body: JSON.stringify({ attachment_urls: [msg.attachments[0]!.url] }),
    });
    expect(refreshRes.status).toBe(200);
    const refreshed = (await refreshRes.json()) as { refreshed_urls: Array<{ refreshed: string }> };
    const refreshedRead = await app.request(toRequestPath(refreshed.refreshed_urls[0]!.refreshed), {
      method: 'GET',
      headers: { Authorization: alice.token },
    });
    expect(refreshedRead.status).toBe(200);
    expect(await refreshedRead.text()).toBe('100 percent valid payload');
  });

  test('Round 1 fix: POST /attachments/refresh-urls rejects unauthorized private DM and restricted guild URLs even when publicCaddyServe=true', async () => {
    const { app } = createHarness({ publicCaddyServe: true, signedReadUrls: true });
    const alice = await registerUser(app, 'alice');
    const bob = await registerUser(app, 'bob');
    const charlie = await registerUser(app, 'charlie');

    // Private DM attachment between Alice and Bob
    const dmId = await createDmChannel(app, alice.token, bob.userId);
    const secretBytes = new TextEncoder().encode('private dm file');
    const dmPresign = await app.request(`/v1/channels/${dmId}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        attachments: [{ id: 0, filename: 'dm.txt', file_size: secretBytes.byteLength, content_type: 'text/plain' }],
      }),
    });
    const dmAtt = (
      (await dmPresign.json()) as { attachments: Array<{ upload_filename: string; upload_url: string }> }
    ).attachments[0]!;
    await app.request(toRequestPath(dmAtt.upload_url), { method: 'PUT', body: secretBytes });
    await app.request(`/v1/channels/${dmId}/attachments/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ uploads: [{ upload_filename: dmAtt.upload_filename }] }),
    });
    const dmMsgRes = await app.request(`/v1/channels/${dmId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ attachments: [{ id: 0, upload_filename: dmAtt.upload_filename }] }),
    });
    const dmMsg = (await dmMsgRes.json()) as { attachments: Array<{ id: string; url: string }> };
    const unsignedDmPath = new URL(dmMsg.attachments[0]!.url);
    const guessedDmUrl = `${unsignedDmPath.origin}${unsignedDmPath.pathname}`;

    // Charlie (unauthorized) cannot mint a signed URL via refresh-urls
    const charlieRefresh = await app.request('/v1/attachments/refresh-urls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: charlie.token },
      body: JSON.stringify({ attachment_urls: [guessedDmUrl] }),
    });
    expect(charlieRefresh.status).toBe(403);

    // Restricted guild channel attachment (member denied READ_MESSAGE_HISTORY)
    const guildRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ name: 'Restricted Guild' }),
    });
    const guild = (await guildRes.json()) as { id: string; channels: Array<{ id: string; type: number }> };
    const channelId = guild.channels.find((c) => c.type === ChannelTypes.GUILD_TEXT)!.id;
    const invRes = await app.request(`/v1/channels/${channelId}/invites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({}),
    });
    const inv = (await invRes.json()) as { code: string };
    await app.request(`/v1/invites/${inv.code}`, { method: 'POST', headers: { Authorization: charlie.token } });

    const gPresign = await app.request(`/v1/channels/${channelId}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        attachments: [{ id: 0, filename: 'mod.txt', file_size: secretBytes.byteLength, content_type: 'text/plain' }],
      }),
    });
    const gAtt = (
      (await gPresign.json()) as { attachments: Array<{ upload_filename: string; upload_url: string }> }
    ).attachments[0]!;
    await app.request(toRequestPath(gAtt.upload_url), { method: 'PUT', body: secretBytes });
    await app.request(`/v1/channels/${channelId}/attachments/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ uploads: [{ upload_filename: gAtt.upload_filename }] }),
    });
    const gMsgRes = await app.request(`/v1/channels/${channelId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({ attachments: [{ id: 0, upload_filename: gAtt.upload_filename }] }),
    });
    const gMsg = (await gMsgRes.json()) as { attachments: Array<{ url: string }> };
    const unsignedGuildUrl = (() => {
      const u = new URL(gMsg.attachments[0]!.url);
      return `${u.origin}${u.pathname}`;
    })();

    // Deny READ_MESSAGE_HISTORY for Charlie
    await app.request(`/v1/channels/${channelId}/permissions/${charlie.userId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        type: ChannelOverwriteTypes.MEMBER,
        allow: '0',
        deny: PermissionBits.READ_MESSAGE_HISTORY.toString(),
      }),
    });

    const restrictedRefresh = await app.request('/v1/attachments/refresh-urls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: charlie.token },
      body: JSON.stringify({ attachment_urls: [unsignedGuildUrl] }),
    });
    expect(restrictedRefresh.status).toBe(403);

    // Non-existent attachment ID in accessible channel cannot mint signed URL either
    const missingAttRefresh = await app.request('/v1/attachments/refresh-urls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: alice.token },
      body: JSON.stringify({
        attachment_urls: [`https://chat.example.com/media/files/${channelId}/999999999/ghost.txt`],
      }),
    });
    expect(missingAttRefresh.status).toBe(404);
  });
});
