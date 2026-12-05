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
