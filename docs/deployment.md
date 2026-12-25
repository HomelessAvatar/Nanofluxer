# Deployment & Packaging Guide

Nanofluxer `v0.5.4` is designed for single-host deployment with **Caddy** (TLS + `fluxer_app` SPA), **LiveKit** (WebRTC SFU), and the compiled **Nanofluxer** binary.

---

## Architecture & Ports

| Component | Port / Protocol | Purpose |
| :--- | :--- | :--- |
| **Caddy** | `80/tcp`, `443/tcp` | Edge TLS, proxies API/Gateway/LiveKit, serves `fluxer_app` SPA on `/` |
| **Nanofluxer** | `18080/tcp` (localhost) | HTTP API (`/v1/*`, `/*`), WebSocket Gateway (`/gateway`), Media, Push, optional `/admin` |
| **LiveKit Server** | `17880/tcp` (localhost), `7881/tcp`, `7882/udp` | WebRTC SFU signaling (`/livekit*` via Caddy) and media transport |

> Ensure firewall rules allow `80/tcp`, `443/tcp`, `7881/tcp`, and `7882/udp`. For 4K 120 FPS screen sharing, increase Linux kernel UDP buffers (for example `net.core.rmem_max=8388608` and `net.core.wmem_max=8388608` in `/etc/sysctl.d/99-livekit.conf`) so LiveKit does not drop high-bitrate WebRTC packets.

---

## Option 1: Built-in Supervisor (Recommended for Single Host)

`nanofluxer supervisor` generates runtime configs for `livekit-server` and `caddy` from your `nanofluxer.toml` and supervises all three processes:

```sh
nanofluxer ctl init --config /etc/nanofluxer/nanofluxer.toml --db /var/lib/nanofluxer/nanofluxer.db
nanofluxer supervisor --config /etc/nanofluxer/nanofluxer.toml
```

Use `--no-livekit` or `--no-caddy` if you manage either service externally.

---

## Option 2: Templates & `systemd`

Ready-to-use templates live in [`deploy/`](../deploy):

- [`deploy/Caddyfile.template`](../deploy/Caddyfile.template): Proxies `/.well-known/*`, `/_health`, `/v1/*`, `/gateway*`, `/auth/callback`, `/admin*`, `/brand/*`, `/media*`, `/internal/*` to Nanofluxer (`127.0.0.1:18080`), `/livekit*` to LiveKit (`127.0.0.1:17880`), and falls through to `/srv/fluxer_app/index.html` (including `/auth/sso/callback` for browser OIDC).
- [`deploy/livekit.yaml.template`](../deploy/livekit.yaml.template): Configures `rtc.tcp_port: 7881`, `rtc.udp_port: 7882`, and webhook delivery to `http://127.0.0.1:18080/internal/livekit/webhook`.
- [`deploy/systemd/nanofluxer.service`](../deploy/systemd/nanofluxer.service): Hardened `systemd` unit running `nanofluxer supervisor`.

---

## Option 3: Docker & Docker Compose

A ready-to-use multi-service template is provided in [`deploy/compose.yaml`](../deploy/compose.yaml), which runs:
- `nanofluxer` (`ghcr.io/homelessavatar/nanofluxer:0.5.4`)
- `livekit` (`livekit/livekit-server:latest` on `7881/tcp` + `7882/udp`)
- `fluxer-app` (`ghcr.io/fluxerapp/fluxer-app-proxy:latest` serving the official Fluxer web client)

Or build and run the standalone Alpine image from [`deploy/Dockerfile`](../deploy/Dockerfile):

```sh
docker build -f deploy/Dockerfile -t nanofluxer:0.1.0 .
docker run -d \
  --name nanofluxer \
  -p 18080:18080 \
  -v nanofluxer_data:/var/lib/nanofluxer \
  nanofluxer:0.1.0
```

> The Docker image contains FFmpeg for preview images of videos. With the standalone binary, install `ffmpeg` with the package manager of your system to get them.

> When `NANOFLUXER_HOST=0.0.0.0` (the Dockerfile default), Nanofluxer automatically normalizes the LiveKit webhook URL to `127.0.0.1` when generating `livekit.yaml`.

### Changing the public address

The mobile app keeps the API address it signed in with. After `NANOFLUXER_PUBLIC_URL` changes, an old sign-in still works through the old domain, but pictures and files stay blank: their links use the new domain, and the app does not send its session there. Sign out of the app and sign in again with the new address.

---

## Linux & Windows Packaging

- **Linux install script:** [`deploy/install.sh`](../deploy/install.sh) (`x64` and `arm64`)
- **Windows WinGet manifest:** [`packaging/winget/nanofluxer.yaml`](../packaging/winget/nanofluxer.yaml)
- **Windows Chocolatey spec:** [`packaging/chocolatey/nanofluxer.nuspec`](../packaging/chocolatey/nanofluxer.nuspec)
