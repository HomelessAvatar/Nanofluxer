# CLI & Optional `/admin` Web Panel

Nanofluxer defaults to **CLI-only administration** (`admin.webEnabled = false`, `admin.cliOnly = true`). When disabled, `GET /admin` and `GET /admin/api/*` return `404`.

---

## CLI (`nanofluxer ctl`)

All `ctl` commands accept `--config <path>`, `--db <path>`, and `--json` (for machine-readable output).

### Initialization & Health
```sh
# Create nanofluxer.toml and initialize SQLite database
nanofluxer ctl init [--config nanofluxer.toml] [--db ./data/nanofluxer.db] [--web-admin] [--force]

# Generate a one-time setup token
nanofluxer ctl setup-token

# Inspect instance status, user/guild/message counts
nanofluxer ctl status [--json]

# Create a consistent hot SQLite backup (VACUUM INTO)
nanofluxer ctl backup ./backups/nanofluxer-backup.db
```

### User Management
```sh
nanofluxer ctl users list [--json]
nanofluxer ctl users create --username alice --email alice@example.com --password "..." [--admin]
nanofluxer ctl users promote <id|username|email>
nanofluxer ctl users demote <id|username|email>
nanofluxer ctl users disable <id|username|email>   # Also revokes active sessions
nanofluxer ctl users enable <id|username|email>
```

### Guild, OIDC & Email Management
```sh
nanofluxer ctl guilds list [--json]
nanofluxer ctl guilds delete <guild_id>

nanofluxer ctl oidc status [--json]
nanofluxer ctl oidc test

nanofluxer ctl email status [--json]
nanofluxer ctl email test --to user@example.com
```

---

## Optional `/admin` Web Panel

To enable the embedded `/admin` SPA and `/admin/api/*` routes:

- Pass `--web-admin` to `nanofluxer serve` or `nanofluxer supervisor`, **or**
- Set `NANOFLUXER_ADMIN_WEB=true`, **or**
- Set `webEnabled = true` under `[admin]` in `nanofluxer.toml`.

### Authentication & Permissions
- Only users with `is_instance_admin = 1` (created via `ctl users create --admin` or promoted via `ctl users promote`) can access `/admin/api/*`. Non-admins receive `403`.
- When `registration.mode = "sso_only"` (or OIDC is enabled), `/admin` detects `sso.enabled` from `/.well-known/fluxer` and provides an **SSO Login** flow using `/admin` as the OIDC redirect URI.
- Disabling a user via `/admin/api/users/:id` or `ctl users disable` revokes their active SQLite sessions and disconnects their active Gateway WebSockets.

### Admin Panel v2 Modules (`/admin`)
- **Overview:** Instance status (including active stage and OAuth2 application counts), DB/media/voice/OIDC/email diagnostics, OIDC & Resend/SMTP tests, setup-token generation, hot SQLite backup (`VACUUM INTO`), and **Sessions Cleanup** (`POST /admin/api/sessions/revoke-others`) to revoke all other active sessions while keeping your current session signed in.
- **Settings (`GET/PATCH /admin/api/settings`):** Configure `product_name`, `registration_mode` (`open` | `invite_only` | `sso_only`), `require_email_verification`, screen share limits (`720p`-`2160p`, `30`-`120` FPS, `1`-`50` Mbps), camera resolution (`720p`-`1080p`), max attachment size (`1`-`500` MB), branding URLs (`icon_url`, `logo_url`, `favicon_url`, `theme_color` defaulting to `#B8324F`), and community policies (`discovery_enabled`, `guild_create_access`, `direct_messages_disabled`, `friends_disabled`). Built-in brand assets are served under `/brand/*`.
- **Users, Guilds, Invites & OAuth2 Apps:** Search, create/edit/disable/delete users, reset user MFA/2FA (`POST /admin/api/users/:id/mfa/reset`), unlink OIDC identities (`DELETE /admin/api/users/:id/oidc/:link_id`), inspect/remove mobile push devices (`DELETE /admin/api/users/:id/mobile-devices/:device_id`) and favorites storage usage (`favorites_summary`), inspect and revoke sessions (`POST /admin/api/users/:id/sessions/revoke-others`), inspect guilds and webhooks (`DELETE /admin/api/guilds/:id/webhooks/:webhook_id`), manage vanity URLs (`PATCH/DELETE /admin/api/guilds/:id/vanity-url`), toggle guild discovery (`PATCH /admin/api/guilds/:id/discovery`), transfer guild ownership (`POST /admin/api/guilds/:id/transfer-ownership`), create/delete invites, and manage OAuth2 applications and active tokens (`GET /admin/api/applications`, `POST /admin/api/applications/:id/revoke-tokens`, `DELETE /admin/api/applications/:id`).
- **Moderation & Live:** Review and resolve/dismiss/reopen user reports (`/admin/api/reports*`) including multi-step submission flow details (`report_submissions.steps_json`), search/delete messages (FTS5), view live voice participants and active Stage instances, server-mute/deafen (`PATCH /admin/api/voice/users/:user_id`), disconnect users from LiveKit, force-end active stages (`DELETE /admin/api/voice/stages/:channel_id`), list/unban guild bans, and inspect guild audit logs.
