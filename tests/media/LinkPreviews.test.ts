// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { createHttpApp } from '../../src/app';
import { loadConfig } from '../../src/config/Config';
import { isPublicAddress, readBody, safeFetch } from '../../src/core/SafeFetch';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase } from '../../src/db/Database';
import { extractPreviewUrls, readPageMetadata } from '../../src/media/LinkPreviewService';
import { createOutboundServices } from '../../src/media/Outbound';
import { MessageService } from '../../src/message/MessageService';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';
import { EventBus } from '../../src/runtime/EventBus';
import { PNG_IMAGE } from '../helpers/images';

const png = Buffer.from(PNG_IMAGE.split(',')[1]!, 'base64');
const hits: string[] = [];
let releaseSlowPage: () => void = () => {};
const slowPage = new Promise<void>((resolve) => {
  releaseSlowPage = resolve;
});

const page = (head: string) => new Response(`<html><head>${head}</head></html>`, { headers: { 'Content-Type': 'text/html' } });
const site = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    hits.push(pathname);
    if (pathname === '/article') {
      return page(
        `<title>Fallback</title><meta property="og:title" content="Tom &amp; Jerry"><meta name="description" content="A story">
         <meta property="og:image" content="/cat.png"><meta property="og:site_name" content="News"><meta name="theme-color" content="#00ff00">`,
      );
    }
    if (pathname === '/plain') return page('<title>Only a title</title>');
    if (pathname === '/slow') {
      await slowPage;
      return page('<meta property="og:title" content="Late">');
    }
    if (pathname === '/redirect') return Response.redirect('/article');
    if (pathname === '/loop') return Response.redirect('/loop');
    if (pathname === '/packed') {
      return new Response(gzipSync('hello'), { headers: { 'Content-Encoding': 'gzip', 'Content-Type': 'text/plain' } });
    }
    if (pathname === '/evil.svg') return new Response('<svg/>', { headers: { 'Content-Type': 'image/svg+xml' } });
    if (pathname === '/cat.png') return new Response(png, { headers: { 'Content-Type': 'image/png' } });
    return new Response('missing', { status: 404 });
  },
});
const origin = `http://127.0.0.1:${site.port}`;
const localFetch: typeof safeFetch = (url, options) => safeFetch(url, { ...options, isAllowedAddress: () => true });

afterAll(() => {
  releaseSlowPage();
  site.stop(true);
});

describe('safeFetch', () => {
  test('tells public addresses from internal ones', () => {
    for (const address of ['1.1.1.1', '93.184.216.34', '2606:4700::1111']) expect(isPublicAddress(address)).toBe(true);
    for (const address of [
      '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
      '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::', 'localhost',
    ]) {
      expect(isPublicAddress(address)).toBe(false);
    }
  });

  test('refuses internal targets, however they are written', async () => {
    const before = hits.length;
    for (const url of [
      `${origin}/article`,
      `http://localhost:8080/`,
      'http://2130706433:8080/',
      'http://0x7f.1:8080/',
      'http://[::1]:8080/',
      'http://[::ffff:7f00:1]:8080/',
      'http://169.254.169.254/latest/meta-data',
      'http://example.com:22/',
      'file:///etc/passwd',
    ]) {
      await expect(safeFetch(url, { timeoutMs: 1000 })).rejects.toThrow();
    }
    expect(hits.length).toBe(before);
  });

  test('checks every redirect target', async () => {
    let checks = 0;
    const onlyFirst = safeFetch(`${origin}/redirect`, { isAllowedAddress: () => (checks += 1) === 1 });
    await expect(onlyFirst).rejects.toThrow('not public');
    await expect(localFetch(`${origin}/loop`)).rejects.toThrow('Too many redirects');
  });

  test('unpacks compressed bodies and stops at the size limit', async () => {
    expect((await readBody(await localFetch(`${origin}/packed`), 1024)).toString()).toBe('hello');
    expect((await readBody(await localFetch(`${origin}/article`), 10)).length).toBe(10);
  });
});

describe('link parsing', () => {
  test('finds the links that get a preview', () => {
    expect(
      extractPreviewUrls(
        'See https://a.example/x, (https://b.example/wiki_(film)) and [here](https://c.example/). ||https://d.example|| https://a.example/x',
      ),
    ).toEqual(['https://a.example/x', 'https://b.example/wiki_(film)', 'https://c.example/', 'https://d.example/']);
    expect(extractPreviewUrls('<https://a.example> `https://b.example` ```\nhttps://c.example\n```')).toEqual([]);
    expect(extractPreviewUrls('https://own.example/a', new Set(['own.example']))).toEqual([]);
  });

  test('reads page metadata', () => {
    const meta = readPageMetadata('<head><title>A &lt;b&gt;</title><meta property="og:title" content="It&#39;s"></head>');
    expect(meta.get('title')).toBe('A <b>');
    expect(meta.get('og:title')).toBe("It's");
  });
});

describe('previews in messages', () => {
  const db = openDatabase(':memory:');
  const config = loadConfig({ push: { enabled: false }, gif: { klipyApiKey: 'secret-key' } }, {});
  const store = new EphemeralStore();
  const bus = new EventBus();
  const snowflakes = new SnowflakeGenerator({ workerId: 1 });
  const gifRequests: string[] = [];
  const klipyItem = {
    id: 1,
    slug: 'cat-1',
    title: 'Cat',
    file: { hd: { webm: { url: 'https://static.klipy.com/c.webm', width: 200, height: 100 }, webp: { url: 'https://static.klipy.com/c.webp', width: 200, height: 100 } } },
  };
  const outbound = createOutboundServices(config, db, {
    fetch: localFetch,
    gifFetch: async (url) => {
      gifRequests.push(url);
      if (url.includes('q=broken')) return new Response('no', { status: 500 });
      if (url.includes('/autocomplete')) return Response.json({ results: ['cats', 5] });
      if (url.includes('/categories')) return Response.json({ tags: [{ searchterm: 'happy' }] });
      if (url.includes('/items')) return Response.json({ data: { data: [klipyItem] } });
      return Response.json({ results: [klipyItem, { id: 2 }] });
    },
  });
  const messageService = new MessageService({ db, snowflakes, store, bus, linkPreviews: outbound.linkPreviews });
  const app = createHttpApp({ config, db, snowflakes, store, bus, messageService, outbound });
  const updates: Array<Record<string, any>> = [];
  bus.on('MESSAGE_UPDATE', (payload) => {
    updates.push(payload as Record<string, any>);
  });

  let token = '';
  let guildId = '';
  let channelId = '';
  const call = async (method: string, path: string, body?: unknown, auth = token) => {
    const response = await app.request(`/v1${path}`, {
      method,
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: (await response.json().catch(() => null)) as any };
  };
  const register = async (name: string) =>
    (await call('POST', '/auth/register', { email: `${name}@example.com`, username: name, password: 'Password123!', date_of_birth: '1990-01-01', consent: true }, '')).json;
  const embedsOf = async (id: string) => {
    await messageService.settlePreviews();
    return (await call('GET', `/channels/${channelId}/messages/${id}`)).json.embeds;
  };

  beforeAll(async () => {
    token = (await register('preview_owner')).token;
    guildId = (await call('POST', '/guilds', { name: 'Previews' })).json.id;
    channelId = (await call('GET', `/guilds/${guildId}/channels`)).json.find((channel: any) => channel.type === 0).id;
  });
  afterAll(() => {
    store.dispose();
    db.close();
  });

  test('adds a preview after sending and serves its picture through the signed proxy', async () => {
    const sent = await call('POST', `/channels/${channelId}/messages`, { content: `Read ${origin}/article` });
    expect(sent.json.embeds).toEqual([]);
    const [embed] = await embedsOf(sent.json.id);
    expect(embed).toMatchObject({
      type: 'link',
      url: `${origin}/article`,
      title: 'Tom & Jerry',
      description: 'A story',
      color: 0x00ff00,
      provider: { name: 'News', url: origin },
      thumbnail: { url: `${origin}/cat.png`, width: 1, height: 1, content_type: 'image/png', flags: 0 },
    });
    expect(updates.at(-1)).toMatchObject({ id: sent.json.id, guild_id: guildId, embeds: [{ title: 'Tom & Jerry' }], edited_timestamp: null });

    const { pathname } = new URL(embed.thumbnail.proxy_url);
    const picture = await app.request(pathname);
    expect(picture.status).toBe(200);
    expect(picture.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await picture.arrayBuffer()).equals(png)).toBe(true);
    const forged = pathname.replace(/[^/]+$/, Buffer.from(`${origin}/article`).toString('base64url'));
    expect((await app.request(forged)).status).toBe(404);
  });

  test('the proxy only passes on pictures, videos and sound', async () => {
    for (const path of ['/article', '/evil.svg', '/missing.png']) {
      expect((await app.request(new URL(outbound.externalMedia.proxyUrl(origin + path)).pathname)).status).toBe(404);
    }
  });

  test('previews picture links directly and ignores pages without a description', async () => {
    const picture = await call('POST', `/channels/${channelId}/messages`, { content: `${origin}/cat.png` });
    expect(await embedsOf(picture.json.id)).toMatchObject([{ type: 'image', thumbnail: { width: 1, height: 1 } }]);
    const plain = await call('POST', `/channels/${channelId}/messages`, { content: `${origin}/plain ${origin}/evil.svg` });
    expect(await embedsOf(plain.json.id)).toEqual([]);
  });

  test('follows edits and the suppress flag', async () => {
    const { id } = (await call('POST', `/channels/${channelId}/messages`, { content: `${origin}/article`, flags: 4 })).json;
    expect(await embedsOf(id)).toEqual([]);
    await call('PATCH', `/channels/${channelId}/messages/${id}`, { flags: 0 });
    expect(await embedsOf(id)).toHaveLength(1);
    await call('PATCH', `/channels/${channelId}/messages/${id}`, { content: `same link ${origin}/article` });
    expect(await embedsOf(id)).toHaveLength(1);
    await call('PATCH', `/channels/${channelId}/messages/${id}`, { content: 'no link' });
    expect(await embedsOf(id)).toEqual([]);
  });

  test('drops a preview when the message changes while the page loads', async () => {
    const { id } = (await call('POST', `/channels/${channelId}/messages`, { content: `${origin}/slow` })).json;
    await call('PATCH', `/channels/${channelId}/messages/${id}`, { content: 'never mind' });
    releaseSlowPage();
    expect(await embedsOf(id)).toEqual([]);
  });

  test('needs the embed links permission', async () => {
    const member = await register('preview_member');
    const invite = await call('POST', `/channels/${channelId}/invites`, {});
    expect((await call('POST', `/invites/${invite.json.code}`, {}, member.token)).status).toBeLessThan(300);
    await call('PUT', `/channels/${channelId}/permissions/${guildId}`, { type: 0, allow: '0', deny: String(1 << 14) });
    const sent = await call('POST', `/channels/${channelId}/messages`, { content: `${origin}/article` }, member.token);
    expect(sent.status).toBe(200);
    expect(await embedsOf(sent.json.id)).toEqual([]);
    await call('DELETE', `/channels/${channelId}/permissions/${guildId}`);
  });

  test('completes webhook embeds and keeps them when the text changes', async () => {
    const webhook = (await call('POST', `/channels/${channelId}/webhooks`, { name: 'CI' })).json;
    const path = `/webhooks/${webhook.id}/${webhook.token}`;
    const sent = await call('POST', path, {
      content: `${origin}/article`,
      embeds: [{ title: 'Build', image: { url: `${origin}/cat.png`, proxy_url: 'https://tracker.example/x' } }],
    });
    expect(sent.json.embeds).toEqual([{ type: 'rich', title: 'Build', image: { url: `${origin}/cat.png` } }]);
    const embeds = await embedsOf(sent.json.id);
    expect(embeds.map((embed: any) => embed.type)).toEqual(['rich', 'link']);
    expect(embeds[0].image.proxy_url).toStartWith(`${config.server.publicUrl}/media/external/`);
    await call('PATCH', `${path}/messages/${sent.json.id}`, { content: 'done' });
    expect((await embedsOf(sent.json.id)).map((embed: any) => embed.type)).toEqual(['rich']);
  });

  test('/unfurl returns embeds and refuses bad input', async () => {
    expect((await call('POST', '/unfurl', { url: `${origin}/redirect` })).json).toMatchObject([{ title: 'Tom & Jerry' }]);
    expect((await call('POST', '/unfurl', { url: 'nope' })).status).toBe(400);
    expect((await call('POST', '/unfurl', { url: `${origin}/article` }, '')).status).toBe(401);
  });

  test('searches GIFs through Klipy without exposing the key', async () => {
    const found = await app.request('/v1/gifs/search?q=cat&locale=tr', { headers: { Authorization: token } });
    expect(found.headers.get('x-fluxer-gif-provider')).toBe('klipy');
    const text = await found.text();
    expect(text).not.toContain('secret-key');
    expect(JSON.parse(text)).toMatchObject([
      { id: 'cat-1', provider: 'klipy', url: 'https://klipy.com/gifs/cat-1', src: 'https://static.klipy.com/c.webm', width: 200, height: 100, media: { webp: { width: 200 } } },
    ]);
    expect(gifRequests.at(-1)).toContain('locale=tr');
    expect((await call('GET', '/gifs/suggest?q=ca')).json).toEqual(['cats']);
    expect((await call('GET', '/gifs/featured')).json).toMatchObject({ gifs: [{ id: 'cat-1' }], categories: [{ name: 'happy', gif: { id: 'cat-1' } }] });
    expect((await call('GET', '/tenor/search?q=broken')).json).toEqual([]);
    expect((await call('POST', '/gifs/register-share', { id: 'cat-1', q: 'cat' })).status).toBe(204);
    expect((await call('GET', '/.well-known/fluxer')).json).toMatchObject({ gif: { provider: 'klipy' }, services: { gif_enabled: true } });
  });

  test('shows shared GIFs as looping videos and resolves favourites', async () => {
    const sent = await call('POST', `/channels/${channelId}/messages`, { content: 'https://klipy.com/gifs/cat-1' });
    expect(await embedsOf(sent.json.id)).toMatchObject([
      { type: 'gifv', video: { url: 'https://static.klipy.com/c.webm', width: 200 }, thumbnail: { url: 'https://static.klipy.com/c.webp' } },
    ]);
    const resolved = await call('POST', '/users/@me/favorite-gifs/resolve', { urls: ['https://klipy.com/gifs/cat-1', `${origin}/cat.png`, 'nope'] });
    expect(resolved.json.entries).toMatchObject([
      { url: 'https://klipy.com/gifs/cat-1', content_type: 'video/webm', width: 200 },
      { url: `${origin}/cat.png`, content_type: 'image/png', width: 1, media: {} },
    ]);
  });
});
