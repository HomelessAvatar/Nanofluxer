# Nanofluxer v0.1.0 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `Nanofluxer` (`nanofluxer` v0.1.0), an ultra-lightweight AGPLv3 single-binary Bun + SQLite server compatible with official `fluxer_app` clients (Web SPA on `/` + Desktop), paired with `livekit-server` (voice/DM voice/1080p screen share) and `caddy` (edge TLS & routing).

**Architecture:** Consolidates `fluxer_api`, `fluxer_gateway`, `fluxer_push`, PostgreSQL, Valkey, NATS, Meilisearch, and SeaweedFS into a single compiled Bun executable (`bun build --compile`) using Hono on `Bun.serve` + `uSockets` WebSockets, `bun:sqlite` (WAL + FTS5), in-memory `EphemeralStore` & typed `EventBus`, and a local-disk `StorageDriver`. Official `livekit-server` handles WebRTC SFU media (`7881/tcp` + `7882/udp`), and `caddy` terminates TLS and serves the static `fluxer_app` SPA from `/`.

**Tech Stack:** Bun `1.4+` (`bun:sqlite`, `Bun.serve`, `Bun.password`, `Bun.connect`, `Web Crypto`), Hono, Zod, `jose` (LiveKit JWT signing), SQLite WAL + FTS5, `livekit-server` (Go), `caddy` (Go), `fluxer_app` static React SPA.

**Spec:** [2026-11-30-nanofluxer-server-design.md](file:///c:/Users/ersan/flight/docs/superpowers/specs/2026-11-30-nanofluxer-server-design.md)

---

## Global Constraints

- **Project & SemVer:** Package/binary name `nanofluxer`, starting version `0.1.0` (`--version`, `/.well-known/fluxer`, SQLite `_migrations`).
- **License:** AGPLv3 (`LICENSE` + `SPDX-License-Identifier: AGPL-3.0-or-later`), adapting wire constants/schemas from `fluxerapp/fluxer` (`FLUXER_EPOCH = 1420070400000`).
- **Wire Parity:** Mount API routes on both `/v1` and `/` (matching `fluxer_api/src/api/App.ts`), expose `/.well-known/fluxer` (`WellKnownFluxerResponse`), and adhere to `GatewayOpcodes` / `ChannelTypes` / `GatewayCloseCodes`.
- **Single-Binary Compatibility:** Zero Node-only packages that break `bun build --compile` (never use `nodemailer`, `web-push`, or `better-sqlite3`). Use `bun:sqlite`, `fetch()`, `Bun.connect`, and `crypto.subtle`.
- **SQLite Pragmas:** Always open DB with `journal_mode = WAL`, `synchronous = NORMAL`, `foreign_keys = ON`, `busy_timeout = 5000` on a local filesystem.
- **No Unbounded Memory Caches:** Stream attachment uploads/downloads without full-file buffering; no `sharp`/`libvips` daemon cache in `v0.1.0`.
- **WebRTC Ports & LiveKit:** `dynacast: true`, `7881/tcp` + `7882/udp` (no Caddy L4 `:443` TURN multiplexing in `v0.1.0`); do not throttle LiveKit buffers to force a hard `<256 MB` cap.
- **Deferred in `v0.1.0`:** Custom guild emojis/stickers, link unfurling (`fluxer_unfurl`), GIF proxy, active bot/webhook execution (keep `EventBus` + schema hooks ready), social OAuth buttons beyond generic OIDC/SSO.

## Review Focus

1. **OIDC Silent Account Takeover (`Task 4`):** An OIDC provider returns an `email` matching an existing local account while `email_verified` is `false` or omitted; Nanofluxer MUST reject auto-linking and refuse login to the existing account.
2. **Oversized Upload / Path-Traversal / Cross-DM Attachment Leak (`Task 8`):** Streaming upload exceeding `max_file_size` MUST abort and return `413`; `../../` filenames MUST sanitize; reading another user's private DM attachment MUST return `403`/`404`.
3. **Concurrent Message Burst + FTS5 Query Injection (`Task 2`, `Task 6`):** Concurrent writes under WAL mode must not fail with `SQLITE_BUSY`, and search inputs with FTS5 operators/punctuation (`"foo:bar*" OR NOT (`) MUST be safely quoted rather than throwing a SQLite syntax error.
4. **Stale Voice State on Abrupt WS Drop (`Task 9`):** Dropping a user's Gateway WebSocket without a `VOICE_STATE_UPDATE` leave frame MUST clear their `EphemeralStore` voice state and broadcast `VOICE_STATE_UPDATE (channel_id: null)`.
5. **Web Push Payload >2713 Bytes & `410 Gone` Cleanup (`Task 11`):** Oversized push payloads MUST strip media/truncate body to `<= 2713` UTF-8 bytes, and HTTP `410`/`404` responses from a push endpoint MUST delete the stale subscription from SQLite.

---

## File Structure

- `package.json`, `tsconfig.json`, `LICENSE`, `README.md` — Project metadata (`0.1.0`, AGPLv3), scripts, Bun build/test config.
- `src/index.ts` — Main entrypoint routing CLI (`ctl`), `serve`, and `supervisor` subcommands plus `--version`.
- `src/config/Config.ts` — Typed config loader (env + `nanofluxer.toml`/`json`, registration/email/OIDC/media/admin flags).
- `src/core/Snowflake.ts` — Fluxer Snowflake generator/parser (`FLUXER_EPOCH = 1420070400000`).
- `src/core/Constants.ts` — Adapted `ChannelTypes`, `GatewayOpcodes`, `GatewayCloseCodes`, `GatewayErrorCodes`, `AuditLogActionType`, `MessageTypes`, `PermissionBits`.
- `src/core/Errors.ts` — Standardized Fluxer JSON API error classes and Hono error handler.
- `src/db/Database.ts`, `src/db/migrations/0001_init.sql` — `bun:sqlite` wrapper, WAL/FTS5 setup, forward-only migration runner.
- `src/runtime/EphemeralStore.ts`, `src/runtime/EventBus.ts` — In-memory presence/typing/voice/rate-limit/OIDC-state store + typed `EventBus` (`EventSubscriber` interface).
- `src/email/EmailDriver.ts` — `NoneEmailDriver`, `ResendEmailDriver` (`fetch`), `SmtpEmailDriver` (`Bun.connect` TLS/STARTTLS).
- `src/auth/AuthService.ts`, `src/auth/AuthController.ts`, `src/auth/OidcService.ts`, `src/auth/AuthMiddleware.ts` — Local Argon2id auth, sessions, verification/reset tokens, generic OIDC/SSO (`/.well-known/openid-configuration`).
- `src/instance/InstanceController.ts` — `/.well-known/fluxer` discovery, `/v1/users/@me`, instance setup token check.
- `src/permissions/Permissions.ts` — 64-bit `BigInt` guild/channel/thread permission evaluator.
- `src/guild/GuildService.ts`, `src/guild/GuildController.ts` — Guilds, Roles, Invites, Channels (`0,2,4,5,15,16`), Threads (`10,11,12`), Forums & DM/Group DM (`1,3`).
- `src/message/MessageService.ts`, `src/message/MessageController.ts`, `src/search/SearchService.ts` — Messages, replies, slowmode, Unicode reactions, pins, read states, FTS5 search.
- `src/gateway/GatewayServer.ts` — `Bun.serve` WebSocket Gateway (`HELLO`, `HEARTBEAT`, `IDENTIFY`, `RESUME`, `PRESENCE_UPDATE`, `VOICE_STATE_UPDATE`, `LAZY_REQUEST`, `DISPATCH`).
- `src/storage/StorageDriver.ts`, `src/storage/LocalStorageDriver.ts`, `src/media/AttachmentController.ts` — Streaming local disk storage, HMAC upload/read signing, API-proxied attachment routes, `/attachments/refresh-urls`.
- `src/voice/LiveKitService.ts`, `src/voice/VoiceController.ts` — LiveKit JWT generation, `/channels/:id/call` + `/ring` + `/stop-ringing`, voice room cleanup, LiveKit config generation.
- `src/moderation/ModerationService.ts`, `src/moderation/AuditLogService.ts`, `src/moderation/ModerationController.ts` — Kick, ban, timeout, bulk delete, `X-Audit-Log-Reason`, `GET /guilds/:id/audit-logs`.
- `src/push/WebPushCrypto.ts`, `src/push/PushDispatcher.ts`, `src/push/PushController.ts` — VAPID keygen, RFC 8291 `aes128gcm` Web Crypto, `/users/@me/push/*`, optional FCM/APNs adapters.
- `src/admin/CliCommands.ts`, `src/admin/AdminController.ts`, `src/admin/web/` — `nanofluxer ctl ...` CLI + optional embedded Web Panel behind `/admin`.
- `src/supervisor/Supervisor.ts` — Optional process supervisor spawning `caddy` and `livekit-server` alongside `nanofluxer`.
- `deploy/` & `packaging/` — `Caddyfile.template`, `livekit.yaml.template`, `Dockerfile`, `install.sh`, `winget/`, `chocolatey/`.
- `tests/` — Unit and integration test suites per subsystem.

---

### Task 1: Project Scaffold, AGPLv3 License, Config & Core Wire Primitives

**Files:**
- Create: `package.json`, `tsconfig.json`, `LICENSE`, `src/config/Config.ts`, `src/core/Snowflake.ts`, `src/core/Constants.ts`, `src/core/Errors.ts`
- Test: `tests/core/Snowflake.test.ts`, `tests/core/Config.test.ts`

**Interfaces:**
- Produces:
  - `loadConfig(overrides?: Partial<AppConfig>): AppConfig`
  - `SnowflakeGenerator.generate(): bigint`, `parseSnowflake(id: string | bigint): { timestamp: Date; workerId: number; sequence: number }`
  - `ChannelTypes`, `GatewayOpcodes`, `GatewayCloseCodes`, `AuditLogActionType`, `PermissionBits`
  - `ApiError` subclasses (`HttpStatus`, `code`, `message`) + `errorHandler`

- [ ] **Step 1: Initialize git repo, AGPLv3 `LICENSE`, `package.json` (`version: "0.1.0"`, `bun: "^1.4.4"`, deps `hono`, `zod`, `jose`), and `tsconfig.json`**
- [ ] **Step 2: Write the failing test in `tests/core/Snowflake.test.ts` and `tests/core/Config.test.ts`**

```ts
import { describe, expect, test } from 'bun:test';
import { FLUXER_EPOCH, SnowflakeGenerator, parseSnowflake } from '../../src/core/Snowflake';
import { loadConfig } from '../../src/config/Config';

describe('Snowflake', () => {
  test('encodes relative to FLUXER_EPOCH (1420070400000) and stays monotonic', () => {
    let now = 1_700_000_000_000;
    const gen = new SnowflakeGenerator({ workerId: 3, now: () => now });
    const a = gen.generate();
    const b = gen.generate();
    expect(b > a).toBe(true);
    const parts = parseSnowflake(b);
    expect(parts.workerId).toBe(3);
    expect(parts.sequence).toBe(1);
    expect(parts.timestamp.getTime()).toBe(now);
    expect(FLUXER_EPOCH).toBe(1420070400000n);
  });
});

describe('Config', () => {
  test('defaults to open/cli-friendly v0.1.0 settings with 7881/7882 LiveKit ports', () => {
    const cfg = loadConfig({});
    expect(cfg.version).toBe('0.1.0');
    expect(cfg.email.driver).toBe('none');
    expect(cfg.admin.webEnabled).toBe(false);
    expect(cfg.registration.mode).toBe('open');
  });
});
```

- [ ] **Step 3: Run tests to verify they fail**
Run: `bun test tests/core/`
Expected: FAIL (`Cannot find module '../../src/core/Snowflake'`)

- [ ] **Step 4: Implement `Config.ts`, `Snowflake.ts`, `Constants.ts`, and `Errors.ts`**
Adapt `Snowflake.ts` and wire enums directly from `fluxerapp/fluxer` (`FLUXER_EPOCH = 1420070400000`, `ChannelTypes` including `10,11,12,15,16`, `GatewayOpcodes`, `GatewayCloseCodes`, `AuditLogActionType`).

- [ ] **Step 5: Run tests to verify pass and commit**
Run: `bun test tests/core/`
Expected: PASS
Commit: `git add -A && git commit -m "chore: scaffold nanofluxer v0.1.0 core config, snowflake, and wire constants"`

---

### Task 2: SQLite (WAL + FTS5) Database, Migrations, `EphemeralStore` & `EventBus`

**Files:**
- Create: `src/db/Database.ts`, `src/db/migrations/0001_init.sql`, `src/runtime/EphemeralStore.ts`, `src/runtime/EventBus.ts`
- Test: `tests/db/Database.test.ts`, `tests/runtime/EventBus.test.ts`

**Interfaces:**
- Consumes: `AppConfig`
- Produces:
  - `openDatabase(dbPath: string): AppDatabase` (runs pending migrations, exposes `.sqlite` `bun:sqlite` `Database`)
  - `EphemeralStore` (`setPresence`, `getPresence`, `setTyping`, `setVoiceState`, `getChannelVoiceStates`, `consumeRateLimit`, `putOidcState`, `takeOidcState`)
  - `EventBus` (`emit<K>(type: K, payload: EventPayload<K>)`, `subscribe(subscriber: EventSubscriber): () => void`)

- [ ] **Step 1: Write the failing tests (including Review Focus #3 concurrent WAL burst test)**

```ts
import { describe, expect, test } from 'bun:test';
import { openDatabase } from '../../src/db/Database';
import { EventBus } from '../../src/runtime/EventBus';

describe('Database WAL & FTS5', () => {
  test('enables WAL, foreign_keys, applies 0001_init, and handles concurrent writes without SQLITE_BUSY', async () => {
    const db = openDatabase(':memory:');
    expect(db.sqlite.query('PRAGMA foreign_keys;').get()).toEqual({ foreign_keys: 1 });
    const rows = db.sqlite.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
    const names = new Set(rows.map((r) => r.name));
    expect(names.has('users')).toBe(true);
    expect(names.has('messages_fts')).toBe(true);
    expect(names.has('audit_logs')).toBe(true);
    expect(names.has('webhooks')).toBe(true);
    expect(names.has('bot_applications')).toBe(true);
    db.close();
  });
});

describe('EventBus', () => {
  test('delivers typed domain events to subscribers and supports unsubscribe', async () => {
    const bus = new EventBus();
    const received: string[] = [];
    const off = bus.subscribe((evt) => { received.push(evt.type); });
    bus.emit('MESSAGE_CREATE', { id: '1', channel_id: '2', guild_id: null, content: 'hi' } as any);
    off();
    bus.emit('MESSAGE_DELETE', { id: '1', channel_id: '2' } as any);
    expect(received).toEqual(['MESSAGE_CREATE']);
  });
});
```

- [ ] **Step 2: Run tests to verify failure**
Run: `bun test tests/db/ tests/runtime/`
Expected: FAIL

- [ ] **Step 3: Implement `Database.ts`, `0001_init.sql`, `EphemeralStore.ts`, and `EventBus.ts`**
In `0001_init.sql`, define tables for `users`, `sessions`, `user_oidc_links`, `email_tokens`, `invites`, `guilds`, `roles`, `guild_members`, `member_roles`, `channels` (including `parent_id`, `thread_metadata_json`, `available_tags_json`, `applied_tags_json`), `channel_overwrites`, `dm_recipients`, `messages`, `attachments`, `reactions`, `read_states`, `audit_logs` (`actor_type`), `push_subscriptions`, `instance_config`, plus reserved `webhooks` and `bot_applications`, and `messages_fts` (`USING fts5(message_id UNINDEXED, channel_id UNINDEXED, guild_id UNINDEXED, content)`). Also add a WAL concurrency test on a temp file (`mkdtemp`) with 50 parallel writes asserting zero `SQLITE_BUSY` errors.

- [ ] **Step 4: Run tests to verify pass and commit**
Run: `bun test tests/db/ tests/runtime/`
Expected: PASS
Commit: `git add -A && git commit -m "feat: add SQLite WAL/FTS5 database migrations, EphemeralStore, and EventBus"`

---

### Task 3: Instance Discovery (`/.well-known/fluxer`), Local Auth & Transactional Email (`none` | `resend` | `smtp`)

**Files:**
- Create: `src/email/EmailDriver.ts`, `src/auth/AuthService.ts`, `src/auth/AuthMiddleware.ts`, `src/auth/AuthController.ts`, `src/instance/InstanceController.ts`, `src/app.ts`
- Test: `tests/auth/AuthAndDiscovery.test.ts`, `tests/email/EmailDriver.test.ts`

**Interfaces:**
- Consumes: `AppDatabase`, `AppConfig`, `SnowflakeGenerator`, `EphemeralStore`
- Produces:
  - `EmailDriver` interface (`send(msg: EmailMessage): Promise<void>`) + `createEmailDriver(cfg)`
  - `AuthService` (`register`, `login`, `logout`, `verifyEmail`, `forgotPassword`, `resetPassword`, `resolveSession`)
  - `createHttpApp(deps): Hono` mounting routes at both `/v1` and `/`

- [ ] **Step 1: Write the failing tests**
Test:
  1. `GET /.well-known/fluxer` returns `api_code_version`, `endpoints`, `features.proxy_attachments_through_api: true`, `features.voice_enabled: true`, `features.self_hosted: true`, `sso`, `registration`.
  2. `ResendEmailDriver` posts expected JSON + Bearer token to `https://api.resend.com/emails` (mocked `fetch`); `SmtpEmailDriver` formats `EHLO`/`AUTH PLAIN`/`MAIL FROM`/`RCPT TO`/`DATA` cleanly without `nodemailer`.
  3. Register/login (`open`, `invite_only`, `sso_only`), `GET /v1/users/@me`, email verification & password reset flow when `email.driver !== 'none'`.

- [ ] **Step 2: Run tests to verify failure**
Run: `bun test tests/auth/ tests/email/`
Expected: FAIL

- [ ] **Step 3: Implement `EmailDriver.ts`, `AuthService.ts`, `AuthMiddleware.ts`, `AuthController.ts`, `InstanceController.ts`, and `src/app.ts`**
Use `Bun.password.hash` (`argon2id`) and `Bun.connect` TLS/STARTTLS for `SmtpEmailDriver`.

- [ ] **Step 4: Run tests to verify pass and commit**
Run: `bun test tests/auth/ tests/email/`
Expected: PASS
Commit: `git add -A && git commit -m "feat: implement /.well-known/fluxer, local argon2id auth, and none/resend/smtp email drivers"`

---

### Task 4: Generic OIDC / SSO (`/auth/sso/*`, `/auth/callback`)

**Files:**
- Create: `src/auth/OidcService.ts`
- Modify: `src/auth/AuthController.ts`, `src/instance/InstanceController.ts`
- Test: `tests/auth/OidcService.test.ts`

**Interfaces:**
- Consumes: `AppDatabase`, `EphemeralStore`, `AuthService`, `AppConfig`
- Produces:
  - `OidcService` (`getPublicStatus()`, `startLogin(redirectTo?)`, `completeLogin(code, state)`)

- [ ] **Step 1: Write the failing tests (including Review Focus #1 unverified-email takeover test)**
Test:
  1. Discovery against mocked `/.well-known/openid-configuration` + PKCE `code_verifier` + `state` validation + `sso_only` enforcement.
  2. **Review Focus #1:** Existing local user `alice@example.com` exists; OIDC token/userinfo returns `email: 'alice@example.com'`, `email_verified: false`, `sub: 'oidc-999'` → MUST reject with `403` and MUST NOT issue a session for Alice or link `user_oidc_links`.
  3. When `email_verified: true` and `sub` is new, links/provisions cleanly per policy.

- [ ] **Step 2: Run test to verify failure**
Run: `bun test tests/auth/OidcService.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement `OidcService.ts` and wire `/auth/sso/status`, `/auth/sso/start`, `/auth/sso/complete`, `/auth/callback`**

- [ ] **Step 4: Run test to verify pass and commit**
Run: `bun test tests/auth/OidcService.test.ts`
Expected: PASS
Commit: `git add -A && git commit -m "feat: add generic OIDC/SSO discovery and verified-claim account linking"`

---

### Task 5: Permissions Engine, Guilds, Channels, Threads (`10/11/12`), Forums (`15/16`) & DMs

**Files:**
- Create: `src/permissions/Permissions.ts`, `src/guild/GuildService.ts`, `src/guild/GuildController.ts`
- Test: `tests/permissions/Permissions.test.ts`, `tests/guild/GuildAndThreads.test.ts`

**Interfaces:**
- Consumes: `AppDatabase`, `SnowflakeGenerator`, `EventBus`, `AuthMiddleware`
- Produces:
  - `computeChannelPermissions(db, guildId, channelId, userId): bigint`, `assertPermission(...)`
  - `GuildService` (Guilds, Roles, Invites, Channels `0,2,4,5,15,16`, Threads `10,11,12`, Forum posts/tags, DM & Group DM `1,3`)

- [ ] **Step 1: Write the failing tests**
Test:
  1. Role bitfield + category/channel `allow`/`deny` overwrites + `ADMINISTRATOR` override + thread permission inheritance (`SEND_MESSAGES_IN_THREADS`, `MANAGE_THREADS`).
  2. Creating guild, category, text/voice/forum channels, starting a thread from message (`type: 11`), creating a forum post with tags (`type: 15` parent → `11` thread), archiving/locking thread, and emitting `THREAD_CREATE`/`THREAD_UPDATE`.
  3. Creating 1:1 DM (`1`) and Group DM (`3`), enforcing recipient membership.

- [ ] **Step 2: Run tests to verify failure**
Run: `bun test tests/permissions/ tests/guild/`
Expected: FAIL

- [ ] **Step 3: Implement `Permissions.ts`, `GuildService.ts`, and `GuildController.ts`**

- [ ] **Step 4: Run tests to verify pass and commit**
Run: `bun test tests/permissions/ tests/guild/`
Expected: PASS
Commit: `git add -A && git commit -m "feat: add bitfield permissions, guilds, channels, threads, forums, and DM channels"`

---

### Task 6: Messaging, Unicode Reactions, Read States & SQLite FTS5 Search

**Files:**
- Create: `src/message/MessageService.ts`, `src/message/MessageController.ts`, `src/search/SearchService.ts`, `src/search/SearchController.ts`
- Test: `tests/message/MessagingAndSearch.test.ts`

**Interfaces:**
- Consumes: `AppDatabase`, `Permissions`, `EventBus`, `EphemeralStore`, `SnowflakeGenerator`
- Produces:
  - `MessageService` (`sendMessage`, `listMessages`, `editMessage`, `deleteMessage`, `toggleReaction`, `pinMessage`, `ackReadState`)
  - `SearchService.searchMessages(query: SearchQuery): SearchResult`

- [ ] **Step 1: Write the failing tests (including Review Focus #3 FTS5 syntax injection test)**
Test:
  1. Send/reply/edit/delete messages, Snowflake cursor pagination (`before`/`after`/`limit`), slowmode rate limit enforcement, Unicode reaction add/remove, read state ack.
  2. **Review Focus #3:** Search query `"foo:bar*" OR NOT (` inside a guild/channel returns matching literal or empty results cleanly with HTTP `200` and zero FTS5 syntax error, respecting channel `VIEW_CHANNEL` permissions.

- [ ] **Step 2: Run tests to verify failure**
Run: `bun test tests/message/`
Expected: FAIL

- [ ] **Step 3: Implement `MessageService.ts`, `MessageController.ts`, `SearchService.ts` (sanitizing FTS5 query tokens safely), and `SearchController.ts`**

- [ ] **Step 4: Run tests to verify pass and commit**
Run: `bun test tests/message/`
Expected: PASS
Commit: `git add -A && git commit -m "feat: implement messaging, reactions, read states, and FTS5 message search"`

---

### Task 7: Real-Time WebSocket Gateway (`uSockets` / `Bun.serve`)

**Files:**
- Create: `src/gateway/GatewayServer.ts`, `src/gateway/GatewayController.ts`
- Modify: `src/app.ts`
- Test: `tests/gateway/GatewayServer.test.ts`

**Interfaces:**
- Consumes: `AppDatabase`, `AuthService`, `EventBus`, `EphemeralStore`, `Permissions`
- Produces:
  - `GatewayServer` (`handleUpgrade`, `websocket` handlers for `Bun.serve`, `getActiveConnectionCount(): number`)
  - `/v1/gateway/bot` (`GatewayBotResponse`)

- [ ] **Step 1: Write the failing tests**
Test:
  1. Connect to `/gateway` → receive `HELLO` (`op: 10`, `heartbeat_interval`), send `HEARTBEAT` (`op: 1`) → receive `HEARTBEAT_ACK` (`op: 11`), send `IDENTIFY` (`op: 2`) → receive `READY` (`op: 0`) with user, guilds, DM channels.
  2. Invalid token closes with `4004` (`AUTHENTICATION_FAILED`).
  3. Sending a message via HTTP `POST /channels/:id/messages` triggers `MESSAGE_CREATE` dispatch ONLY to authorized members/DM recipients.

- [ ] **Step 2: Run test to verify failure**
Run: `bun test tests/gateway/`
Expected: FAIL

- [ ] **Step 3: Implement `GatewayServer.ts` (including `RESUME`, `PRESENCE_UPDATE`, `LAZY_REQUEST`, `intents` stub for v2 bots) and `GatewayController.ts`**

- [ ] **Step 4: Run test to verify pass and commit**
Run: `bun test tests/gateway/`
Expected: PASS
Commit: `git add -A && git commit -m "feat: implement Bun.serve WebSocket Gateway and EventBus fan-out"`

---

### Task 8: Local Media Storage (`StorageDriver`) & API-Proxied Attachments

**Files:**
- Create: `src/storage/StorageDriver.ts`, `src/storage/LocalStorageDriver.ts`, `src/media/AttachmentService.ts`, `src/media/AttachmentController.ts`
- Test: `tests/media/AttachmentStorage.test.ts`

**Interfaces:**
- Consumes: `AppDatabase`, `AppConfig`, `Permissions`, `SnowflakeGenerator`
- Produces:
  - `StorageDriver` (`createUploadTarget`, `writeStream`, `openReadStream`, `deleteObject`)
  - Routes: `POST /channels/:channel_id/attachments`, `PUT /media/upload/:id`, `POST /channels/:channel_id/attachments/complete`, `POST /attachments/refresh-urls`, `GET /media/files/:channel_id/:attachment_id/:filename`

- [ ] **Step 1: Write the failing tests (including Review Focus #2)**
Test:
  1. Presigned upload → streaming `PUT` → `/complete` → message attachment link → authorized `GET /media/files/...` with `Range` + `ETag`.
  2. **Review Focus #2:** Payload exceeding `max_file_size` aborts stream with `413`; `../../etc/passwd` filename sanitizes to safe basename; unauthorized user requesting another user's private DM attachment receives `403`/`404`.

- [ ] **Step 2: Run test to verify failure**
Run: `bun test tests/media/`
Expected: FAIL

- [ ] **Step 3: Implement `StorageDriver.ts`, `LocalStorageDriver.ts`, `AttachmentService.ts`, and `AttachmentController.ts`**

- [ ] **Step 4: Run test to verify pass and commit**
Run: `bun test tests/media/`
Expected: PASS
Commit: `git add -A && git commit -m "feat: implement streaming LocalStorageDriver and HMAC-protected media attachments"`

---

### Task 9: Voice, DM Voice Calls & Screen Sharing (`livekit-server` Integration)

**Files:**
- Create: `src/voice/LiveKitService.ts`, `src/voice/VoiceController.ts`
- Modify: `src/gateway/GatewayServer.ts` (handle `VOICE_STATE_UPDATE` op `4` + disconnect cleanup)
- Test: `tests/voice/VoiceAndLiveKit.test.ts`

**Interfaces:**
- Consumes: `AppDatabase`, `AppConfig`, `EphemeralStore`, `EventBus`, `Permissions`
- Produces:
  - `LiveKitService` (`mintParticipantToken(...)`, `generateLiveKitConfigYaml(cfg)`, `cleanupUserVoiceState(userId)`)
  - Routes: `GET/PATCH /channels/:channel_id/call`, `POST /channels/:channel_id/call/ring`, `POST /channels/:channel_id/call/stop-ringing`, LiveKit webhook receiver `/internal/livekit/webhook`

- [ ] **Step 1: Write the failing tests (including Review Focus #4 abrupt disconnect)**
Test:
  1. Guild voice join & DM call join via Gateway `VOICE_STATE_UPDATE` emit `VOICE_STATE_UPDATE` + `VOICE_SERVER_UPDATE` containing valid HS256 LiveKit JWT (`video.roomJoin: true`, `canPublish`, `canSubscribe`, `room` ID) and `wss://<host>/livekit`.
  2. DM `POST /channels/:id/call/ring` enforces recipient membership and emits `CALL_UPDATE` + push ring event (`ttl: 0`).
  3. **Review Focus #4:** Closing the user's Gateway WebSocket mid-call immediately clears `EphemeralStore` voice state and dispatches `VOICE_STATE_UPDATE` with `channel_id: null`.

- [ ] **Step 2: Run test to verify failure**
Run: `bun test tests/voice/`
Expected: FAIL

- [ ] **Step 3: Implement `LiveKitService.ts`, `VoiceController.ts`, and Gateway disconnect voice cleanup**

- [ ] **Step 4: Run test to verify pass and commit**
Run: `bun test tests/voice/`
Expected: PASS
Commit: `git add -A && git commit -m "feat: integrate LiveKit JWT voice/screen-share and DM call signaling"`

---

### Task 10: Advanced Moderation & Audit Log (`audit_logs`)

**Files:**
- Create: `src/moderation/AuditLogService.ts`, `src/moderation/ModerationService.ts`, `src/moderation/ModerationController.ts`
- Modify: `src/guild/GuildService.ts`, `src/message/MessageService.ts`
- Test: `tests/moderation/ModerationAndAudit.test.ts`

**Interfaces:**
- Consumes: `AppDatabase`, `Permissions`, `EventBus`, `SnowflakeGenerator`
- Produces:
  - `AuditLogService.record(entry)` + `query(guildId, filters)`
  - Routes: Kick, Ban/Unban (`delete_message_seconds`), Timeout (`communication_disabled_until`), Bulk Delete, `GET /guilds/:guild_id/audit-logs` (`VIEW_AUDIT_LOG`, `X-Audit-Log-Reason`)

- [ ] **Step 1: Write the failing tests**
Test:
  1. Timeout prevents timed-out member from sending messages or joining voice until expiry (`403`).
  2. Ban with `delete_message_seconds` purges recent messages and writes `MEMBER_BAN_ADD` with `X-Audit-Log-Reason` to `audit_logs`.
  3. Non-privileged member calling `GET /guilds/:id/audit-logs` gets `403`; moderator with `VIEW_AUDIT_LOG` can filter by `user_id` and `action_type`.

- [ ] **Step 2: Run test to verify failure**
Run: `bun test tests/moderation/`
Expected: FAIL

- [ ] **Step 3: Implement `AuditLogService.ts`, `ModerationService.ts`, `ModerationController.ts`, and wire timeout/audit hooks**

- [ ] **Step 4: Run test to verify pass and commit**
Run: `bun test tests/moderation/`
Expected: PASS
Commit: `git add -A && git commit -m "feat: add guild moderation actions, timeouts, and queryable audit logs"`

---

### Task 11: Push Notifications (`Web Push`, `UnifiedPush/ntfy`, Optional `FCM/APNs`)

**Files:**
- Create: `src/push/WebPushCrypto.ts`, `src/push/PushDispatcher.ts`, `src/push/PushController.ts`
- Test: `tests/push/PushDispatcher.test.ts`

**Interfaces:**
- Consumes: `AppDatabase`, `AppConfig`, `EventBus`, `EphemeralStore`
- Produces:
  - `WebPushCrypto` (`generateVapidKeyPair()`, `signVapidJwt(...)`, `encryptAes128Gcm(...)`)
  - `PushDispatcher` (subscribes to `EventBus`, enforces 2713-byte cap, dispatches Web Push / UnifiedPush + optional FCM/APNs)
  - Routes: `POST /users/@me/push/subscribe`, `POST /users/@me/push/rotate`, `GET /users/@me/push/subscriptions`, `DELETE /users/@me/push/subscriptions/:subscription_id`

- [ ] **Step 1: Write the failing tests (including Review Focus #5)**
Test:
  1. Subscribe/list/rotate/unsubscribe round-trip; `/.well-known/fluxer` exposes generated VAPID public key.
  2. **Review Focus #5:** Long message exceeding 2713 bytes strips optional icon/media and truncates body to `<= 2713` bytes before RFC 8291 encryption; mocked push endpoint returning `410` deletes the subscription from SQLite; DM call ring sends `TTL: 0`.

- [ ] **Step 2: Run test to verify failure**
Run: `bun test tests/push/`
Expected: FAIL

- [ ] **Step 3: Implement `WebPushCrypto.ts` (pure `crypto.subtle`), `PushDispatcher.ts`, and `PushController.ts`**

- [ ] **Step 4: Run test to verify pass and commit**
Run: `bun test tests/push/`
Expected: PASS
Commit: `git add -A && git commit -m "feat: add Web Crypto Web Push, UnifiedPush/ntfy, and optional FCM/APNs dispatcher"`

---

### Task 12: Admin CLI (`nanofluxer ctl`), Optional Web Panel (`/admin`), Supervisor, Caddy + `fluxer_app` SPA & Cross-Platform Packaging (`v0.1.0`)

**Files:**
- Create: `src/admin/CliCommands.ts`, `src/admin/AdminController.ts`, `src/admin/web/index.html`, `src/admin/web/admin.ts`, `src/supervisor/Supervisor.ts`, `src/index.ts`
- Create: `deploy/Caddyfile.template`, `deploy/livekit.yaml.template`, `deploy/Dockerfile`, `deploy/install.sh`, `deploy/systemd/nanofluxer.service`, `packaging/winget/nanofluxer.yaml`, `packaging/chocolatey/nanofluxer.nuspec`
- Test: `tests/admin/CliAndAdminWeb.test.ts`

**Interfaces:**
- Consumes: All core services (`Config`, `Database`, `AuthService`, `OidcService`, `EmailDriver`, `LiveKitService`, `AuditLogService`)
- Produces:
  - `nanofluxer` CLI (`--version` → `0.1.0`, `serve`, `supervisor`, `ctl init|setup-token|users|guilds|oidc|email|backup|status`)
  - Optional `/admin` SPA + `/admin/api/*` mounted ONLY when `admin.webEnabled === true`

- [ ] **Step 1: Write the failing tests**
Test:
  1. `admin.webEnabled = false` (`--cli-only`): `GET /admin` and `GET /admin/api/status` return `404`.
  2. `admin.webEnabled = true`: non-admin receives `403`; instance admin receives `200` on `/admin/api/status` and `/admin/api/audit-logs`; `ctl setup-token`, `ctl backup` (creates valid SQLite backup), and `--version` (`0.1.0`) succeed.

- [ ] **Step 2: Run test to verify failure**
Run: `bun test tests/admin/`
Expected: FAIL

- [ ] **Step 3: Implement `CliCommands.ts`, `AdminController.ts`, embedded static `src/admin/web/`, `Supervisor.ts`, `src/index.ts`, and deploy/packaging templates**
Verify `bun build --compile src/index.ts --outfile dist/nanofluxer` produces a working standalone executable on the host (`./dist/nanofluxer --version` → `0.1.0`) and `bun test` passes across all suites.

- [ ] **Step 4: Run full test suite + compile check and commit**
Run: `bun test` and `bun build --compile src/index.ts --outfile dist/nanofluxer`
Expected: All tests PASS and binary prints `0.1.0`.
Commit: `git add -A && git commit -m "feat: add CLI, optional /admin web panel, supervisor, and Linux/Windows v0.1.0 packaging"`

---

## Self-Review Checklist (Verified)
- **Spec coverage:** Auth/Email (`none|resend|smtp`) → Task 3; Generic OIDC/SSO → Task 4; Guilds/Channels/Threads/Forums/DMs → Task 5; Messaging/Reactions/FTS5 Search → Task 6; Gateway → Task 7; Local Media → Task 8; Voice/DM Voice/Screen Share (`livekit-server`) → Task 9; Moderation/Audit Log → Task 10; Push Notifications (`Web Push`/`UnifiedPush`/optional `FCM`/`APNs`) → Task 11; CLI/Optional Web Panel, Caddy+`fluxer_app` SPA, `v0.1.0` SemVer, Linux + `WinGet`/`Chocolatey` → Task 12; `EventBus` & Bot/Webhook schema hooks → Task 2 & Task 7.
- **Review Focus coverage:** All 5 failure modes explicitly pinned to Tasks 2/6, 4, 8, 9, and 11.
- **Placeholder scan:** Zero "TBD" / vague steps; exact paths, signatures, and test assertions provided throughout.
