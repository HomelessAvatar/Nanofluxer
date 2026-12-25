# Feature Matrix

Summary of implemented capabilities in Nanofluxer and what is intentionally out of scope.

## Implemented

### Discovery & Instance Management
- `/.well-known/fluxer` and `/v1/.well-known/fluxer` discovery with branding, limits (including 4K 120fps screen share), SSO status, and direct VAPID push config.
- `/_health` health check, `/ip` geolocation compatibility stub, `/openapi.json` schema descriptor, and embedded `/brand/*` assets, including the default avatars (`/brand/static/avatars/0.png` to `5.png`). Standard emojis and badges redirect to `https://fluxerstatic.com`.
- Runtime instance settings persisted in `instance_config`.

### Authentication, SSO & Security
- Local email + password registration/login (`argon2id` hashing) with `open`, `invite_only`, and `sso_only` registration modes.
- Sliding 30-day session tokens, `GET /auth/sessions` (and `/users/@me/sessions`), `POST /auth/sessions/logout`, `READY.auth_session_id_hash`, `SESSIONS_REPLACE`, and `AUTH_SESSION_CHANGE` for Linked Devices management.
- OIDC SSO (PKCE S256, JWKS verification, auto-registration, verified-email linking, account link/unlink with `sso` + `sso_identity:oidc` user traits and `USER_UPDATE` dispatch).
- Desktop Handoff (`/auth/handoff/*`) and Passkey Bridge (`/auth/passkey-bridge/*`, `/users/@me/passkey-bridge/*`).
- TOTP MFA login ticket completion (`/auth/login/mfa/totp`), WebAuthn/Passkey authentication (`/auth/webauthn/*`, `/auth/login/mfa/webauthn/*`, `/users/@me/sudo/webauthn/*`), backup codes challenge/regenerate, sudo MFA methods, and authorized IP management.
- Email verification, password change, and step-by-step email change flows via `smtp`, `resend`, or `none` drivers.

### Guilds, Channels, Roles & Permissions
- Full bitfield permission engine (`@everyone`, role hierarchy, category/channel overwrites, thread inheritance).
- Guild CRUD, ownership transfer, guild deletion, vanity URLs, discovery settings, guild visits (`/users/@me/guild-visits*`), and invites (`INVITE_CREATE`, `INVITE_DELETE`).
- Text, voice, stage, category, announcement, forum, media, public/private thread, 1:1 DM, and Group DM channels (`CHANNEL_RECIPIENT_ADD`, `CHANNEL_RECIPIENT_REMOVE`, `CHANNEL_UPDATE_BULK`).
- Channel reordering and moving across categories (`PATCH /guilds/:guild_id/channels`), role reordering (`PATCH /guilds/:guild_id/roles`), role hoist positions (`PATCH` / `DELETE /guilds/:guild_id/roles/hoist-positions`), role member counts (`GET /guilds/:guild_id/roles/member-counts`), and self-assignable role sections (`PUT /guilds/:guild_id/self-assignable-roles`, `PUT`/`DELETE /guilds/:guild_id/members/@me/roles/:role_id`).
- Forum tags, `GET`/`POST /channels/:channel_id/post-data`, `GET`/`PATCH /channels/:channel_id/slowmode`, and `POST /guilds/:guild_id/members-search` (Fluxer flat member schema with `role_ids`, Unix-second `joined_at`, `supplemental`, and `total_result_count`).

### Messaging, Polls, Search & Media
- Message CRUD, replies, embeds, polls (`PUT .../answers/@me`, `GET .../answers/:answer_id`, `POST .../expire`, `MESSAGE_POLL_VOTE_ADD`, `MESSAGE_POLL_VOTE_REMOVE`), bulk fetch (`POST /channels/messages/bulk`), bulk delete, `@me/messages/delete`, purge, pins (`CHANNEL_PINS_ACK`), reactions, read-state acks, and typing indicators.
- Streaming attachment uploads (`PUT /media/upload/:id`) and files sent together with a message, message edit, webhook message, or forum/media post (`multipart/form-data`), stored width and height of images and MP4/MOV/WebM videos, still preview images of videos (needs FFmpeg), presign/complete/abort, single attachment removal (`DELETE /channels/:channel_id/messages/:message_id/attachments/:attachment_id`), access-checked reading (`/channels/:channel_id/attachments/:attachment_id/:filename`) with short-lived file tokens (`POST /users/@me/attachment-token`), URL refresh, and range-capable serving with disk cleanup on delete.
- Announcement channels: following from another guild (`POST /channels/:channel_id/followers`), publishing (crosspost), and keeping published copies in step with edits and deletions, including deleted source channels and guilds.
- Link previews: pages, pictures, and videos linked in a message get embeds. Remote pictures are served through this server, so members' IP addresses stay private. Can be turned off with `linkPreviews.enabled`.
- Direct message policy: blocks apply in both directions to messages, calls, and friend requests, and `restricted_guilds` is honored.
- SQLite FTS5 full-text message search (`GET /guilds/:guild_id/messages/search`, `GET /channels/:channel_id/messages/search`).

### Real-Time Gateway, Stage & Voice
- WebSocket Gateway v1 (`/gateway`) with `zstd-stream` compression, `HELLO`, `HEARTBEAT`, `IDENTIFY`, `READY`, `RESUME`, `PRESENCE_UPDATE`, `LAZY_REQUEST`, `VOICE_STATE_UPDATE`, and `GUILD_AUDIT_LOG_ENTRY_CREATE` / bulk/poll/stage/session/favorite dispatches.
- LiveKit SFU integration with HS256 JWT minting, 4K 120fps screen share and camera grants, stream preview upload/get/delete, stage instances (`/stage-instances*`, `STAGE_INSTANCE_CREATE/UPDATE/DELETE`), DM calls (`CALL_RING`, `CALL_UPDATE`, `POST /channels/:channel_id/call/end`, `stop-ringing`), guild voice state queries/updates (`/guilds/:guild_id/voice-states/@me`, `/:user_id`), LiveKit webhook verification, abrupt disconnect eviction, and permission changes that apply to running voice sessions.

### Push Notifications & Mobile Devices
- Direct VAPID Web Push (RFC 8291 `aes128gcm`), 2713-byte payload limit enforcement, `410` auto-cleanup, `TTL: 0` for `CALL_RING`. Recipients must be able to see the channel, and mute, mention-only, and suppress settings are honored.
- UnifiedPush/ntfy support, optional direct FCM/APNs drivers, and persistent mobile device registration (`GET`/`POST /users/@me/mobile-devices`, `/unregister`, `DELETE /:device_id`).

### Social, Ecosystem & Moderation
- Relationships (friends, requests, bulk-ignore, blocks), pinned DMs (`USER_PINNED_DMS_UPDATE`), saved messages, unified favorites (`/users/@me/favorites*` including search, boot, state, bulk-delete, file upload/restore), mentions, notes list/get, user settings, default guild settings, data harvest export + signed downloads (`/signed-downloads/:filename`).
- Uploaded pictures (avatars, banners, guild icons and splashes, role icons, emojis, stickers) are validated, re-encoded, and stored on local disk.
- Bot accounts: creation, hashed tokens, token reset, adding a bot to a guild through OAuth2 consent with its own role, `Bot` authorization on REST and Gateway, and `/gateway/bot`. Bot tokens only reach the routes meant for bots.
- Guild emojis & stickers with images, custom emoji reactions, and stickers in messages (including bulk, clone, metadata, `GUILD_EMOJIS_UPDATE`, `GUILD_STICKERS_UPDATE`), webhooks (including token CRUD, webhook message GET/PATCH/DELETE, forum and media posts, `avatar_url`, GitHub/Slack/Instatus/LibreDesk execution, `WEBHOOKS_UPDATE`), OAuth2 provider (`GET /applications/@me`, `/oauth2/authorize*`, `/oauth2/token*`, `/oauth2/introspect`, `/oauth2/userinfo`, `/oauth2/@me*`), connections CRUD (domain ownership verified through a DNS TXT record), favorite memes, GIF search through Klipy (needs `gif.klipyApiKey`), entrance sounds (`ENTRANCE_SOUND_PLAY`), user reports (`POST /reports`), and multi-step report flows (`/reports/flows/:target_type`, `/submissions`).
- Bans (with message purge), kicks, timeouts, server mute, deafen, move, and disconnect for members in voice, and filterable audit logs (`X-Audit-Log-Reason`).

### Admin Web Console & CLI
- Embedded `/admin` web UI and `/admin/api/*` endpoints for system status, settings, OIDC/email tests, SQLite `VACUUM INTO` backups, users, sessions, guilds, invites, active voice states, FTS5 message moderation, bans, reports, audit logs, and system DMs.
- `nanofluxer ctl` CLI for headless administration (`init`, `setup-token`, `users`, `status`, `backup`).

## Out of Scope / Not Implemented

- Stripe billing, Operator Pass, donations, Premium subscriptions, and gift links.
- SaaS email webhooks (Sweego, SendGrid), legacy hosted migration/recovery kits, and Play Integrity / App Attest / EU DSA compliance flows.
- Gateway sharding for bots (`/gateway/bot` always reports one shard) and resizing pictures on request (`?size=` is accepted and ignored).
- ActivityPub federation and external third-party social OAuth providers (Bluesky, Spotify, YouTube, etc.).
- Internal RPC / multi-node voice cluster coordinator endpoints (`/internal/rpc/*`, `/voice/join*`, `/voice/node`).
