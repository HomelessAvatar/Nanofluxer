# Configuration Reference

Nanofluxer loads configuration in the following precedence order (later sources override earlier ones):

1. Built-in defaults (`0.5.5`)
2. Config file (`--config <path>`, `NANOFLUXER_CONFIG`, or auto-detected `./nanofluxer.toml` / `./nanofluxer.json`)
3. Environment variables (`NANOFLUXER_*`)
4. CLI flags (`--host`, `--port`, `--db`, `--cli-only`, `--web-admin`)
5. Runtime instance overrides stored in SQLite (`instance_config` key `instance_settings`, editable via `/admin -> Settings` without restarting)

---

## Example `nanofluxer.toml`

```toml
version = "0.5.5"

[server]
host = "127.0.0.1"
port = 18080
publicUrl = "https://chat.example.com"
trustProxy = true
corsOrigins = []

[db]
path = "./data/nanofluxer.db"
busyTimeoutMs = 5000

[registration]
mode = "open" # "open" | "invite_only" | "sso_only"
requireEmailVerification = false
minAge = 13

[email]
driver = "none" # "none" | "resend" | "smtp"
from = "noreply@example.com"
# resendApiKey = "re_..."
# [email.smtp]
# host = "smtp.example.com"
# port = 587
# secure = false
# username = "smtp-user"
# password = "smtp-password"

[oidc]
enabled = false
providerName = "SSO"
issuerUrl = ""
clientId = ""
clientSecret = ""
autoRegister = true
allowVerifiedEmailLinking = false
allowedDomains = []

[voice]
enabled = true
livekitUrl = "ws://127.0.0.1:17880"
livekitInternalUrl = "http://127.0.0.1:17880"
livekitApiKey = ""
livekitApiSecret = ""
tcpPort = 7881
udpPort = 7882

[media]
dataDir = "./data/media"
maxFileSizeBytes = 26214400 # 25 MiB
signingSecret = ""
signedReadUrls = true
readUrlTtlSeconds = 3600
uploadUrlTtlSeconds = 900
publicCaddyServe = false
ffmpegPath = "ffmpeg" # makes preview images of videos, "" turns them off

[linkPreviews]
enabled = true # fetch linked pages to show previews

[gif]
klipyApiKey = "" # GIF search stays empty without a key

[push]
enabled = true
vapidSubject = "mailto:admin@example.com"

[admin]
webEnabled = false
cliOnly = true
# setupToken = "..."
```

---

## Environment Variables

| Variable | Config Path | Default |
| :--- | :--- | :--- |
| `NANOFLUXER_CONFIG` | Config file path (`.toml` or `.json`) | `./nanofluxer.toml` or `./nanofluxer.json` |
| `NANOFLUXER_HOST` | `server.host` | `127.0.0.1` |
| `NANOFLUXER_PORT` | `server.port` | `18080` |
| `NANOFLUXER_PUBLIC_URL` | `server.publicUrl` | `http://127.0.0.1:18080` |
| `NANOFLUXER_STATIC_CDN_URL` | `server.staticCdnUrl` | `<publicUrl>/brand/static` (built-in default avatars) |
| `NANOFLUXER_TRUST_PROXY` | `server.trustProxy` | `true` |
| `NANOFLUXER_DB_PATH` | `db.path` | `./data/nanofluxer.db` |
| `NANOFLUXER_DB_BUSY_TIMEOUT_MS` | `db.busyTimeoutMs` | `5000` |
| `NANOFLUXER_EMAIL_DRIVER` | `email.driver` | `none` |
| `NANOFLUXER_EMAIL_FROM` | `email.from` | `noreply@localhost` |
| `NANOFLUXER_RESEND_API_KEY` | `email.resendApiKey` | `""` |
| `NANOFLUXER_REGISTRATION_MODE` | `registration.mode` | `open` |
| `NANOFLUXER_REQUIRE_EMAIL_VERIFICATION` | `registration.requireEmailVerification` | `false` |
| `NANOFLUXER_OIDC_ENABLED` | `oidc.enabled` | `false` |
| `NANOFLUXER_OIDC_PROVIDER_NAME` | `oidc.providerName` | `SSO` |
| `NANOFLUXER_OIDC_ISSUER_URL` | `oidc.issuerUrl` | `""` |
| `NANOFLUXER_OIDC_CLIENT_ID` | `oidc.clientId` | `""` |
| `NANOFLUXER_OIDC_CLIENT_SECRET` | `oidc.clientSecret` | `""` |
| `NANOFLUXER_OIDC_AUTO_REGISTER` | `oidc.autoRegister` | `true` |
| `NANOFLUXER_OIDC_ALLOW_VERIFIED_EMAIL_LINKING` | `oidc.allowVerifiedEmailLinking` | `false` |
| `NANOFLUXER_VOICE_ENABLED` | `voice.enabled` | `true` |
| `NANOFLUXER_LIVEKIT_URL` | `voice.livekitUrl` | `ws://127.0.0.1:17880` |
| `NANOFLUXER_LIVEKIT_INTERNAL_URL` | `voice.livekitInternalUrl` | `http://127.0.0.1:17880` |
| `NANOFLUXER_LIVEKIT_API_KEY` | `voice.livekitApiKey` | `""` (auto-resolved/persisted) |
| `NANOFLUXER_LIVEKIT_API_SECRET` | `voice.livekitApiSecret` | `""` (auto-resolved/persisted) |
| `NANOFLUXER_VOICE_TCP_PORT` | `voice.tcpPort` | `7881` |
| `NANOFLUXER_VOICE_UDP_PORT` | `voice.udpPort` | `7882` |
| `NANOFLUXER_MEDIA_DIR` | `media.dataDir` | `./data/media` |
| `NANOFLUXER_MEDIA_MAX_FILE_SIZE` | `media.maxFileSizeBytes` | `26214400` |
| `NANOFLUXER_MEDIA_SIGNING_SECRET` | `media.signingSecret` | `""` |
| `NANOFLUXER_MEDIA_SIGNED_READS` | `media.signedReadUrls` | `true` |
| `NANOFLUXER_MEDIA_PUBLIC_CADDY_SERVE` | `media.publicCaddyServe` | `false` |
| `NANOFLUXER_FFMPEG_PATH` | `media.ffmpegPath` | `"ffmpeg"` |
| `NANOFLUXER_LINK_PREVIEWS` | `linkPreviews.enabled` | `true` |
| `NANOFLUXER_KLIPY_API_KEY` | `gif.klipyApiKey` | `""` |
| `NANOFLUXER_PUSH_ENABLED` | `push.enabled` | `true` |
| `NANOFLUXER_VAPID_SUBJECT` | `push.vapidSubject` | `mailto:admin@localhost` |
| `NANOFLUXER_ADMIN_WEB` | `admin.webEnabled` (`cliOnly = !webEnabled`) | `false` |
| `NANOFLUXER_SETUP_TOKEN` | `admin.setupToken` | `""` |

---

## Security Notes

- **OIDC Account Linking:** `oidc.allowVerifiedEmailLinking` defaults to `false`. Even when enabled, Nanofluxer strictly refuses to link an OIDC login to an existing local account unless both the IdP `email_verified` claim and the local account's `email_verified` status are `true`.
- **Sliding 30-Day Sessions:** Newly issued session tokens expire after 30 days of inactivity (`expires_at`) and automatically extend by 30 days whenever used on authenticated REST or Gateway requests.
- **Outbound Requests:** With `linkPreviews.enabled`, the server contacts the sites that members link to, which reveals the server's IP address to them. Private and reserved addresses are refused. The same applies to pictures that webhook messages name with `avatar_url`. Set it to `false` to turn both off. GIF searches go to `api.klipy.com` only when a key is set.
- **SQLite Storage:** Always place `db.path` on a local filesystem (not NFS/SMB) so SQLite `WAL` mode and `busy_timeout` operate reliably.
- **VAPID & LiveKit Secrets:** If `push.vapidPublicKey`/`vapidPrivateKey` or `voice.livekitApiSecret` are omitted, Nanofluxer generates and persists them in the `instance_config` SQLite table so restarts and `supervisor` remain consistent.
