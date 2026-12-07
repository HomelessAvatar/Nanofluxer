<img src="src/assets/brand/logo.png" width="76" align="right" alt="Nanofluxer Logo" />

# Nanofluxer

**Nanofluxer** (`v0.3.5`) is an ultra-lightweight, single-binary self-hosted server compatible with official [`fluxerapp/fluxer`](https://github.com/fluxerapp/fluxer) Web and Desktop clients.

> Licensed under the **GNU Affero General Public License v3.0 or later** (`AGPL-3.0-or-later`). See [LICENSE](LICENSE).

---

## Features

Nanofluxer replaces a multi-service stack with a single self-contained executable:

- **Drop-in Fluxer Compatibility** — Works out of the box with official `fluxer_app` Web and Desktop clients.
- **Real-Time Messaging & Search** — Channels, threads, forums, DMs, reactions, pins, saved messages, and full-text search.
- **Voice, Video & Screen Sharing** — Guild voice channels and DM calls powered by LiveKit, with configurable quality limits up to 4K / 120 FPS.
- **Authentication & SSO** — Local accounts, invite-only or SSO-only registration, email verification, and OIDC single sign-on.
- **User Profiles & Social** — Persistent client preferences, customizable profiles, friends & blocking, and personal notes.
- **Community & Extensions** — Role permissions, custom emojis & stickers, webhooks, server discovery, and OAuth2 applications.
- **Moderation & Audit Logs** — Kicks, bans, timeouts, user reports, message purging, and audit trails.
- **Push Notifications** — Web Push, UnifiedPush/ntfy, and mobile push support.
- **CLI & Optional Web Admin** — Manage your server via `nanofluxer ctl` or enable the built-in `/admin` console.

For architecture, protocol details, and configuration options, see the [Documentation](#documentation).

---

## Quick Start

### Prerequisites
- [Bun](https://bun.sh/) `1.4.4+`
- Optional for voice and HTTPS in production: `livekit-server` and `caddy`

### Run from Source
```sh
bun install
bun run src/index.ts ctl init
bun run dev
```

### Build & Run Single Binary
```sh
bun run build
./dist/nanofluxer ctl init --web-admin
./dist/nanofluxer serve
```

Or run the built-in supervisor to manage Nanofluxer, LiveKit, and Caddy together:
```sh
./dist/nanofluxer supervisor --config ./nanofluxer.toml
```

---

## Documentation

- [Configuration Reference](docs/configuration.md) — Config files, environment variables, and runtime instance settings
- [Deployment & Packaging Guide](docs/deployment.md) — Docker, Caddy, LiveKit, `systemd`, Linux `install.sh`, WinGet, and Chocolatey
- [CLI & Admin Panel Guide](docs/cli-and-admin.md) — `nanofluxer ctl` commands, `/admin` web console, and backups

---

## Development

```sh
bun test            # Run test suite
bun run typecheck   # Run TypeScript check
bun run build       # Compile standalone binary to dist/nanofluxer
```

---

## License

Nanofluxer is free software licensed under **AGPL-3.0-or-later**. See [LICENSE](LICENSE) for the full text.
