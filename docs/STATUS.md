# Project Status

- **Current Version:** `0.3.27`
- **Test Baseline:** `142 pass, 0 fail` across 21 test files (`tests/`), `0` TypeScript errors (`bunx tsc --noEmit`).
- **Build & CI:** Automated CI (`.github/workflows/ci.yml`) and tag-driven multi-platform releases (`.github/workflows/release.yml` for Linux x64/arm64, Windows x64, and multi-arch GHCR Docker images).

## Recent Compatibility Milestones

- **`v0.3.27`:** Defaulted missing `User-Agent` headers in `DesktopHandoffService` to `Fluxer Desktop` (`Nanofluxer Desktop` in `parseSessionClientInfo`) so desktop sessions appear as `Nanofluxer Desktop` instead of `Unknown` in Devices.
- **`v0.3.26`:** Mounted `/v1/v1` route prefix alongside `/v1` and `/` in `src/app.ts` so Fluxer Desktop (`BrowserHandoff` / `InstanceHTTP`) requests that append `/v1` to `endpoints.api` resolve without HTTP 404.
- **`v0.3.25`:** Implemented desktop browser-login handoff endpoints (`POST /auth/handoff/initiate`, `POST /auth/handoff/complete`, `GET /auth/handoff/:code/info`, `POST /auth/handoff/:code/deny`, `GET/POST /auth/handoff/:code/status`, `DELETE /auth/handoff/:code`) supporting both code and `fluxer://handoff` deep-link flows for Fluxer Desktop; updated dependencies (`hono@4.13.24`, `jose@6.3.1`, `zod@3.25.76`).

- **`v0.3.24` / `v0.3.23`:** Populated `user.traits` dynamically (`'sso'`, `'sso_identity:oidc'`, `'passkey'`) and emitted `USER_UPDATE` on SSO link/unlink so the Account settings UI accurately reflects connected OIDC providers (Disconnect vs Connect).
- **`v0.3.22`:** Added `auth_session_id_hash` to Gateway `READY` payload (matching `GET /v1/auth/sessions` `id_hash`), resolving "Network error" in the Devices / Linked devices views on both Web and Android; added `POST /users/@me/profile-badges/preview`.
- **`v0.3.21` / `v0.3.20`:** Aligned `GET /v1/auth/sessions` `client_info` (`platform`, `os`, `browser`, non-nullable `device: "mobile" | "desktop"`, `location`) with official `SessionClientIdentity`; added Android routes `GET /users/@me/applications`, `POST /users/@me/mobile-devices`, `GET /experiments`, and `GET /premium/state`.
- **`v0.3.19`:** Added `/oauth2/applications` and `/users/@me/sessions` route aliases and normalized session `approx_last_used_at` timestamps to ISO 8601.
- **`v0.3.18`:** Updated `POST /guilds/:guild_id/members-search` response to Fluxer's flat member format (`user_id`, `role_ids`, Unix-second `joined_at`, `supplemental`, `total_result_count`, `indexing: false`).
- **`v0.3.17` / `v0.3.16`:** Added `PATCH /guilds/:guild_id/channels`, `PATCH /guilds/:guild_id/roles`, unshadowed `PATCH`/`DELETE /guilds/:guild_id/roles/hoist-positions`, and filled Fluxer client HTTP method counterparts (`GET .../slowmode`, `POST .../post-data`, `POST /channels/messages/bulk`, `DELETE .../attachments/:attachment_id`, `POST .../attachments/abort`, `POST .../crosspost`, `GET .../crosspost-source`, `PATCH /users/@me/entrance-sounds/:sound_id`, `POST /voice/channels/:channel_id/entrance-sound`, `PUT /users/@me/mfa/webauthn/two-factor`, `POST /users/@me/preload-messages`).

## Known Optional Gaps

These endpoints exist in official Fluxer clients but are currently unimplemented or intentionally out of scope for self-hosted deployments:

- Stage channels (`/stage-instances`, `/stage-instances/:channel_id`)
- Multi-step report flows (`/reports/flows/:id`, `/reports/flows/:id/submissions`)
- Account recovery kits (`/users/@me/recovery-kit`)
- Premium, Stripe, and Gift endpoints (`/premium/*`, `/users/@me/gifts*`)
- Guild visit tracking (`/users/@me/guild-visits/*`) and instant/unclaimed account claim (`/users/@me/claim`)
