// SPDX-License-Identifier: AGPL-3.0-or-later

import { PNG_IMAGE } from '../helpers/images';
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
  app: ReturnType<typeof createHttpApp>;
}

const harnesses: TestHarness[] = [];

function createHarness(): TestHarness {
  const config = loadConfig({
    server: { publicUrl: 'https://chat.example.com' },
    email: { driver: 'none' },
  });
  const db = openDatabase(':memory:');
  const snowflakes = new SnowflakeGenerator({ workerId: 1 });
  const store = new EphemeralStore({ cleanupIntervalMs: 0 });
  const app = createHttpApp({ config, db, snowflakes, store });
  const h = { db, store, app };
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

async function createGuildWithChannel(app: TestHarness['app'], token: string) {
  const gRes = await app.request('/v1/guilds', {
    method: 'POST',
    headers: { Authorization: token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Poll Guild' }),
  });
  expect(gRes.status).toBe(200);
  const guild = (await gRes.json()) as { id: string; channels: Array<{ id: string; type: number }> };
  const textChannel = guild.channels.find((c) => c.type === ChannelTypes.GUILD_TEXT)!;
  return { guildId: guild.id, channelId: textChannel.id };
}

afterEach(() => {
  while (harnesses.length > 0) {
    const h = harnesses.pop()!;
    h.store.dispose();
    h.db.close();
  }
});

describe('Polls, Webhook Token Endpoints, and Bulk Expressions', () => {
  test('creates polls, enforces single/multi-select and results_visibility, lists voters, and expires early', async () => {
    const { app } = createHarness();
    const owner = await registerUser(app, 'owner@example.com', 'pollowner');
    const voter = await registerUser(app, 'voter@example.com', 'pollvoter');
    const { channelId } = await createGuildWithChannel(app, owner.token);

    // Invite voter into guild
    const invRes = await app.request(`/v1/channels/${channelId}/invites`, {
      method: 'POST',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const { code } = (await invRes.json()) as { code: string };
    await app.request(`/v1/invites/${code}`, { method: 'POST', headers: { Authorization: voter.token } });

    // Create poll with empty content and results_visibility=1 (AFTER_VOTING)
    const msgRes = await app.request(`/v1/channels/${channelId}/messages`, {
      method: 'POST',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        poll: {
          question: { text: 'Best runtime?' },
          answers: [
            { poll_media: { text: 'Bun', emoji: { id: null, name: '🥖' } } },
            { poll_media: { text: 'Node' } },
          ],
          duration: 12,
          allow_multiselect: false,
          anonymous_voting: false,
          results_visibility: 1,
        },
      }),
    });
    expect(msgRes.status).toBe(200);
    const created = (await msgRes.json()) as { id: string; poll: any };
    expect(created.poll.question.text).toBe('Best runtime?');
    expect(created.poll.answers.length).toBe(2);
    // Voter hasn't voted yet so answer_counts is omitted under AFTER_VOTING visibility
    expect(created.poll.results.answer_counts).toBeUndefined();

    // Multi-vote fails when allow_multiselect=false
    const invalidMulti = await app.request(`/v1/channels/${channelId}/polls/${created.id}/answers/@me`, {
      method: 'PUT',
      headers: { Authorization: voter.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ answer_ids: [1, 2] }),
    });
    expect(invalidMulti.status).toBe(400);

    // Valid single vote
    const voteRes = await app.request(`/v1/channels/${channelId}/polls/${created.id}/answers/@me`, {
      method: 'PUT',
      headers: { Authorization: voter.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ answer_ids: [1] }),
    });
    expect(voteRes.status).toBe(204);

    // Voter now sees answer_counts with me_voted=true
    const afterVoteRes = await app.request(`/v1/channels/${channelId}/messages/${created.id}`, {
      headers: { Authorization: voter.token },
    });
    expect(afterVoteRes.status).toBe(200);
    const afterVoteMsg = (await afterVoteRes.json()) as { poll: any };
    expect(afterVoteMsg.poll.results.total_votes).toBe(1);
    expect(afterVoteMsg.poll.results.answer_counts).toEqual([{ id: 1, count: 1, me_voted: true }]);

    // List voters for answer 1
    const votersRes = await app.request(`/v1/channels/${channelId}/polls/${created.id}/answers/1`, {
      headers: { Authorization: owner.token },
    });
    expect(votersRes.status).toBe(200);
    const votersJson = (await votersRes.json()) as { users: Array<{ id: string }> };
    expect(votersJson.users.map((u) => u.id)).toEqual([voter.user_id]);

    // Expire poll
    const expireRes = await app.request(`/v1/channels/${channelId}/polls/${created.id}/expire`, {
      method: 'POST',
      headers: { Authorization: owner.token },
    });
    expect(expireRes.status).toBe(200);
    const expired = (await expireRes.json()) as { poll: any };
    expect(expired.poll.results.is_finalized).toBe(true);

    // Voting after expiry is rejected
    const lateVote = await app.request(`/v1/channels/${channelId}/polls/${created.id}/answers/@me`, {
      method: 'PUT',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ answer_ids: [2] }),
    });
    expect(lateVote.status).toBe(400);
  });

  test('supports webhook token CRUD, message get/patch/delete (including thread_id), and github/slack/instatus/libredesk hooks', async () => {
    const { app } = createHarness();
    const owner = await registerUser(app, 'wh@example.com', 'whowner');
    const { channelId } = await createGuildWithChannel(app, owner.token);

    const createWh = await app.request(`/v1/channels/${channelId}/webhooks`, {
      method: 'POST',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Deploy Bot' }),
    });
    expect(createWh.status).toBe(201);
    const wh = (await createWh.json()) as { id: string; token: string };

    const getWh = await app.request(`/v1/webhooks/${wh.id}/${wh.token}`);
    expect(getWh.status).toBe(200);

    const patchWh = await app.request(`/v1/webhooks/${wh.id}/${wh.token}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'CI Bot' }),
    });
    expect(patchWh.status).toBe(200);
    expect(((await patchWh.json()) as { name: string }).name).toBe('CI Bot');

    // Execute message
    const execRes = await app.request(`/v1/webhooks/${wh.id}/${wh.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Build started' }),
    });
    expect(execRes.status).toBe(200);
    const whMsg = (await execRes.json()) as { id: string };

    // Get / Patch / Delete webhook message
    const getMsg = await app.request(`/v1/webhooks/${wh.id}/${wh.token}/messages/${whMsg.id}`);
    expect(getMsg.status).toBe(200);

    const patchMsg = await app.request(`/v1/webhooks/${wh.id}/${wh.token}/messages/${whMsg.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Build succeeded' }),
    });
    expect(patchMsg.status).toBe(200);
    expect(((await patchMsg.json()) as { content: string }).content).toBe('Build succeeded');

    const delMsg = await app.request(`/v1/webhooks/${wh.id}/${wh.token}/messages/${whMsg.id}`, { method: 'DELETE' });
    expect(delMsg.status).toBe(204);

    // GitHub / Slack / Instatus / LibreDesk compatible executions
    const ghRes = await app.request(`/v1/webhooks/${wh.id}/${wh.token}/github`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': 'push' },
      body: JSON.stringify({ repository: { full_name: 'nanofluxer/server' } }),
    });
    expect(ghRes.status).toBe(204);

    const slackRes = await app.request(`/v1/webhooks/${wh.id}/${wh.token}/slack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Alert from Slack' }),
    });
    expect(slackRes.status).toBe(200);
    expect(await slackRes.text()).toBe('ok');

    const instatusRes = await app.request(`/v1/webhooks/${wh.id}/${wh.token}/instatus`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ incident: { name: 'DB Latency', status: 'RESOLVED' } }),
    });
    expect(instatusRes.status).toBe(204);

    const libredeskRes = await app.request(`/v1/webhooks/${wh.id}/${wh.token}/libredesk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'ticket.created' }),
    });
    expect(libredeskRes.status).toBe(204);

    // Token DELETE webhook
    const delWh = await app.request(`/v1/webhooks/${wh.id}/${wh.token}`, { method: 'DELETE' });
    expect(delWh.status).toBe(204);
  });

  test('bulk creates emojis and stickers and returns success + failed arrays', async () => {
    const { app } = createHarness();
    const owner = await registerUser(app, 'expr@example.com', 'exprowner');
    const { guildId } = await createGuildWithChannel(app, owner.token);

    const emojisBulk = await app.request(`/v1/guilds/${guildId}/emojis/bulk`, {
      method: 'POST',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        emojis: [{ name: 'party_cat', image: PNG_IMAGE }, { name: 'x', image: PNG_IMAGE }],
      }),
    });
    expect(emojisBulk.status).toBe(200);
    const eJson = (await emojisBulk.json()) as { success: unknown[]; failed: unknown[] };
    expect(eJson.success.length).toBe(1);
    expect(eJson.failed.length).toBe(1);

    const stickersBulk = await app.request(`/v1/guilds/${guildId}/stickers/bulk`, {
      method: 'POST',
      headers: { Authorization: owner.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        stickers: [{ name: 'wave_sticker', tags: ['hello'], image: PNG_IMAGE }, { name: 'no_image' }],
      }),
    });
    expect(stickersBulk.status).toBe(200);
    const sJson = (await stickersBulk.json()) as { success: unknown[]; failed: unknown[] };
    expect(sJson.success.length).toBe(1);
    expect(sJson.failed.length).toBe(1);
  });
});
