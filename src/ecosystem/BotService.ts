// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomBytes, randomInt } from 'node:crypto';
import { type AuthService, sanitizeUsernameSeed, sha256Hex } from '../auth/AuthService';
import { APIErrorCodes, AuditLogActionType, PermissionBits } from '../core/Constants';
import { BadRequestError, ForbiddenError, NotFoundError, ValidationError } from '../core/Errors';
import type { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import type { GuildService } from '../guild/GuildService';
import type { AssetService } from '../media/AssetService';
import type { AuditLogService } from '../moderation/AuditLogService';
import { computeBasePermissions, hasPermission } from '../permissions/Permissions';
import type { EventBus } from '../runtime/EventBus';

export interface BotApplication {
  id: string;
  owner_id: string;
  bot_user_id: string | null;
  bot_token_hash: string | null;
  bot_public: number;
  name: string;
}

export interface BotServiceDeps {
  db: AppDatabase;
  snowflakes: SnowflakeGenerator;
  authService: AuthService;
  guildService: GuildService;
  assetService: AssetService;
  auditLogService: AuditLogService;
  bus?: EventBus;
}

/** Bot accounts: creating them, their tokens and profile, and adding them to guilds. */
export class BotService {
  constructor(private readonly deps: BotServiceDeps) {}

  getApplication(id: string): BotApplication | null {
    return this.deps.db.sqlite
      .query('SELECT id, owner_id, bot_user_id, bot_token_hash, bot_public, name FROM bot_applications WHERE id = ?')
      .get(id) as BotApplication | null;
  }

  /** Public description of the bot of an application, or null when it has none. */
  describe(botUserId: string | null | undefined) {
    const user = botUserId ? this.deps.authService.getUserById(botUserId) : null;
    return (
      user && {
        id: user.id,
        username: user.username,
        discriminator: user.discriminator,
        avatar: user.avatar_hash,
        banner: user.banner_hash,
        bio: user.bio,
        flags: user.flags,
      }
    );
  }

  /** Creates the bot user of an application and returns its first token. */
  create(applicationId: string, name: string): string {
    const { db, snowflakes } = this.deps;
    const botUserId = snowflakes.generateString();
    const username = sanitizeUsernameSeed(name);
    db.writeTransaction(() => {
      const nowIso = new Date().toISOString();
      db.sqlite
        .query(
          `INSERT INTO users (id, username, discriminator, email_verified, is_bot, created_at, updated_at)
           VALUES (?, ?, ?, 1, 1, ?, ?)`,
        )
        .run(botUserId, username, this.findDiscriminator(username), nowIso, nowIso);
      db.sqlite.query('UPDATE bot_applications SET bot_user_id = ? WHERE id = ?').run(botUserId, applicationId);
    });
    return this.issueToken(applicationId);
  }

  /** Replaces the token. Applications from before bot support get their bot user here. */
  resetToken(application: BotApplication): string {
    return application.bot_user_id ? this.issueToken(application.id) : this.create(application.id, application.name);
  }

  async updateProfile(
    application: BotApplication,
    changes: { username?: string; avatar?: string | null; banner?: string | null; bio?: string | null },
  ) {
    const { db, assetService, authService } = this.deps;
    const user = application.bot_user_id ? authService.getUserById(application.bot_user_id) : null;
    if (!user) throw new NotFoundError({ code: 'BOT_USER_NOT_FOUND', message: 'This application has no bot yet' });
    const renamed = changes.username !== undefined && changes.username !== user.username;
    await assetService.apply(
      [
        { kind: 'avatar', owner: `avatars/${user.id}`, field: 'avatar', input: changes.avatar, previousHash: user.avatar_hash },
        { kind: 'banner', owner: `banners/${user.id}`, field: 'banner', input: changes.banner, previousHash: user.banner_hash },
      ],
      ([avatar, banner]) => {
        const username = renamed ? changes.username! : user.username;
        db.sqlite
          .query(
            `UPDATE users SET username = ?, discriminator = ?, avatar_hash = ?, banner_hash = ?, bio = ?, updated_at = datetime('now')
             WHERE id = ?`,
          )
          .run(
            username,
            renamed ? this.findDiscriminator(username) : user.discriminator,
            avatar === undefined ? user.avatar_hash : avatar,
            banner === undefined ? user.banner_hash : banner,
            changes.bio === undefined ? user.bio : changes.bio,
            user.id,
          );
      },
    );
    authService.emitUserUpdate(user.id);
    return this.describe(user.id)!;
  }

  /** Checks an invitation before anything is stored, so a refused one leaves no trace. */
  assertCanAdd(inviterId: string, application: BotApplication, guildId: string, permissions: bigint): string {
    const { db } = this.deps;
    if (!application.bot_user_id) {
      throw new BadRequestError({ code: 'NOT_A_BOT_APPLICATION', message: 'This application has no bot' });
    }
    if (!application.bot_public && application.owner_id !== inviterId) {
      throw new ForbiddenError({ code: 'BOT_IS_PRIVATE', message: 'Only its owner can add this bot' });
    }
    const guild = db.sqlite
      .query(
        `SELECT g.owner_id FROM guilds g JOIN guild_members m ON m.guild_id = g.id AND m.user_id = ? WHERE g.id = ?`,
      )
      .get(inviterId, guildId) as { owner_id: string } | null;
    if (!guild) throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_GUILD, message: 'Unknown guild' });
    const own = computeBasePermissions(db, guildId, inviterId);
    const hasAll = guild.owner_id === inviterId || hasPermission(own, PermissionBits.ADMINISTRATOR);
    if (!hasAll && (!hasPermission(own, PermissionBits.MANAGE_GUILD) || (permissions & ~own) !== 0n)) {
      throw new ForbiddenError({ code: APIErrorCodes.MISSING_PERMISSIONS, message: 'Missing permissions' });
    }
    if (this.isMember(guildId, application.bot_user_id)) {
      throw new BadRequestError({ code: 'BOT_ALREADY_IN_GUILD', message: 'This bot is already in the community' });
    }
    if (db.sqlite.query('SELECT 1 FROM guild_bans WHERE guild_id = ? AND user_id = ?').get(guildId, application.bot_user_id)) {
      throw new ForbiddenError({ code: APIErrorCodes.USER_BANNED_FROM_GUILD, message: 'This bot is banned from the community' });
    }
    return application.bot_user_id;
  }

  /** Adds the bot together with a role that carries the permissions the inviter agreed to. */
  addToGuild(inviterId: string, application: BotApplication, guildId: string, permissions: bigint): void {
    const { db, guildService, auditLogService } = this.deps;
    const botUserId = this.assertCanAdd(inviterId, application, guildId, permissions);
    const oldRoles = db.sqlite.query('SELECT id FROM roles WHERE guild_id = ? AND bot_user_id = ?').all(guildId, botUserId) as Array<{
      id: string;
    }>;
    for (const { id } of oldRoles) {
      db.sqlite.query('DELETE FROM roles WHERE id = ?').run(id);
      this.deps.bus?.emit('GUILD_ROLE_DELETE', { guild_id: guildId, role_id: id });
    }
    guildService.addBotMember(inviterId, guildId, botUserId, { name: application.name, permissions });
    auditLogService.record({
      guild_id: guildId,
      actor_id: inviterId,
      action_type: AuditLogActionType.BOT_ADD,
      target_id: botUserId,
      target_type: 'user',
    });
  }

  /** Removes the bot from its guilds and retires the account. Its messages stay. */
  async remove(application: BotApplication): Promise<void> {
    const { db, bus, authService, assetService } = this.deps;
    const user = application.bot_user_id ? authService.getUserById(application.bot_user_id) : null;
    if (!user) return;
    const guilds = db.sqlite.query('SELECT guild_id FROM guild_members WHERE user_id = ?').all(user.id) as Array<{ guild_id: string }>;
    const roles = db.sqlite.query('SELECT id, guild_id FROM roles WHERE bot_user_id = ?').all(user.id) as Array<{
      id: string;
      guild_id: string;
    }>;
    const partial = authService.toPartialUser(user);
    db.writeTransaction(() => {
      db.sqlite.query('DELETE FROM guild_members WHERE user_id = ?').run(user.id);
      db.sqlite.query('DELETE FROM roles WHERE bot_user_id = ?').run(user.id);
      db.sqlite.query('UPDATE bot_applications SET bot_token_hash = NULL WHERE id = ?').run(application.id);
      db.sqlite
        .query(
          `UPDATE users SET username = 'deleted_' || id, discriminator = '0000', avatar_hash = NULL, banner_hash = NULL, bio = NULL, disabled = 1
           WHERE id = ?`,
        )
        .run(user.id);
    });
    for (const { guild_id } of guilds) {
      bus?.emit('GUILD_MEMBER_REMOVE', { guild_id, user: { ...partial } });
    }
    for (const { id, guild_id } of roles) bus?.emit('GUILD_ROLE_DELETE', { guild_id, role_id: id });
    bus?.emit('USER_DISABLED', { id: user.id });
    await assetService.removeOwned(`avatars/${user.id}`, user.avatar_hash);
    await assetService.removeOwned(`banners/${user.id}`, user.banner_hash);
  }

  private isMember(guildId: string, userId: string): boolean {
    return Boolean(this.deps.db.sqlite.query('SELECT 1 FROM guild_members WHERE guild_id = ? AND user_id = ?').get(guildId, userId));
  }

  private issueToken(applicationId: string): string {
    const token = `${applicationId}.${randomBytes(32).toString('base64url')}`;
    this.deps.db.sqlite.query('UPDATE bot_applications SET bot_token_hash = ? WHERE id = ?').run(sha256Hex(token), applicationId);
    return token;
  }

  /** People use 0000, so bots can share a name with them under any other number. */
  private findDiscriminator(username: string): string {
    const taken = this.deps.db.sqlite.query('SELECT 1 FROM users WHERE LOWER(username) = LOWER(?) AND discriminator = ?');
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const candidate = String(randomInt(1, 10_000)).padStart(4, '0');
      if (!taken.get(username, candidate)) return candidate;
    }
    throw ValidationError.fromPath('username', APIErrorCodes.USERNAME_NOT_AVAILABLE, 'Username is not available');
  }
}
