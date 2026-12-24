# Development Guide

This guide covers local development, testing, inspecting official Fluxer protocol schemas, and releasing new Nanofluxer versions.

## Prerequisites

- **Bun** `^1.4.4` (provides runtime, `bun test`, `bun:sqlite`, and `bun build --compile`)
- **Git** and **GitHub CLI (`gh`)** (optional, helpful for checking official `fluxerapp/fluxer` schemas and watching release workflows)

## Local Workflow

```bash
# Install dependencies
bun install --frozen-lockfile

# Run in watch mode (default port 18080)
bun run dev

# Typecheck
bunx tsc --noEmit

# Run full test suite (33 files, in-memory SQLite)
bun test

# Run a single test file
bun test tests/guild/GuildAndThreads.test.ts

# Compile standalone binary
bun run build
./dist/nanofluxer --version
```

On Windows PowerShell, `.\dist\nanofluxer.exe --version` verifies the compiled binary.

## Testing Strategy

- All tests live under `tests/` and mirror the `src/` module layout.
- Tests create isolated harnesses using `openDatabase(':memory:')`, a fresh `EphemeralStore`, `EventBus`, and `createHttpApp(...)` so suites run fast and deterministically without touching disk state or external networks.
- Gateway and Voice tests spin up real ephemeral `Bun.serve` sockets on port `0` (`tests/gateway/GatewayServer.test.ts`, `tests/voice/VoiceAndLiveKit.test.ts`).
- `tests/setup.ts` (preloaded through `bunfig.toml`) points media storage at a temporary directory, so tests never write into the repository. `tests/helpers/live.ts` starts an app with a real Gateway socket.
- Voice tests replace the LiveKit API with a fake. After changing `LiveKitService.ts` or the generated `livekit.yaml`, also try them with a real `livekit-server`.
- Every bug fix or new endpoint should include a regression test in the matching test file.

## Verifying Fluxer Protocol Compatibility

When adding an endpoint or debugging a client error (Web, Desktop, or Android):

1. **Check official Fluxer schemas:** The official Fluxer repository (`fluxerapp/fluxer`) is public on GitHub. You can inspect exact request/response Zod schemas and UI expectations directly via `gh api`:
   - `fluxer_common/js/schema/src/domains/...` (authoritative REST & Gateway schemas)
   - `fluxer_api/src/api/...` (reference server behavior)
   - `fluxer_app/src/features/...` (web/desktop client request paths and field parsing)
2. **Watch for strict client parsing:**
   - Android (Flutter/Dart) and Web (`fluxer_app`) can show generic "Network error" or "Unable to load" screens even on HTTP `200` if a required field is `null` or missing (for example `client_info.device` must be `"mobile" | "desktop"`, `READY` must include `auth_session_id_hash`, `members-search` expects flat items with Unix-second `joined_at` and `supplemental`, and `AccountTab` expects both `'sso'` and `'sso_identity:oidc'` in `user.traits`).
3. **Check Hono route registration order:** Register static sub-paths before parameterized routes (`/:id`) in `src/app.ts` and individual controllers.

## Adding Database Migrations

1. Add a new sequentially numbered SQL file under `src/db/migrations/` (next available: `0009_<name>.sql`).
2. Never make breaking edits to already-released migration files (`0001`..`0008`).
3. Verify that both fresh `:memory:` databases and upgrades from previous schemas pass `bun test tests/db/Database.test.ts`.

## Release Checklist

Every release must keep all versioned files and documentation in sync:

1. **Update version across all 13 files:**
   - `package.json`
   - `src/admin/CliCommands.ts`
   - `src/config/Config.ts`
   - `src/admin/web/index.html`
   - `deploy/compose.yaml`
   - `deploy/install.sh`
   - `packaging/chocolatey/nanofluxer.nuspec`
   - `packaging/winget/nanofluxer.yaml`
   - `tests/admin/CliAndAdminWeb.test.ts`
   - `tests/core/Config.test.ts`
   - `README.md`
   - `docs/configuration.md`
   - `docs/deployment.md`
2. **Update documentation:** Reflect notable changes in `README.md`, `docs/STATUS.md`, and any relevant `docs/*.md` files. Do not use em dashes in `README.md` or `docs/`.
3. **Verify locally:**
   - `bunx tsc --noEmit` (0 errors)
   - `bun test` (all tests pass)
   - `bun run build` and `./dist/nanofluxer --version` matches the new version
4. **Commit, tag, and push:**
   ```bash
   git add -A
   git commit -m "vX.Y.Z: short summary"
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin main --tags
   ```
5. **CI & Release:** Pushing a `vX.Y.Z` tag triggers `.github/workflows/release.yml`, which runs typecheck + tests, builds Linux (`x64`/`arm64`) and Windows (`x64`) binaries, pushes the multi-arch Docker image to GHCR (`ghcr.io/homelessavatar/nanofluxer:X.Y.Z`), and publishes the GitHub Release.
