// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  APIErrorCodes,
  ChannelOverwriteTypes,
  ChannelTypes,
  PermissionBits,
  THREAD_AWARE_ALL_PERMISSIONS,
  THREAD_CHANNEL_TYPES,
  ThreadPermissionFlags,
} from '../core/Constants';
import {
  BadRequestError,
  ForbiddenError,
  MissingAccessError,
  MissingPermissionsError,
  NotFoundError,
} from '../core/Errors';
import type { AppDatabase } from '../db/Database';

export interface OverwriteRecord {
  target_id: string;
  type: number;
  allow: string;
  deny: string;
}

export type ThreadDenial =
  | typeof APIErrorCodes.MISSING_ACCESS
  | typeof APIErrorCodes.MISSING_PERMISSIONS
  | typeof APIErrorCodes.COMMUNICATION_DISABLED
  | typeof APIErrorCodes.THREAD_ARCHIVED
  | typeof APIErrorCodes.THREAD_LOCKED
  | typeof APIErrorCodes.UNKNOWN_THREAD_MEMBER;

export interface ThreadActor {
  permissions: bigint;
  isOwner: boolean;
  timedOut: boolean;
}

export interface ThreadFacts {
  type: number;
  archived: boolean;
  locked: boolean;
  invitable: boolean;
}

export interface ThreadActorContext extends ThreadActor {
  thread: ThreadFacts;
  isThreadOwner: boolean;
  isMember: boolean;
}

export interface ThreadPatch {
  name?: unknown;
  archived?: boolean;
  auto_archive_duration?: unknown;
  locked?: boolean;
  invitable?: unknown;
  rate_limit_per_user?: unknown;
  flags?: number;
  applied_tags?: unknown;
}

export type ThreadCreateKind = 'from_message' | 'public' | 'private' | 'forum_post';

/** Parses a decimal permission string, number, or bigint into a non-negative bitmask. */
export function parsePermissionBits(value: string | number | bigint | null | undefined): bigint {
  if (value == null) return 0n;
  if (typeof value === 'bigint') {
    return value >= 0n ? value & THREAD_AWARE_ALL_PERMISSIONS : 0n;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return 0n;
    return BigInt(value) & THREAD_AWARE_ALL_PERMISSIONS;
  }
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    return 0n;
  }
  return BigInt(value) & THREAD_AWARE_ALL_PERMISSIONS;
}

/** Returns true when every bit in `bit` is set on `perms`. */
export function hasPermission(perms: bigint, bit: bigint): boolean {
  return (perms & bit) === bit;
}

/** Grants implicit thread permissions when `ADMINISTRATOR` is present. */
export function withImplicitThreadBits(perms: bigint): bigint {
  return hasPermission(perms, PermissionBits.ADMINISTRATOR) ? perms | THREAD_AWARE_ALL_PERMISSIONS : perms;
}

/** Returns true when the actor may moderate threads in the parent channel. */
export function isThreadModerator(
  perms: bigint,
  actor: { isOwner: boolean; timedOut: boolean },
): boolean {
  if (actor.isOwner || hasPermission(perms, PermissionBits.ADMINISTRATOR)) return true;
  return !actor.timedOut && hasPermission(perms, ThreadPermissionFlags.MANAGE_THREADS);
}

function isCommunicationBlocked(actor: ThreadActor): boolean {
  return actor.timedOut && !actor.isOwner && !hasPermission(actor.permissions, PermissionBits.ADMINISTRATOR);
}

function isModerator(actor: ThreadActor): boolean {
  return isThreadModerator(withImplicitThreadBits(actor.permissions), actor);
}

/** Translates parent channel permissions into effective thread permissions. */
export function threadViewPermissions(parentPerms: bigint): bigint {
  const perms = withImplicitThreadBits(parentPerms);
  const withoutSend = perms & ~PermissionBits.SEND_MESSAGES;
  return hasPermission(perms, ThreadPermissionFlags.SEND_MESSAGES_IN_THREADS)
    ? withoutSend | PermissionBits.SEND_MESSAGES
    : withoutSend;
}

/** Checks whether the actor can view a thread channel. */
export function canViewThread(ctx: ThreadActorContext): ThreadDenial | null {
  const perms = withImplicitThreadBits(ctx.permissions);
  if (!ctx.isOwner && !hasPermission(perms, PermissionBits.VIEW_CHANNEL)) {
    return APIErrorCodes.MISSING_ACCESS;
  }
  if (ctx.thread.type === ChannelTypes.PRIVATE_THREAD && !ctx.isMember && !isModerator(ctx)) {
    return APIErrorCodes.MISSING_ACCESS;
  }
  return null;
}

/** Checks whether the actor can unarchive an archived thread. */
export function canUnarchive(ctx: ThreadActorContext): ThreadDenial | null {
  if (isCommunicationBlocked(ctx)) return APIErrorCodes.COMMUNICATION_DISABLED;
  if (isModerator(ctx)) return null;
  if (ctx.thread.locked) return APIErrorCodes.THREAD_LOCKED;
  return ctx.isMember || ctx.isThreadOwner ? null : APIErrorCodes.MISSING_PERMISSIONS;
}

/** Checks whether the actor can apply a PATCH payload to a thread. */
export function threadPatchRequirement(
  patch: ThreadPatch,
  currentFlags: number,
  ctx: ThreadActorContext,
): ThreadDenial | null {
  if (isCommunicationBlocked(ctx)) return APIErrorCodes.COMMUNICATION_DISABLED;
  const moderator = isModerator(ctx);
  const ownerOrModerator = moderator || ctx.isThreadOwner;

  if (patch.archived === false && ctx.thread.archived) {
    const unarchive = canUnarchive(ctx);
    if (unarchive !== null) return unarchive;
  }

  const staysArchived = ctx.thread.archived && patch.archived !== false;
  const changesFlags = patch.flags !== undefined && patch.flags !== currentFlags;
  const touchesOtherFields =
    patch.name !== undefined ||
    patch.auto_archive_duration !== undefined ||
    patch.locked !== undefined ||
    patch.invitable !== undefined ||
    patch.rate_limit_per_user !== undefined ||
    changesFlags ||
    patch.applied_tags !== undefined;

  if (staysArchived && touchesOtherFields) return APIErrorCodes.THREAD_ARCHIVED;

  const changesLock = patch.locked !== undefined && patch.locked !== ctx.thread.locked;
  const ownerLocksThread = Boolean(patch.locked) && ctx.isThreadOwner;
  if (changesLock && !moderator && !ownerLocksThread) {
    return APIErrorCodes.MISSING_PERMISSIONS;
  }

  if (ctx.thread.locked && !moderator) return APIErrorCodes.THREAD_LOCKED;

  const requiresOwnership =
    patch.name !== undefined ||
    patch.auto_archive_duration !== undefined ||
    (patch.archived === true && !ctx.thread.archived) ||
    patch.invitable !== undefined ||
    patch.applied_tags !== undefined;
  if (requiresOwnership && !ownerOrModerator) {
    return APIErrorCodes.MISSING_PERMISSIONS;
  }

  if ((patch.rate_limit_per_user !== undefined || changesFlags) && !moderator) {
    return APIErrorCodes.MISSING_PERMISSIONS;
  }

  return null;
}

/** Checks whether the actor can join a thread. */
export function canJoinThread(ctx: ThreadActorContext): ThreadDenial | null {
  const view = canViewThread(ctx);
  if (view !== null) return view;
  if (ctx.thread.archived) return APIErrorCodes.THREAD_ARCHIVED;
  if (ctx.thread.locked && !isModerator(ctx)) return APIErrorCodes.THREAD_LOCKED;
  return null;
}

/** Checks whether the actor can add another user to a thread. */
export function canAddThreadMember(
  ctx: ThreadActorContext,
  target: { canViewParent: boolean; isModerator: boolean },
): ThreadDenial | null {
  const view = canViewThread(ctx);
  if (view !== null) return view;
  if (isCommunicationBlocked(ctx)) return APIErrorCodes.COMMUNICATION_DISABLED;
  if (ctx.thread.archived) return APIErrorCodes.THREAD_ARCHIVED;
  const moderator = isModerator(ctx);
  if (ctx.thread.locked && !moderator) return APIErrorCodes.THREAD_LOCKED;
  if (!hasPermission(threadViewPermissions(ctx.permissions), PermissionBits.SEND_MESSAGES)) {
    return APIErrorCodes.MISSING_PERMISSIONS;
  }
  if (ctx.thread.type === ChannelTypes.PRIVATE_THREAD && !ctx.thread.invitable && !moderator && !target.isModerator) {
    return APIErrorCodes.MISSING_PERMISSIONS;
  }
  if (!target.canViewParent) return APIErrorCodes.MISSING_ACCESS;
  return null;
}

/** Checks whether the actor can remove another member from a thread. */
export function canRemoveThreadMember(ctx: ThreadActorContext): ThreadDenial | null {
  const view = canViewThread(ctx);
  if (view !== null) return view;
  if (isCommunicationBlocked(ctx)) return APIErrorCodes.COMMUNICATION_DISABLED;
  if (ctx.thread.archived) return APIErrorCodes.THREAD_ARCHIVED;
  if (isModerator(ctx)) return null;
  if (ctx.thread.type === ChannelTypes.PRIVATE_THREAD && ctx.isThreadOwner) return null;
  return APIErrorCodes.MISSING_PERMISSIONS;
}

/** Checks whether the actor can leave a thread. */
export function canLeaveThread(ctx: ThreadActorContext): ThreadDenial | null {
  if (!ctx.isMember) return APIErrorCodes.UNKNOWN_THREAD_MEMBER;
  if (ctx.thread.archived) return APIErrorCodes.THREAD_ARCHIVED;
  return null;
}

/** Checks whether the actor can delete a thread. */
export function canDeleteThread(ctx: ThreadActor): ThreadDenial | null {
  if (isCommunicationBlocked(ctx)) return APIErrorCodes.COMMUNICATION_DISABLED;
  return isModerator(ctx) ? null : APIErrorCodes.MISSING_PERMISSIONS;
}

/** Checks whether the actor can create a thread of the given kind inside a parent channel. */
export function canCreateThread(actor: ThreadActor, kind: ThreadCreateKind): ThreadDenial | null {
  const perms = withImplicitThreadBits(actor.permissions);
  if (actor.isOwner) return null;
  if (!hasPermission(perms, PermissionBits.VIEW_CHANNEL)) return APIErrorCodes.MISSING_ACCESS;
  if (isCommunicationBlocked(actor)) return APIErrorCodes.COMMUNICATION_DISABLED;
  switch (kind) {
    case 'forum_post':
      return hasPermission(perms, PermissionBits.SEND_MESSAGES) ? null : APIErrorCodes.MISSING_PERMISSIONS;
    case 'from_message':
      return hasPermission(perms, ThreadPermissionFlags.CREATE_PUBLIC_THREADS) &&
        hasPermission(perms, PermissionBits.READ_MESSAGE_HISTORY)
        ? null
        : APIErrorCodes.MISSING_PERMISSIONS;
    case 'public':
      return hasPermission(perms, ThreadPermissionFlags.CREATE_PUBLIC_THREADS)
        ? null
        : APIErrorCodes.MISSING_PERMISSIONS;
    case 'private':
      return hasPermission(perms, ThreadPermissionFlags.CREATE_PRIVATE_THREADS)
        ? null
        : APIErrorCodes.MISSING_PERMISSIONS;
  }
}

/** Checks whether the actor can list archived threads on a channel. */
export function canListArchivedThreads(
  actor: ThreadActor,
  options: { privateThreads: boolean },
): ThreadDenial | null {
  const perms = withImplicitThreadBits(actor.permissions);
  if (!actor.isOwner && !hasPermission(perms, PermissionBits.READ_MESSAGE_HISTORY)) {
    return APIErrorCodes.MISSING_PERMISSIONS;
  }
  if (options.privateThreads && !isModerator(actor)) {
    return APIErrorCodes.MISSING_PERMISSIONS;
  }
  return null;
}

/** Throws the appropriate HTTP ApiError for a non-null thread denial code. */
export function assertThreadAllowed(denial: ThreadDenial | null): void {
  if (denial === null) return;
  switch (denial) {
    case APIErrorCodes.MISSING_ACCESS:
      throw new MissingAccessError();
    case APIErrorCodes.MISSING_PERMISSIONS:
      throw new MissingPermissionsError();
    case APIErrorCodes.COMMUNICATION_DISABLED:
      throw new ForbiddenError({
        code: APIErrorCodes.COMMUNICATION_DISABLED,
        message: 'You are timed out in this guild',
      });
    case APIErrorCodes.THREAD_ARCHIVED:
      throw new BadRequestError({
        code: APIErrorCodes.THREAD_ARCHIVED,
        message: 'Thread is archived',
      });
    case APIErrorCodes.THREAD_LOCKED:
      throw new BadRequestError({
        code: APIErrorCodes.THREAD_LOCKED,
        message: 'Thread is locked',
      });
    case APIErrorCodes.UNKNOWN_THREAD_MEMBER:
      throw new NotFoundError({
        code: APIErrorCodes.UNKNOWN_THREAD_MEMBER,
        message: 'Unknown thread member',
      });
  }
}

/** Returns true if the member currently has an active communication timeout in the guild. */
export function isMemberTimedOut(db: AppDatabase, guildId: string, userId: string): boolean {
  const row = db.sqlite
    .query('SELECT communication_disabled_until FROM guild_members WHERE guild_id = ? AND user_id = ?')
    .get(guildId, userId) as { communication_disabled_until: string | null } | null;
  if (!row || !row.communication_disabled_until) return false;
  const until = Date.parse(row.communication_disabled_until);
  return !Number.isNaN(until) && until > Date.now();
}

/** Loads the set of role IDs assigned to a guild member, always including `@everyone` (`guildId`). */
export function getMemberRoleIds(db: AppDatabase, guildId: string, userId: string): Set<string> {
  const rows = db.sqlite
    .query('SELECT role_id FROM member_roles WHERE guild_id = ? AND user_id = ?')
    .all(guildId, userId) as Array<{ role_id: string }>;
  const roleIds = new Set<string>([guildId]);
  for (const row of rows) {
    roleIds.add(row.role_id);
  }
  return roleIds;
}

/** Computes a user's guild-level base permissions across `@everyone` and assigned roles. */
function highestRolePosition(db: AppDatabase, guildId: string, userId: string): number {
  const row = db.sqlite
    .query(
      `SELECT MAX(r.position) AS max_pos
       FROM member_roles mr
       JOIN roles r ON r.id = mr.role_id AND r.guild_id = mr.guild_id
       WHERE mr.guild_id = ? AND mr.user_id = ?`,
    )
    .get(guildId, userId) as { max_pos: number | null } | null;
  return row?.max_pos ?? 0;
}

/** Whether `actorId` ranks above another member: nobody outranks the owner, equal top roles do not count. */
export function outranksMember(db: AppDatabase, guildId: string, actorId: string, targetUserId: string): boolean {
  const guild = db.sqlite.query('SELECT owner_id FROM guilds WHERE id = ?').get(guildId) as {
    owner_id: string;
  } | null;
  if (!guild || guild.owner_id === targetUserId) return false;
  if (guild.owner_id === actorId) return true;
  return highestRolePosition(db, guildId, actorId) > highestRolePosition(db, guildId, targetUserId);
}

export function computeBasePermissions(db: AppDatabase, guildId: string, userId: string): bigint {
  const guild = db.sqlite.query('SELECT owner_id FROM guilds WHERE id = ?').get(guildId) as {
    owner_id: string;
  } | null;
  if (!guild) return 0n;
  if (guild.owner_id === userId) {
    return THREAD_AWARE_ALL_PERMISSIONS;
  }

  const member = db.sqlite
    .query('SELECT 1 FROM guild_members WHERE guild_id = ? AND user_id = ?')
    .get(guildId, userId);
  if (!member) return 0n;

  const everyoneRole = db.sqlite
    .query('SELECT permissions FROM roles WHERE guild_id = ? AND id = ?')
    .get(guildId, guildId) as { permissions: string } | null;
  let permissions = parsePermissionBits(everyoneRole?.permissions);

  const memberRoleRows = db.sqlite
    .query(
      `SELECT r.permissions
       FROM member_roles mr
       JOIN roles r ON r.id = mr.role_id AND r.guild_id = mr.guild_id
       WHERE mr.guild_id = ? AND mr.user_id = ?`,
    )
    .all(guildId, userId) as Array<{ permissions: string }>;

  for (const row of memberRoleRows) {
    permissions |= parsePermissionBits(row.permissions);
  }

  if (hasPermission(permissions, PermissionBits.ADMINISTRATOR)) {
    return THREAD_AWARE_ALL_PERMISSIONS;
  }
  return permissions;
}

/** Applies channel overwrites in Fluxer/Discord precedence order: @everyone, combined roles, then member. */
export function applyPermissionOverwrites(
  basePermissions: bigint,
  overwrites: ReadonlyArray<OverwriteRecord>,
  guildId: string,
  userId: string,
  roleIds: ReadonlySet<string>,
): bigint {
  if (hasPermission(basePermissions, PermissionBits.ADMINISTRATOR)) {
    return THREAD_AWARE_ALL_PERMISSIONS;
  }

  let permissions = basePermissions;

  // 1. @everyone overwrite
  for (const overwrite of overwrites) {
    if (overwrite.type === ChannelOverwriteTypes.ROLE && overwrite.target_id === guildId) {
      permissions &= ~parsePermissionBits(overwrite.deny);
      permissions |= parsePermissionBits(overwrite.allow);
    }
  }

  // 2. Role overwrites (combined: allow on any role beats deny on another)
  let roleAllow = 0n;
  let roleDeny = 0n;
  for (const overwrite of overwrites) {
    if (
      overwrite.type === ChannelOverwriteTypes.ROLE &&
      overwrite.target_id !== guildId &&
      roleIds.has(overwrite.target_id)
    ) {
      roleAllow |= parsePermissionBits(overwrite.allow);
      roleDeny |= parsePermissionBits(overwrite.deny);
    }
  }
  permissions &= ~roleDeny;
  permissions |= roleAllow;

  // 3. Member overwrite
  for (const overwrite of overwrites) {
    if (overwrite.type === ChannelOverwriteTypes.MEMBER && overwrite.target_id === userId) {
      permissions &= ~parsePermissionBits(overwrite.deny);
      permissions |= parsePermissionBits(overwrite.allow);
    }
  }

  return permissions;
}

/** Computes effective permissions for `userId` in `channelId` within `guildId`. */
export function computeChannelPermissions(
  db: AppDatabase,
  guildId: string,
  channelId: string,
  userId: string,
): bigint {
  const guild = db.sqlite.query('SELECT owner_id FROM guilds WHERE id = ?').get(guildId) as {
    owner_id: string;
  } | null;
  if (!guild) return 0n;

  const channel = db.sqlite
    .query('SELECT id, type, guild_id, parent_id FROM channels WHERE id = ?')
    .get(channelId) as {
    id: string;
    type: number;
    guild_id: string | null;
    parent_id: string | null;
  } | null;

  if (!channel || channel.guild_id !== guildId) {
    return 0n;
  }

  const base = computeBasePermissions(db, guildId, userId);
  if (base === 0n) return 0n;
  if (guild.owner_id === userId || hasPermission(base, PermissionBits.ADMINISTRATOR)) {
    return THREAD_AWARE_ALL_PERMISSIONS;
  }

  if (THREAD_CHANNEL_TYPES.has(channel.type)) {
    const parentPerms = channel.parent_id
      ? computeChannelPermissions(db, guildId, channel.parent_id, userId)
      : base;
    let threadPerms = threadViewPermissions(parentPerms);
    if (channel.type === ChannelTypes.PRIVATE_THREAD) {
      const isMember = Boolean(
        db.sqlite
          .query('SELECT 1 FROM thread_members WHERE thread_id = ? AND user_id = ?')
          .get(channel.id, userId),
      );
      const moderator = isThreadModerator(parentPerms, {
        isOwner: false,
        timedOut: isMemberTimedOut(db, guildId, userId),
      });
      if (!isMember && !moderator) {
        threadPerms &= ~(PermissionBits.VIEW_CHANNEL | PermissionBits.SEND_MESSAGES);
      }
    }
    return threadPerms;
  }

  const overwrites = db.sqlite
    .query('SELECT target_id, type, allow, deny FROM channel_overwrites WHERE channel_id = ?')
    .all(channelId) as OverwriteRecord[];
  const roleIds = getMemberRoleIds(db, guildId, userId);

  return applyPermissionOverwrites(base, overwrites, guildId, userId, roleIds);
}

/** Asserts that `userId` holds `permission` in `guildId` (or `channelId` if provided), throwing 403 on denial. */
export function assertPermission(
  db: AppDatabase,
  guildId: string,
  channelId: string | null,
  userId: string,
  permission: bigint,
): bigint {
  const perms = channelId
    ? computeChannelPermissions(db, guildId, channelId, userId)
    : computeBasePermissions(db, guildId, userId);

  if (channelId !== null && !hasPermission(perms, PermissionBits.VIEW_CHANNEL)) {
    throw new MissingAccessError();
  }

  if (!hasPermission(perms, permission)) {
    throw new MissingPermissionsError();
  }

  return perms;
}
