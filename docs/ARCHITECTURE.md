# Architecture

Nanofluxer is a single-process, single-binary TypeScript server built on **Bun**, **Hono**, and **SQLite** (`bun:sqlite`). It replaces the multi-service distributed architecture of the official Fluxer backend with a self-contained node while remaining wire-compatible with official Fluxer clients.

## High-Level Runtime Topology

```text
Fluxer Clients (Web via fluxer-app-proxy / Desktop / Android)
        |
        v
  Reverse Proxy (Caddy / Nginx)
   |-- /.well-known/fluxer, /v1/*, /api/*, /media/*, /admin*, /gateway -> Nanofluxer (:18080)
   |-- /livekit* -----------------------------------------------------> LiveKit SFU (:17880)
   +-- /* (SPA fallback) ---------------------------------------------> fluxer-app-proxy (:18081)
```

Inside the Nanofluxer binary (`src/index.ts`):
- `Bun.serve` handles both HTTP requests (delegated to the Hono app from `src/app.ts`) and WebSocket upgrades on `/gateway` (handled by `GatewayServer`).
- All domain mutations emit typed events on the in-process `EventBus` (`src/runtime/EventBus.ts`).
- `GatewayServer` and `PushDispatcher` subscribe to `EventBus` to fan out real-time WebSocket frames and push notifications without an external message broker.

## HTTP Layer (`src/app.ts`)

- All API controllers are registered on a shared Hono router (`routes`), which is mounted at **both** `/v1` and `/` (`app.route('/v1', routes); app.route('/', routes);`).
- Global middleware runs `createAuthMiddleware(authService)` (`src/auth/AuthMiddleware.ts`), which parses `Authorization` headers (`flx_...`, `Bearer ...`, `Bot ...`) and populates `user`, `authSession`, `authToken`, and `authTokenType` on Hono context.
- Errors are normalized through `errorHandler` and `notFoundHandler` (`src/core/Errors.ts`) into Fluxer-compatible JSON error envelopes.
- **Route precedence rule:** Static routes (for example `/guilds/:guild_id/roles/hoist-positions`, `/oauth2/applications/@me`, `/guilds/:guild_id/members/@me`) must be registered before parameterized siblings (`/:role_id`, `/:application_id`, `/:user_id`) so Hono does not shadow them.

## Module Layout (`src/`)

| Directory | Responsibility |
| --- | --- |
| `src/admin/` | Embedded `/admin` web SPA (`src/admin/web/`), `/admin/api/*` endpoints, and `nanofluxer ctl` CLI commands. |
| `src/assets/` | Embedded brand assets (`src/assets/brand/*`) served at `/brand/*` and `/favicon.ico`. |
| `src/auth/` | Local auth (`argon2id` via `Bun.password`), sliding 30-day sessions, OIDC SSO (`OidcService.ts`), TOTP + WebAuthn MFA (`MfaService.ts`). |
| `src/config/` | Typed environment/CLI config loader (`Config.ts`) and version constant. |
| `src/core/` | Protocol constants (`ChannelTypes`, `PermissionBits`, `GatewayOpcodes`, `APIErrorCodes`), Snowflake ID generator, error classes, `SafeFetch.ts` (the only way to fetch addresses chosen by users; refuses private networks). |
| `src/db/` | SQLite wrapper (`Database.ts`) with WAL mode, foreign keys, `writeTransaction`, and ordered SQL migrations (`src/db/migrations/0001`..`0009`). |
| `src/ecosystem/` | Guild discovery, OAuth2 applications & authorizations, bot accounts (`BotService.ts`), webhooks, Klipy GIF search (`GifService.ts`), favorite memes, user connections, entrance sounds, mobile device registration, experiments stub. |
| `src/email/` | Pluggable email drivers (`none`, `smtp`, `resend`) for verification, password resets, and sudo email codes. |
| `src/gateway/` | Real-time WebSocket Gateway v1 (`GatewayServer.ts`, `GatewayController.ts`), `zstd-stream` compression, `READY`/`RESUME` replay, presence, lazy guild lists, voice state hooks. |
| `src/guild/` | Guilds, channels, categories, channel/role position reordering, threads/forums/tags, invites, vanity URLs, DMs, `members-search`. |
| `src/instance/` | `/.well-known/fluxer` discovery, `/_health`, `/brand/*`, runtime instance settings (`instance_config`). |
| `src/media/` | Streaming `PUT /media/upload/:id`, presign/complete/abort flows, HMAC-signed URL refresh, range-capable file serving, picture processing (`AssetService.ts`), link previews (`LinkPreviewService.ts`), signed proxy for remote pictures (`ExternalMediaService.ts`). |
| `src/message/` | Message CRUD, bulk fetch/delete, attachments, reactions, pins, read-state acks, typing indicators, announcement following and publishing (`AnnouncementService.ts`). |
| `src/moderation/` | Bans, kicks, audit logs (`X-Audit-Log-Reason`), user reports. |
| `src/permissions/` | Bitfield permission calculator (`Permissions.ts`) supporting guild owner, `@everyone`, role allow-over-deny, category/channel overwrites, and thread inheritance. |
| `src/push/` | VAPID key management, RFC 8291 `aes128gcm` Web Push encryption, 2713-byte payload truncation, UnifiedPush/ntfy, optional FCM/APNs. Recipients are filtered by channel access, blocks, and their notification settings. |
| `src/runtime/` | In-process `EventBus` and `EphemeralStore` (presence, typing TTL, active voice states, rate limits, single-use OIDC/flow state). |
| `src/search/` | SQLite FTS5 full-text message search (`messages_fts`) with guild/channel/author filters. |
| `src/social/` | Relationships (friends/blocks), direct message policy (`DirectMessagePolicy.ts`), pinned DMs, saved messages, mentions, username checks, data harvest export. |
| `src/storage/` | Local filesystem attachment storage driver (`LocalStorageDriver`). |
| `src/supervisor/` | Config generators for LiveKit (`livekit.yaml`) and Caddy (`Caddyfile`). |
| `src/voice/` | LiveKit room token minting (HS256 JWT with 4K 120fps screen share/camera grants), DM call ringing/state, stream previews, LiveKit webhook verification, participant eviction. |

## Persistence & Ephemeral State

- **SQLite (`nanofluxer.db`):** Single file in WAL mode with foreign keys enabled. Schema is managed by sequential SQL files in `src/db/migrations/`:
  - `0001_init.sql` (core users, sessions, OIDC links, guilds, roles, channels, messages, FTS5, attachments, reactions, audit logs, push subscriptions, webhooks, bot apps, reports)
  - `0002_admin_reports.sql`
  - `0003_user_settings.sql`
  - `0004_user_guild_settings_and_notes.sql`
  - `0005_social_and_extensions.sql`
  - `0006_upstream_parity.sql`
  - `0007_account_and_webhook_state.sql` (webhook author names in history, reversible self-disable, connections reset to unverified)
  - `0008_images_and_expressions.sql` (picture hashes, stickers in messages, custom emoji reactions, followed announcement channels, bot tokens)
  - `0009_mentions_and_webhook_posts.sql` (mentions removed from the list of recent mentions, pictures of single webhook messages, forum posts owned by webhooks)
- **Backups:** Hot online backups use SQLite `VACUUM INTO` (exposed via `/admin/api/backup` and `nanofluxer ctl backup`).
- **EphemeralStore:** Volatile runtime state (presences, typing indicators, voice states, OIDC PKCE/state nonces, sudo codes) is held in memory with TTL cleanup and does not require Redis.

## Real-Time Gateway & Voice

- **Gateway (`src/gateway/GatewayServer.ts`):** Implements Fluxer Gateway v1 (`HELLO`, `HEARTBEAT`/`HEARTBEAT_ACK`, `IDENTIFY`, `READY`, `RESUME`, `PRESENCE_UPDATE`, `VOICE_STATE_UPDATE`, `LAZY_REQUEST`). Supports `compress=zstd-stream`.
- **Session binding:** `READY` includes `auth_session_id_hash` (`hashSessionId(session.id)`, base64url SHA-256), which Fluxer Web and Android match against `id_hash` from `GET /v1/auth/sessions` in the Devices / Linked devices view.
- **Voice (`src/voice/LiveKitService.ts`):** Joining a voice channel or DM call updates `EphemeralStore`, broadcasts `VOICE_STATE_UPDATE`, and sends `VOICE_SERVER_UPDATE` containing a signed LiveKit JWT (`user_<userId>_<connectionId>`) and `wss://<host>/livekit`. Closing a Gateway socket immediately evicts active voice state. Kicks, bans, timeouts, admin disconnects, and channel deletion remove the participant through the LiveKit RoomService API, and mute or permission changes are pushed with `UpdateParticipant`.
