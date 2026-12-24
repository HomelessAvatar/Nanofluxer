// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { isBotRequestAllowed } from '../../src/auth/BotAccess';
import { GatewayOpcodes, PermissionBits } from '../../src/core/Constants';
import { PNG_IMAGE } from '../helpers/images';
import { createLiveApp, PASSWORD, textChannelOf } from '../helpers/live';

describe('bot accounts', () => {
  const live = createLiveApp();
  const { app, db, call, register, createGuild, join, connect } = live;
  const createBot = async (token: string, name: string, options: object = {}) => {
    const { status, json } = await call(token, 'POST', '/oauth2/applications', { name, ...options });
    expect(status).toBe(201);
    return { id: json.id as string, userId: json.bot.id as string, auth: `Bot ${json.bot.token}` };
  };
  const invite = (token: string, applicationId: string, guildId: string, permissions: bigint = 0n) =>
    call(token, 'POST', '/oauth2/authorize/consent', {
      client_id: applicationId,
      scope: 'bot',
      guild_id: guildId,
      permissions: permissions.toString(),
    });
  let owner: any;
  let member: any;
  let stranger: any;
  let guild: any;
  let channel = '';

  beforeAll(async () => {
    owner = await register('botowner');
    member = await register('botmember');
    stranger = await register('botstranger');
    guild = await createGuild(owner.token, 'Bot Home');
    channel = textChannelOf(guild);
    await join(owner.token, channel, member.token);
  });
  afterAll(() => live.dispose());

  test('a token identifies the bot until it is reset', async () => {
    const bot = await createBot(owner.token, 'Token Bot');
    const me = await call(bot.auth, 'GET', '/users/@me');
    expect(me.status).toBe(200);
    expect(me.json).toMatchObject({ id: bot.userId, bot: true });
    expect((await call(bot.auth, 'GET', '/applications/@me')).json.id).toBe(bot.id);
    expect((await call(bot.auth, 'GET', '/oauth2/applications/@me')).json.owner.id).toBe(owner.user_id);
    expect((await call(bot.auth, 'GET', '/gateway/bot')).json.shards).toBe(1);
    // The token is only shown once and never stored readable.
    expect(JSON.stringify((await call(owner.token, 'GET', `/oauth2/applications/${bot.id}`)).json)).not.toContain('token');
    // A bot token without the scheme is not a user session.
    expect((await call(bot.auth.slice(4), 'GET', '/users/@me')).status).toBe(401);

    const path = `/oauth2/applications/${bot.id}/bot/reset-token`;
    expect((await call(owner.token, 'POST', path, {})).status).toBe(403);
    expect((await call(member.token, 'POST', path, { password: PASSWORD })).status).toBe(404);
    const reset = await call(owner.token, 'POST', path, { password: PASSWORD });
    expect(reset.status).toBe(200);
    expect((await call(bot.auth, 'GET', '/users/@me')).status).toBe(401);
    expect((await call(`Bot ${reset.json.token}`, 'GET', '/users/@me')).status).toBe(200);
  });

  test('the owner edits the bot profile', async () => {
    const bot = await createBot(owner.token, 'Profile Bot');
    const path = `/oauth2/applications/${bot.id}/bot`;
    const edited = await call(owner.token, 'PATCH', path, { username: 'renamed_bot', bio: 'Beep', avatar: PNG_IMAGE });
    expect(edited.status).toBe(200);
    expect(edited.json).toMatchObject({ username: 'renamed_bot', bio: 'Beep' });
    expect((await app.request(`/media/avatars/${bot.userId}/${edited.json.avatar}.webp`)).status).toBe(200);
    expect((await call(member.token, 'PATCH', path, { username: 'stolen' })).status).toBe(404);
  });

  test('adding a bot follows the rights of the person who adds it', async () => {
    const bot = await createBot(owner.token, 'Invite Bot');
    const wanted = PermissionBits.SEND_MESSAGES | PermissionBits.KICK_MEMBERS;
    expect((await invite(stranger.token, bot.id, guild.id)).status).toBe(404);
    expect((await invite(member.token, bot.id, guild.id)).status).toBe(403);

    // Managing the community is enough to add a bot, but not to hand out more than one has.
    const role = (await call(owner.token, 'POST', `/guilds/${guild.id}/roles`, { name: 'manager', permissions: PermissionBits.MANAGE_GUILD.toString() })).json;
    await call(owner.token, 'PUT', `/guilds/${guild.id}/members/${member.user_id}/roles/${role.id}`);
    expect((await invite(member.token, bot.id, guild.id, wanted)).status).toBe(403);
    expect((await call(member.token, 'GET', `/guilds/${guild.id}/members/${bot.userId}`)).status).toBe(404);
    expect((await invite(member.token, bot.id, guild.id, PermissionBits.SEND_MESSAGES)).status).toBe(200);
    expect((await invite(owner.token, bot.id, guild.id, wanted)).status).toBe(400);

    const joined = (await call(owner.token, 'GET', `/guilds/${guild.id}/members/${bot.userId}`)).json;
    expect(joined.user.bot).toBe(true);
    const roles = (await call(owner.token, 'GET', `/guilds/${guild.id}/roles`)).json as any[];
    const botRole = roles.find((r) => r.id === joined.roles[0]);
    expect(botRole).toMatchObject({ name: 'Invite Bot', permissions: PermissionBits.SEND_MESSAGES.toString() });
    expect(botRole.position).toBeLessThanOrEqual(roles.find((r) => r.id === role.id).position);

    // Adding it again after a kick replaces the old role instead of piling up copies.
    expect((await call(owner.token, 'DELETE', `/guilds/${guild.id}/members/${bot.userId}`)).status).toBe(204);
    expect((await invite(owner.token, bot.id, guild.id, wanted)).status).toBe(200);
    const after = (await call(owner.token, 'GET', `/guilds/${guild.id}/roles`)).json as any[];
    expect(after.filter((r) => r.name === 'Invite Bot')).toHaveLength(1);
    expect(after.find((r) => r.name === 'Invite Bot').permissions).toBe(wanted.toString());
  });

  test('a private bot can only be added by its owner', async () => {
    const bot = await createBot(owner.token, 'Private Bot', { bot_public: false });
    const other = await createGuild(stranger.token, 'Elsewhere');
    expect((await invite(stranger.token, bot.id, other.id)).status).toBe(403);
    expect((await invite(owner.token, bot.id, guild.id)).status).toBe(200);
  });

  test('bots use communities but not personal features', async () => {
    const bot = await createBot(owner.token, 'Scope Bot');
    await invite(owner.token, bot.id, guild.id, PermissionBits.SEND_MESSAGES);
    const sent = await call(bot.auth, 'POST', `/channels/${channel}/messages`, { content: 'hello from a bot' });
    expect(sent.status).toBe(200);
    expect(sent.json.author).toMatchObject({ id: bot.userId, bot: true });

    for (const [method, path] of [
      ['GET', '/users/@me/relationships'],
      ['POST', '/guilds'],
      ['PATCH', '/users/@me'],
      ['GET', '/oauth2/applications'],
      ['POST', '/oauth2/authorize/consent'],
      ['DELETE', `/guilds/${guild.id}`],
    ] as const) {
      expect([path, (await call(bot.auth, method, path, method === 'GET' ? undefined : {})).status]).toEqual([path, 403]);
    }
    expect((await app.request('/admin/api/users', { headers: { Authorization: bot.auth } })).status).toBe(403);
    expect((await call(member.token, 'PUT', `/users/@me/relationships/${bot.userId}`, {})).status).toBe(400);
    expect((await call(member.token, 'PUT', `/users/@me/relationships/${bot.userId}`, { type: 2 })).status).toBe(200);
  });

  test('the allowlist ignores mount prefixes and trailing slashes', () => {
    expect(isBotRequestAllowed('GET', '/v1/v1/users/@me')).toBe(true);
    expect(isBotRequestAllowed('POST', '/channels/1/messages/')).toBe(true);
    expect(isBotRequestAllowed('DELETE', '/v1/guilds/1/')).toBe(false);
    expect(isBotRequestAllowed('POST', '/v1/channels/1/call/ring')).toBe(false);
    expect(isBotRequestAllowed('GET', '/v1/users/@me/sessions')).toBe(false);
  });

  test('bots write only to people they share a community with, never to groups', async () => {
    const bot = await createBot(owner.token, 'Direct Bot');
    await invite(owner.token, bot.id, guild.id);
    const dm = await call(bot.auth, 'POST', '/users/@me/channels', { recipient_id: owner.user_id });
    expect(dm.status).toBe(200);
    expect((await call(bot.auth, 'POST', `/channels/${dm.json.id}/messages`, { content: 'psst' })).status).toBe(200);
    expect((await call(bot.auth, 'POST', '/users/@me/channels', { recipient_id: stranger.user_id })).status).toBe(403);
    expect((await call(owner.token, 'POST', '/users/@me/channels', { recipients: [member.user_id, bot.userId] })).status).toBe(400);
    expect((await call(bot.auth, 'POST', '/users/@me/channels', { recipients: [member.user_id, owner.user_id] })).status).toBe(400);
  });

  test('the gateway announces communities one by one and delivers messages', async () => {
    const bot = await createBot(owner.token, 'Gateway Bot');
    await invite(owner.token, bot.id, guild.id);
    const client = await connect(bot.auth, { intents: 513, shard: [0, 1] });
    const ready = await client.dispatch('READY');
    expect(ready.user).toMatchObject({ id: bot.userId, bot: true });
    expect(ready.guilds).toEqual([{ id: guild.id, unavailable: true }]);
    expect((await client.dispatch('GUILD_CREATE')).id).toBe(guild.id);

    await call(owner.token, 'POST', `/channels/${channel}/messages`, { content: 'ping' });
    expect((await client.dispatch('MESSAGE_CREATE')).content).toBe('ping');

    // A community the bot joins while connected arrives the same way.
    const second = await createGuild(owner.token, 'Second Home');
    await invite(owner.token, bot.id, second.id);
    expect((await client.dispatch('GUILD_CREATE', (d) => d.id === second.id)).id).toBe(second.id);

    const wrongShard = await connect(bot.auth, { shard: [1, 2] });
    expect(await wrongShard.closed()).toBe(4010);

    // A reset token ends the open connection at its next heartbeat.
    await call(owner.token, 'POST', `/oauth2/applications/${bot.id}/bot/reset-token`, { password: PASSWORD });
    client.send(GatewayOpcodes.HEARTBEAT, null);
    expect(await client.closed()).toBe(4004);
  });

  test('deleting the application removes the bot but keeps its messages', async () => {
    const bot = await createBot(owner.token, 'Short Lived');
    await invite(owner.token, bot.id, guild.id, PermissionBits.SEND_MESSAGES);
    const message = (await call(bot.auth, 'POST', `/channels/${channel}/messages`, { content: 'remember me' })).json;
    const client = await connect(bot.auth);
    await client.dispatch('READY');

    expect((await call(owner.token, 'DELETE', `/oauth2/applications/${bot.id}`, { password: PASSWORD })).status).toBe(204);
    expect(await client.closed()).toBe(4004);
    expect((await call(bot.auth, 'GET', '/users/@me')).status).toBe(401);
    expect((await call(owner.token, 'GET', `/guilds/${guild.id}/members/${bot.userId}`)).status).toBe(404);
    const roles = (await call(owner.token, 'GET', `/guilds/${guild.id}/roles`)).json as any[];
    expect(roles.some((r) => r.name === 'Short Lived')).toBe(false);
    expect((await call(owner.token, 'GET', `/channels/${channel}/messages/${message.id}`)).json.content).toBe('remember me');
  });

  test('a disabled owner takes the bot offline', async () => {
    const temporary = await register('tempowner');
    const bot = await createBot(temporary.token, 'Orphan Bot');
    expect((await call(bot.auth, 'GET', '/users/@me')).status).toBe(200);
    db.sqlite.query('UPDATE users SET disabled = 1 WHERE id = ?').run(temporary.user_id);
    expect((await call(bot.auth, 'GET', '/users/@me')).status).toBe(401);
  });
});
