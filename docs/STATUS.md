# Project Status

- **Current Version:** `0.5.5`
- **Test Baseline:** `277 pass, 0 fail` across 35 test files (`tests/`), `0` TypeScript errors (`bunx tsc --noEmit`), `0` missing in-scope REST routes or Gateway events (`bun run upstream:check`).
- **Build & CI:** Automated CI (`.github/workflows/ci.yml`) and tag-driven multi-platform releases (`.github/workflows/release.yml` for Linux x64/arm64, Windows x64, and multi-arch GHCR Docker images).

## Recent Compatibility Milestones

- **`v0.5.5`:** Nanofluxer default avatars and symbol.
  - Default avatars carry the Nanofluxer mark and come from this server (`/brand/static/avatars/0.png` to `5.png`). The mobile app shows them. The web and desktop apps use the neutral avatars they ship with.
  - `/.well-known/fluxer` announces `/brand/static` as `static_cdn`, unless `NANOFLUXER_STATIC_CDN_URL` is set. Standard emojis and badges redirect to `https://fluxerstatic.com`.
  - `symbol_url` announces a symbol without the dark margin of `icon.png` (`/brand/symbol.png`). A configured `icon_url` still takes its place.
- **`v0.5.4`:** Default avatars in the mobile app.
  - `/.well-known/fluxer` announced a `static_cdn` address that this server does not serve, so default avatars, standard emojis, and badges stayed blank in the mobile app. It now announces `https://fluxerstatic.com`, which `NANOFLUXER_STATIC_CDN_URL` changes.
  - Documented that the mobile app needs a new sign-in after the public address changes.
- **`v0.5.3`:** Files in edits, embeds, and webhooks, webhook posts in forums, and cleanup after deletions.
  - `PATCH /channels/:channel_id/messages/:message_id` accepts `attachments` and `multipart/form-data` files. The list names every attachment the message keeps or gets, so files can be added, described, and removed.
  - Webhooks accept files (`multipart/form-data`), and their messages report attachments. Deleting a webhook message deletes its files.
  - Embeds can show a file of their own message with `attachment://<filename>` as image or thumbnail.
  - Webhooks can be created in forum and media channels. They open posts with `thread_name` and `applied_tags`, and reply with `?thread_id=`.
  - `avatar_url` (and `icon_url` of Slack messages) sets the picture of a single webhook message. The picture is fetched once and served from this server.
  - Members who get or lose the Speak permission during a voice session can speak or are suppressed at once, without rejoining. A suppression set on purpose stays until it is lifted.
  - `DELETE /users/@me/mentions/:message_id` and `POST /users/@me/mentions/read` take mentions off the list and send `RECENT_MENTION_DELETE`.
  - Members who lose the View Channel or Connect permission leave a running voice session at once, and losing Stream ends their screen share and camera.
  - Deleting an announcement channel or its guild withdraws the published copies. Copies left behind by earlier versions are withdrawn on start.
  - Deleting a guild deletes its pictures. Emojis and stickers that messages in other places still show are kept.
  - Added SQLite migration `0009_mentions_and_webhook_posts.sql`.
- **`v0.5.2`:** Previews and sizes of videos.
  - Videos get a still preview image (`format=webp` on the attachment URL), made by FFmpeg when it is first asked for and stored next to the video. The Docker image contains FFmpeg. The standalone binary uses the `ffmpeg` found on the system and works without previews otherwise.
  - Uploads store width and height for WebM videos as well.
  - On start, pictures and videos uploaded by older versions get the size they were missing, so clients show them inline.
- **`v0.5.1`:** Pictures in media channels and in messages.
  - New forum and media posts and regular messages accept `multipart/form-data` with `payload_json` and `files[N]`. Mobile clients send posts this way and got `Invalid JSON request body` before.
  - Forum and media posts keep their attachments, and `POST /channels/:channel_id/post-data` returns the official `threads` shape so post cards show a preview.
  - Uploads store width and height for images and MP4/MOV videos. Clients show files without a size as plain downloads.
  - Attachment URLs now have the form `/v1/channels/:channel_id/attachments/:attachment_id/:filename?mid=...`. Clients only send their credentials to that path, so the earlier `/media/files/...` URLs could not be opened in the default mode. The old URLs still work with credentials.
  - `POST /users/@me/attachment-token` issues a token for one file that lasts 5 minutes and ends with its session. Video players use it as `mt`.
  - Opening a guild with `sync: true` in `LAZY_REQUEST` answers with `GUILD_SYNC`.
- **`v0.5.0`:** Pictures, bots, link previews, and access fixes.
  - Pictures for avatars, banners, icons, emojis, and stickers are stored and served. Emojis and stickers created before this change have no picture and must be uploaded again.
  - Added link previews, GIF search through Klipy, bot accounts, and announcement channel following.
  - Direct messages and calls respect blocks and `restricted_guilds`.
  - The Gateway no longer reveals hidden channels, their voice states, or invite and webhook changes to members without access, and members who gain or lose access get `CHANNEL_CREATE` or `CHANNEL_DELETE`.
  - `PATCH /channels/:channel_id` stores permission overwrites, forum settings, voice region, and group DM owner changes, and channel drag and drop follows `preceding_sibling_id`.
  - `PATCH /guilds/:guild_id/members/:user_id` applies `mute`, `deaf`, and `channel_id` to the live voice session. Server mute, deafen, and move now respect the role hierarchy.
  - The generated `livekit.yaml` no longer contains `room.dynacast`. LiveKit rejects unknown keys, so it refused to start with that file.
  - Voice was checked against a real LiveKit `1.14.1` server with two clients: joining, publishing, mute, move, kick, and dropped connections.
  - Added SQLite migration `0008_images_and_expressions.sql`.
- **`v0.4.2`:** Security and parity review.
  - Added `GET /guilds/:guild_id/roles/member-counts`, the one route reported missing by the upstream watch.
  - Passkey login, MFA, sudo, and the Passkey Bridge now verify real WebAuthn signatures and limit guesses.
  - The OAuth2 provider enforces registered redirect URIs, client secrets, and PKCE S256.
  - Push notifications, saved messages, mentions, favorites, memes, webhooks, stream previews, and reports now check channel access.
  - Kicks, bans, and timeouts remove participants from LiveKit immediately.
  - Destructive account and guild actions ask for the password again, and an admin password reset signs the account out everywhere.
  - Added SQLite migration `0007_account_and_webhook_state.sql`.
- **`v0.4.1`:** Added `/admin` operational controls for `v0.4.0` subsystems (OAuth2 Applications list/token revocation/deletion at `/admin/api/applications*`, active Stage instances monitoring & force-end at `/admin/api/voice/stages/:channel_id`, structured multi-step `report_submissions` flow inspection in `/admin/api/reports*`, guild webhook management at `/admin/api/guilds/:id/webhooks/:webhook_id`, and user mobile push device management + favorites storage summaries) plus automated upstream Fluxer tracking (`.github/workflows/upstream-watch.yml`, `scripts/upstream-baseline.json` diffing 15 critical OpenAPI schemas, `/.well-known/fluxer`, and `fluxerapp` GitHub org repositories).
- **`v0.4.0`:** Full upstream Fluxer REST & Gateway parity milestone (`0` missing in-scope OpenAPI routes and `0` missing in-scope Gateway events against `fluxerapp/fluxer`). Added SQLite migration `0006_upstream_parity.sql`, `bun run upstream:check` tracking script (`docs/UPSTREAM_TRACKING.md`), MFA login ticket & WebAuthn/backup-code/sudo flows, Passkey Bridge (`/auth/passkey-bridge*`, `/users/@me/passkey-bridge*`), Polls (`/channels/:id/polls/*`), 11 Unified Favorites routes (`/users/@me/favorites*`), Self-Assignable Role sections, Webhook token/message CRUD & GitHub/Slack/Instatus/LibreDesk providers, bulk emoji/sticker import, Stage Instances (`/stage-instances*`), Guild Voice State `@me`/`/:user_id`, full OAuth2 PKCE provider (`/oauth2/authorize/consent`, `/oauth2/token`, `/introspect`, `/userinfo`, `/@me`, `/applications/@me`), Multi-step Report Flows (`/reports/flows/*`), Persistent Mobile Devices (`/users/@me/mobile-devices*`), Guild Visits, Connections CRUD/verify, Klipy/Tenor GIF stubs, signed harvest downloads, `/ip`, `/openapi.json`, and 19 additional Gateway dispatch events (with `GUILD_AUDIT_LOG_ENTRY_CREATE` wire event parity).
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

These endpoints exist in official Fluxer cloud services but are intentionally out of scope for self-hosted deployments:

- Stripe billing, Operator Pass, donations, Premium subscriptions, and gift links (`/stripe/*`, `/donations/*`, `/operator-pass/*`, `/premium/*`, `/users/@me/gifts*`)
- SaaS email webhooks (`/webhooks/sweego`, `/webhooks/sendgrid`), legacy migration helpers, and account recovery kits (`/users/@me/recovery-kit`)
- Mobile attestation & EU DSA compliance flows (`/users/@me/app-attest/*`, `/users/@me/play-integrity/*`, `/reports/dsa*`)
- ActivityPub federation, external third-party social OAuth providers, and multi-node internal RPC (`/activitypub/*`, `/connections/bluesky/*`, `/internal/rpc/*`)
