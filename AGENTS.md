# AGENTS.md

Guidance for AI coding agents working on **Nanofluxer**.

## Project Overview

- **Name:** Nanofluxer (`AGPL-3.0-or-later`)
- **Purpose:** Ultra-lightweight, single-binary Bun + SQLite + Hono backend compatible with the official Fluxer clients (`fluxer-app-proxy` Web, Desktop, Android) and paired with LiveKit SFU for voice/video/screen sharing.
- **Stack:** Bun (`^1.4.4`), TypeScript (strict), Hono (`^4.13.24`), Zod (`^3.25.76`), `jose` (`^6.3.1`), `bun:sqlite` (WAL + FTS5).
- **No external DB/broker:** All persistent state lives in one SQLite file (`nanofluxer.db`). Ephemeral state (presences, typing, voice states, OIDC PKCE state) lives in memory (`EphemeralStore`).

## Commands

Run all commands from the repository root:

- **Install dependencies:** `bun install --frozen-lockfile`
- **Dev server (watch):** `bun run dev`
- **Typecheck:** `bunx tsc --noEmit` (or `npx --yes -p typescript tsc --noEmit`)
- **Run full test suite:** `bun test`
- **Run single test file:** `bun test tests/guild/GuildAndThreads.test.ts`
- **Build standalone binary:** `bun run build` (`dist/nanofluxer` / `dist/nanofluxer.exe`)
- **Verify binary version:** `./dist/nanofluxer --version`

Always run both typecheck and `bun test` after code changes and confirm 0 errors / 0 failures before finishing.

## Repository Navigation

- `src/index.ts` - CLI entrypoint (`serve`, `ctl`, `--version`) and HTTP/WebSocket server wiring.
- `src/app.ts` - Hono HTTP app composition; mounts all controllers at both `/v1` and `/`.
- `src/gateway/GatewayServer.ts` - Real-time WebSocket Gateway v1 (`HELLO`, `IDENTIFY`, `READY`, `RESUME`, `LAZY_REQUEST`, `VOICE_STATE_UPDATE`, `zstd-stream`).
- `src/db/Database.ts` & `src/db/migrations/` - SQLite connection, WAL pragmas, and ordered SQL migrations (`0001` through `0006`).
- `src/auth/` - Sessions, local auth, OIDC SSO (`OidcService.ts`), MFA/WebAuthn (`MfaService.ts`).
- `src/guild/` - Guilds, channels, categories, threads/forums, roles, invites (`GuildController.ts`, `GuildService.ts`, `GuildExtensionsController.ts`).
- `src/message/` & `src/media/` & `src/search/` - Messages, reactions, pins, streaming attachment uploads, FTS5 search.
- `src/voice/` - LiveKit JWT minting, DM calls, stream previews, voice state eviction.
- `src/push/` - Direct VAPID Web Push (RFC 8291 `aes128gcm`), UnifiedPush/ntfy, optional FCM/APNs.
- `src/admin/` - Embedded `/admin` web console (`src/admin/web/`) and `nanofluxer ctl` CLI.
- `src/ecosystem/` & `src/social/` - Relationships, saved messages, OAuth2 apps, webhooks, discovery, entrance sounds, memes.
- `tests/` - 26 integration/unit test files mirroring `src/` using in-memory SQLite (`:memory:`).

## Deeper Documentation

Read these before making architectural or protocol changes:

- `PRODUCT.md` & `DESIGN.md` - Product principles, brand commitments, and `/admin` UI design system.
- `docs/ARCHITECTURE.md` - Runtime data flow, module boundaries, EventBus, Gateway, and SQLite design.
- `docs/DEVELOPMENT.md` - Local workflow, inspecting official `fluxerapp/fluxer` schemas, and release checklist.
- `docs/DIFFERENCES.md` - Intentional architectural differences from the official Fluxer backend.
- `docs/FEATURES.md` - Implemented capabilities vs intentionally omitted endpoints.
- `docs/PLATFORMS.md` - Supported server targets and client compatibility notes (Web, Desktop, Android).
- `docs/STATUS.md` - Current version, test baseline, and known optional gaps.
- `docs/configuration.md`, `docs/deployment.md`, `docs/cli-and-admin.md` - Operator reference.

## Guardrails & Working Agreements

1. **Hono route order matters:** Register static paths (e.g., `/guilds/:guild_id/roles/hoist-positions`, `/oauth2/applications/@me`) BEFORE parameterized siblings (`/:role_id`, `/:application_id`) in the same or earlier controller so static routes are never shadowed.
2. **Protocol compatibility first:** Before changing or adding Fluxer API/Gateway payloads, verify the expected schema against the official `fluxerapp/fluxer` repository (`fluxer_common/js/schema` and `fluxer_app`) or client bundle. Pay special attention to non-nullable fields (e.g., `client_info.device: "mobile" | "desktop"`, `READY.auth_session_id_hash`, `user.traits` containing `'sso'` and `'sso_identity:oidc'`, flat `members-search` items with Unix-second `joined_at` and `supplemental`).
3. **Keep dependencies minimal:** Do not add npm packages when Bun built-ins (`bun:sqlite`, `node:crypto`, `node:zlib`, `Bun.serve`, `Bun.password`) suffice.
4. **Database migrations:** Never edit already-shipped SQL files in `src/db/migrations/` in breaking ways; add a new numbered migration for schema changes and ensure `openDatabase(':memory:')` and existing databases upgrade cleanly.
5. **Release hygiene:** On every version bump, update all 13 versioned files (listed in `docs/DEVELOPMENT.md`), keep `README.md` and `docs/` in sync, and verify `./dist/nanofluxer --version`.
6. **Documentation style:** Do not use em dashes (`—`) in `README.md` or `docs/`. Never commit private VPS IPs, domains, or credentials.
7. **Tests required:** Add or update tests in `tests/` for every new endpoint, bug fix, or Gateway event change.
