# Upstream Fluxer Tracking

Nanofluxer tracks protocol changes in the official [`fluxerapp/fluxer`](https://github.com/fluxerapp/fluxer) repository so new client features and REST/Gateway schema updates can be detected before upgrading `fluxer-app-proxy`, Fluxer Desktop, or Android clients.

## Automated Parity Check

Run the built-in upstream diff script from the repository root:

```bash
bun run upstream:check
# Strict check (exits with code 2 if any drift is detected):
bun run upstream:check -- --fail-on-drift
# Markdown report (used by GitHub Actions issue automation):
bun run upstream:check -- --markdown
# Machine-readable JSON output:
bun run upstream:check -- --json
# Refresh scripts/upstream-baseline.json after syncing new upstream changes:
bun run upstream:update-baseline
```

Supported CLI options:

- `--json` / `--json-out <path>`: Emit machine-readable JSON output to stdout or write it to a file.
- `--markdown` / `--markdown-out <path>`: Render a Markdown parity report to stdout or write it to a file.
- `--baseline <path>`: Override the default baseline snapshot path (`scripts/upstream-baseline.json`).
- `--fail-on-drift`: Exit with status code `2` when missing routes, missing events, tracked schema changes, new discovery keys/features, or new `fluxerapp` org repositories are detected (keeps exit `1` reserved for network/HTTP fetch errors).
- `--update-baseline`: Update `scripts/upstream-baseline.json` from live upstream responses.

The script:
1. Scans local Hono route registrations under `src/**/*.ts` and Gateway dispatch events in `src/gateway/GatewayServer.ts` and `src/runtime/EventBus.ts`.
2. Fetches the live official OpenAPI specification at `https://api.fluxer.app/v1/openapi.json` (logging the `X-Fluxer-Version` header), `https://api.fluxer.app/v1/.well-known/fluxer`, and `fluxer_docs/src/content/docs/gateway/events.md`.
3. Diffs 15 tracked critical OpenAPI response schemas (`WellKnownFluxerResponse`, `UserPrivateResponse`, `UserPartialResponse`, `UserSettingsResponse`, `GuildResponse`, `GuildMemberResponse`, `ChannelResponse`, `MessageResponseSchema`, `MessagePollResponse`, `FavoriteItemResponse`, `StageInstanceResponse`, `WebhookResponse`, `ReportFlowResponse`, `ApplicationResponse`, `OAuth2TokenResponse`) plus `/.well-known/fluxer` keys/features against `scripts/upstream-baseline.json`.
4. Queries `https://api.github.com/orgs/fluxerapp/repos` (using `GITHUB_TOKEN` when present) to detect newly created repositories under the `fluxerapp` GitHub organization.
5. Filters out intentionally out-of-scope commercial/distributed subsystems (Stripe, Operator Pass, Donations, Store Billing, Test Harness `/test/*`, upstream `/admin/*`, ActivityPub, Bluesky/external OAuth connections, App Attest / Play Integrity, EU DSA flows, instant/unclaimed accounts, multi-node voice cluster `/voice/join*`, internal RPC, and SaaS email webhooks).

## Scheduled GitHub Actions Watch

[`.github/workflows/upstream-watch.yml`](../.github/workflows/upstream-watch.yml) runs `bun scripts/check-upstream.ts --fail-on-drift` automatically twice per week (Monday and Thursday at `06:00 UTC`) and on manual `workflow_dispatch`:

- Publishes the Markdown report into the GitHub Actions Step Summary on every run.
- When drift is detected (exit code `2`), automatically opens or updates a single open tracking issue labeled `upstream-sync` instead of creating duplicate issues.
- When no drift remains, comments on the open `upstream-sync` issue and closes it.

The check compares route names, event names, and the fields of the tracked response schemas. It does not compare request bodies or behavior, so a clean report does not prove that a route behaves like upstream.

## Official Sources to Watch

When inspecting upstream changes manually (`gh api` or GitHub UI):

- **REST API controllers:** `fluxer_api/src/api/`
- **Request/response and Gateway schemas:** `fluxer_common/js/schema/` (moved from `packages/schema` in upstream PR #4692)
- **Gateway dispatch events:** `fluxer_docs/src/content/docs/gateway/events.md`
- **Live OpenAPI spec:** `https://api.fluxer.app/v1/openapi.json`
