# Fluxer API Parity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the remaining useful REST API gaps between Nanofluxer and the official Fluxer client API map (`190` client routes: `91` already implemented, `~51` SaaS/billing/disabled-feature routes intentionally excluded, and `~48` candidate parity routes triaged below).

**Architecture:** Group missing routes into three independent phases ordered by self-hosted user value. Reuse existing Hono controllers (`GuildController`, `EcosystemController`, `AuthController`, `UserController`, `VoiceController`) and existing SQLite tables where possible.

**Tech Stack:** Bun, TypeScript, Hono, SQLite (`bun:sqlite`), Zod, `jose`.

**Spec:** Audited against `fluxerstatic.com` API route map (`a77905f2fb532b8e.js`, 190 routes) and `fluxer-ref`.

## Explicitly Excluded (Not Needed for Self-Hosted)

- **Billing, Premium, Stripe, Gifts (`20` routes):** `/premium/*`, `/stripe/*`, `/gifts/*`, `/users/@me/gifts*`, `/users/@me/billing/*`, `/users/@me/premium/reset`, `/users/@me/profile-badges/preview` (`stripe_enabled: false`, `premium_enabled: false`).
- **Operator Pass & Labs (`16` routes):** `/operator-pass/*` (Fluxer.com-specific paid pass).
- **EU DSA Legal Flows (`5` routes):** `/reports/dsa*`, `/reports/flows/*` (already covered by `/reports` + `/admin`).
- **Stage Channels (`2` routes):** `/stage-instances*` (Stage channels disabled).
- **External OAuth Connections (`3` routes):** `/users/@me/connections/bluesky/authorize`, `/users/@me/connections/oauth/:provider/authorize`, `/users/@me/connections/verify` (`bluesky_enabled: false`).
- **Experiments / Instant-Account Onboarding (`5` routes):** `/users/@me/guild-visits/*`, `/users/@me/claim`, `/users/@me/date-of-birth/skip`, `/users/@me/passkey-bridge*`, `/users/@me/recovery-kit`.

---

## Phase 1: Guild, Voice Moderation & Content Parity (High Value)

### Task 1.1: Guild Vanity URL (`GET/PATCH/DELETE /guilds/:guild_id/vanity-url`)
**Files:** `src/db/Schema.ts` (or `invites` table), `src/guild/GuildController.ts`, `tests/guild/GuildAndThreads.test.ts`
- [ ] Write failing test for setting, resolving (`/invites/:vanityCode`), and deleting a guild vanity URL.
- [ ] Add `vanity_url_code` column (or `invites` lookup) and `GET/PATCH/DELETE /guilds/:guild_id/vanity-url` guarded by `MANAGE_GUILD`.
- [ ] Run `bun test tests/guild/GuildAndThreads.test.ts`.

### Task 1.2: Voice State Moderation (`PATCH /guilds/:guild_id/voice-states/:user_id`)
**Files:** `src/voice/VoiceController.ts`, `src/voice/LiveKitService.ts`, `tests/voice/VoiceAndLiveKit.test.ts`
- [ ] Write failing test verifying moderator (`MUTE_MEMBERS` / `DEAFEN_MEMBERS` / `MOVE_MEMBERS`) can server-mute/deafen or move a user in voice and broadcast `VOICE_STATE_UPDATE`.
- [ ] Implement `PATCH /guilds/:guild_id/voice-states/:user_id` (and `@me` support) updating `EphemeralStore` + LiveKit `MutePublishedTrack` / `UpdateParticipant`.
- [ ] Run `bun test tests/voice/VoiceAndLiveKit.test.ts`.

### Task 1.3: Forum Post Data, Discovery Channel Preview, Emoji/Sticker Source & Meme Aliases
**Files:** `src/guild/GuildController.ts`, `src/ecosystem/EcosystemController.ts`, `tests/social/SocialAndExtensions.test.ts`
- [ ] Write failing tests for:
  - `GET /channels/:channel_id/post-data` (returns starter message + message count for forum threads).
  - `GET /discovery/guilds/:guild_id/channels/:channel_id` (returns public channel preview if guild is listed in discovery).
  - `GET /emojis/:emoji_id/source` and `GET /stickers/:sticker_id/source` (returns source guild summary).
  - `POST/DELETE /channels/:channel_id/messages/:message_id/memes` and `/users/:user_id/memes*` + `/users/:user_id/favorite-gifs/resolve` (alias/save message media as favorite meme).
- [ ] Implement routes and verify `bun test tests/social/SocialAndExtensions.test.ts`.

---

## Phase 2: User Account, SSO Linking & Guild-Me Settings (Medium Value)

### Task 2.1: Self-Service SSO Status & Linking (`GET/DELETE /users/@me/sso`, `POST /users/@me/sso/link/start`)
**Files:** `src/auth/AuthController.ts`, `src/auth/OidcService.ts`, `tests/auth/AuthAndDiscovery.test.ts`
- [ ] Write failing test for listing linked OIDC identities on `/users/@me/sso` and unlinking (when user has a local password).
- [ ] Implement `GET /users/@me/sso`, `DELETE /users/@me/sso`, and `POST /users/@me/sso/link/start`.
- [ ] Run `bun test tests/auth/AuthAndDiscovery.test.ts`.

### Task 2.2: `@me` Default Guild Settings & Data Harvest Download
**Files:** `src/user/UserController.ts`, `src/ecosystem/EcosystemController.ts`, `tests/social/SocialAndExtensions.test.ts`
- [ ] Add `GET/PATCH /users/@me/guilds/@me/settings` (DM/global notification defaults) and `GET /users/@me/harvest/:id/download` (JSON archive download).
- [ ] Add tests and verify `bun test`.

### Task 2.3: Step-by-Step Email & Password Change Flows (`/users/@me/email-change/*`, `/users/@me/password-change/*`)
**Files:** `src/auth/AuthController.ts`, `src/auth/AuthService.ts`, `tests/auth/AuthAndDiscovery.test.ts`
- [ ] Wire `start` / `verify` / `complete` / `resend` routes using existing `EmailService` tokens so the official Fluxer Settings wizard works end-to-end when email driver (`resend` / `smtp`) is enabled.
- [ ] Add tests and verify `bun test`.

---

## Phase 3: Local MFA / 2FA (Optional — Only Needed Without Authelia 2FA)

- `POST /users/@me/mfa/totp/enable` & `/disable`
- `GET/POST /users/@me/mfa/backup-codes*`
- `/users/@me/mfa/webauthn/*`
- `/users/@me/sudo/email-code` & `/users/@me/authorized-ips`

*(Skip Phase 3 if 2FA is handled externally by Authelia/OIDC.)*
