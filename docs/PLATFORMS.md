# Supported Platforms & Clients

## Server Runtime Targets

Nanofluxer compiles into a standalone native binary via `bun build --compile` and ships multi-architecture container images on GHCR (`ghcr.io/homelessavatar/nanofluxer`).

| Target | Distribution | Notes |
| --- | --- | --- |
| Linux `x86_64` | GitHub Release binary, Docker (`linux/amd64`), `deploy/install.sh` | Primary self-hosted server target |
| Linux `arm64` | GitHub Release binary, Docker (`linux/arm64`), `deploy/install.sh` | Raspberry Pi / ARM VPS compatible |
| Windows `x86_64` | GitHub Release binary, Chocolatey, WinGet (`packaging/`) | Local development and Windows hosting |
| Source (`bun`) | `bun run start` / `bun run dev` | Requires Bun `^1.4.4` |

### Companion Services

- **LiveKit SFU** (`livekit/livekit-server`): Required when `NANOFLUXER_VOICE_ENABLED=true` for WebRTC voice, camera, and screen sharing (TCP `7881`, UDP `7882`).
- **fluxer-app-proxy** (`ghcr.io/fluxerapp/fluxer-app-proxy`): Serves the official Fluxer Web SPA configured against Nanofluxer's `/.well-known/fluxer`.
- **Reverse Proxy** (Caddy recommended, template in `deploy/Caddyfile.template`): Terminates TLS and routes `/v1/*`, `/api/*`, `/.well-known/*`, `/gateway*`, `/media*`, `/admin*`, `/brand/*`, `/livekit*`, and SPA fallback traffic.

## Client Compatibility

| Client | Status | Notes |
| --- | --- | --- |
| **Fluxer Web** (via `fluxer-app-proxy`) | Supported | Full REST, Gateway (`zstd-stream`), OIDC SSO, LiveKit voice/4K120fps screen share, direct VAPID Web Push. |
| **Fluxer Desktop** (Electron) | Supported | Full REST, Gateway, LiveKit voice/video/screen share; OS notifications come directly from Gateway events. |
| **Fluxer Android** (Flutter) | Supported | Full REST, Gateway (`zstd-stream`), OIDC SSO (`fluxer://auth/sso/callback`), channel/role management, Members view, Applications, Linked devices, and LiveKit voice. Push notifications on the official APK go through the Fluxer Push Relay unless using a custom build or UnifiedPush. |
| **Nanofluxer Admin Web** (`/admin`) | Built-in | Responsive dark SPA embedded directly in the server binary; disable with `--cli-only`. |
