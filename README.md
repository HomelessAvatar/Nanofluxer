<img src="src/assets/brand/logo.png" width="76" align="right" alt="Nanofluxer Logo" />

# Nanofluxer

**Nanofluxer** (`v0.3.5`) is an ultra-lightweight, single-binary **Bun + SQLite** server compatible with official [`fluxerapp/fluxer`](https://github.com/fluxerapp/fluxer) clients (`fluxer_app` Web SPA and Desktop), paired with `livekit-server` for WebRTC voice/screen sharing and `caddy` for edge TLS and static SPA serving.

> Licensed under the **GNU Affero General Public License v3.0 or later** (`AGPL-3.0-or-later`). See [LICENSE](LICENSE).

---

## Why Nanofluxer?

Nanofluxer consolidates a multi-service stack (`fluxer_api`, `fluxer_gateway`, `fluxer_push`, PostgreSQL, Valkey, NATS, Meilisearch, and SeaweedFS) into **one compiled executable** (`bun build --compile`) with zero Node-only native dependencies:

- **HTTP API & Discovery:** Hono on `Bun.serve` with `/v1/*` and `/*` route parity, `/.well-known/fluxer` (`tungsten` codename, dynamic `limits`, branding defaults), and embedded Ruby Red brand assets (`/brand/logo.png`, `/brand/icon.png`, `/brand/favicon.png`, `/brand/logo.svg`, `/favicon.ico`).
- **Database & Full-Text Search:** `bun:sqlite` in `WAL` mode (`synchronous = NORMAL`, `foreign_keys = ON`, `busy_timeout = 5000`) with FTS5 (`messages_fts`) and forward-only SQL migrations (`0001`–`0005`).
- **Real-Time Gateway:** `Bun.serve` WebSockets (`HELLO`, `HEARTBEAT`, `IDENTIFY`, `RESUME`, `PRESENCE_UPDATE`, `VOICE_STATE_UPDATE`, `LAZY_REQUEST`, `DISPATCH`) with bidirectional `compress=zstd-stream` support.
- **In-Memory Runtime:** `EphemeralStore` (presence, typing TTL, voice states, rate limits, single-use OIDC state) and typed `EventBus`.
- **Auth, Profiles & Settings:** Local Argon2id passwords, `open` / `invite_only` / `sso_only` registration modes, email verification & reset (`none` | `resend` | `smtp` via `Bun.connect`), generic OIDC/SSO with PKCE S256 & JWKS verification, persistent user settings (`/users/@me/settings`), profile editing (`PATCH /users/@me`, `GET /users/:id/profile`), per-guild notification overrides, user notes, and active session management (`/auth/sessions`).
- **Social & Account Features:** Friends & blocking (`/users/@me/relationships`), pinned DMs, saved messages, mentions, username/tag checks, and bulk self-message deletion.
- **Guilds, Threads, Forums & Extensions:** Bitfield permissions with role/member overwrites, channels (`0, 2, 4, 5, 15, 16`), threads (`10, 11, 12`), DM/Group DMs (`1, 3`), invites, slowmode, emojis, stickers, webhooks (CRUD + execution), guild discovery, OAuth2 apps, favorite memes, connections, and entrance sounds.
- **Messaging & Search:** Cursor pagination, Unicode reactions, pins, read states, and sanitized FTS5 search respecting `VIEW_CHANNEL` + `READ_MESSAGE_HISTORY`.
- **Streaming Media:** Local-disk `StorageDriver` with chunked streaming uploads/downloads, path-traversal guards, and HMAC-signed upload/read URLs.
- **Voice & DM Calls:** `LiveKitService` minting HS256 JWTs for guild voice, DM calls (`/call`, `/ring`, `/stop-ringing`), and configurable screen share up to **4K / 120 FPS** (`dynacast: true`, `7881/tcp` + `7882/udp`), with abrupt WebSocket disconnect cleanup.
- **Moderation & Audit Logs:** Kick, ban/unban (with `delete_message_seconds` purge & attachment cleanup), timeouts (`communication_disabled_until`), user reports (`POST /reports`), bulk delete, `X-Audit-Log-Reason`, and `GET /guilds/:guild_id/audit-logs`.
- **Push Notifications:** Pure `crypto.subtle` VAPID P-256 JWT + RFC 8291 `aes128gcm` Web Push, UnifiedPush/ntfy, and optional FCM/APNs adapters with 2713-byte payload enforcement, `410`/`404` cleanup, and `TTL: 0` call rings.
- **Admin CLI & Optional Web Panel (`/admin`):** `nanofluxer ctl ...` CLI and optional `/admin` v2 SPA + `/admin/api/*` (disabled by default; returns `404` unless `admin.webEnabled = true`), including Overview, System DM, Instance Settings (media limits, registration mode, branding, policies), Users, Guilds (discovery & ownership transfer), Invites, Reports, Messages, Live Voice, Bans, and Audit Logs.

---

## Quick Start

### Prerequisites
- [Bun](https://bun.sh/) `1.4.4+`
- Optional for voice/TLS in production: `livekit-server` and `caddy`

### Run from Source
```sh
bun install
bun run src/index.ts ctl init
bun run dev
```

By default, Nanofluxer listens on `http://127.0.0.1:18080`, stores SQLite data at `./data/nanofluxer.db`, and keeps `/admin` disabled (`cliOnly = true`).

### Compile Single Binary
```sh
bun run build
./dist/nanofluxer --version   # 0.3.5
```

Run the compiled binary directly:
```sh
./dist/nanofluxer ctl init --web-admin
./dist/nanofluxer serve
```

Or run the built-in supervisor (manages `nanofluxer`, `livekit-server`, and `caddy` together):
```sh
./dist/nanofluxer supervisor --config ./nanofluxer.toml
```

---

## CLI Overview

```text
nanofluxer --version
nanofluxer serve [--config <path>] [--cli-only | --web-admin] [--host <host>] [--port <port>]
nanofluxer supervisor [--config <path>] [--cli-only | --web-admin] [--no-livekit] [--no-caddy]
nanofluxer ctl <subcommand> [options]
```

Common `ctl` subcommands:
- `init` — Generate `nanofluxer.toml` and initialize the SQLite database
- `setup-token` — Generate a one-time setup token
- `status` — Show instance status and counts (`--json` supported)
- `backup <path>` — Create a consistent SQLite backup (`VACUUM INTO`)
- `users` — Manage users (`list`, `create`, `promote`, `demote`, `disable`, `enable`)
- `guilds` — Manage guilds (`list`, `delete`)
- `oidc` — Inspect or test OIDC discovery (`status`, `test`)
- `email` — Inspect or test email delivery (`status`, `test --to <email>`)

See [docs/cli-and-admin.md](docs/cli-and-admin.md) for full CLI and `/admin` web panel documentation.

---

## Documentation

- [Configuration Reference](docs/configuration.md) — `nanofluxer.toml` / `nanofluxer.json` schema, `NANOFLUXER_*` environment variables, and precedence rules
- [Deployment & Packaging Guide](docs/deployment.md) — Caddy + `fluxer_app` SPA, LiveKit (`7881/tcp`, `7882/udp`), Docker, `systemd`, Linux `install.sh`, WinGet, and Chocolatey
- [CLI & Admin Panel Guide](docs/cli-and-admin.md) — `nanofluxer ctl` commands, `--cli-only` vs `--web-admin`, backups, and `/admin` SSO login

---

## Development & Verification

```sh
bun test            # Run full test suite (unit + integration)
bun run typecheck   # Run TypeScript compiler check (tsc --noEmit)
bun run build       # Compile standalone binary to dist/nanofluxer
```

---

## License

Nanofluxer is free software licensed under **AGPL-3.0-or-later**. See [LICENSE](LICENSE) for the full text.
