# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Self-hosters and community administrators running private or invite-only Fluxer-compatible chat, voice, and screen-sharing communities on their own VPS or small server with minimal resource overhead. Secondary users are invited community members connecting through the official Fluxer web/desktop client (`fluxer-app-proxy`).

## Product Purpose

Nanofluxer provides a drop-in, single-binary backend and lightweight administration console for self-hosting a Fluxer community without the operational complexity of a multi-service distributed stack. Success means an administrator can deploy the server, configure instance limits and OIDC/Authelia SSO, and run voice and 4K 120 FPS screen sharing reliably on a single node.

## Positioning

A single compiled Bun/SQLite/Hono binary paired with LiveKit SFU that speaks the official Fluxer API, Gateway (including `zstd-stream` compression), and `/.well-known/fluxer` discovery protocol while keeping all server state in one SQLite database and embedded `/admin` web console.

## Operating Context

- Deployed via Docker Compose (`nanofluxer` + `livekit` + `fluxer-app-proxy`) or standalone binary behind Caddy reverse proxy.
- Administrators manage users, guilds, invites, bans, reports, active sessions (30-day sliding expiry), OIDC/email settings, and SQLite `VACUUM INTO` backups via `/admin` or `nanofluxer ctl`.
- End users authenticate via invite-only local credentials or OIDC (such as Authelia) and communicate over real-time WebSockets and LiveKit WebRTC.

## Capabilities and Constraints

- Full compatibility with the official `fluxer-app-proxy` client runtime (`/.well-known/fluxer`, Gateway v1, REST `/v1/*`, media uploads, Web Push, and LiveKit voice/4K 120fps screen sharing).
- Single-binary + SQLite persistence (`nanofluxer.db` with FTS5 search) and low memory/CPU footprint.
- Optional built-in `/admin` SPA (`--cli-only` / `NANOFLUXER_ADMIN_WEB=false` disables it cleanly) and OIDC SSO integration.
- Built-in `/admin` SPA and `fluxer-app-proxy` client are separate SPAs on the same origin and currently maintain separate client-side session tokens.

## Brand Commitments

- **Name:** Nanofluxer
- **Visual Assets:** Ruby Red signal mark and wordmark (`src/assets/brand/logo.png`, `icon.png`, `favicon.png`, `favicon.ico`, `logo.svg`, `symbol.svg`, `symbol.png`) and default avatars (`avatars/0.png` to `5.png`), served at `/brand/*`.
- **Default Theme Color:** `#B8324F` (muted ruby on dark obsidian surfaces).

## Evidence on Hand

- Admin console SPA: `src/admin/web/index.html` and `src/admin/web/admin.ts`
- Brand assets: `src/assets/brand/`
- Discovery & branding endpoint: `src/instance/InstanceController.ts`
- Deployment templates: `deploy/compose.yaml`, `deploy/Caddyfile.template`
- Automated test suite: `tests/` (124 tests across 19 files)

## Product Principles

1. **Protocol Compatibility First:** Keep discovery, Gateway frames, auth, and media/LiveKit contracts strictly aligned with the official Fluxer client runtime.
2. **Single-Node Simplicity:** Favor SQLite, embedded assets, and zero-dependency operation over external databases or message brokers.
3. **Calm Operational Clarity:** Keep the `/admin` interface restrained, high-contrast, and task-focused on dark obsidian surfaces without visual glare.
4. **Full Control Without Lock-In:** Support both the `/admin` web console and `nanofluxer ctl` CLI, plus clean SQLite backups.
