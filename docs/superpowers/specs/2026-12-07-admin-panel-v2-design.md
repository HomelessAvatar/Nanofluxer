# Nanofluxer `/admin` Panel v2 Design Spec

**Date:** 2026-12-07
**Status:** Draft (Pending User Approval)
**Mode:** Operate (Self-hosted Instance Administration Console)

---

## 1. Intent & Why

Upgrade Nanofluxer's embedded `/admin` web panel (`src/admin/AdminController.ts`, `src/admin/web/`) from a minimal 4-tab view into a complete, self-contained, single-binary administration console that covers all operational capabilities of upstream `fluxer_admin` applicable to Nanofluxer's SQLite + LiveKit + OIDC architecture, plus `reports` and `system_dm`.

## 2. Goals, Non-Goals & Anti-Goals

- **Goals:**
  - Zero external CDN or npm UI-kit dependencies (**Approach A / Seçenek 1**): embedded HTML/CSS/TS compiled via `Bun.Transpiler` and `bun build --compile`.
  - Complete feature parity with non-billing `fluxer_admin` workflows: System & Hot Backup, Users (create/inspect/sessions/password/admin/disable/delete), Guilds (inspect/delete), Invites, Live Voice inspection/kick, Message FTS5 search/delete, Guild Bans & Audit Logs, Reports queue, and System DM broadcasts.
  - "Operate" UX quality (`impeccable`): left-rail navigation, scannable data tables with tabular numerals, slide-over detail drawers, inline confirmation for destructive actions, clear error/toast feedback, and responsive mobile drawer.
- **Non-Goals:**
  - Billing / Stripe / payment disputes (not part of Nanofluxer).
  - External worker queues (`jobs` for Valkey/Meilisearch/SeaweedFS) or active bot runtime (`v0.2+`).
- **Anti-Goals:**
  - Breaking `--cli-only` (`admin.webEnabled === false` must continue returning `404` on `/admin` and `/admin/api/*`).
  - Raw JSON dumps as the primary interface for status/users/guilds.
  - Silent failures or unhandled promise rejections on action buttons.

## 3. Architectural Constraints

- **Single-Binary Embedding:** Keep `import adminHtml from './web/index.html' with { type: 'text' }` and `import adminTs from './web/admin.ts' with { type: 'text' }` (or modular CSS/TS inlined/transpiled cleanly without external runtime files).
- **Auth & Security:** Every `/admin/api/*` route runs behind `requireInstanceAdmin` (`401` unauthenticated, `403` non-admin). All dynamic strings rendered in DOM MUST be escaped via `escapeHtml` (or `textContent`).
- **Consistency with Core Services:**
  - Disabling a user revokes active `sessions` rows and emits `USER_DISABLED` on `EventBus` so `GatewayServer` disconnects active sockets.
  - Deleting a guild delegates to `GuildService.deleteGuildAsAdmin` (cleans disk attachments + emits `GUILD_DELETE`).
  - Deleting a message delegates to `MessageService` / attachment cleanup + emits `MESSAGE_DELETE`.
  - All multi-statement SQLite writes use `db.writeTransaction(...)`.
- **Database Migration:** Add forward-only `src/db/migrations/0002_admin_reports.sql` registered in `src/db/Database.ts`.

## 4. Approaches Considered

1. **Approach A (Chosen — Seçenek 1):** Enrich Nanofluxer's embedded `/admin` using a zero-dependency CSS design system + modular TypeScript + inline SVG icons. Easiest to maintain, ~20–30 KB embedded, works offline/airgapped, zero extra containers.
2. **Approach B (Rejected):** Run upstream Rust `fluxer_admin` sidecar and implement 25+ OpenAPI endpoints in Nanofluxer. Adds a second container/process and forces stubbing non-existent Stripe/Valkey/Meilisearch endpoints.
3. **Approach C (Rejected):** Keep barebones `/admin` + CLI only. Insufficient for daily visual administration.

## 5. Backend API & Database Design

### 5.1 Database Migration (`0002_admin_reports.sql`)

```sql
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK (target_type IN ('user', 'guild', 'message')),
  target_id TEXT NOT NULL,
  guild_id TEXT REFERENCES guilds(id) ON DELETE SET NULL,
  channel_id TEXT REFERENCES channels(id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  resolved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  resolution_note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_reports_status_created ON reports(status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_reports_unique_open ON reports(reporter_id, target_type, target_id) WHERE status = 'open';
```

### 5.2 User-Facing Report Endpoint
- `POST /reports` & `POST /v1/reports` (authenticated user): `{ target_type: 'user' | 'guild' | 'message', target_id: string, guild_id?: string, channel_id?: string, reason: string (1..1000) }`.
  - Validates that `target_id` exists in `users`, `guilds`, or `messages` (`404` if missing).
  - Deduplicates open reports per `(reporter_id, target_type, target_id)` (`409 Conflict` if an `open` report already exists).
  - Inserts into `reports` and returns `201`.

### 5.3 `/admin/api/*` Endpoints (All guarded by `requireInstanceAdmin`)

1. **System & Diagnostics:**
   - `GET /admin/api/status` — version, uptime, counts (`users`, `guilds`, `channels`, `messages`, `active_sessions`, `open_reports`, `active_voice_users`), sanitized config summary (`server`, `registration`, `email`, `oidc`, `voice`, `media`, `push`).
   - `POST /admin/api/setup-token` — generates `nf_setup_<48hex>`, stores SHA-256 hex in `instance_config` under key `admin.setup_token_hash` (matching `CliCommands.ts`), and returns `{ token, created_at }` once.
   - `POST /admin/api/oidc/test` — calls `OidcService.discover()` (if enabled) and returns issuer/jwks reachability status.
   - `POST /admin/api/email/test` — `{ to: string }` sends test email via configured `EmailDriver` (returns `400` if `email.driver === 'none'`).
   - `GET /admin/api/backup` — executes `VACUUM INTO '<tmp>'`, streams SQLite backup bytes with `Content-Disposition: attachment; filename="nanofluxer-backup-<timestamp>.db"`, and deletes `<tmp>`.

2. **Users:**
   - `GET /admin/api/users?q=&limit=&offset=` — search by `id`, `username`, or `email`.
   - `POST /admin/api/users` — `{ username, email, password, is_instance_admin?, email_verified? }` (reuses `AuthService` password hashing + `SnowflakeGenerator`).
   - `GET /admin/api/users/:id` — returns user row + `oidc_links` (`user_oidc_links`) + `sessions` (non-revoked) + `guilds` (`guild_members` joined with `guilds`).
   - `PATCH /admin/api/users/:id` — `{ is_instance_admin?, disabled?, email_verified?, password? }` (blocks self-disable/self-demote; revokes sessions + emits `USER_DISABLED` when `disabled: true`).
   - `DELETE /admin/api/users/:id/sessions/:session_id` — revokes a specific session (`revoked_at = datetime('now')`).
   - `DELETE /admin/api/users/:id` — blocks self-delete (`400`) and blocks deleting users who still own guilds (`409 Conflict`, since `guilds.owner_id` is `NOT NULL` without cascade; admin deletes/transfers guilds first); otherwise deletes user inside `writeTransaction` (`messages.author_id` / `channels.owner_id` set `NULL` via FK), revokes sessions, and emits `USER_DISABLED`.

3. **Guilds:**
   - `GET /admin/api/guilds?q=&limit=&offset=` — search by `id` or `name`, includes `member_count` and `channel_count`.
   - `GET /admin/api/guilds/:id` — guild metadata + channels + roles + top members + invites + bans + message count.
   - `DELETE /admin/api/guilds/:id` — delegates to `GuildService.deleteGuildAsAdmin(guildId)`.

4. **Invites:**
   - `GET /admin/api/invites?guild_id=&limit=&offset=` — lists invites joined with `guilds.name` and `users.username` (inviter).
   - `POST /admin/api/invites` — `{ guild_id, channel_id?, max_uses?, max_age_seconds? }` creates a guild invite code.
   - `DELETE /admin/api/invites/:code` — deletes invite code.

5. **Live Voice:**
   - `GET /admin/api/voice` — reads `EphemeralStore` voice states (`guild_id`, `channel_id`, `user_id`, `mute`, `deaf`, `self_video`, `self_stream`) enriched with user/channel/guild names.
   - `DELETE /admin/api/voice/users/:user_id` — disconnects user from voice via `LiveKitService.cleanupUserVoiceState(userId)` (clearing `EphemeralStore` and broadcasting `VOICE_STATE_UPDATE (channel_id: null)`), plus best-effort LiveKit `RemoveParticipant` Twirp call when LiveKit is reachable.

6. **Messages:**
   - `GET /admin/api/messages?q=&channel_id=&author_id=&limit=` — searches messages (using `messages_fts` when `q` is provided, with sanitized FTS5 query, or recent messages when `q` is empty) enriched with author username and channel/guild names.
   - `DELETE /admin/api/messages/:id` — deletes message + cleans up attachment files + emits `MESSAGE_DELETE`.

7. **Bans & Audit Logs:**
   - `GET /admin/api/bans?guild_id=&limit=&offset=` — lists `guild_bans` joined with `guilds.name` and banned `users.username`.
   - `DELETE /admin/api/bans/:guild_id/:user_id` — removes ban from `guild_bans` and emits `GUILD_BAN_REMOVE`.
   - `GET /admin/api/audit-logs?guild_id=&action_type=&limit=` — queries `audit_logs` across all guilds or filtered by `guild_id`/`action_type`.

8. **Reports:**
   - `GET /admin/api/reports?status=&limit=&offset=` — lists reports with reporter username.
   - `PATCH /admin/api/reports/:id` — `{ status: 'open' | 'resolved' | 'dismissed', resolution_note?: string }`.

9. **System DM (`system_dm`):**
   - `POST /admin/api/system-dm` — `{ user_id?: string, all?: boolean, content: string (1..2000) }`: uses the acting instance admin's `user.id` as sender; when `all: true`, targets all active non-bot users excluding the acting admin (`disabled = 0 AND is_bot = 0 AND id != admin.id`). Creates or reuses a `ChannelTypes.DM` channel per recipient inside `writeTransaction`, inserts the message, emits `MESSAGE_CREATE` on `EventBus`, and returns `{ sent_count, channel_ids }`.

## 6. UI / UX Architecture (`src/admin/web/index.html`, `src/admin/web/admin.ts`)

- **Layout:** App shell with `232px` left sidebar (`#0b0d12` canvas, `#121620` surface, `#181d2a` elevated panels, `#232a3b` hairlines, `#5865f2` primary accent) + `52px` top utility bar + scrollable main workspace + slide-over right detail drawer (`460px` max-width) for User & Guild inspection.
- **Navigation Sections:**
  - *Instance:* `Overview` (KPI cards + System Health + Quick Actions: Hot Backup Download, Setup Token, OIDC/Email Test), `System DM` (compose & broadcast).
  - *Community:* `Users` (search, Create User modal/panel, slide-over detail drawer with OIDC links, sessions, password reset, admin/disable/delete), `Guilds` (search, slide-over detail drawer, delete), `Invites` (list, create invite, revoke).
  - *Moderation & Live:* `Reports` (status filter, resolve/dismiss), `Messages` (FTS5 search, delete), `Live Voice` (active channels/users, force disconnect), `Bans` (list, unban), `Audit Logs` (filter by guild/action, readable action labels).
- **Responsive & Accessibility:** Keyboard-accessible nav & close buttons (`Escape` closes drawer), mobile hamburger drawer toggle (`< 820px`), `tabular-nums` on IDs/counts/dates, inline confirmation bar for destructive actions (no jarring `window.confirm` where avoidable), and clear error/success toast banner.

## 7. Verification Plan

- Unit & integration tests in `tests/admin/CliAndAdminWeb.test.ts` covering all new `/admin/api/*` endpoints, `POST /v1/reports`, `0002_admin_reports.sql` migration, `--cli-only` `404` guard, non-admin `403` guard, and `system_dm` `EventBus` dispatch.
- Run `bun x tsc --noEmit`, `bun test`, `bun build --compile src/index.ts --outfile dist/nanofluxer`, and `impeccable` mechanical detector (`detect.mjs`) on `src/admin/web/index.html` and `src/admin/web/admin.ts`.
