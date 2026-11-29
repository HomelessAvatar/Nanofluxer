# Nanofluxer Server Design Document (`v0.1.0`)

**Date:** 2026-11-30  
**Project Name:** **Nanofluxer** (`nanofluxer`)  
**Version:** `0.1.0` (SemVer)  
**License:** AGPLv3  
**Status:** Ready for User Approval  
**Target Compatibility:** Official `fluxer_app` clients (Web SPA served on `/` + Desktop) via `fluxerapp/fluxer` API & Gateway contracts

---

## 1. Intent & Why

The official self-hosted **Fluxer** stack (`fluxerapp/fluxer`) uses a supervisor (`fluxerd`) that orchestrates 7+ separate services and runtimes simultaneously: Node.js/TypeScript (`fluxer_api`), Erlang/OTP (`fluxer_gateway`), PostgreSQL, Meilisearch, NATS, Valkey/Redis, SeaweedFS/S3, LiveKit, Caddy, and Rust helper services (`fluxer_media_proxy`, `fluxer_unfurl`). Because of this multi-runtime footprint, the official documentation specifies a **2 GB minimum RAM** requirement (~550 MiB idle; `rexctl` warns below 3.5 GiB and refuses to start below 1.5 GiB).

**Intent:** Design and build **`Nanofluxer`** (`nanofluxer`), an ultra-lightweight, `fluxer_app`-compatible server starting at `v0.1.0` that collapses the heavy multi-process backend into a single compiled Bun binary backed by SQLite, while retaining official `livekit-server` for WebRTC voice/video/screen-sharing and Caddy for edge TLS/reverse proxying.

**Why:** Enable individuals, friend groups, and small-to-medium communities to self-host a Fluxer-compatible platform on low-memory VPSs (~512 MB–1 GB instances, targeting ~85–145 MB idle and ~180–280 MB under active voice/screen-share load without enforcing a brittle hard 256 MB cap) with minimal operational overhead.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
1. **Drop-in `fluxer_app` Client Compatibility:** Conform to `fluxerapp/fluxer` `packages/schema`, `fluxer_api` (`/v1/...`, `/.well-known/fluxer`), and `fluxer_gateway` WebSocket contracts so official web/desktop `fluxer_app` clients connect without modification.
2. **Ultra-Lightweight Process Consolidation:** Replace Node.js API, Erlang Gateway, PostgreSQL, Valkey/Redis, NATS, Meilisearch, and SeaweedFS with:
   - **`nanofluxer`** (`bun build --compile` single executable): REST API, WebSocket Gateway, in-memory ephemeral state & `EventBus`, SQLite (WAL + FTS5), local presigned media storage, CLI, and optional Admin Web UI.
   - **`livekit-server`** (official Go binary): Voice, DM voice calls, and 1080p screen sharing.
   - **`caddy`** (official Go binary): Auto-TLS, edge reverse proxy, static `fluxer_app` web SPA hosting on `/`, and static/media routing.
   - **Built-in Web Client (`fluxer_app` SPA):** Official React SPA built as static assets and served directly from `/` by Caddy (near-zero server RAM/CPU overhead and same-origin execution with zero CORS complexity).
3. **Must-Have Features in `v0.1.0`:**
   - **Identity & Auth:** Email/password accounts + optional transactional email (`none` | `resend` | `smtp`) for verification & password reset + Generic OIDC/SSO (`/.well-known/openid-configuration`, compatible with Authelia, Authentik, Keycloak).
   - **DMs & Group DMs:** Text messaging, replies, reactions (Unicode), typing indicators, attachments, and **DM / Group DM Voice & Screen Share**.
   - **Guilds, Channels, Threads & Forums:** `GUILD_TEXT` (0), `GUILD_VOICE` (2), `GUILD_CATEGORY` (4), `GUILD_ANNOUNCEMENT` (5), Threads (10, 11, 12), Forum & Media channels (15, 16), role hierarchy, and category/channel permission overwrites.
   - **Voice & Screen Share:** Simulcast (temporal layers preferred for screen share sharpness), Dynacast (`dynacast: true`), and Adaptive Stream support via `livekit-server`.
   - **Advanced Moderation & Audit Log:** Kick, Ban (with message purge window), Timeout, Bulk Message Delete, Slowmode, and queryable `audit_logs` (`GET /guilds/{id}/audit-logs` with `X-Audit-Log-Reason` support).
   - **Full-Text Message Search:** Powered by **SQLite FTS5** inside the main database (zero extra daemon RAM).
   - **Selectable Admin Interface:** Installer/runtime configuration lets operators choose **CLI-only** (`nanofluxer ctl ...`) or **CLI + Web Panel** (served behind Caddy at `/admin`).
   - **v2 Readiness for Bots & Webhooks:** In-process `EventBus`, `actor_type` awareness, gateway session intent boundaries, and forward-compatible schema hooks so bots and webhooks can be added cleanly in future releases.
   - **Push Notifications (`v0.1.0`):** Built-in **Web Push** (RFC 8291 `aes128gcm` + RFC 8292 VAPID, supporting browser web push and Android **UnifiedPush/ntfy** out of the box) plus optional **FCM / APNs / APNs VoIP** dispatchers when operator credentials are configured.
   - **SemVer Versioning & Cross-Platform Packaging:** Starting at `0.1.0` across binary `--version`, metadata endpoints, and SQLite migrations; distributed for Linux (Docker, systemd/install script) and Windows (`WinGet` / `Chocolatey` packages bundling `nanofluxer.exe`, `caddy.exe`, `livekit-server.exe`, and `web/` static assets), published as an open-source **AGPLv3** GitHub repository.

### Non-Goals (`v0.1.0`)
- Multi-node horizontal clustering, Cassandra, distributed NATS, or Redis HA.
- Custom Guild Emojis & Stickers (`expressions` / emoji cloning) — standard Unicode emoji reactions only in v1; deferred to v2.
- Link unfurling scraper (`fluxer_unfurl`) and external GIF search proxy — deferred to v2.
- Active Bot runtime / Webhook HTTP dispatcher execution — architectural hooks only in v1; execution deferred to v2.
- Direct built-in social OAuth provider buttons (Google, Twitch, Steam, Battle.net, X) — deferred or handled externally through an OIDC broker like Authelia/Keycloak in v1.

### Anti-Goals
- **Re-implementing a WebRTC SFU in `v0.1.0`:** Do not replace `livekit-server` with an experimental Rust/JS SFU (`livekit-rs`/`str0m`); screen sharing, NAT/TURN recovery, and LiveKit client SDK compatibility are too critical to risk.
- **Changing `fluxer_app` wire contracts:** Never alter API/Gateway payloads away from what `fluxer_app` expects.
- **Requiring external S3/DB containers:** No SeaweedFS, Garage, Postgres, Valkey, or Meilisearch required in the default deployment.

---

## 3. Constraints

- **Wire Compatibility:** Must adhere to `fluxerapp/fluxer` REST & Gateway schemas (`packages/schema`), including Snowflake IDs, HTTP error codes, `/.well-known/fluxer`, and LiveKit token/server URL responses.
- **License (AGPLv3):** `Nanofluxer` is licensed under **AGPLv3**, matching `fluxerapp/fluxer`. This allows direct reuse/adaptation of `packages/schema` Zod validators, permission bitfields, Gateway opcodes, wire constants, and building/bundling the official `fluxer_app` web SPA.
- **Storage Locality:** SQLite WAL mode requires a local filesystem (Linux SSD/NVMe with ext4/XFS/Btrfs, or local NTFS on Windows); network filesystems (NFS/SMB) are unsupported for the database file.
- **Networking / Ports:** Caddy binds public `:80` / `:443`; `livekit-server` requires direct media ports matching official Fluxer (`7881/tcp` ICE/TCP and `7882/udp` muxed WebRTC UDP) reachable by clients. *(Builder Call: Match official Fluxer's `7881/tcp` + `7882/udp` defaults in `v0.1.0` rather than multiplexing TURN/TLS on `:443` with Caddy L4; optional TURN/TLS on `:5349` remains a pure deployment config option in `livekit-server`.)*
- **Hard 256 MB Limit Relaxed:** Target ~85–145 MB idle and ~180–280 MB under active 1080p screen share load; do not artificially throttle LiveKit buffers to force a hard <256 MB cap at the expense of call quality.

---

## 4. Approaches Considered

1. **Approach 1 (Selected): Bun (`bun build --compile`) + SQLite + Official `livekit-server` (Go) + Caddy**
   - *Architecture:* Single compiled TypeScript/Bun binary for API + Gateway + local media + CLI/Admin UI, paired with `livekit-server` and `caddy`.
   - *Trade-offs:* Reuses TypeScript ecosystem (`packages/schema` types, `arctic`/OIDC, `bun:sqlite`, `uSockets` WebSockets), delivers fastest path to `v0.1.0`, guarantees 100% LiveKit voice/screen-share stability. Uses slightly more RAM than Rust (~85–145 MB idle; ~180–280 MB active load), which comfortably meets the user's relaxed footprint goal.
2. **Approach 2: Rust (Axum + Tokio + SQLite) + Official `livekit-server` (Go) + Caddy**
   - *Trade-offs:* Lower RAM (~60–150 MB) and zero SFU risk, but requires rewriting 100% of `fluxer_api`, permissions, threads/forums, audit logs, and `fluxer_gateway` from TypeScript/Erlang into Rust (3x–4x engineering effort).
3. **Approach 3: Full Single-Binary Rust (`livekit-rs` / `str0m` SFU) + SQLite + Caddy**
   - *Trade-offs:* Lowest RAM (~35–140 MB) and drops Go SFU binary, but community Rust SFUs (`livekit-rs`, `mediacore`) carry substantial compatibility and debugging risk across LiveKit SDK updates, NAT recovery, E2EE, and screen-share BWE/Dynacast edge cases.

**Decision:** Approach 1 selected by the user.

---

## 5. System Architecture (`v0.1.0`)

### 5.1 Process Topology & Reverse Proxy Routing (Caddy)
Three lightweight processes managed via a single container entrypoint / systemd unit / lightweight `nanofluxer supervisor` mode:

| Process | Role | Loopback Bind | Estimated Idle RAM |
| :--- | :--- | :--- | :--- |
| `caddy` | Edge TLS, reverse proxy, static `fluxer_app` SPA, optional media static serving | `:80`, `:443` (public) | ~15–25 MB |
| `nanofluxer` | Compiled Bun binary: API, Gateway, SQLite, Media Endpoint, Push, Email, CLI/Web Admin | `127.0.0.1:18080` | ~40–70 MB |
| `livekit-server` | Official Go SFU for Voice, Video, Screen Share | `127.0.0.1:17880` (+ public RTC TCP/UDP) | ~30–50 MB |

**Caddy Routing Rules:**
- `/.well-known/fluxer`, `/api/*` (or `/v1/*` per `fluxer_app` discovery), `/auth/callback` → `127.0.0.1:18080`
- `/gateway` (WebSocket upgrade) → `127.0.0.1:18080`
- `/livekit/*` (WebSocket/HTTP signaling) → `127.0.0.1:17880`
- `/media/upload/*` → `127.0.0.1:18080` (HMAC-verified streaming upload to disk)
- `/media/files/*` → `127.0.0.1:18080` (or Caddy `file_server` when `media.public_caddy_serve` is enabled; `nanofluxer` streaming by default for HMAC-signed read security)
- `/admin/*` → `127.0.0.1:18080` (registered only when Web Admin mode is enabled)
- `/*` (fallback) → Caddy `file_server` serving static `fluxer_app` SPA (`web/dist`, `try_files {path} /index.html`, gzip/zstd compressed, ~0–5 MB RAM overhead)

### 5.2 Core Subsystems inside `nanofluxer`

#### A. Data Layer: SQLite (WAL) + FTS5
- Opened via `bun:sqlite` with:
  - `PRAGMA journal_mode = WAL;`
  - `PRAGMA synchronous = NORMAL;`
  - `PRAGMA foreign_keys = ON;`
  - `PRAGMA busy_timeout = 5000;`
- **Search:** `messages_fts` virtual table using SQLite **FTS5**, kept synchronized via transactional insert/update/delete statements (or SQLite triggers) to support guild/channel/DM message search without Meilisearch.
- **Migrations:** Forward-only SQL migrations (`0001_init.sql`, ...) tracked in `_migrations` with SemVer-aligned schema tracking.

#### B. Ephemeral State & In-Process `EventBus` (Replacing Valkey & NATS)
- **`EphemeralStore`:** In-memory `Map` + TTL cleanup timers for:
  - User presence & custom status
  - Typing indicators (auto-expire after timeout)
  - Active voice states (`guild_id` / `channel_id` → participants)
  - Rate-limit token buckets
  - Short-lived OIDC `state` + PKCE `code_verifier` tokens (5–10 min TTL)
- **`EventBus`:** Typed in-process pub/sub emitter decoupling HTTP mutation handlers from WebSocket Gateway fan-out:
  - Emits domain events (`MESSAGE_CREATE`, `MESSAGE_UPDATE`, `MESSAGE_DELETE`, `THREAD_CREATE`, `THREAD_UPDATE`, `THREAD_DELETE`, `GUILD_MEMBER_ADD`, `VOICE_STATE_UPDATE`, `AUDIT_LOG_ENTRY_CREATE`, etc.).
  - `GatewayDispatcher` and `PushDispatcher` subscribe to deliver live WebSocket events and offline/call-ring push notifications.
  - Designed with an `EventSubscriber` interface so a future `v0.2+` Webhook Dispatcher and Bot Gateway fan-out plug in without refactoring API controllers.

#### C. Authentication, Generic OIDC/SSO & Optional Transactional Email
- **Local Auth:** Email + Password hashed with `Bun.password` (`argon2id`), issuing Fluxer-compatible session/JWT tokens.
- **Transactional Email (`EmailDriver`):** Configurable via `email.driver` (`none` | `resend` | `smtp`):
  - `none` (default): Zero email overhead; verification skipped/auto-verified unless invite/SSO rules restrict signup.
  - `resend` (or compatible HTTP email APIs): Zero-dependency `fetch()` call to provider HTTPS API (`~0 MB` RAM, compiles cleanly with `bun build --compile`).
  - `smtp`: Lightweight Bun-native/pure-ESM SMTP client (`Bun.connect` TLS/STARTTLS) rather than legacy Node `nodemailer` (which has dynamic-require bundling issues with `bun build --compile`).
  - Powers optional email verification, password reset tokens (hashed in SQLite with short TTL & rate limits), and CLI/Admin test commands (`nanofluxer ctl email test`).
- **Generic OIDC/SSO (`/.well-known/openid-configuration`):**
  - Unmodified `fluxer_app` natively supports self-hosted OIDC/SSO (discovered via `/.well-known/fluxer` and `/v1/auth/...`, with `/auth/callback` handling redirect codes for both web and desktop clients, including SSO-only mode).
  - Configurable via Web Admin or CLI (`issuer_url`, `client_id`, `client_secret`, optional `auto_register`, `allowed_domains`, `sso_only`).
  - Supports PKCE + `state` verification using standard Web `fetch` (zero heavy OIDC daemon), mapping `email`, `email_verified`, and `sub` claims seamlessly from Authelia, Authentik, or Keycloak.
  - External identities stored in `user_oidc_links (user_id, issuer, subject)` with safe account linking (explicit authenticated link or verified-email policy controlled by config, preventing silent account takeover).

#### D. Guilds, Channels, Threads, Forums & Permissions
- **Supported Channel Types:**
  - `0` (`GUILD_TEXT`), `1` (`DM`), `2` (`GUILD_VOICE`), `3` (`GROUP_DM`), `4` (`GUILD_CATEGORY`), `5` (`GUILD_ANNOUNCEMENT`)
  - `10` (`ANNOUNCEMENT_THREAD`), `11` (`PUBLIC_THREAD`), `12` (`PRIVATE_THREAD`)
  - `15` (`GUILD_FORUM`), `16` (`GUILD_MEDIA`)
- **Permissions Engine:** Discord/Fluxer-style 64-bit (`BigInt`) permission bitfield evaluator:
  - Base `@everyone` role + assigned member roles + category/channel `permission_overwrites` (`allow`/`deny` for roles & members) + `ADMINISTRATOR` bypass.
  - Thread permission inheritance from parent text/forum/media channel, plus `MANAGE_THREADS`, `CREATE_PUBLIC_THREADS`, `CREATE_PRIVATE_THREADS`, `SEND_MESSAGES_IN_THREADS`.
- **Forum & Thread Features (`v0.1.0`):**
  - Thread creation from message (`startThread`) or standalone forum post (with `forum_tags`), `auto_archive_duration`, `locked`/`archived` states, active/archived thread listing, and Gateway sync events (`threadCreate`, `threadUpdate`, `threadDelete`).

#### E. Voice, DM Voice & Screen Sharing (`livekit-server`)
- **Flow:**
  1. Client initiates voice join (Guild voice channel or DM/Group DM call) via Gateway/API.
  2. `nanofluxer` verifies channel permissions or DM membership, updates `EphemeralStore` voice state, broadcasts `VOICE_STATE_UPDATE` over Gateway, and generates a signed LiveKit JWT (`roomJoin: true`, participant identity, room name = `guild:{id}:ch:{id}` or `dm:{channel_id}`, audio/video/screen publish grants).
  3. `nanofluxer` returns `server_url` (`wss://<domain>/livekit`) and `participant_token` to `fluxer_app`.
  4. `fluxer_app` connects directly to `livekit-server` via Caddy.
- **Screen Share & Quality Settings:**
  - `livekit-server` configured with `dynacast: true`.
  - Recommended client/room defaults prefer temporal simulcast layers for screen share tracks so text remains sharp while framerate adapts under bandwidth constraints.
  - Empty room webhook/polling cleanup ensures `EphemeralStore` clears stale voice states if a client disconnects abruptly.

#### F. Local Media & Attachment Pipeline (`StorageDriver`)
- **Interface:** Abstract `StorageDriver` interface (`createUploadTarget`, `writeStream`, `openReadStream`, `deleteObject`) with `LocalStorageDriver` as the `v0.1.0` default (leaving S3/Garage pluggable in the future).
- **Upload Flow (`fluxer_app` compatible):**
  1. `POST /channels/{channel_id}/attachments` creates pending attachment metadata and returns an HMAC-SHA256 signed local upload URL (`/media/upload/{attachment_id}?exp=...&sig=...`).
  2. Client streams binary `PUT` directly to `/media/upload/...`; `nanofluxer` validates HMAC, enforces `max_file_size`, and streams bytes directly to `<data_dir>/media/...` without buffering the whole file in RAM.
  3. `POST /channels/{channel_id}/attachments/complete` verifies file presence/size/MIME and marks the attachment finalized.
  4. `POST /attachments/refresh-urls` re-signs read URLs if signed attachment access is enabled.
- **Image Handling:** In `v0.1.0`, validate MIME/magic bytes and serve original files cleanly via streaming/range requests (no heavy `sharp`/`libvips` daemon cache; optional lightweight thumbnail generation can be added behind a strict memory cap if needed later).

#### G. Advanced Moderation & Audit Log
- **Moderation Actions:** Kick, Ban (with optional `delete_message_seconds`), Unban, Timeout (`communication_disabled_until`), Channel Slowmode (`rate_limit_per_user`), Bulk Message Delete, Message Pin/Unpin, Member Role updates, Channel/Permission overwrite edits.
- **Audit Log (`audit_logs` table):**
  - Captures `id`, `guild_id`, `actor_id`, `actor_type` (`user` | `system` | future `bot`), `action_type`, `target_id`, `target_type`, `changes_json`, `reason` (from `X-Audit-Log-Reason` header or body), `created_at`.
  - Exposed via `GET /guilds/{guild_id}/audit-logs` gated by `VIEW_AUDIT_LOG`, with filtering by `user_id`, `action_type`, and pagination (`before`/`limit`).

#### H. Administration: Selectable CLI or Web Panel
- **CLI (Always Available):** `nanofluxer ctl ...`
  - `init` / `setup-token` (claim first instance admin)
  - `users` (create, promote/demote instance admin, disable, reset password)
  - `guilds` (list, inspect, delete)
  - `oidc` (configure/test `/.well-known/openid-configuration`)
  - `email` (configure/test `resend` or `smtp`)
  - `backup` (safe SQLite `.backup` online snapshot + media tarball)
  - `status` (RAM, SQLite size, active Gateway sockets, LiveKit rooms)
- **Optional Web Panel (`admin.web_enabled` config / `--admin-web` install flag):**
  - Served at `/admin` through Caddy only when enabled.
  - Built as a tiny pre-bundled static frontend embedded inside the `nanofluxer` binary (`bun build --compile`) talking to `/admin/api/*` (protected by instance-admin session + CSRF protection).
  - Covers: Instance health/RAM/LiveKit rooms, OIDC/SSO settings, Email driver settings, Push VAPID/FCM/APNs status, user & guild moderation/inspection, audit log viewer, and invite/registration policy (`open` | `invite_only` | `sso_only`).
  - When disabled (`--cli-only`), `/admin` routes are not mounted and zero UI state is held in memory.

#### I. `v0.2+` Extensibility Hooks (Bots & Webhooks)
- `EventBus` emits all gateway-relevant events with a uniform envelope.
- `users` table / `Session` context distinguishes `is_bot` and `intents` bitmask (default `0` / disabled in `v0.1.0`).
- Database schema includes forward-compatible `webhooks` and `bot_applications` tables (or clean reserved migration slot) and `audit_logs.actor_type` already accommodates bots/webhooks.

#### J. SemVer Lifecycle & Windows Packaging (`WinGet` / `Chocolatey`)
- **SemVer (`0.1.0`):** `Nanofluxer` starts at `0.1.0` (`0.1.x` for bugfixes, `0.2.0` for bots/webhooks/custom emojis, `1.0.0` once full protocol parity and upgrade stability are established). REST endpoint versioning (`/v1/...`) tracks the Fluxer wire contract independently of the server SemVer.
- **Windows Distribution (`WinGet` / `Chocolatey`):**
  - Cross-compiled `nanofluxer.exe` (`bun build --compile --target=bun-windows-x64`) bundled with official Windows x64 `caddy.exe`, `livekit-server.exe`, and `web/` static `fluxer_app` assets.
  - Packaged with a `nanofluxer` supervisor/service command (supporting foreground run or Windows Service installation via `sc.exe` / WinSW) plus WinGet manifest (`winget-pkgs` format) and Chocolatey `.nuspec` scripts. Note: binding `:80`/`:443` via Caddy on Windows requires elevated/URL-ACL permissions or running behind local dev ports (`:8080`).

#### K. Push Notifications (`Web Push`, `UnifiedPush/ntfy`, Optional `FCM/APNs`)
- **Zero-Daemon `PushDispatcher` (`~0–2 MB` RAM):** Subscribes to `EventBus` for offline/unfocused DMs, mentions, and DM voice call rings (`ttl = 0` for call rings; `ttl = 86400` for standard notifications/clears).
- **Web Push & UnifiedPush (`v0.1.0` Zero-Config):**
  - Auto-generates ECDSA P-256 VAPID keys on first boot (persisted in SQLite/secrets).
  - Encrypts payloads using **Web Crypto (`crypto.subtle`) + `fetch()`** (RFC 8291 `aes128gcm` + RFC 8292 VAPID) — avoiding legacy Node `web-push` (`createECDH`/`https`) which breaks `bun build --compile`.
  - Works out of the box for browser `fluxer_app` Web Push and OSS Android **UnifiedPush / ntfy** (`android_unified_push`) endpoints.
- **Native Mobile (`android_fcm`, `ios_apns`, `ios_apns_voip`):**
  - Registration endpoints store device tokens cleanly in SQLite (`push_subscriptions`).
  - Optional HTTP/2 FCM & APNs/PushKit dispatchers activate when operator credentials are supplied (note: official store-signed Fluxer mobile apps carry upstream Fluxer bundle IDs, so direct FCM/APNs delivery applies to custom-signed mobile builds or operator-configured credentials, whereas UnifiedPush/Web Push works universally).
- **Payload Budget:** Enforces Fluxer's **2713-byte** JSON limit by stripping media/icons and truncating body text when needed.

---

## 6. What's Left to the Builder

1. **Exact `fluxerapp/fluxer` Wire Inspection:** Clone/inspect `fluxerapp/fluxer` (`packages/schema`, `fluxer_api`, `fluxer_gateway`, `fluxer_app`) to lock down exact endpoint paths, JSON payload shapes, error code enums, Snowflake epoch/format, Gateway opcodes/close codes, and the exact voice/LiveKit token response expected by `fluxer_app` (including DM voice call start/ringing/leave flows).
2. **HTTP/WebSocket Router Selection:** Choose between raw `Bun.serve` + thin typed router or a lightweight Bun-native router (e.g., Hono) that preserves `uSockets` WebSocket performance and clean middleware/permission guards.
3. **Exact SQLite Schema DDL & FTS5 Tuning:** Design tables, compound indexes (channel message pagination by Snowflake ID, audit log filters, thread lists), and FTS5 tokenizer setup.
4. **LiveKit Integration Mode:** Finalize whether `nanofluxer` includes an optional lightweight `--supervisor` subcommand to spawn `livekit-server` + `caddy` alongside Docker/systemd templates, and choose between LiveKit webhook callback vs periodic room check for stale voice state cleanup.
5. **Admin Web UI Tech Choice:** Select minimal static frontend stack (e.g., Preact/Vanilla TS/HTMX bundled into the compiled Bun binary) for the optional `/admin` panel.
6. **Packaging & Release Artifacts:** Create `Dockerfile` (multi-stage building `fluxer_app` SPA + `nanofluxer`, bundling `livekit-server` and `caddy`), `systemd` unit files, interactive install script offering **Web Panel vs CLI-only** selection, Windows distribution bundles + `WinGet` manifest + `Chocolatey` `.nuspec`, `AGPLv3` `LICENSE`, and SemVer `0.1.0` GitHub release workflow.

---

## 7. Builder Decisions Made (For Your Review)
- **Builder Call (Media Read Security):** Default `/media/files/*` to `nanofluxer` HMAC-verified streaming (with `Cache-Control` + `ETag` + `Range` support) so private guild/DM attachments cannot be guessed across channels, with an optional `media.public_caddy_serve` config flag if operators prefer zero-copy Caddy `file_server` performance for public instances.
- **Builder Call (Registration & Email Policy):** Support configurable registration modes (`open`, `invite_only`, `sso_only`) and `email.driver` (`none` | `resend` | `smtp`); email verification & password reset flows activate cleanly whenever `email.driver != "none"`.
- **Builder Call (WebRTC Ports / NAT):** Match official Fluxer's `7881/tcp` + `7882/udp` defaults in `v0.1.0` rather than adding Caddy L4 `:443` TURN multiplexing; optional TURN/TLS on `:5349` remains a pure `livekit-server` deployment config option.
- **Builder Call (Web SPA Origin Configuration):** Serve `fluxer_app` static SPA from `/` on the same origin as the API/Gateway/LiveKit via Caddy, eliminating cross-origin CORS complexity and injecting the instance API base from `window.location.origin` / `/.well-known/fluxer`.
