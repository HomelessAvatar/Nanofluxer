// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ChannelTypes, GatewayOpcodes, PermissionBits } from '../../src/core/Constants';
import { readDimensions } from '../../src/media/MediaDimensions';
import { readMultipart } from '../../src/media/MultipartReader';
import { PNG_IMAGE } from '../helpers/images';
import { createLiveApp, textChannelOf } from '../helpers/live';

let live: ReturnType<typeof createLiveApp>;
let owner: { token: string; user_id: string };
let guild: any;
let media: any;

const pixel = Buffer.from(PNG_IMAGE.split(',')[1]!, 'base64');
const picture = async () => new Uint8Array(await new Bun.Image(pixel).resize(40, 30).png().bytes());
const countAttachments = () =>
  (live.db.sqlite.query('SELECT COUNT(*) AS n FROM attachments').get() as { n: number }).n;

async function postForm(token: string, path: string, payload: unknown, files: Record<string, File>) {
  const form = new FormData();
  form.set('payload_json', typeof payload === 'string' ? payload : JSON.stringify(payload));
  for (const [name, file] of Object.entries(files)) form.set(name, file);
  const response = await live.app.request(`/v1${path}`, { method: 'POST', headers: { Authorization: token }, body: form });
  return { status: response.status, json: (await response.json()) as any };
}

beforeEach(async () => {
  live = createLiveApp();
  owner = await live.register('owner');
  guild = await live.createGuild(owner.token, 'Pictures');
  media = (
    await live.call(owner.token, 'POST', `/guilds/${guild.id}/channels`, { name: 'media', type: ChannelTypes.GUILD_MEDIA })
  ).json;
});
afterEach(() => live.dispose());

describe('Files sent together with a message', () => {
  test('a media channel post with a picture works the way mobile clients send it', async () => {
    const bytes = await picture();
    const post = await postForm(
      owner.token,
      `/channels/${media.id}/threads`,
      {
        name: 'Patates',
        auto_archive_duration: 1440,
        message: {
          content: 'patates',
          attachments: [{ id: '0', filename: '64029.png', title: '64029.png', description: 'A potato' }],
        },
      },
      { 'files[0]': new File([bytes], '64029.png', { type: 'application/octet-stream' }) },
    );
    expect(post.status).toBe(201);
    const [attachment] = post.json.message.attachments;
    expect(attachment).toMatchObject({
      filename: '64029.png',
      description: 'A potato',
      content_type: 'image/png',
      size: bytes.length,
      width: 40,
      height: 30,
    });
    expect(attachment.url).toContain(`/${post.json.id}/`);

    const url = new URL(attachment.url);
    expect(url.pathname).toBe(`/v1/channels/${post.json.id}/attachments/${attachment.id}/64029.png`);
    expect(url.search).toBe(`?mid=${post.json.message.id}`);
    const served = await live.app.request(url.pathname + url.search, { headers: { Authorization: owner.token } });
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(bytes);

    const cards = await live.call(owner.token, 'POST', `/channels/${media.id}/post-data`, { thread_ids: [post.json.id, '1'] });
    expect(Object.keys(cards.json.threads)).toEqual([post.json.id]);
    const card = cards.json.threads[post.json.id];
    expect(card.owner.user.id).toBe(owner.user_id);
    expect(card.first_message.content).toBe('patates');
    expect(card.first_message.attachments[0].width).toBe(40);
  });

  test('a post may consist of a picture alone, uploaded beforehand', async () => {
    const bytes = await picture();
    const target = (
      await live.call(owner.token, 'POST', `/channels/${media.id}/attachments`, {
        attachments: [{ id: 0, filename: 'a.png', file_size: bytes.length }],
      })
    ).json.attachments[0];
    const upload = new URL(target.upload_url);
    expect((await live.app.request(upload.pathname + upload.search, { method: 'PUT', body: bytes })).status).toBe(200);
    const post = await live.call(owner.token, 'POST', `/channels/${media.id}/threads`, {
      name: 'Only a picture',
      message: { attachments: [{ id: 0, filename: 'a.png', upload_filename: target.upload_filename }] },
    });
    expect(post.status).toBe(201);
    expect(post.json.message.attachments[0]).toMatchObject({ width: 40, height: 30 });
  });

  test('ordinary messages accept files as well', async () => {
    const sent = await postForm(owner.token, `/channels/${textChannelOf(guild)}/messages`, { content: 'two files' }, {
      'files[0]': new File(['first'], 'ğ "1".txt', { type: 'application/octet-stream' }),
      'files[1]': new File([''], 'empty.bin'),
    });
    expect(sent.status).toBe(200);
    expect(sent.json.attachments.map((a: any) => a.size)).toEqual([5, 0]);
    expect(sent.json.attachments[0].content_type).toStartWith('text/plain');
    expect(sent.json.attachments[0].filename).toStartWith('ğ');
  });

  test('refused requests leave no files behind', async () => {
    const file = () => ({ 'files[0]': new File(['x'], 'x.txt') });
    const threads = `/channels/${media.id}/threads`;
    expect((await postForm(owner.token, threads, { message: { content: 'no title' } }, file())).status).toBe(400);
    expect((await postForm(owner.token, threads, '{broken', file())).status).toBe(400);
    expect(
      (await postForm(owner.token, threads, { name: 'x', message: { attachments: [{ id: 5, filename: 'y' }] } }, file())).status,
    ).toBe(400);

    const member = await live.register('member');
    await live.join(owner.token, textChannelOf(guild), member.token);
    const role = (await live.call(owner.token, 'GET', `/guilds/${guild.id}/roles`)).json.find((r: any) => r.id === guild.id);
    await live.call(owner.token, 'PATCH', `/guilds/${guild.id}/roles/${guild.id}`, {
      permissions: (BigInt(role.permissions) & ~PermissionBits.ATTACH_FILES).toString(),
    });
    expect((await postForm(member.token, threads, { name: 'x', message: { content: 'x' } }, file())).status).toBe(403);
    expect(countAttachments()).toBe(0);
  });
});

test('an attachment token opens one file without credentials while its session and access last', async () => {
  const channelId = textChannelOf(guild);
  const member = await live.register('member');
  await live.join(owner.token, channelId, member.token);
  const send = async (name: string, type: string) =>
    (await postForm(owner.token, `/channels/${channelId}/messages`, {}, { 'files[0]': new File(['data'], name, { type }) }))
      .json.attachments[0];
  const video = await send('clip.mp4', 'video/mp4');
  const other = await send('other.txt', 'text/plain');
  const mint = (token: string, url: string) => live.call(token, 'POST', '/users/@me/attachment-token', { url });
  const open = (url: string, extra: string) => {
    const { pathname, search } = new URL(url);
    return live.app.request(`${pathname}${search}&${extra}`);
  };

  const issued = await mint(member.token, video.url);
  expect(issued.status).toBe(200);
  expect(Date.parse(issued.json.expires_at)).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
  const mt = `mt=${issued.json.token}`;
  const response = await open(video.url, mt);
  expect(await response.text()).toBe('data');
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect((await open(video.url, `${mt}&format=webp`)).status).toBe(404);

  expect((await open(video.url, 'width=10')).status).toBe(401);
  expect((await open(video.url, 'mt=a.b.c')).status).toBe(401);
  expect((await open(other.url, mt)).status).toBe(401);
  const [session, expiry, signature] = issued.json.token.split('.');
  expect((await open(video.url, `mt=${session}.${Number(expiry) + 1}.${signature}`)).status).toBe(401);

  const outsider = await live.register('outsider');
  expect([403, 404]).toContain((await mint(outsider.token, video.url)).status);
  expect((await mint(member.token, 'https://elsewhere.example/v1/channels/1/attachments/2/a.png')).status).toBe(404);

  await live.call(member.token, 'DELETE', `/users/@me/guilds/${guild.id}`);
  expect([403, 404]).toContain((await open(video.url, mt)).status);

  const own = `mt=${(await mint(owner.token, video.url)).json.token}`;
  expect((await open(video.url, own)).status).toBe(200);
  await live.call(owner.token, 'POST', '/auth/logout');
  expect((await open(video.url, own)).status).toBe(401);
});

describe('Multipart reader', () => {
  const body = Buffer.from(
    'ignored\r\n--b-1\r\nContent-Disposition: form-data; name="a"\r\n\r\none\r\n--b-1\r\n' +
      'content-disposition: form-data; name="f"; filename="f.bin"\r\n\r\nx\r\n--b-\r\n--b-1x\r\n--b-1--\r\n',
  );
  const read = async (data: Buffer, chunkSize: number) => {
    const seen: string[] = [];
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= data.length) return controller.close();
        controller.enqueue(new Uint8Array(data.subarray(offset, (offset += chunkSize))));
      },
    });
    await readMultipart(stream, 'multipart/form-data; boundary="b-1"', {
      onField: (name, value) => void seen.push(`${name}=${value}`),
      onFile: async ({ filename, stream: file }) => void seen.push(`${filename}=${await new Response(file).text()}`),
    });
    return seen;
  };

  test('finds the parts no matter how the network splits them', async () => {
    const valid = Buffer.from(body.toString().replace('--b-1x\r\n', ''));
    for (const size of [1, 2, 3, 7, 20, 1000]) {
      expect(await read(valid, size)).toEqual(['a=one', 'f.bin=x\r\n--b-\r\n'.replace(/\r\n$/, '')]);
    }
  });

  test('refuses bodies that end too early', async () => {
    await expect(read(body.subarray(0, 60), 10)).rejects.toThrow('Invalid multipart request body');
    await expect(read(body.subarray(0, 140), 10)).rejects.toThrow('Invalid multipart request body');
  });
});

describe('Video dimensions', () => {
  const box = (type: string, ...content: Buffer[]) => {
    const data = Buffer.concat(content);
    const header = Buffer.alloc(8);
    header.writeUInt32BE(data.length + 8);
    header.write(type, 4, 'latin1');
    return Buffer.concat([header, data]);
  };
  const track = (width: number, height: number, rotated: boolean) => {
    const header = Buffer.alloc(84);
    header.writeInt32BE(rotated ? 0 : 0x10000, 40);
    header.writeInt32BE(rotated ? 0x10000 : 0, 44);
    header.writeUInt32BE(width * 65536, 76);
    header.writeUInt32BE(height * 65536, 80);
    return box('trak', box('tkhd', header));
  };
  const measure = (file: Buffer) =>
    readDimensions('video/mp4', file.length, async (start, length) => file.subarray(start, start + length));

  test('are found behind the media data and follow the rotation of phone recordings', async () => {
    const video = (rotated: boolean) =>
      Buffer.concat([box('ftyp', Buffer.alloc(8)), box('mdat', Buffer.alloc(5000)), box('moov', track(0, 0, false), track(1920, 1080, rotated))]);
    expect(await measure(video(false))).toEqual({ width: 1920, height: 1080 });
    expect(await measure(video(true))).toEqual({ width: 1080, height: 1920 });
    expect(await measure(Buffer.from('not a video at all'))).toBeNull();
  });
});

test('opening a guild answers with GUILD_SYNC', async () => {
  const client = await live.connect(owner.token);
  await client.dispatch('READY');
  await client.reset();
  client.send(GatewayOpcodes.LAZY_REQUEST, { subscriptions: { [guild.id]: { active: true } } });
  expect((await client.reset()).filter((frame) => frame.t === 'GUILD_SYNC')).toEqual([]);
  client.send(GatewayOpcodes.LAZY_REQUEST, { subscriptions: { [guild.id]: { active: true, sync: true } } });
  const synced = await client.dispatch('GUILD_SYNC');
  expect(synced.id).toBe(guild.id);
  expect(synced.channels.map((channel: any) => channel.id)).toContain(media.id);
});
