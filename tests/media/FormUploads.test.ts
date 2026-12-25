// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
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

async function postForm(token: string, path: string, payload: unknown, files: Record<string, File>, method = 'POST') {
  const form = new FormData();
  form.set('payload_json', typeof payload === 'string' ? payload : JSON.stringify(payload));
  for (const [name, file] of Object.entries(files)) form.set(name, file);
  const response = await live.app.request(`/v1${path}`, { method, headers: token ? { Authorization: token } : {}, body: form });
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

describe('WebM dimensions', () => {
  const element = (id: number[], content: Buffer | number[], size?: number[]) =>
    Buffer.concat([Buffer.from([...id, ...(size ?? [0x40 | (content.length >> 8), content.length & 0xff])]), Buffer.from(content)]);
  const EBML = element([0x1a, 0x45, 0xdf, 0xa3], [1, 2, 3]);
  const audio = element([0xae], element([0x83], [2]));
  const video = (...extra: Buffer[]) =>
    element([0xae], element([0xe0], Buffer.concat([element([0xb0], [0x02, 0x80]), element([0xba], [0x01, 0xe0]), ...extra])));
  const file = (track: Buffer, segmentSize?: number[]) => {
    const tracks = element([0x16, 0x54, 0xae, 0x6b], Buffer.concat([audio, track]));
    const info = element([0x15, 0x49, 0xa9, 0x66], Buffer.alloc(300));
    return Buffer.concat([EBML, element([0x18, 0x53, 0x80, 0x67], Buffer.concat([info, tracks]), segmentSize)]);
  };
  const measure = (data: Buffer) =>
    readDimensions('video/webm;codecs=vp9', data.length, async (start, length) => data.subarray(start, start + length));

  test('are read from the video track, also in browser recordings of unknown length', async () => {
    expect(await measure(file(video()))).toEqual({ width: 640, height: 480 });
    expect(await measure(file(video(), [0x01, ...Array(7).fill(0xff)]))).toEqual({ width: 640, height: 480 });
    const wide = [element([0x54, 0xb0], [0x03, 0x20]), element([0x54, 0xba], [0x01, 0xe0])];
    expect(await measure(file(video(...wide)))).toEqual({ width: 800, height: 480 });
    expect(await measure(file(video(...wide, element([0x54, 0xb2], [3]))))).toEqual({ width: 640, height: 480 });
  });

  test('are null for broken files and files without a picture', async () => {
    const whole = file(video());
    for (let length = 0; length < whole.length; length += 7) expect(await measure(whole.subarray(0, length))).toBeNull();
    expect(await measure(file(audio))).toBeNull();
  });
});

test('files from older versions are measured afterwards', async () => {
  const channelId = textChannelOf(guild);
  const sent = await postForm(owner.token, `/channels/${channelId}/messages`, {}, {
    'files[0]': new File([await picture()], 'old.png'),
    'files[1]': new File(['broken'], 'broken.png'),
  });
  live.db.sqlite.query('UPDATE attachments SET width = NULL, height = NULL').run();
  expect(await live.attachments.measureOlderFiles()).toBe(1);
  const message = await live.call(owner.token, 'GET', `/channels/${channelId}/messages/${sent.json.id}`);
  expect(message.json.attachments.map((a: any) => [a.width, a.height])).toEqual([
    [40, 30],
    [null, null],
  ]);
});

describe('Files of edited and webhook messages', () => {
  const file = (name: string) => new File([`text of ${name}`], name, { type: 'text/plain' });
  const names = (message: any) => message.attachments.map((attachment: any) => attachment.filename);
  const pathOf = (attachmentId: string) => {
    const row = live.db.sqlite.query('SELECT storage_key FROM attachments WHERE id = ?').get(attachmentId) as any;
    return `${live.config.media.dataDir}/${row.storage_key}`;
  };

  test('an edit keeps, describes, removes and adds files', async () => {
    const path = `/channels/${textChannelOf(guild)}/messages`;
    const sent = (await postForm(owner.token, path, { content: 'x' }, { 'files[0]': file('a.txt'), 'files[1]': file('b.txt') })).json;
    const [a, b] = sent.attachments;
    const removedFile = pathOf(b.id);
    const edit = (payload: unknown, files: Record<string, File> = {}, token = owner.token) =>
      postForm(token, `${path}/${sent.id}`, payload, files, 'PATCH');

    expect(names((await edit({ content: 'y' })).json)).toEqual(['a.txt', 'b.txt']);
    const added = await edit({ attachments: [{ id: a.id, description: 'First' }, { id: 0, filename: 'c.txt' }] }, { 'files[0]': file('c.txt') });
    expect(added).toMatchObject({ status: 200, json: { content: 'y', attachments: [{ id: a.id, description: 'First' }, { filename: 'c.txt' }] } });
    await Bun.sleep(20);
    expect(existsSync(removedFile)).toBe(false);
    expect(existsSync(pathOf(a.id))).toBe(true);

    const viaJson = await live.call(owner.token, 'PATCH', `${path}/${sent.id}`, { attachments: [{ id: added.json.attachments[1].id }] });
    expect(names(viaJson.json)).toEqual(['c.txt']);
    expect((await live.call(owner.token, 'PATCH', `${path}/${sent.id}`, { content: '', attachments: [] })).status).toBe(400);
    expect((await edit({ attachments: [{ id: 5, filename: 'missing.txt' }] })).status).toBe(400);
    expect(names((await live.call(owner.token, 'GET', `${path}/${sent.id}`)).json)).toEqual(['c.txt']);
  });

  test('others cannot add files to a message, and what they sent is deleted', async () => {
    const other = await live.register('other');
    const channel = textChannelOf(guild);
    await live.join(owner.token, channel, other.token);
    const sent = (await live.call(owner.token, 'POST', `/channels/${channel}/messages`, { content: 'mine' })).json;
    const edit = await postForm(other.token, `/channels/${channel}/messages/${sent.id}`, {}, { 'files[0]': file('a.txt') }, 'PATCH');
    expect(edit.status).toBe(403);
    expect(countAttachments()).toBe(0);
  });

  test('a webhook sends files and deletes them with its message', async () => {
    const channel = textChannelOf(guild);
    const hook = (await live.call(owner.token, 'POST', `/channels/${channel}/webhooks`, { name: 'Reports' })).json;
    const path = `/webhooks/${hook.id}/${hook.token}`;
    const sent = await postForm('', path, { username: 'Nightly' }, { 'files[0]': file('report.txt') });
    expect(sent).toMatchObject({
      status: 200,
      json: { webhook_id: hook.id, content: '', author: { username: 'Nightly' }, attachments: [{ filename: 'report.txt' }] },
    });
    const url = new URL(sent.json.attachments[0].url);
    const served = await live.app.request(url.pathname + url.search, { headers: { Authorization: owner.token } });
    expect(await served.text()).toBe('text of report.txt');

    const edited = await live.call('', 'PATCH', `${path}/messages/${sent.json.id}`, { content: 'Done' });
    expect(names(edited.json)).toEqual(['report.txt']);
    const stored = pathOf(sent.json.attachments[0].id);
    expect((await live.call('', 'DELETE', `${path}/messages/${sent.json.id}`)).status).toBe(204);
    expect(existsSync(stored)).toBe(false);

    const wrongToken = await postForm('', `/webhooks/${hook.id}/wrong`, {}, { 'files[0]': file('a.txt') });
    expect(wrongToken.status).toBe(404);
    expect(countAttachments()).toBe(0);
  });

  test('a webhook cannot take over the upload of a member', async () => {
    const channel = textChannelOf(guild);
    const hook = (await live.call(owner.token, 'POST', `/channels/${channel}/webhooks`, { name: 'Thief' })).json;
    const id = await live.attachments.storeFile({
      userId: owner.user_id,
      channelId: channel,
      filename: 'private.txt',
      contentType: 'text/plain',
      stream: file('private.txt').stream(),
    });
    const sent = await live.call('', 'POST', `/webhooks/${hook.id}/${hook.token}`, { content: 'x', attachments: [{ id: 0, upload_filename: id }] });
    expect(sent.json.attachments).toEqual([]);
  });
});

describe.skipIf(!Bun.which('ffmpeg'))('Still images of videos', () => {
  const record = async (...options: string[]) => {
    const source = ['-f', 'lavfi', '-i', 'testsrc=s=1600x900:d=0.4:r=5'];
    const ffmpeg = Bun.spawn(['ffmpeg', '-loglevel', 'error', ...source, ...options, 'pipe:1'], { stdout: 'pipe' });
    return new Uint8Array(await new Response(ffmpeg.stdout).arrayBuffer());
  };
  const send = async (bytes: Uint8Array<ArrayBuffer>, name: string) =>
    (await postForm(owner.token, `/channels/${textChannelOf(guild)}/messages`, {}, { 'files[0]': new File([bytes], name) })).json;
  const still = (url: string) => {
    const { pathname, search } = new URL(url);
    return live.app.request(`${pathname}${search}&format=webp&width=400`, { headers: { Authorization: owner.token } });
  };

  test('are made once and deleted with the video', async () => {
    const formats = {
      'a.webm': ['-c:v', 'libvpx', '-f', 'webm'],
      'a.mp4': ['-c:v', 'mpeg4', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4'],
    };
    for (const [name, options] of Object.entries(formats)) {
      const message = await send(await record(...options), name);
      expect(message.attachments[0]).toMatchObject({ width: 1600, height: 900 });
      const [first, second] = await Promise.all([still(message.attachments[0].url), still(message.attachments[0].url)]);
      expect(first!.headers.get('Content-Type')).toBe('image/webp');
      const bytes = await first!.arrayBuffer();
      expect(bytes.byteLength).toBe(Number(first!.headers.get('Content-Length')));
      expect(await second!.arrayBuffer()).toEqual(bytes);
      expect(await new Bun.Image(bytes).metadata()).toMatchObject({ width: 1280, height: 720, format: 'webp' });

      const { storage_key: key } = live.db.sqlite.query('SELECT storage_key FROM attachments').get() as { storage_key: string };
      const file = `${live.config.media.dataDir}/${key}.still.webp`;
      expect(existsSync(file)).toBe(true);
      await live.call(owner.token, 'DELETE', `/channels/${message.channel_id}/messages/${message.id}`);
      expect(existsSync(file)).toBe(false);
    }
  });

  test('never open files other than the uploaded one', async () => {
    const playlist = '#EXTM3U\n#EXTINF:1,\nfile:///etc/passwd\n#EXT-X-ENDLIST\n';
    const message = await send(new TextEncoder().encode(playlist), 'list.mp4');
    expect((await still(message.attachments[0].url)).status).toBe(404);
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

describe('Embeds that show a file of their own message', () => {
  const embeds = [{ title: 'Chart', image: { url: 'attachment://chart.png' } }];
  const chart = async () => new File([await picture()], 'chart.png', { type: 'image/png' });

  test('messages, edits and posts show the file inside the embed only', async () => {
    const channel = textChannelOf(guild);
    const sent = await postForm(owner.token, `/channels/${channel}/messages`, { embeds }, { 'files[0]': await chart() });
    expect(sent.status).toBe(200);
    expect(sent.json.attachments).toEqual([]);
    const { image } = sent.json.embeds[0];
    expect(image).toMatchObject({ content_type: 'image/png', width: 40, height: 30 });
    expect(image.proxy_url).toBe(image.url);
    const { pathname, search } = new URL(image.url);
    const served = await live.app.request(pathname + search, { headers: { Authorization: owner.token } });
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(await picture());

    // Clients list only the attachments they know, and send embeds back as they received them.
    const path = `/channels/${channel}/messages/${sent.json.id}`;
    const edited = await live.call(owner.token, 'PATCH', path, {
      content: 'Q1',
      attachments: [],
      embeds: [{ ...sent.json.embeds[0], title: 'Q1' }],
    });
    expect(edited.json).toMatchObject({ content: 'Q1', attachments: [], embeds: [{ title: 'Q1', image: { url: image.url } }] });
    expect(countAttachments()).toBe(1);

    const cleared = await live.call(owner.token, 'PATCH', path, { attachments: [], embeds: [] });
    expect(cleared.json.embeds).toEqual([]);
    expect(countAttachments()).toBe(0);

    const post = await postForm(
      owner.token,
      `/channels/${media.id}/threads`,
      { name: 'Post', message: { embeds } },
      { 'files[0]': await chart() },
    );
    expect(post.json.message.embeds[0].image.url).toContain(`/${post.json.id}/`);
  });

  test('a missing or unsuitable file is refused and nothing is kept', async () => {
    const channel = textChannelOf(guild);
    const missing = await live.call(owner.token, 'POST', `/channels/${channel}/messages`, { embeds });
    expect(missing.status).toBe(400);
    expect(JSON.stringify(missing.json)).toContain('embeds[0].image.url');
    const text = new File(['x'], 'a.txt', { type: 'text/plain' });
    const wrong = await postForm(
      owner.token,
      `/channels/${channel}/messages`,
      { embeds: [{ thumbnail: { url: 'attachment://a.txt' } }] },
      { 'files[0]': text },
    );
    expect(wrong.status).toBe(400);
    expect(countAttachments()).toBe(0);
    expect((await live.call(owner.token, 'GET', `/channels/${channel}/messages`)).json).toEqual([]);
  });
});
