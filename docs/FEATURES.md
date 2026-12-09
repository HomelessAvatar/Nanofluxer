# Feature Matrix

Summary of implemented capabilities in Nanofluxer and what is intentionally out of scope.

## Implemented

### Discovery & Instance Management
- `/.well-known/fluxer` and `/v1/.well-known/fluxer` discovery with branding, limits (including 4K 120fps screen share), SSO status, and direct VAPID push config.
- `/_health` health check and embedded `/brand/*` assets.
- Runtime instance settings persisted in `instance_config`.

### Authentication, SSO & Security
- Local email + password registration/login (`argon2id` hashing) with `open`, `invite_only`, and `sso_only` registration modes.
- Sliding 30-day session tokens, `GET /auth/sessions` (and `/users/@me/sessions`), `POST /auth/sessions/logout`, and `READY.auth_session_id_hash` for Linked Devices management.
- OIDC SSO (PKCE S256, JWKS verification, auto-registration, verified-email linking, account link/unlink with `sso` + `sso_identity:oidc` user traits and `USER_UPDATE` dispatch).
- TOTP MFA, backup codes, WebAuthn/Passkey credentials (`POST` and `PUT /users/@me/mfa/webauthn/two-factor`), sudo email codes, and authorized IP management.
- Email verification, password change, and email change flows via `smtp`, `resend`, or `none` drivers.

### Guilds, Channels, Roles & Permissions
- Full bitfield permission engine (`@everyone`, role hierarchy, category/channel overwrites, thread inheritance).
- Guild CRUD, ownership transfer, guild deletion, vanity URLs, discovery settings, and invites.
- Text, voice, category, announcement, forum, media, public/private thread, 1:1 DM, and Group DM channels.
- Channel reordering and moving across categories (`PATCH /guilds/:guild_id/channels`), role reordering (`PATCH /guilds/:guild_id/roles`), and role hoist positions (`PATCH` / `DELETE /guilds/:guild_id/roles/hoist-positions`).
- Forum tags, `GET`/`POST /channels/:channel_id/post-data`, `GET`/`PATCH /channels/:channel_id/slowmode`, and `POST /guilds/:guild_id/members-search` (Fluxer flat member schema with `role_ids`, Unix-second `joined_at`, `supplemental`, and `total_result_count`).

### Messaging, Search & Media
- Message CRUD, replies, embeds, bulk fetch (`POST /channels/messages/bulk`), bulk delete, purge, crosspost routes, pins, reactions, read-state acks, and typing indicators.
- Streaming attachment uploads (`PUT /media/upload/:id`), presign/complete/abort, single attachment removal (`DELETE /channels/:channel_id/messages/:message_id/attachments/:attachment_id`), HMAC URL refresh, and range-capable serving with disk cleanup on delete.
- SQLite FTS5 full-text message search (`GET /guilds/:guild_id/messages/search`, `GET /channels/:channel_id/messages/search`).

### Real-Time Gateway & Voice
- WebSocket Gateway v1 (`/gateway`) with `zstd-stream` compression, `HELLO`, `HEARTBEAT`, `IDENTIFY`, `READY`, `RESUME`, `PRESENCE_UPDATE`, `LAZY_REQUEST`, and `VOICE_STATE_UPDATE`.
- LiveKit SFU integration with HS256 JWT minting, 4K 120fps screen share and camera grants, stream preview upload/get/delete, DM calls (`CALL_RING`, `CALL_UPDATE`, `stop-ringing`), server mute/deaf/move (`PATCH /guilds/:guild_id/voice-states/:user_id`), LiveKit webhook verification, and abrupt disconnect eviction.

### Push Notifications
- Direct VAPID Web Push (RFC 8291 `aes128gcm`), 2713-byte payload limit enforcement, `410` auto-cleanup, `TTL: 0` for `CALL_RING`.
- UnifiedPush/ntfy support and optional direct FCM/APNs drivers.

### Social, Ecosystem & Moderation
- Relationships (friends, requests, blocks), pinned DMs, saved messages, mentions, notes, user settings, default guild settings, data harvest export.
- Guild emojis & stickers (including clone/metadata/source), webhooks, OAuth2 bot applications (`GET /oauth2/applications`, `/oauth2/applications/@me`, `/users/@me/applications`), favorite memes, entrance sounds (`GET`/`POST`/`PATCH`/`DELETE`), and user reports (`POST /reports`).
- Bans (with message purge), kicks, and filterable audit logs (`X-Audit-Log-Reason`).

### Admin Web Console & CLI
- Embedded `/admin` web UI and `/admin/api/*` endpoints for system status, settings, OIDC/email tests, SQLite `VACUUM INTO` backups, users, sessions, guilds, invites, active voice states, FTS5 message moderation, bans, reports, audit logs, and system DMs.
- `nanofluxer ctl` CLI for headless administration (`init`, `setup-token`, `users`, `status`, `backup`).

## Out of Scope / Not Implemented

- Stripe billing, Premium subscriptions, Visionary tiers, and gift links.
- Stage channel instances (`/stage-instances`).
- Structured multi-step report flows (`/reports/flows/*`) and account recovery kits (`/users/@me/recovery-kit`).
- External third-party social OAuth providers (Spotify, YouTube, Bluesky, etc.).
