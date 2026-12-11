<img src="src/assets/brand/logo.png" width="76" align="right" alt="Nanofluxer Logo" />

# Nanofluxer

**Nanofluxer** (`v0.3.25`) is a single-binary self-hosted server compatible with official [`fluxerapp/fluxer`](https://github.com/fluxerapp/fluxer) Web and Desktop clients.

Licensed under **AGPL-3.0-or-later**. See [LICENSE](LICENSE).

---

## Features

Nanofluxer packages the core server into a single executable:

- **Fluxer Client Compatibility**: Works with official `fluxer_app` Web and Desktop clients.
- **Messaging & Search**: Channels, threads, forums, DMs, reactions, pins, saved messages, and full-text search.
- **Voice, Video & Screen Sharing**: Server voice channels and DM calls via LiveKit, with configurable quality limits up to 4K / 120 FPS.
- **Authentication & SSO**: Local accounts, invite-only or SSO-only registration, email verification, and OIDC single sign-on.
- **User Profiles & Social**: Persistent client settings, customizable profiles, friends and blocking, and personal notes.
- **Community & Extensions**: Role permissions, custom emojis and stickers, webhooks, server discovery, and OAuth2 applications.
- **Moderation & Audit Logs**: Kicks, bans, timeouts, user reports, message purging, and audit logs.
- **Push Notifications**: Web Push, UnifiedPush/ntfy, and mobile push support.
- **CLI & Web Admin**: Manage the server with `nanofluxer ctl` or enable the `/admin` web console.

See the [Documentation](#documentation) for architecture, protocol details, and configuration.

---

## Quick Start

### Prerequisites
- [Bun](https://bun.sh/) `1.4.4+`
- Optional for production voice and HTTPS: `livekit-server` and `caddy`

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

- [Configuration Reference](docs/configuration.md): Config files, environment variables, and runtime instance settings.
- [Deployment & Packaging Guide](docs/deployment.md): Docker, Caddy, LiveKit, `systemd`, Linux `install.sh`, WinGet, and Chocolatey.
- [CLI & Admin Panel Guide](docs/cli-and-admin.md): `nanofluxer ctl` commands, `/admin` web console, and backups.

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
