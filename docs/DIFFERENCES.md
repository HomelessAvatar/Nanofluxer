# Architectural Differences from Official Fluxer

Nanofluxer is designed to be protocol-compatible with official Fluxer clients (`fluxer-app-proxy`, Fluxer Desktop, Fluxer Android) while drastically simplifying deployment and resource usage. This document records the intentional differences so future contributors and AI agents do not re-introduce unnecessary distributed complexity.

## Storage & Infrastructure

| Area | Official Fluxer (`fluxerapp/fluxer`) | Nanofluxer |
| --- | --- | --- |
| Primary database | Cassandra / ScyllaDB | Single SQLite file (`bun:sqlite`, WAL mode) |
| Full-text search | External search / indexing stack | Built-in SQLite FTS5 (`messages_fts`) |
| Ephemeral state & pub/sub | Redis + NATS / internal RPC | In-process `EphemeralStore` + `EventBus` |
| Media storage | Object storage / media proxy cluster | Local filesystem (`LocalStorageDriver`) served through API or Caddy |
| Deployment footprint | Multi-service cluster | Single compiled binary + LiveKit SFU (+ optional `fluxer-app-proxy`) |
| Backups | Distributed snapshots | Single-file hot backup via SQLite `VACUUM INTO` |

## Admin & Operations

- **Embedded Admin Console:** Nanofluxer bundles its own dark-themed `/admin` SPA directly inside the binary (`src/admin/web/`), plus a full CLI (`nanofluxer ctl`). Setting `--cli-only` or `NANOFLUXER_ADMIN_WEB=false` cleanly disables `/admin` and `/admin/api/*` (returning `404`).
- **Separate Admin Session:** The `/admin` SPA and `fluxer-app-proxy` client are separate SPAs on the same origin and keep separate client-side session tokens.

## Push Notifications

- **Web / PWA:** Nanofluxer generates and persists its own VAPID keypair in `instance_config` and advertises `delivery_mode: "direct"` in `/.well-known/fluxer`. Web Push payloads are encrypted directly (RFC 8291 `aes128gcm`) and sent to browser push endpoints without any relay.
- **Desktop:** Notifications arrive directly over the WebSocket Gateway (`/gateway`).
- **Android (Official APK):** Because Google FCM only accepts push requests signed by the Firebase project compiled into the APK, the official Fluxer Android app uses the Fluxer Push Relay unless rebuilt with custom Firebase credentials or paired with a UnifiedPush client. Nanofluxer already implements `web`, `unifiedpush`, `fcm`, and `apns` drivers in `src/push/PushDispatcher.ts`.

## Intentionally Omitted / Stubbed Features

Self-hosted private communities do not need commercial SaaS subsystems. Nanofluxer intentionally omits or returns minimal safe responses for:

- **Billing, Stripe, Premium, and Gifts:** `stripe_enabled`, `premium_enabled`, and `stripe_serviceable` are `false` in `/.well-known/fluxer`. `GET /premium/state` returns `{ active: false, plan: null }`. Gift and refund endpoints are not implemented.
- **Phone verification:** `phone_verification_enabled` is `false`.
- **Bot accounts & channel following:** OAuth2 applications work, but bot users and announcement followers do not exist. Their routes answer `400 NOT_IMPLEMENTED` instead of pretending to succeed.
- **Connections:** Only `domain` connections can be verified (DNS TXT `_fluxer.<domain>` with `fluxer-verification=<token>`). Other types are stored as unverified.
- **Experiments & telemetry:** `GET /experiments` returns empty assignments (`{ assignments: [], guild_experiments: [] }`).
- **External OAuth social connections & instant/unclaimed accounts:** External social OAuth link flows (Spotify, Bluesky, etc.) and unclaimed instant-account flows are out of scope; standard OIDC SSO (e.g., Authelia, Keycloak, Authentik) is supported for login and account linking.
