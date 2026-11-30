// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import {
  ChannelOverwriteTypes,
  ChannelTypes,
  DEFAULT_PERMISSIONS,
  DEFAULT_THREAD_PERMISSIONS,
  PermissionBits,
  THREAD_AWARE_ALL_PERMISSIONS,
} from '../../src/core/Constants';
import { MissingAccessError, MissingPermissionsError } from '../../src/core/Errors';
import { openDatabase, type AppDatabase } from '../../src/db/Database';
import {
  assertPermission,
  canAddThreadMember,
  canCreateThread,
  canRemoveThreadMember,
  computeBasePermissions,
  computeChannelPermissions,
  isThreadModerator,
  threadPatchRequirement,
} from '../../src/permissions/Permissions';
import { APIErrorCodes } from '../../src/core/Constants';

const dbs: AppDatabase[] = [];

function createTestDb(): AppDatabase {
  const db = openDatabase(':memory:');
  dbs.push(db);
  return db;
}

afterEach(() => {
  while (dbs.length > 0) {
    dbs.pop()!.close();
  }
});

function seedGuildFixture(db: AppDatabase) {
  const ownerId = '100000000000000001';
  const memberId = '100000000000000002';
  const adminId = '100000000000000003';
  const outsiderId = '100000000000000004';
  const guildId = '200000000000000001';
  const categoryId = '300000000000000001';
  const textChannelId = '300000000000000002';
  const publicThreadId = '300000000000000003';
  const privateThreadId = '300000000000000004';
  const modRoleId = '400000000000000001';
  const adminRoleId = '400000000000000002';
  const denyRoleId = '400000000000000003';
  const allowRoleId = '400000000000000004';

  db.writeTransaction(() => {
    const insertUser = db.sqlite.query(
      'INSERT INTO users (id, username, discriminator) VALUES (?, ?, ?)',
    );
    insertUser.run(ownerId, 'owner', '0001');
    insertUser.run(memberId, 'member', '0002');
    insertUser.run(adminId, 'admin', '0003');
    insertUser.run(outsiderId, 'outsider', '0004');

    db.sqlite.query('INSERT INTO guilds (id, name, owner_id) VALUES (?, ?, ?)').run(guildId, 'Test Guild', ownerId);

    const insertRole = db.sqlite.query(
      'INSERT INTO roles (id, guild_id, name, permissions, position) VALUES (?, ?, ?, ?, ?)',
    );
    insertRole.run(guildId, guildId, '@everyone', (DEFAULT_PERMISSIONS | DEFAULT_THREAD_PERMISSIONS).toString(), 0);
    insertRole.run(modRoleId, guildId, 'ThreadMod', PermissionBits.MANAGE_THREADS.toString(), 1);
    insertRole.run(adminRoleId, guildId, 'Admin', PermissionBits.ADMINISTRATOR.toString(), 2);
    insertRole.run(denyRoleId, guildId, 'Muted', '0', 1);
    insertRole.run(allowRoleId, guildId, 'Speaker', '0', 1);

    const insertMember = db.sqlite.query('INSERT INTO guild_members (guild_id, user_id) VALUES (?, ?)');
    insertMember.run(guildId, ownerId);
    insertMember.run(guildId, memberId);
    insertMember.run(guildId, adminId);

    db.sqlite.query('INSERT INTO member_roles (guild_id, user_id, role_id) VALUES (?, ?, ?)').run(guildId, adminId, adminRoleId);

    const insertChannel = db.sqlite.query(
      'INSERT INTO channels (id, type, guild_id, parent_id, owner_id, name, thread_metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    insertChannel.run(categoryId, ChannelTypes.GUILD_CATEGORY, guildId, null, null, 'General Category', null);
    insertChannel.run(textChannelId, ChannelTypes.GUILD_TEXT, guildId, categoryId, null, 'general', null);
    insertChannel.run(
      publicThreadId,
      ChannelTypes.PUBLIC_THREAD,
      guildId,
      textChannelId,
      ownerId,
      'public-thread',
      JSON.stringify({ archived: false, auto_archive_duration: 4320, locked: false }),
    );
    insertChannel.run(
      privateThreadId,
      ChannelTypes.PRIVATE_THREAD,
      guildId,
      textChannelId,
      ownerId,
      'private-thread',
      JSON.stringify({ archived: false, auto_archive_duration: 4320, locked: false, invitable: true }),
    );
  });

  return {
    ownerId,
    memberId,
    adminId,
    outsiderId,
    guildId,
    categoryId,
    textChannelId,
    publicThreadId,
    privateThreadId,
    modRoleId,
    adminRoleId,
    denyRoleId,
    allowRoleId,
  };
}

describe('Permissions Engine', () => {
  test('computes base permissions for owner, members, roles, administrator, and non-members', () => {
    const db = createTestDb();
    const f = seedGuildFixture(db);

    expect(computeBasePermissions(db, f.guildId, f.outsiderId)).toBe(0n);
    expect(computeBasePermissions(db, f.guildId, f.ownerId)).toBe(THREAD_AWARE_ALL_PERMISSIONS);
    expect(computeBasePermissions(db, f.guildId, f.adminId)).toBe(THREAD_AWARE_ALL_PERMISSIONS);

    const memberBase = computeBasePermissions(db, f.guildId, f.memberId);
    expect((memberBase & PermissionBits.VIEW_CHANNEL) === PermissionBits.VIEW_CHANNEL).toBe(true);
    expect((memberBase & PermissionBits.SEND_MESSAGES) === PermissionBits.SEND_MESSAGES).toBe(true);
    expect((memberBase & PermissionBits.MANAGE_THREADS) === PermissionBits.MANAGE_THREADS).toBe(false);

    db.sqlite
      .query('INSERT INTO member_roles (guild_id, user_id, role_id) VALUES (?, ?, ?)')
      .run(f.guildId, f.memberId, f.modRoleId);
    const updatedBase = computeBasePermissions(db, f.guildId, f.memberId);
    expect((updatedBase & PermissionBits.MANAGE_THREADS) === PermissionBits.MANAGE_THREADS).toBe(true);
  });

  test('applies @everyone, role allow-beats-deny, and member overwrites on categories and channels', () => {
    const db = createTestDb();
    const f = seedGuildFixture(db);

    const upsertOverwrite = db.sqlite.query(
      'INSERT OR REPLACE INTO channel_overwrites (channel_id, target_id, type, allow, deny) VALUES (?, ?, ?, ?, ?)',
    );

    // Category overwrite denies VIEW_CHANNEL for @everyone, allows for allowRoleId
    upsertOverwrite.run(
      f.categoryId,
      f.guildId,
      ChannelOverwriteTypes.ROLE,
      '0',
      PermissionBits.VIEW_CHANNEL.toString(),
    );
    upsertOverwrite.run(
      f.categoryId,
      f.allowRoleId,
      ChannelOverwriteTypes.ROLE,
      PermissionBits.VIEW_CHANNEL.toString(),
      '0',
    );

    expect((computeChannelPermissions(db, f.guildId, f.categoryId, f.memberId) & PermissionBits.VIEW_CHANNEL) === 0n).toBe(true);

    // Assign both denyRoleId (denies SEND_MESSAGES) and allowRoleId (allows VIEW_CHANNEL & SEND_MESSAGES) on textChannel
    db.sqlite.query('INSERT INTO member_roles (guild_id, user_id, role_id) VALUES (?, ?, ?)').run(f.guildId, f.memberId, f.denyRoleId);
    db.sqlite.query('INSERT INTO member_roles (guild_id, user_id, role_id) VALUES (?, ?, ?)').run(f.guildId, f.memberId, f.allowRoleId);

    upsertOverwrite.run(
      f.textChannelId,
      f.guildId,
      ChannelOverwriteTypes.ROLE,
      '0',
      (PermissionBits.VIEW_CHANNEL | PermissionBits.SEND_MESSAGES).toString(),
    );
    upsertOverwrite.run(
      f.textChannelId,
      f.denyRoleId,
      ChannelOverwriteTypes.ROLE,
      '0',
      PermissionBits.SEND_MESSAGES.toString(),
    );
    upsertOverwrite.run(
      f.textChannelId,
      f.allowRoleId,
      ChannelOverwriteTypes.ROLE,
      (PermissionBits.VIEW_CHANNEL | PermissionBits.SEND_MESSAGES).toString(),
      '0',
    );

    // Role allow beats role deny in step 2
    let perms = computeChannelPermissions(db, f.guildId, f.textChannelId, f.memberId);
    expect((perms & PermissionBits.VIEW_CHANNEL) !== 0n).toBe(true);
    expect((perms & PermissionBits.SEND_MESSAGES) !== 0n).toBe(true);

    // Member overwrite in step 3 overrides role overwrites
    upsertOverwrite.run(
      f.textChannelId,
      f.memberId,
      ChannelOverwriteTypes.MEMBER,
      '0',
      PermissionBits.SEND_MESSAGES.toString(),
    );
    perms = computeChannelPermissions(db, f.guildId, f.textChannelId, f.memberId);
    expect((perms & PermissionBits.VIEW_CHANNEL) !== 0n).toBe(true);
    expect((perms & PermissionBits.SEND_MESSAGES) === 0n).toBe(true);

    // ADMINISTRATOR ignores all channel and category denies
    const adminPerms = computeChannelPermissions(db, f.guildId, f.textChannelId, f.adminId);
    expect(adminPerms).toBe(THREAD_AWARE_ALL_PERMISSIONS);
    expect((adminPerms & PermissionBits.SEND_MESSAGES) !== 0n).toBe(true);
  });

  test('thread permission inheritance maps SEND_MESSAGES_IN_THREADS and enforces MANAGE_THREADS / private threads', () => {
    const db = createTestDb();
    const f = seedGuildFixture(db);
    const upsertOverwrite = db.sqlite.query(
      'INSERT OR REPLACE INTO channel_overwrites (channel_id, target_id, type, allow, deny) VALUES (?, ?, ?, ?, ?)',
    );

    // Parent allows SEND_MESSAGES_IN_THREADS, denies SEND_MESSAGES -> member CAN send in public thread
    upsertOverwrite.run(
      f.textChannelId,
      f.guildId,
      ChannelOverwriteTypes.ROLE,
      PermissionBits.SEND_MESSAGES_IN_THREADS.toString(),
      PermissionBits.SEND_MESSAGES.toString(),
    );
    let threadPerms = computeChannelPermissions(db, f.guildId, f.publicThreadId, f.memberId);
    expect((threadPerms & PermissionBits.SEND_MESSAGES) !== 0n).toBe(true);

    // Parent allows SEND_MESSAGES, denies SEND_MESSAGES_IN_THREADS -> member CANNOT send in public thread
    upsertOverwrite.run(
      f.textChannelId,
      f.guildId,
      ChannelOverwriteTypes.ROLE,
      PermissionBits.SEND_MESSAGES.toString(),
      PermissionBits.SEND_MESSAGES_IN_THREADS.toString(),
    );
    threadPerms = computeChannelPermissions(db, f.guildId, f.publicThreadId, f.memberId);
    expect((threadPerms & PermissionBits.SEND_MESSAGES) === 0n).toBe(true);

    // Private thread: non-member without MANAGE_THREADS cannot view
    let privatePerms = computeChannelPermissions(db, f.guildId, f.privateThreadId, f.memberId);
    expect((privatePerms & PermissionBits.VIEW_CHANNEL) === 0n).toBe(true);
    expect(() =>
      assertPermission(db, f.guildId, f.privateThreadId, f.memberId, PermissionBits.VIEW_CHANNEL),
    ).toThrow(MissingAccessError);

    // Granting MANAGE_THREADS allows viewing private thread and acting as thread moderator
    db.sqlite
      .query('INSERT INTO member_roles (guild_id, user_id, role_id) VALUES (?, ?, ?)')
      .run(f.guildId, f.memberId, f.modRoleId);
    privatePerms = computeChannelPermissions(db, f.guildId, f.privateThreadId, f.memberId);
    expect((privatePerms & PermissionBits.VIEW_CHANNEL) !== 0n).toBe(true);
    expect(isThreadModerator(privatePerms, { isOwner: false, timedOut: false })).toBe(true);
    expect(canCreateThread({ permissions: privatePerms, isOwner: false, timedOut: false }, 'public')).toBeNull();
    expect(
      threadPatchRequirement(
        { locked: false, archived: false },
        0,
        {
          permissions: privatePerms,
          isOwner: false,
          timedOut: false,
          isThreadOwner: false,
          isMember: false,
          thread: { type: ChannelTypes.PRIVATE_THREAD, archived: true, locked: true, invitable: true },
        },
      ),
    ).toBeNull();
  });

  test('assertPermission throws MissingAccessError for VIEW_CHANNEL and MissingPermissionsError for other bits', () => {
    const db = createTestDb();
    const f = seedGuildFixture(db);

    expect(() =>
      assertPermission(db, f.guildId, f.textChannelId, f.outsiderId, PermissionBits.VIEW_CHANNEL),
    ).toThrow(MissingAccessError);

    expect(() =>
      assertPermission(db, f.guildId, f.textChannelId, f.memberId, PermissionBits.MANAGE_CHANNELS),
    ).toThrow(MissingPermissionsError);

    const perms = assertPermission(db, f.guildId, f.textChannelId, f.memberId, PermissionBits.SEND_MESSAGES);
    expect((perms & PermissionBits.SEND_MESSAGES) !== 0n).toBe(true);

    // Denying VIEW_CHANNEL on a channel blocks action bits (CREATE_INSTANT_INVITE, MANAGE_CHANNELS) with MissingAccessError
    db.sqlite
      .query(
        'INSERT OR REPLACE INTO channel_overwrites (channel_id, target_id, type, allow, deny) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        f.textChannelId,
        f.memberId,
        ChannelOverwriteTypes.MEMBER,
        (PermissionBits.CREATE_INSTANT_INVITE | PermissionBits.MANAGE_CHANNELS).toString(),
        PermissionBits.VIEW_CHANNEL.toString(),
      );
    expect(() =>
      assertPermission(db, f.guildId, f.textChannelId, f.memberId, PermissionBits.CREATE_INSTANT_INVITE),
    ).toThrow(MissingAccessError);
    expect(() =>
      assertPermission(db, f.guildId, f.textChannelId, f.memberId, PermissionBits.MANAGE_CHANNELS),
    ).toThrow(MissingAccessError);
  });

  test('threadPatchRequirement requires ownership/moderator for applied_tags and canAdd/RemoveThreadMember enforce view access', () => {
    const nonOwnerCtx = {
      permissions: PermissionBits.VIEW_CHANNEL | PermissionBits.SEND_MESSAGES | PermissionBits.SEND_MESSAGES_IN_THREADS,
      isOwner: false,
      timedOut: false,
      isThreadOwner: false,
      isMember: true,
      thread: { type: ChannelTypes.PUBLIC_THREAD, archived: false, locked: false, invitable: true },
    };
    expect(threadPatchRequirement({ applied_tags: ['123'] }, 0, nonOwnerCtx)).toBe(
      APIErrorCodes.MISSING_PERMISSIONS,
    );
    expect(
      threadPatchRequirement({ applied_tags: ['123'] }, 0, { ...nonOwnerCtx, isThreadOwner: true }),
    ).toBeNull();

    const privateNonMemberCtx = {
      permissions: PermissionBits.VIEW_CHANNEL | PermissionBits.SEND_MESSAGES | PermissionBits.SEND_MESSAGES_IN_THREADS,
      isOwner: false,
      timedOut: false,
      isThreadOwner: false,
      isMember: false,
      thread: { type: ChannelTypes.PRIVATE_THREAD, archived: false, locked: false, invitable: true },
    };
    expect(
      canAddThreadMember(privateNonMemberCtx, { canViewParent: true, isModerator: false }),
    ).toBe(APIErrorCodes.MISSING_ACCESS);
    expect(canRemoveThreadMember(privateNonMemberCtx)).toBe(APIErrorCodes.MISSING_ACCESS);
  });
});
