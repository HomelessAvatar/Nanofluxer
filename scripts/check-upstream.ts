// SPDX-License-Identifier: AGPL-3.0-or-later

import { Glob } from 'bun';

const OPENAPI_URL = 'https://api.fluxer.app/v1/openapi.json';
const GATEWAY_EVENTS_DOC_URL =
  'https://raw.githubusercontent.com/fluxerapp/fluxer/main/fluxer_docs/src/content/docs/gateway/events.md';

const ROUTE_REGEX = /\b(?:app|routes)\.(get|post|put|patch|delete)\(\s*["'`]([^"'`]+)["'`]/g;
const ON_METHODS_REGEX = /\b(?:app|routes)\.on\(\s*\[([^\]]+)\]\s*,\s*["'`]([^"'`]+)["'`]/g;

const OUT_OF_SCOPE_PATTERNS: ReadonlyArray<{ label: string; test: (method: string, path: string) => boolean }> = [
  { label: 'Admin', test: (_m, p) => p === '/admin' || p.startsWith('/admin/') },
  { label: 'TestHarness', test: (_m, p) => p.startsWith('/test/') },
  { label: 'InternalRPC', test: (_m, p) => p.startsWith('/internal/rpc') },
  { label: 'VoiceNodeCluster', test: (_m, p) => p.startsWith('/voice/join') || p === '/voice/node' },
  {
    label: 'Billing/Stripe/OperatorPass/Donations',
    test: (_m, p) =>
      p.startsWith('/stripe/') ||
      p.startsWith('/donations/') ||
      p.startsWith('/operator-pass/') ||
      p.startsWith('/gifts') ||
      p.startsWith('/users/@me/gifts') ||
      p.startsWith('/users/@me/billing') ||
      (p.startsWith('/premium/') && p !== '/premium/state'),
  },
  {
    label: 'ActivityPub/ExternalOAuth',
    test: (_m, p) =>
      p.startsWith('/activitypub/') ||
      p === '/.well-known/webfinger' ||
      p.startsWith('/connections/bluesky/') ||
      p.startsWith('/users/@me/connections/bluesky/') ||
      p.startsWith('/users/@me/connections/oauth/') ||
      p.startsWith('/connections/oauth/'),
  },
  {
    label: 'AppAttest/PlayIntegrity/DSA',
    test: (_m, p) =>
      p.startsWith('/users/@me/app-attest/') ||
      p.startsWith('/users/@me/play-integrity/') ||
      p === '/users/@me/age-range/play-integrity' ||
      p.startsWith('/reports/dsa'),
  },
  {
    label: 'AccountEntry/InstantAccounts',
    test: (_m, p) =>
      p === '/auth/identify' ||
      p.startsWith('/auth/email-code/') ||
      p.startsWith('/auth/register/handoff') ||
      p === '/users/@me/claim' ||
      p === '/users/@me/date-of-birth/skip',
  },
  {
    label: 'SaaSWebhooks/LegacyMigration/Recovery',
    test: (_m, p) =>
      p.startsWith('/webhooks/sweego') ||
      p.startsWith('/webhooks/sendgrid') ||
      p.startsWith('/auth/origin-handoff') ||
      p === '/auth/recover' ||
      p === '/auth/email-revert' ||
      p === '/auth/admin-access/revoke' ||
      p === '/auth/authorize-ip' ||
      p === '/auth/sign-in-link' ||
      p.startsWith('/auth/ip-authorization/') ||
      p.startsWith('/users/@me/recovery-kit') ||
      p.startsWith('/users/@me/mfa/webauthn/migration') ||
      p.startsWith('/instance/setup/') ||
      p === '/users/@me/premium/reset' ||
      p === '/users/@me/guilds/@me/settings' ||
      p === '/harvest-downloads/:_',
  },
];

const OUT_OF_SCOPE_EVENTS = new Set([
  'OPERATOR_PASS_UPDATE',
  'RATE_LIMITED',
  'GUILD_SYNC',
  'GUILD_HEALTH_UPDATE',
  'GUILD_COUNTS_UPDATE',
  'PASSIVE_UPDATES',
  'VOICE_SIGNAL',
  'VOICE_JOIN_QUEUED',
  'THREAD_MEMBER_LIST_UPDATE',
  'FORUM_UNREADS',
  'GUILD_MEMBER_LIST_UPDATE',
  'GUILD_MEMBERS_CHUNK',
  'STAGE_COUNTS_UPDATE',
  'STAGE_AUDIENCE_LIST_UPDATE',
  'RECENT_MENTION_DELETE',
  'USER_CONNECTIONS_UPDATE',
  'WEBAUTHN_CREDENTIALS_UPDATE',
  'FAVORITE_MEME_CREATE',
  'FAVORITE_MEME_UPDATE',
  'FAVORITE_MEME_DELETE',
  'MESSAGE_REACTION_ADD_MANY',
  'MESSAGE_POLL_VOTE_ADD_MANY',
  'MESSAGE_POLL_VOTE_REMOVE_MANY',
]);

function normalizePath(rawPath: string): string {
  const cleaned = rawPath
    .replace(/\{([^}]+)\}/g, ':_')
    .replace(/:[^/]+/g, ':_')
    .replace(/\/+$/, '')
    .replace(/^\/v1(?=\/|$)/, '');
  return cleaned || '/';
}

async function collectLocalRoutes(): Promise<Set<string>> {
  const routes = new Set<string>();
  const glob = new Glob('src/**/*.ts');

  for await (const file of glob.scan('.')) {
    const content = await Bun.file(file).text();
    for (const m of content.matchAll(ROUTE_REGEX)) {
      const method = m[1]!.toUpperCase();
      const norm = normalizePath(m[2]!);
      routes.add(`${method} ${norm}`);
    }
    for (const m of content.matchAll(ON_METHODS_REGEX)) {
      const methods = m[1]!
        .split(',')
        .map((s) => s.replace(/['"\s]/g, '').toUpperCase())
        .filter(Boolean);
      const norm = normalizePath(m[2]!);
      for (const method of methods) {
        routes.add(`${method} ${norm}`);
      }
    }
  }

  return routes;
}

async function collectLocalEvents(): Promise<Set<string>> {
  const events = new Set<string>();
  const gatewayText = await Bun.file('src/gateway/GatewayServer.ts').text();
  const busText = await Bun.file('src/runtime/EventBus.ts').text();
  for (const txt of [gatewayText, busText]) {
    for (const m of txt.matchAll(/['"]([A-Z][A-Z0-9_]{2,})['"]/g)) {
      events.add(m[1]!);
    }
  }
  return events;
}

function classifyOutOfScope(method: string, normPath: string): string | null {
  for (const rule of OUT_OF_SCOPE_PATTERNS) {
    if (rule.test(method, normPath)) return rule.label;
  }
  return null;
}

async function main(): Promise<void> {
  const jsonOutput = process.argv.includes('--json');
  const localRoutes = await collectLocalRoutes();
  const localEvents = await collectLocalEvents();

  const specRes = await fetch(OPENAPI_URL, { headers: { 'User-Agent': 'nanofluxer-upstream-check' } });
  if (!specRes.ok) {
    console.error(`Failed to fetch ${OPENAPI_URL}: HTTP ${specRes.status}`);
    process.exit(1);
  }
  const fluxerVersion = specRes.headers.get('x-fluxer-version') ?? 'unknown';
  const spec = (await specRes.json()) as {
    info?: { version?: string };
    paths?: Record<string, Record<string, unknown>>;
  };

  const matched: string[] = [];
  const missingInScope: string[] = [];
  const outOfScope: Array<{ route: string; reason: string }> = [];
  let totalUpstreamRoutes = 0;

  for (const [rawPath, methodsObj] of Object.entries(spec.paths ?? {})) {
    for (const methodKey of Object.keys(methodsObj)) {
      const method = methodKey.toUpperCase();
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) continue;
      totalUpstreamRoutes += 1;
      const norm = normalizePath(rawPath);
      const routeKey = `${method} ${norm}`;
      const display = `${method} ${rawPath}`;

      if (localRoutes.has(routeKey)) {
        matched.push(display);
      } else {
        const reason = classifyOutOfScope(method, norm);
        if (reason) {
          outOfScope.push({ route: display, reason });
        } else {
          missingInScope.push(display);
        }
      }
    }
  }

  // Gateway dispatch events check
  let totalUpstreamEvents = 0;
  const missingEvents: string[] = [];
  try {
    const eventsRes = await fetch(GATEWAY_EVENTS_DOC_URL, {
      headers: { 'User-Agent': 'nanofluxer-upstream-check' },
    });
    if (eventsRes.ok) {
      const md = await eventsRes.text();
      for (const line of md.split('\n')) {
        const m = line.match(/^\|\s*\[([^\]]+)\]\([^)]+\)\s*\|/);
        if (!m) continue;
        const ev = m[1]!.trim().toUpperCase().replace(/\s+/g, '_');
        if (!ev) continue;
        totalUpstreamEvents += 1;
        if (!localEvents.has(ev) && !OUT_OF_SCOPE_EVENTS.has(ev)) {
          missingEvents.push(ev);
        }
      }
    }
  } catch {
    // Non-fatal if GitHub raw is unreachable
  }

  const report = {
    fluxerVersion,
    openApiVersion: spec.info?.version ?? 'unknown',
    localRoutesCount: localRoutes.size,
    totalUpstreamRoutes,
    matchedCount: matched.length,
    outOfScopeCount: outOfScope.length,
    missingInScopeCount: missingInScope.length,
    missingInScope: missingInScope.sort(),
    totalUpstreamEvents,
    missingEvents: missingEvents.sort(),
  };

  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`Fluxer Upstream Parity Check`);
  console.log(`  X-Fluxer-Version   : ${report.fluxerVersion}`);
  console.log(`  OpenAPI paths/ops  : ${Object.keys(spec.paths ?? {}).length} paths / ${report.totalUpstreamRoutes} operations`);
  console.log(`  Local routes       : ${report.localRoutesCount}`);
  console.log(`  Matched            : ${report.matchedCount}`);
  console.log(`  Out of scope       : ${report.outOfScopeCount}`);
  console.log(`  Missing (in-scope) : ${report.missingInScopeCount}`);

  if (report.missingInScope.length > 0) {
    console.log('\nMissing in-scope REST routes:');
    for (const r of report.missingInScope) {
      console.log(`  - ${r}`);
    }
  }

  if (report.totalUpstreamEvents > 0) {
    console.log(`\nGateway Events (${report.totalUpstreamEvents} documented, ${report.missingEvents.length} missing in-scope):`);
    for (const ev of report.missingEvents) {
      console.log(`  - ${ev}`);
    }
  }
}

await main();
