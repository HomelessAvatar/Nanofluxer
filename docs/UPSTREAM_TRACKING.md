# Upstream Fluxer Tracking

Nanofluxer tracks protocol changes in the official [`fluxerapp/fluxer`](https://github.com/fluxerapp/fluxer) repository so new client features and REST/Gateway schema updates can be detected before upgrading `fluxer-app-proxy`, Fluxer Desktop, or Android clients.

## Automated Parity Check

Run the built-in upstream diff script from the repository root:

```bash
bun run upstream:check
# Or machine-readable JSON output:
bun run upstream:check -- --json
```

The script:
1. Scans local Hono route registrations under `src/**/*.ts` and Gateway dispatch events in `src/gateway/GatewayServer.ts` and `src/runtime/EventBus.ts`.
2. Fetches the live official OpenAPI specification at `https://api.fluxer.app/v1/openapi.json` (logging the `X-Fluxer-Version` header) and `fluxer_docs/src/content/docs/gateway/events.md`.
3. Filters out intentionally out-of-scope commercial/distributed subsystems (Stripe, Operator Pass, Donations, Store Billing, Test Harness `/test/*`, upstream `/admin/*`, ActivityPub, Bluesky/external OAuth connections, App Attest / Play Integrity, EU DSA flows, instant/unclaimed accounts, multi-node voice cluster `/voice/join*`, internal RPC, and SaaS email webhooks).
4. Prints any newly added in-scope REST endpoints or Gateway dispatch events missing from Nanofluxer.

## Official Sources to Watch

When inspecting upstream changes manually (`gh api` or GitHub UI):

- **REST API controllers:** `fluxer_api/src/api/`
- **Request/response and Gateway schemas:** `fluxer_common/js/schema/` (moved from `packages/schema` in upstream PR #4692)
- **Gateway dispatch events:** `fluxer_docs/src/content/docs/gateway/events.md`
- **Live OpenAPI spec:** `https://api.fluxer.app/v1/openapi.json`
