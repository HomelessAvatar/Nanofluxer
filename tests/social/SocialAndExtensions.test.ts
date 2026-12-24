// SPDX-License-Identifier: AGPL-3.0-or-later

import { PNG_IMAGE } from '../helpers/images';
import { describe, expect, test } from 'bun:test';
import { createHttpApp } from '../../src/app';
import { loadConfig } from '../../src/config/Config';
import { SnowflakeGenerator } from '../../src/core/Snowflake';
import { openDatabase } from '../../src/db/Database';
import { EphemeralStore } from '../../src/runtime/EphemeralStore';
import { type DomainEvent, EventBus } from '../../src/runtime/EventBus';

describe('Social, Guild Extensions & Ecosystem Modules', () => {
  test('Relationships, Pinned DMs, Saved Messages, Mentions, and Username Checks', async () => {
    const db = openDatabase(':memory:');
    try {
      const store = new EphemeralStore({ cleanupIntervalMs: 0 });
      const bus = new EventBus();
      const events: DomainEvent[] = [];
      bus.subscribe((e) => {
        events.push(e);
      });
      const app = createHttpApp({
        config: loadConfig({ registration: { mode: 'open' }, admin: { webEnabled: true } }),
        db,
        snowflakes: new SnowflakeGenerator({ workerId: 1 }),
        store,
        bus,
      });

      const aliceReg = await app.request('/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'a@soc.test', username: 'soc_alice', password: 'password1234' }),
      });
      const alice = (await aliceReg.json()) as { token: string; user_id: string };

      const bobReg = await app.request('/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'b@soc.test', username: 'soc_bob', password: 'password1234' }),
      });
      const bob = (await bobReg.json()) as { token: string; user_id: string };

      // Username availability & suggestions
      const availTaken = await app.request('/v1/auth/username-availability?username=soc_alice');
      expect(((await availTaken.json()) as { available: boolean }).available).toBe(false);
      const availFree = await app.request('/v1/auth/username-availability?username=brand_new_name');
      expect(((await availFree.json()) as { available: boolean }).available).toBe(true);
      const sugg = await app.request('/v1/auth/username-suggestions?seed=nano');
      expect(((await sugg.json()) as { suggestions: string[] }).suggestions.length).toBeGreaterThan(0);

      // Send friend request Alice -> Bob
      const reqRes = await app.request('/v1/users/@me/relationships', {
        method: 'POST',
        headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'soc_bob' }),
      });
      expect(reqRes.status).toBe(200);
      expect(((await reqRes.json()) as { type: number }).type).toBe(4); // OUTGOING_REQUEST

      // Bob sees INCOMING_REQUEST (type 3) and accepts
      const bobList = await app.request('/v1/users/@me/relationships', {
        headers: { Authorization: bob.token },
      });
      expect(((await bobList.json()) as Array<{ type: number }>)[0]?.type).toBe(3);

      const acceptRes = await app.request(`/v1/users/@me/relationships/${alice.user_id}`, {
        method: 'PUT',
        headers: { Authorization: bob.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 1 }),
      });
      expect(acceptRes.status).toBe(200);
      expect(((await acceptRes.json()) as { type: number }).type).toBe(1); // FRIEND

      // Nickname update
      const nickRes = await app.request(`/v1/users/@me/relationships/${bob.user_id}`, {
        method: 'PATCH',
        headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ nickname: 'Bobby' }),
      });
      expect(nickRes.status).toBe(200);
      expect(((await nickRes.json()) as { nickname: string }).nickname).toBe('Bobby');

      // Remove friend & block
      const delRes = await app.request(`/v1/users/@me/relationships/${bob.user_id}`, {
        method: 'DELETE',
        headers: { Authorization: alice.token },
      });
      expect(delRes.status).toBe(204);

      const blockRes = await app.request(`/v1/users/@me/relationships/${bob.user_id}`, {
        method: 'PUT',
        headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 2 }),
      });
      expect(blockRes.status).toBe(200);
      expect(((await blockRes.json()) as { type: number }).type).toBe(2);

      const blockedDm = await app.request('/v1/users/@me/channels', {
        method: 'POST',
        headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipient_id: bob.user_id }),
      });
      expect(blockedDm.status).toBe(403);
      await app.request(`/v1/users/@me/relationships/${bob.user_id}`, {
        method: 'DELETE',
        headers: { Authorization: alice.token },
      });

      // DM channel + Pin DM + Message + Saved Message
      const dmRes = await app.request('/v1/users/@me/channels', {
        method: 'POST',
        headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipient_id: bob.user_id }),
      });
      const dm = (await dmRes.json()) as { id: string };

      const pinDm = await app.request(`/v1/users/@me/channels/${dm.id}/pin`, {
        method: 'PUT',
        headers: { Authorization: alice.token },
      });
      expect(pinDm.status).toBe(204);

      const msgRes = await app.request(`/v1/channels/${dm.id}/messages`, {
        method: 'POST',
        headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: `Hello <@${bob.user_id}>` }),
      });
      const msg = (await msgRes.json()) as { id: string };

      const saveRes = await app.request('/v1/users/@me/saved-messages', {
        method: 'POST',
        headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel_id: dm.id, message_id: msg.id }),
      });
      expect(saveRes.status).toBe(204);

      const savedList = await app.request('/v1/users/@me/saved-messages', {
        headers: { Authorization: alice.token },
      });
      expect(((await savedList.json()) as unknown[]).length).toBe(1);

      const mentions = await app.request('/v1/users/@me/mentions', {
        headers: { Authorization: bob.token },
      });
      expect(((await mentions.json()) as unknown[]).length).toBe(1);
    } finally {
      db.close();
    }
  });

  test('Guild Emojis, Stickers, Webhooks, Discovery, GIFs, OAuth2 Apps, Memes, and Entrance Sounds', async () => {
    const db = openDatabase(':memory:');
    try {
      const store = new EphemeralStore({ cleanupIntervalMs: 0 });
      const bus = new EventBus();
      const app = createHttpApp({
        config: loadConfig({ registration: { mode: 'open' }, admin: { webEnabled: true } }),
        db,
        snowflakes: new SnowflakeGenerator({ workerId: 1 }),
        store,
        bus,
      });

      const ownerReg = await app.request('/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'owner@ext.test', username: 'ext_owner', password: 'password1234' }),
      });
      const owner = (await ownerReg.json()) as { token: string; user_id: string };

      const guildRes = await app.request('/v1/guilds', {
        method: 'POST',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Ext Guild' }),
      });
      const guild = (await guildRes.json()) as { id: string; system_channel_id: string };

      // Emojis
      const emojiRes = await app.request(`/v1/guilds/${guild.id}/emojis`, {
        method: 'POST',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'nanowave', image: PNG_IMAGE }),
      });
      expect(emojiRes.status).toBe(200);
      const emoji = (await emojiRes.json()) as { id: string };
      expect((await app.request(`/v1/guilds/${guild.id}/emojis`, { headers: { Authorization: owner.token } })).status).toBe(200);
      expect((await app.request(`/v1/emojis/${emoji.id}/metadata`, { headers: { Authorization: owner.token } })).status).toBe(200);

      // Stickers
      const stickerRes = await app.request(`/v1/guilds/${guild.id}/stickers`, {
        method: 'POST',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'hi_sticker', tags: ['wave'], image: PNG_IMAGE }),
      });
      expect(stickerRes.status).toBe(200);

      // Webhooks + Execute
      const whRes = await app.request(`/v1/channels/${guild.system_channel_id}/webhooks`, {
        method: 'POST',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'CI Hook' }),
      });
      expect(whRes.status).toBe(201);
      const wh = (await whRes.json()) as { id: string; token: string };

      const execWh = await app.request(`/v1/webhooks/${wh.id}/${wh.token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Deploy succeeded!' }),
      });
      expect(execWh.status).toBe(200);
      expect(((await execWh.json()) as { content: string }).content).toBe('Deploy succeeded!');

      // Discovery
      const getDiscBefore = await app.request(`/v1/guilds/${guild.id}/discovery`, {
        headers: { Authorization: owner.token },
      });
      expect(getDiscBefore.status).toBe(200);
      const discBeforeJson = (await getDiscBefore.json()) as {
        eligible: boolean;
        min_member_count: number;
        application: unknown;
      };
      expect(discBeforeJson.eligible).toBe(true);
      expect(discBeforeJson.min_member_count).toBe(1);
      expect(discBeforeJson.application).toBeNull();

      const postDisc = await app.request(`/v1/guilds/${guild.id}/discovery`, {
        method: 'POST',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ category_type: 4, description: 'Tech community', custom_tags: ['tech'] }),
      });
      expect(postDisc.status).toBe(200);
      expect(((await postDisc.json()) as { status: string }).status).toBe('approved');

      const patchDisc = await app.request(`/v1/guilds/${guild.id}/discovery`, {
        method: 'PATCH',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ listed: true, category_id: 4, description: 'Tech community' }),
      });
      expect(patchDisc.status).toBe(200);
      const discList = await app.request('/v1/discovery/guilds');
      expect(((await discList.json()) as { total: number }).total).toBe(1);

      // OAuth2 Apps
      const appRes = await app.request('/v1/oauth2/applications', {
        method: 'POST',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'My Bot App' }),
      });
      expect(appRes.status).toBe(201);
      const oauthApp = (await appRes.json()) as { id: string };
      expect((await app.request(`/v1/oauth2/applications/${oauthApp.id}/bot/reset-token`, { method: 'POST', headers: { Authorization: owner.token } })).status).toBe(403);

      // Memes & Entrance Sounds & GIFs & Unfurl
      const memeRes = await app.request('/v1/users/@me/memes', {
        method: 'POST',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'party', url: 'https://example.com/party.gif' }),
      });
      expect(memeRes.status).toBe(201);

      const soundRes = await app.request('/v1/users/@me/entrance-sounds', {
        method: 'POST',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'chime', url: 'https://example.com/chime.mp3' }),
      });
      expect(soundRes.status).toBe(201);

      expect((await app.request('/v1/gifs/trending', { headers: { Authorization: owner.token } })).status).toBe(200);
      expect((await app.request('/v1/instance/badges')).status).toBe(200);
      expect(
        (
          await app.request('/v1/unfurl', {
            method: 'POST',
            headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: 'http://127.0.0.1/' }),
          })
        ).status,
      ).toBe(200);

      // Voice activity sharing toggle (fluxer_app sends { share_voice_activity })
      const vasRes = await app.request('/v1/users/@me/settings/voice-activity-sharing', {
        method: 'PUT',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ share_voice_activity: true }),
      });
      expect(vasRes.status).toBe(200);
      const vasBody = (await vasRes.json()) as { default_share_voice_activity: boolean; share_voice_activity: boolean };
      expect(vasBody.default_share_voice_activity).toBe(true);
      expect(vasBody.share_voice_activity).toBe(true);

      // Discovery limits & Admin settings persistence
      const wkBefore = (await (await app.request('/.well-known/fluxer')).json()) as {
        limits: { rules: Array<{ overrides: Record<string, number> }> };
      };
      expect(wkBefore.limits.rules[0]?.overrides.max_screen_share_resolution).toBe(2160);
      expect(wkBefore.limits.rules[0]?.overrides.max_screen_share_frame_rate).toBe(120);

      db.sqlite.query('UPDATE users SET is_instance_admin = 1 WHERE id = ?').run(owner.user_id);
      const patchSettings = await app.request('/admin/api/settings', {
        method: 'PATCH',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ max_screen_share_resolution: 1080, max_screen_share_frame_rate: 60 }),
      });
      expect(patchSettings.status).toBe(200);

      const wkAfter = (await (await app.request('/.well-known/fluxer')).json()) as {
        limits: { rules: Array<{ overrides: Record<string, number> }> };
      };
      expect(wkAfter.limits.rules[0]?.overrides.max_screen_share_resolution).toBe(1080);
      expect(wkAfter.limits.rules[0]?.overrides.max_screen_share_frame_rate).toBe(60);

      // Admin settings: registration_mode, community policies, branding, attachment limit, guild discovery & transfer
      const patchPolicy = await app.request('/admin/api/settings', {
        method: 'PATCH',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          registration_mode: 'invite_only',
          direct_messages_disabled: true,
          friends_disabled: true,
          guild_create_access: false,
          max_attachment_size_mb: 100,
          theme_color: '#5865F2',
        }),
      });
      expect(patchPolicy.status).toBe(200);

      const blockedReg = await app.request('/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'noinvite@ext.test', username: 'noinv', password: 'password1234' }),
      });
      expect(blockedReg.status).toBe(403);

      const wkPolicy = (await (await app.request('/.well-known/fluxer')).json()) as {
        registration: { mode: string };
        community: { direct_messages_disabled: boolean; friends_disabled: boolean; guild_create_access: boolean };
        limits: { rules: Array<{ overrides: Record<string, number> }> };
        app_public: { branding: { theme_color: string | null } };
      };
      expect(wkPolicy.registration.mode).toBe('closed');
      expect(wkPolicy.community.direct_messages_disabled).toBe(true);
      expect(wkPolicy.community.friends_disabled).toBe(true);
      expect(wkPolicy.community.guild_create_access).toBe(false);
      expect(wkPolicy.limits.rules[0]?.overrides.max_attachment_size).toBe(100 * 1024 * 1024);
      expect(wkPolicy.app_public.branding.theme_color).toBe('#5865F2');

      // Reset registration_mode to open to register a target user and test admin guild discovery/ownership transfer
      await app.request('/admin/api/settings', {
        method: 'PATCH',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ registration_mode: 'open' }),
      });
      const newOwnerReg = await app.request('/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'newowner@ext.test', username: 'new_owner', password: 'password1234' }),
      });
      const newOwner = (await newOwnerReg.json()) as { user_id: string };

      const adminDisc = await app.request(`/admin/api/guilds/${guild.id}/discovery`, {
        method: 'PATCH',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ listed: false }),
      });
      expect(adminDisc.status).toBe(200);
      expect(((await adminDisc.json()) as { listed: boolean }).listed).toBe(false);

      const adminTransfer = await app.request(`/admin/api/guilds/${guild.id}/transfer-ownership`, {
        method: 'POST',
        headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ owner_id: newOwner.user_id }),
      });
      expect(adminTransfer.status).toBe(200);
      expect(((await adminTransfer.json()) as { owner_id: string }).owner_id).toBe(newOwner.user_id);
    } finally {
      db.close();
    }
  });

  test('@me default guild settings (GET/PUT/PATCH) and data harvest download', async () => {
    const db = openDatabase(':memory:');
    try {
      const store = new EphemeralStore({ cleanupIntervalMs: 0 });
      const app = createHttpApp({
        config: loadConfig({ registration: { mode: 'open' } }),
        db,
        snowflakes: new SnowflakeGenerator({ workerId: 1 }),
        store,
      });

      const aliceReg = await app.request('/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'harvest_alice@ext.test', username: 'harvest_alice', password: 'password1234' }),
      });
      const alice = (await aliceReg.json()) as { token: string; user_id: string };

      const bobReg = await app.request('/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'harvest_bob@ext.test', username: 'harvest_bob', password: 'password1234' }),
      });
      const bob = (await bobReg.json()) as { token: string; user_id: string };

      // 1. GET /users/@me/guilds/@me/settings returns defaults with guild_id: null
      const getDefault = await app.request('/v1/users/@me/guilds/@me/settings', {
        headers: { Authorization: alice.token },
      });
      expect(getDefault.status).toBe(200);
      const defaultBody = (await getDefault.json()) as { guild_id: string | null; muted: boolean; version: number };
      expect(defaultBody.guild_id).toBeNull();
      expect(defaultBody.muted).toBe(false);
      expect(defaultBody.version).toBe(0);

      // 2. PUT & PATCH /users/@me/guilds/@me/settings persist overrides
      const putRes = await app.request('/v1/users/@me/guilds/@me/settings', {
        method: 'PUT',
        headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message_notifications: 1, suppress_everyone: true }),
      });
      expect(putRes.status).toBe(200);
      const putBody = (await putRes.json()) as {
        guild_id: string | null;
        message_notifications: number;
        suppress_everyone: boolean;
        version: number;
      };
      expect(putBody.guild_id).toBeNull();
      expect(putBody.message_notifications).toBe(1);
      expect(putBody.suppress_everyone).toBe(true);
      expect(putBody.version).toBe(1);

      const patchRes = await app.request('/v1/users/@me/guilds/@me/settings', {
        method: 'PATCH',
        headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ muted: true }),
      });
      expect(patchRes.status).toBe(200);
      const patchBody = (await patchRes.json()) as { muted: boolean; suppress_everyone: boolean; version: number };
      expect(patchBody.muted).toBe(true);
      expect(patchBody.suppress_everyone).toBe(true);
      expect(patchBody.version).toBe(2);

      // 3. Data harvest creation, latest lookup, and download
      const createHarvest = await app.request('/v1/users/@me/harvest', {
        method: 'POST',
        headers: { Authorization: alice.token },
      });
      expect(createHarvest.status).toBe(200);
      const harvest = (await createHarvest.json()) as { id: string; status: string };
      expect(harvest.id.length).toBeGreaterThan(0);
      expect(harvest.status).toBe('completed');

      const latestRes = await app.request('/v1/users/@me/harvest/latest', {
        headers: { Authorization: alice.token },
      });
      expect(latestRes.status).toBe(200);
      expect(((await latestRes.json()) as { id: string }).id).toBe(harvest.id);

      const downloadRes = await app.request(`/v1/users/@me/harvest/${harvest.id}/download`, {
        headers: { Authorization: alice.token },
      });
      expect(downloadRes.status).toBe(200);
      expect(downloadRes.headers.get('content-type')).toContain('application/json');
      expect(downloadRes.headers.get('content-disposition')).toContain('attachment');
      const bundle = (await downloadRes.json()) as {
        harvest_id: string;
        user: { id: string; username: string };
        guilds: unknown[];
        relationships: unknown[];
        messages: unknown[];
      };
      expect(bundle.harvest_id).toBe(harvest.id);
      expect(bundle.user.id).toBe(alice.user_id);
      expect(Array.isArray(bundle.guilds)).toBe(true);
      expect(Array.isArray(bundle.relationships)).toBe(true);
      expect(Array.isArray(bundle.messages)).toBe(true);

      // Other user cannot download Alice's harvest
      const forbiddenDownload = await app.request(`/v1/users/@me/harvest/${harvest.id}/download`, {
        headers: { Authorization: bob.token },
      });
      expect(forbiddenDownload.status).toBe(403);
    } finally {
      db.close();
    }
  });

  test('Phase 1: discovery channel preview, emoji/sticker source, and meme aliases', async () => {
    const db = openDatabase(':memory:');
    try {
      const store = new EphemeralStore({ cleanupIntervalMs: 0 });
      const bus = new EventBus();
      const app = createHttpApp({
        config: loadConfig({ registration: { mode: 'open' }, admin: { webEnabled: true } }),
        db,
        snowflakes: new SnowflakeGenerator({ workerId: 1 }),
        store,
        bus,
      });

      const alice = (await (
        await app.request('/v1/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'p1_alice@soc.test', username: 'p1_alice', password: 'password1234' }),
        })
      ).json()) as { token: string; user_id: string };

      const bob = (await (
        await app.request('/v1/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'p1_bob@soc.test', username: 'p1_bob', password: 'password1234' }),
        })
      ).json()) as { token: string; user_id: string };

      const guild = (await (
        await app.request('/v1/guilds', {
          method: 'POST',
          headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Discovery Showcase' }),
        })
      ).json()) as { id: string };

      const channel = (await (
        await app.request(`/v1/guilds/${guild.id}/channels`, {
          method: 'POST',
          headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'announcements', type: 0 }),
        })
      ).json()) as { id: string };

      // Unlisted guild -> 404 on discovery channel preview
      const unlistedPreview = await app.request(`/v1/discovery/guilds/${guild.id}/channels/${channel.id}`);
      expect(unlistedPreview.status).toBe(404);

      // List guild in discovery -> 200 with guild + channel summary
      await app.request(`/v1/guilds/${guild.id}/discovery`, {
        method: 'POST',
        headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ category_id: 1, description: 'Public community', keywords: ['chat'], listed: true }),
      });
      const listedPreview = await app.request(`/v1/discovery/guilds/${guild.id}/channels/${channel.id}`);
      expect(listedPreview.status).toBe(200);
      expect(await listedPreview.json()).toEqual({
        guild: { id: guild.id, name: 'Discovery Showcase', icon: null },
        channel: { id: channel.id, name: 'announcements', type: 0 },
      });

      // Emoji and sticker source lookup
      const emoji = (await (
        await app.request(`/v1/guilds/${guild.id}/emojis`, {
          method: 'POST',
          headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'wave', image: PNG_IMAGE }),
        })
      ).json()) as { id: string };

      const sticker = (await (
        await app.request(`/v1/guilds/${guild.id}/stickers`, {
          method: 'POST',
          headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'party', tags: ['party'], image: PNG_IMAGE }),
        })
      ).json()) as { id: string };

      const emojiSource = await app.request(`/v1/emojis/${emoji.id}/source`, {
        headers: { Authorization: bob.token },
      });
      expect(emojiSource.status).toBe(200);
      expect(await emojiSource.json()).toEqual({
        id: guild.id,
        name: 'Discovery Showcase',
        icon: null,
        features: ['DISCOVERABLE'],
      });

      const stickerSource = await app.request(`/v1/stickers/${sticker.id}/source`, {
        headers: { Authorization: bob.token },
      });
      expect(stickerSource.status).toBe(200);
      expect(await stickerSource.json()).toEqual({
        id: guild.id,
        name: 'Discovery Showcase',
        icon: null,
        features: ['DISCOVERABLE'],
      });

      expect((await app.request('/v1/emojis/999999/source', { headers: { Authorization: bob.token } })).status).toBe(404);
      expect((await app.request('/v1/stickers/999999/source', { headers: { Authorization: bob.token } })).status).toBe(404);

      // Message -> Meme save (PUT & POST) + /users/:user_id/memes* + /users/:user_id/favorite-gifs/resolve
      const msg = (await (
        await app.request(`/v1/channels/${channel.id}/messages`, {
          method: 'POST',
          headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'Check this out https://cdn.example.com/funny.gif' }),
        })
      ).json()) as { id: string };

      const putMeme = await app.request(`/v1/channels/${channel.id}/messages/${msg.id}/memes`, {
        method: 'PUT',
        headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'funny-gif' }),
      });
      expect(putMeme.status).toBe(201);
      const savedMeme = (await putMeme.json()) as { id: string; name: string; url: string };
      expect(savedMeme.name).toBe('funny-gif');
      expect(savedMeme.url).toBe('https://cdn.example.com/funny.gif');

      const postMeme = await app.request(`/v1/channels/${channel.id}/messages/${msg.id}/memes`, {
        method: 'POST',
        headers: { Authorization: alice.token },
      });
      expect(postMeme.status).toBe(201);

      // /users/:user_id/memes works for user.id, @me, and 403 for other user
      const listById = await app.request(`/v1/users/${alice.user_id}/memes`, {
        headers: { Authorization: alice.token },
      });
      expect(listById.status).toBe(200);
      expect(((await listById.json()) as unknown[]).length).toBe(2);

      const listOther = await app.request(`/v1/users/${alice.user_id}/memes`, {
        headers: { Authorization: bob.token },
      });
      expect(listOther.status).toBe(403);

      const resolveById = await app.request(`/v1/users/${alice.user_id}/favorite-gifs/resolve`, {
        method: 'POST',
        headers: { Authorization: alice.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ urls: ['http://127.0.0.1/funny.gif'] }),
      });
      expect(resolveById.status).toBe(200);
      expect(await resolveById.json()).toEqual({ entries: [] });

      const resolveOther = await app.request(`/v1/users/${alice.user_id}/favorite-gifs/resolve`, {
        method: 'POST',
        headers: { Authorization: bob.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ urls: [] }),
      });
      expect(resolveOther.status).toBe(403);
    } finally {
      db.close();
    }
  });
});
