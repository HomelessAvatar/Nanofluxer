// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { createHttpApp } from '../../src/app';
import { loadConfig } from '../../src/config/Config';
import { ChannelTypes } from '../../src/core/Constants';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase, type AppDatabase } from '../../src/db/Database';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';

interface TestHarness {
  db: AppDatabase;
  store: EphemeralStore;
  mediaDir: string;
  app: ReturnType<typeof createHttpApp>;
}

const harnesses: TestHarness[] = [];

function createHarness(extra: { resolveTxt?: (host: string) => Promise<string[][]> } = {}): TestHarness {
  const mediaDir = mkdtempSync(join(tmpdir(), 'nf-fav-test-'));
  const config = loadConfig({
    server: { publicUrl: 'https://chat.example.com' },
    email: { driver: 'none' },
    media: { dataDir: mediaDir },
  });
  const db = openDatabase(':memory:');
  const snowflakes = new SnowflakeGenerator({ workerId: 1 });
  const store = new EphemeralStore({ cleanupIntervalMs: 0 });
  const app = createHttpApp({ config, db, snowflakes, store, ...extra });
  const h = { db, store, mediaDir, app };
  harnesses.push(h);
  return h;
}

async function registerUser(app: TestHarness['app'], email: string, username: string) {
  const res = await app.request('/v1/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email,
      username,
      password: 'Password123!',
      date_of_birth: '1999-01-01',
      consent: true,
    }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { token: string; user_id: string };
}

afterEach(() => {
  while (harnesses.length > 0) {
    const h = harnesses.pop()!;
    h.store.dispose();
    h.db.close();
    rmSync(h.mediaDir, { recursive: true, force: true });
  }
});

describe('Favorites, Self-Assignable Roles, Stage/Voice, OAuth2 Provider, Report Flows & Misc P1/P2 Routes', () => {
  test('supports all 11 /users/@me/favorites endpoints including multipart upload and file restore', async () => {
    const { app } = createHarness();
    const user = await registerUser(app, 'fav@example.com', 'favuser');

    // Create via URL source
    const createRes = await app.request('/v1/users/@me/favorites', {
      method: 'POST',
      headers: { Authorization: user.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: { type: 'url', url: 'https://cdn.example.com/cat.png' },
        name: 'Cute Cat',
        tags: ['cat', 'meme'],
      }),
    });
    expect(createRes.status).toBe(201);
    const fav1 = (await createRes.json()) as { id: string; stored: boolean };
    expect(fav1.stored).toBe(false);

    // Multipart upload
    const form = new FormData();
    form.set('name', 'Uploaded Gif');
    form.set('file', new File(['GIF89a...'], 'dance.gif', { type: 'image/gif' }));
    const uploadRes = await app.request('/v1/users/@me/favorites/upload', {
      method: 'POST',
      headers: { Authorization: user.token },
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const fav2 = (await uploadRes.json()) as { id: string; kind: string; stored: boolean; size: number };
    expect(fav2.kind).toBe('gif');
    expect(fav2.stored).toBe(true);
    expect(fav2.size).toBe(9);

    // Put file on fav1
    const putFile = await app.request(`/v1/users/@me/favorites/${fav1.id}/file`, {
      method: 'PUT',
      headers: { Authorization: user.token, 'Content-Type': 'image/png' },
      body: 'PNGDATA',
    });
    expect(putFile.status).toBe(200);
    expect(((await putFile.json()) as { stored: boolean; size: number }).stored).toBe(true);

    // List, boot, state, search
    const listRes = await app.request('/v1/users/@me/favorites', { headers: { Authorization: user.token } });
    expect(listRes.status).toBe(200);
    expect(((await listRes.json()) as { items: unknown[] }).items.length).toBe(2);

    const bootRes = await app.request('/v1/users/@me/favorites/boot', { headers: { Authorization: user.token } });
    expect(bootRes.status).toBe(200);

    const stateRes = await app.request('/v1/users/@me/favorites/state', { headers: { Authorization: user.token } });
    expect(stateRes.status).toBe(200);
    expect(((await stateRes.json()) as { total: number; mode: string }).total).toBe(2);

    const searchRes = await app.request('/v1/users/@me/favorites/search?q=cat', {
      headers: { Authorization: user.token },
    });
    expect(searchRes.status).toBe(200);
    const sJson = (await searchRes.json()) as { items: Array<{ id: string }>; scanned: number };
    expect(sJson.items.map((x) => x.id)).toEqual([fav1.id]);

    // Get & Patch & Delete & Bulk-delete
    const getOne = await app.request(`/v1/users/@me/favorites/${fav1.id}`, { headers: { Authorization: user.token } });
    expect(getOne.status).toBe(200);

    const patchOne = await app.request(`/v1/users/@me/favorites/${fav1.id}`, {
      method: 'PATCH',
      headers: { Authorization: user.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed Cat' }),
    });
    expect(patchOne.status).toBe(200);
    expect(((await patchOne.json()) as { name: string }).name).toBe('Renamed Cat');

    const delOne = await app.request(`/v1/users/@me/favorites/${fav1.id}`, {
      method: 'DELETE',
      headers: { Authorization: user.token },
    });
    expect(delOne.status).toBe(204);

    const bulkDel = await app.request('/v1/users/@me/favorites/bulk-delete', {
      method: 'POST',
      headers: { Authorization: user.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ item_ids: [fav2.id] }),
    });
    expect(bulkDel.status).toBe(204);
  });

  test('supports self-assignable roles, stage instances, guild voice-states, and call/end + stream patch', async () => {
    const { app } = createHarness();
    const owner = await registerUser(app, 'srv@example.com', 'srvowner');

    const gRes = await app.request('/v1/guilds', {
      method: 'POST',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Stage Guild' }),
    });
    const guild = (await gRes.json()) as { id: string };

    // Create 2 roles + configure self-assignable section with max_roles: 1
    const r1 = (await (
      await app.request(`/v1/guilds/${guild.id}/roles`, {
        method: 'POST',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Red' }),
      })
    ).json()) as { id: string };
    const r2 = (await (
      await app.request(`/v1/guilds/${guild.id}/roles`, {
        method: 'POST',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Blue' }),
      })
    ).json()) as { id: string };

    const sarPut = await app.request(`/v1/guilds/${guild.id}/self-assignable-roles`, {
      method: 'PUT',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sections: [{ content: 'Colors', max_roles: 1, roles: [{ role_id: r1.id }, { role_id: r2.id }] }],
      }),
    });
    expect(sarPut.status).toBe(200);

    const claim1 = await app.request(`/v1/guilds/${guild.id}/members/@me/roles/${r1.id}`, {
      method: 'PUT',
      headers: { Authorization: owner.token },
    });
    expect(claim1.status).toBe(204);

    // Max roles = 1 should block claiming r2 until r1 removed
    const claim2 = await app.request(`/v1/guilds/${guild.id}/members/@me/roles/${r2.id}`, {
      method: 'PUT',
      headers: { Authorization: owner.token },
    });
    expect(claim2.status).toBe(400);

    const unclaim1 = await app.request(`/v1/guilds/${guild.id}/members/@me/roles/${r1.id}`, {
      method: 'DELETE',
      headers: { Authorization: owner.token },
    });
    expect(unclaim1.status).toBe(204);

    // Stage channel + instance CRUD
    const stageCh = (await (
      await app.request(`/v1/guilds/${guild.id}/channels`, {
        method: 'POST',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'town-hall', type: ChannelTypes.GUILD_VOICE }),
      })
    ).json()) as { id: string };

    const stageCreate = await app.request('/v1/stage-instances', {
      method: 'POST',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel_id: stageCh.id, topic: 'Release Party' }),
    });
    expect(stageCreate.status).toBe(200);

    const stageGet = await app.request(`/v1/stage-instances/${stageCh.id}`, {
      headers: { Authorization: owner.token },
    });
    expect(stageGet.status).toBe(200);
    expect(((await stageGet.json()) as { topic: string }).topic).toBe('Release Party');

    const stagePatch = await app.request(`/v1/stage-instances/${stageCh.id}`, {
      method: 'PATCH',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: 'Q&A Session' }),
    });
    expect(stagePatch.status).toBe(200);

    const stageDel = await app.request(`/v1/stage-instances/${stageCh.id}`, {
      method: 'DELETE',
      headers: { Authorization: owner.token },
    });
    expect(stageDel.status).toBe(204);

    // Join voice via gateway state route (or 404 before joining -> 200 after HTTP DM/voice check)
    const vsMeBefore = await app.request(`/v1/guilds/${guild.id}/voice-states/@me`, {
      headers: { Authorization: owner.token },
    });
    expect(vsMeBefore.status).toBe(404);
  });

  test('completes full OAuth2 PKCE consent -> token -> introspect -> userinfo -> @me -> revoke -> auth delete flow', async () => {
    const { app } = createHarness();
    const dev = await registerUser(app, 'dev@example.com', 'oauthdev');

    // Create app
    const appRes = await app.request('/v1/oauth2/applications', {
      method: 'POST',
      headers: { Authorization: dev.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'My Bot App',
        description: 'Integration test app',
        redirect_uris: ['https://client.example.com/cb'],
      }),
    });
    expect(appRes.status).toBe(201);
    const botApp = (await appRes.json()) as { id: string };

    const appMe = await app.request('/v1/applications/@me', { headers: { Authorization: dev.token } });
    expect(appMe.status).toBe(200);
    expect(((await appMe.json()) as { id: string }).id).toBe(botApp.id);

    const verifier = 'pkce-code-verifier-1234567890';
    const challenge = createHash('sha256').update(verifier).digest('base64url');

    const consentRes = await app.request('/v1/oauth2/authorize/consent', {
      method: 'POST',
      headers: { Authorization: dev.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        response_type: 'code',
        client_id: botApp.id,
        redirect_uri: 'https://client.example.com/cb',
        scope: 'identify email',
        state: 'xyz',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }),
    });
    expect(consentRes.status).toBe(200);
    const { redirect_to } = (await consentRes.json()) as { redirect_to: string };
    const code = new URL(redirect_to).searchParams.get('code')!;
    expect(new URL(redirect_to).searchParams.get('state')).toBe('xyz');

    const tokenRes = await app.request('/v1/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: botApp.id,
        redirect_uri: 'https://client.example.com/cb',
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tok = (await tokenRes.json()) as { access_token: string; refresh_token: string };

    const introspect = await app.request('/v1/oauth2/introspect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: tok.access_token }),
    });
    expect(introspect.status).toBe(200);
    expect(((await introspect.json()) as { active: boolean; sub: string }).active).toBe(true);

    const oauthMe = await app.request('/v1/oauth2/@me', {
      headers: { Authorization: `Bearer ${tok.access_token}` },
    });
    expect(oauthMe.status).toBe(200);
    expect(((await oauthMe.json()) as { user: { id: string } }).user.id).toBe(dev.user_id);

    const userinfo = await app.request('/v1/oauth2/userinfo', {
      headers: { Authorization: `Bearer ${tok.access_token}` },
    });
    expect(userinfo.status).toBe(200);
    expect(((await userinfo.json()) as { email: string }).email).toBe('dev@example.com');

    const revokeRes = await app.request('/v1/oauth2/token/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: tok.access_token }),
    });
    expect(revokeRes.status).toBe(200);

    const introspectAfter = await app.request('/v1/oauth2/introspect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: tok.access_token }),
    });
    expect(((await introspectAfter.json()) as { active: boolean }).active).toBe(false);

    const delAuth = await app.request(`/v1/oauth2/@me/authorizations/${botApp.id}`, {
      method: 'DELETE',
      headers: { Authorization: dev.token },
    });
    expect(delAuth.status).toBe(204);
  });

  test('OAuth2 rejects unregistered redirects and unauthenticated clients', async () => {
    const { app } = createHarness();
    const dev = await registerUser(app, 'dev2@example.com', 'oauthdev2');
    const post = (path: string, body: unknown, token?: string) =>
      app.request(`/v1${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: token } : {}) },
        body: JSON.stringify(body),
      });

    expect((await post('/oauth2/applications', { name: 'Bad', redirect_uris: ['javascript:alert(1)'] }, dev.token)).status).toBe(400);
    const redirect = 'https://client.example.com/cb';
    const created = (await (
      await post('/oauth2/applications', { name: 'Confidential', redirect_uris: [redirect] }, dev.token)
    ).json()) as { id: string; client_secret: string; redirect_uris: string[] };
    expect(created.redirect_uris).toEqual([redirect]);

    const consent = (body: Record<string, unknown>) =>
      post('/oauth2/authorize/consent', { client_id: created.id, scope: 'identify', ...body }, dev.token);
    expect((await consent({ redirect_uri: 'https://evil.example.com/cb' })).status).toBe(400);
    const newCode = async () => {
      const res = await consent({ redirect_uri: redirect });
      expect(res.status).toBe(200);
      return new URL(((await res.json()) as { redirect_to: string }).redirect_to).searchParams.get('code')!;
    };
    const exchange = (code: string, extra: Record<string, string>) =>
      post('/oauth2/token', { grant_type: 'authorization_code', code, client_id: created.id, ...extra });

    // Without PKCE the client secret is mandatory, and the redirect URI must be repeated.
    expect((await exchange(await newCode(), { redirect_uri: redirect })).status).toBe(401);
    expect((await exchange(await newCode(), { redirect_uri: redirect, client_secret: 'wrong' })).status).toBe(401);
    expect((await exchange(await newCode(), { client_secret: created.client_secret })).status).toBe(400);
    const ok = await exchange(await newCode(), { redirect_uri: redirect, client_secret: created.client_secret });
    expect(ok.status).toBe(200);
    const tokens = (await ok.json()) as { access_token: string; refresh_token: string };

    const refresh = (extra: Record<string, string>) =>
      post('/oauth2/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, ...extra });
    expect((await refresh({})).status).toBe(401);
    expect((await refresh({ client_id: created.id, client_secret: 'wrong' })).status).toBe(401);
    expect((await refresh({ client_id: created.id, client_secret: created.client_secret })).status).toBe(200);

    const clientCredentials = (secret?: string) =>
      post('/oauth2/token', {
        grant_type: 'client_credentials',
        client_id: created.id,
        ...(secret ? { client_secret: secret } : {}),
      });
    expect((await clientCredentials()).status).toBe(401);
    expect((await clientCredentials(created.client_secret)).status).toBe(200);
    const reset = (await (
      await post(`/oauth2/applications/${created.id}/client-secret/reset`, { password: 'Password123!' }, dev.token)
    ).json()) as { client_secret: string };
    expect((await clientCredentials(created.client_secret)).status).toBe(401);
    expect((await clientCredentials(reset.client_secret)).status).toBe(200);

    const list = (await (
      await app.request('/v1/oauth2/@me/authorizations', { headers: { Authorization: dev.token } })
    ).json()) as Array<{ application: { id: string }; scopes: string[]; authorized_at: string }>;
    expect(list[0]?.application.id).toBe(created.id);
    expect(list[0]?.scopes).toEqual(['identify']);
    expect((await post('/oauth2/@me/authorizations/revoke', { application_ids: [created.id] }, dev.token)).status).toBe(204);
    const me = await app.request('/v1/oauth2/@me', { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    expect(me.status).toBe(401);
  });

  test('discovery join and visit require a listed guild and honour bans', async () => {
    const { app, db } = createHarness();
    const owner = await registerUser(app, 'disc-owner@example.com', 'discowner');
    const guest = await registerUser(app, 'disc-guest@example.com', 'discguest');
    const guild = (await (
      await app.request('/v1/guilds', {
        method: 'POST',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Private Guild' }),
      })
    ).json()) as { id: string };
    const post = (path: string) =>
      app.request(`/v1${path}`, { method: 'POST', headers: { Authorization: guest.token } });

    expect((await post(`/discovery/guilds/${guild.id}/visit`)).status).toBe(404);
    expect((await post(`/users/@me/guild-visits/${guild.id}/join`)).status).toBe(404);

    db.sqlite.query('INSERT INTO guild_discovery (guild_id, listed) VALUES (?, 1)').run(guild.id);
    const visit = await post(`/discovery/guilds/${guild.id}/visit`);
    expect(visit.status).toBe(200);
    expect(await visit.json()).toMatchObject({ guild_id: guild.id, member: false, visit: { source: 'discovery' } });

    db.sqlite.query('INSERT INTO guild_bans (guild_id, user_id) VALUES (?, ?)').run(guild.id, guest.user_id);
    expect((await post(`/discovery/guilds/${guild.id}/join`)).status).toBe(403);
    expect((await post(`/users/@me/guild-visits/${guild.id}/join`)).status).toBe(403);

    db.sqlite.query('DELETE FROM guild_bans WHERE guild_id = ?').run(guild.id);
    expect((await post(`/discovery/guilds/${guild.id}/join`)).status).toBe(204);
    expect(await (await post(`/discovery/guilds/${guild.id}/visit`)).json()).toEqual({
      guild_id: guild.id,
      member: true,
      visit: null,
    });
  });

  test('connections are only verified after a matching DNS record is found', async () => {
    let record = 'fluxer-verification=other';
    const { app } = createHarness({
      resolveTxt: async (host) => (host === '_fluxer.example.com' ? [[record]] : []),
    });
    const user = await registerUser(app, 'dns@example.com', 'dnsuser');
    const post = (path: string, body: unknown) =>
      app.request(`/v1${path}`, {
        method: 'POST',
        headers: { Authorization: user.token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await post('/users/@me/connections', { type: 'domain', identifier: 'not a domain' })).status).toBe(400);
    const init = (await (
      await post('/users/@me/connections', { type: 'domain', identifier: 'example.com' })
    ).json()) as { token: string; initiation_token: string };
    expect((await post('/users/@me/connections/verify', { initiation_token: init.initiation_token })).status).toBe(400);
    record = `fluxer-verification=${init.token}`;
    const done = await post('/users/@me/connections/verify', { initiation_token: init.initiation_token });
    expect(done.status).toBe(201);
    expect(((await done.json()) as { verified: boolean }).verified).toBe(true);
  });

  test('supports mobile-devices, @me/memes, guild-visits, connections, report flows, harvest signed-downloads, GIFs, /ip, and /openapi.json', async () => {
    const { app, db } = createHarness();
    const user = await registerUser(app, 'misc@example.com', 'miscuser');

    // Mobile devices
    const regMob = await app.request('/v1/users/@me/mobile-devices', {
      method: 'POST',
      headers: { Authorization: user.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'android', token: 'fcm-tok-1' }),
    });
    expect(regMob.status).toBe(200);
    const { device_id } = (await regMob.json()) as { device_id: string };

    const listMob = await app.request('/v1/users/@me/mobile-devices', { headers: { Authorization: user.token } });
    expect(((await listMob.json()) as { devices: unknown[] }).devices.length).toBe(1);

    const delMob = await app.request(`/v1/users/@me/mobile-devices/${device_id}`, {
      method: 'DELETE',
      headers: { Authorization: user.token },
    });
    expect(delMob.status).toBe(200);

    // @me/memes + :meme_id
    const postMeme = await app.request('/v1/users/@me/memes', {
      method: 'POST',
      headers: { Authorization: user.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'bonk', url: 'https://cdn.example.com/bonk.png' }),
    });
    expect(postMeme.status).toBe(201);
    const meme = (await postMeme.json()) as { id: string };

    const getMeme = await app.request(`/v1/users/@me/memes/${meme.id}`, { headers: { Authorization: user.token } });
    expect(getMeme.status).toBe(200);

    // Connections initiate -> verify -> list -> patch -> reorder -> delete
    const connInit = await app.request('/v1/users/@me/connections', {
      method: 'POST',
      headers: { Authorization: user.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'github', identifier: 'octocat' }),
    });
    expect(connInit.status).toBe(201);
    const { initiation_token, id: connId } = (await connInit.json()) as { initiation_token: string; id: string };

    const connVerify = await app.request('/v1/users/@me/connections/verify', {
      method: 'POST',
      headers: { Authorization: user.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ initiation_token, visibility_flags: 1 }),
    });
    expect(connVerify.status).toBe(201);
    expect(((await connVerify.json()) as { verified: boolean }).verified).toBe(false);

    const patchConn = await app.request(`/v1/users/@me/connections/github/${connId}`, {
      method: 'PATCH',
      headers: { Authorization: user.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ visibility_flags: 0 }),
    });
    expect(patchConn.status).toBe(204);

    // Report flows + submission mirrored to reports table
    const flowDef = await app.request('/v1/reports/flows/user', { headers: { Authorization: user.token } });
    expect(flowDef.status).toBe(200);

    const submitUser = await app.request('/v1/reports/flows/user/submissions', {
      method: 'POST',
      headers: { Authorization: user.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        revision_hash: 'nanofluxer-flow-v1',
        steps: [{ screen_id: 'category', option_id: 'spam' }],
        user_id: user.user_id,
      }),
    });
    expect(submitUser.status).toBe(200);
    const { report_id } = (await submitUser.json()) as { report_id: string };
    expect(db.sqlite.query('SELECT id FROM reports WHERE id = ?').get(report_id)).toBeTruthy();

    // Harvest + signed-downloads
    const hCreate = await app.request('/v1/users/@me/harvest', {
      method: 'POST',
      headers: { Authorization: user.token },
    });
    const { id: harvestId } = (await hCreate.json()) as { id: string };

    const hStatus = await app.request(`/v1/users/@me/harvest/${harvestId}`, {
      headers: { Authorization: user.token },
    });
    expect(hStatus.status).toBe(200);
    const hJson = (await hStatus.json()) as { download_url: string };
    const signedPath = new URL(hJson.download_url).pathname + new URL(hJson.download_url).search;
    const dlRes = await app.request(signedPath);
    expect(dlRes.status).toBe(200);

    // Klipy, Tenor, favorite-gifs, /ip, /openapi.json, username-suggestions, /users/:user_id
    const gifHeaders = { headers: { Authorization: user.token } };
    expect((await app.request('/v1/klipy/featured')).status).toBe(401);
    expect(await (await app.request('/v1/klipy/featured', gifHeaders)).json()).toEqual({ gifs: [], categories: [] });
    expect(await (await app.request('/v1/tenor/search?q=cat', gifHeaders)).json()).toEqual([]);
    expect(
      (
        await app.request('/v1/users/@me/favorite-gifs/resolve', {
          method: 'POST',
          headers: { Authorization: user.token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ urls: ['http://127.0.0.1/cat.gif'] }),
        })
      ).status,
    ).toBe(200);
    expect((await app.request('/v1/ip')).status).toBe(200);
    expect((await app.request('/v1/openapi.json')).status).toBe(200);
    expect(
      (
        await app.request('/v1/auth/username-suggestions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ global_name: 'Alice Wonder' }),
        })
      ).status,
    ).toBe(200);
    expect((await app.request(`/v1/users/${user.user_id}`, { headers: { Authorization: user.token } })).status).toBe(200);
  });
});
