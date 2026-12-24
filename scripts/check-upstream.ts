// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHttpApp } from '../src/app';
import { loadConfig } from '../src/config/Config';
import { SnowflakeGenerator } from '../src/core/Snowflake';
import { openDatabase } from '../src/db/Database';
import { EphemeralStore } from '../src/runtime/EphemeralStore';

export const OPENAPI_URL = 'https://api.fluxer.app/v1/openapi.json';
export const GATEWAY_EVENTS_DOC_URL =
  'https://raw.githubusercontent.com/fluxerapp/fluxer/main/fluxer_docs/src/content/docs/gateway/events.md';
export const WELL_KNOWN_URL = 'https://api.fluxer.app/v1/.well-known/fluxer';
export const ORG_REPOS_URL = 'https://api.github.com/orgs/fluxerapp/repos?per_page=100';
export const DEFAULT_BASELINE_PATH = 'scripts/upstream-baseline.json';

export const TRACKED_SCHEMA_NAMES = [
  'WellKnownFluxerResponse',
  'UserPrivateResponse',
  'UserPartialResponse',
  'UserSettingsResponse',
  'GuildResponse',
  'GuildMemberResponse',
  'ChannelResponse',
  'MessageResponseSchema',
  'MessagePollResponse',
  'FavoriteItemResponse',
  'StageInstanceResponse',
  'WebhookResponse',
  'ReportFlowResponse',
  'ApplicationResponse',
  'OAuth2TokenResponse',
] as const;

export interface SchemaFieldSnapshot {
  properties: string[];
  required: string[];
}

export interface UpstreamBaseline {
  fluxerVersion: string;
  updatedAt: string;
  orgRepos: string[];
  wellKnownKeys: string[];
  wellKnownFeatureKeys: string[];
  trackedSchemas: Record<string, SchemaFieldSnapshot>;
}

export interface SchemaDiffItem {
  schema: string;
  missingSchema?: boolean;
  addedProperties: string[];
  removedProperties: string[];
  addedRequired: string[];
  removedRequired: string[];
}

export interface KeySetDiff {
  added: string[];
  removed: string[];
}

export interface UpstreamReport {
  fluxerVersion: string;
  openApiVersion: string;
  baselineVersion: string | null;
  localRoutesCount: number;
  totalUpstreamRoutes: number;
  matchedCount: number;
  outOfScopeCount: number;
  missingInScopeCount: number;
  missingInScope: string[];
  totalUpstreamEvents: number;
  missingEvents: string[];
  schemaChanges: SchemaDiffItem[];
  wellKnownKeyChanges: KeySetDiff;
  wellKnownFeatureChanges: KeySetDiff;
  orgRepoChanges: KeySetDiff;
  warnings: string[];
  hasDrift: boolean;
}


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

export function normalizePath(rawPath: string): string {
  const cleaned = rawPath
    .replace(/\{([^}]+)\}/g, ':_')
    .replace(/:[^/]+/g, ':_')
    .replace(/\/+$/, '')
    .replace(/^\/v1(?=\/|$)/, '');
  return cleaned || '/';
}

export function classifyOutOfScope(method: string, normPath: string): string | null {
  for (const rule of OUT_OF_SCOPE_PATTERNS) {
    if (rule.test(method, normPath)) return rule.label;
  }
  return null;
}

export function extractSchemaSnapshot(
  componentsSchemas: Record<string, unknown>,
  schemaNames: readonly string[] = TRACKED_SCHEMA_NAMES,
): Record<string, SchemaFieldSnapshot> {
  const snapshot: Record<string, SchemaFieldSnapshot> = {};
  for (const name of schemaNames) {
    const raw = componentsSchemas[name];
    if (!raw || typeof raw !== 'object') continue;
    const schemaObj = raw as { properties?: unknown; required?: unknown };
    const properties =
      schemaObj.properties && typeof schemaObj.properties === 'object'
        ? Object.keys(schemaObj.properties as Record<string, unknown>).sort()
        : [];
    const required = Array.isArray(schemaObj.required)
      ? schemaObj.required.filter((item): item is string => typeof item === 'string').sort()
      : [];
    snapshot[name] = { properties, required };
  }
  return snapshot;
}

export function diffKeySets(baselineKeys: readonly string[], currentKeys: readonly string[]): KeySetDiff {
  const baseSet = new Set(baselineKeys);
  const currSet = new Set(currentKeys);
  const added = [...currSet].filter((k) => !baseSet.has(k)).sort();
  const removed = [...baseSet].filter((k) => !currSet.has(k)).sort();
  return { added, removed };
}

export function diffSchemaSnapshots(
  baseline: Record<string, SchemaFieldSnapshot>,
  current: Record<string, SchemaFieldSnapshot>,
  trackedNames: readonly string[] = TRACKED_SCHEMA_NAMES,
): SchemaDiffItem[] {
  const allNames = [...new Set([...trackedNames, ...Object.keys(baseline)])].sort();
  const diffs: SchemaDiffItem[] = [];

  for (const schema of allNames) {
    const baseEntry = baseline[schema];
    const currEntry = current[schema];

    if (!baseEntry && !currEntry) continue;
    if (baseEntry && !currEntry) {
      diffs.push({
        schema,
        missingSchema: true,
        addedProperties: [],
        removedProperties: [...baseEntry.properties].sort(),
        addedRequired: [],
        removedRequired: [...baseEntry.required].sort(),
      });
      continue;
    }

    const baseProps = baseEntry?.properties ?? [];
    const currProps = currEntry!.properties;
    const baseReq = baseEntry?.required ?? [];
    const currReq = currEntry!.required;

    const propDiff = diffKeySets(baseProps, currProps);
    const reqDiff = diffKeySets(baseReq, currReq);

    if (
      propDiff.added.length > 0 ||
      propDiff.removed.length > 0 ||
      reqDiff.added.length > 0 ||
      reqDiff.removed.length > 0
    ) {
      diffs.push({
        schema,
        addedProperties: propDiff.added,
        removedProperties: propDiff.removed,
        addedRequired: reqDiff.added,
        removedRequired: reqDiff.removed,
      });
    }
  }

  return diffs;
}

export function diffOrgRepos(baselineRepos: readonly string[], currentRepos: readonly string[]): KeySetDiff {
  return diffKeySets(baselineRepos, currentRepos);
}

export function computeHasDrift(
  report: Pick<
    UpstreamReport,
    | 'missingInScope'
    | 'missingEvents'
    | 'schemaChanges'
    | 'wellKnownKeyChanges'
    | 'wellKnownFeatureChanges'
    | 'orgRepoChanges'
  >,
): boolean {
  return (
    report.missingInScope.length > 0 ||
    report.missingEvents.length > 0 ||
    report.schemaChanges.length > 0 ||
    report.wellKnownKeyChanges.added.length > 0 ||
    report.wellKnownFeatureChanges.added.length > 0 ||
    report.orgRepoChanges.added.length > 0
  );
}

export function formatMarkdownReport(report: UpstreamReport): string {
  const lines: string[] = [
    '## Fluxer Upstream Parity Report',
    '',
    `- **X-Fluxer-Version:** \`${report.fluxerVersion}\``,
    `- **Baseline Version:** \`${report.baselineVersion ?? 'none'}\``,
    `- **OpenAPI Info Version:** \`${report.openApiVersion}\``,
    `- **REST Operations:** ${report.matchedCount}/${report.totalUpstreamRoutes} matched, ${report.outOfScopeCount} out of scope, **${report.missingInScopeCount} missing in-scope**`,
    `- **Gateway Events:** ${report.totalUpstreamEvents} documented, **${report.missingEvents.length} missing in-scope**`,
    `- **Drift Detected:** ${report.hasDrift ? 'YES' : 'NO'}`,
  ];

  if (report.missingInScope.length > 0) {
    lines.push('', '### Missing In-Scope REST Routes', '');
    for (const route of report.missingInScope) {
      lines.push(`- \`${route}\``);
    }
  }

  if (report.missingEvents.length > 0) {
    lines.push('', '### Missing In-Scope Gateway Events', '');
    for (const ev of report.missingEvents) {
      lines.push(`- \`${ev}\``);
    }
  }

  if (report.schemaChanges.length > 0) {
    lines.push('', '### Tracked OpenAPI Schema Changes', '');
    for (const item of report.schemaChanges) {
      if (item.missingSchema) {
        lines.push(`- \`${item.schema}\`: schema removed or renamed in OpenAPI`);
        continue;
      }
      const parts: string[] = [];
      if (item.addedProperties.length > 0) {
        parts.push(`+prop: ${item.addedProperties.map((p) => `\`${p}\``).join(', ')}`);
      }
      if (item.removedProperties.length > 0) {
        parts.push(`-prop: ${item.removedProperties.map((p) => `\`${p}\``).join(', ')}`);
      }
      if (item.addedRequired.length > 0) {
        parts.push(`+required: ${item.addedRequired.map((r) => `\`${r}\``).join(', ')}`);
      }
      if (item.removedRequired.length > 0) {
        parts.push(`-required: ${item.removedRequired.map((r) => `\`${r}\``).join(', ')}`);
      }
      lines.push(`- \`${item.schema}\`: ${parts.join(' | ')}`);
    }
  }

  const hasWellKnownChanges =
    report.wellKnownKeyChanges.added.length > 0 ||
    report.wellKnownKeyChanges.removed.length > 0 ||
    report.wellKnownFeatureChanges.added.length > 0 ||
    report.wellKnownFeatureChanges.removed.length > 0;
  if (hasWellKnownChanges) {
    lines.push('', '### Well-Known Discovery Changes', '');
    if (report.wellKnownKeyChanges.added.length > 0) {
      lines.push(`- Added top-level keys: ${report.wellKnownKeyChanges.added.map((k) => `\`${k}\``).join(', ')}`);
    }
    if (report.wellKnownKeyChanges.removed.length > 0) {
      lines.push(`- Removed top-level keys: ${report.wellKnownKeyChanges.removed.map((k) => `\`${k}\``).join(', ')}`);
    }
    if (report.wellKnownFeatureChanges.added.length > 0) {
      lines.push(`- Added feature flags: ${report.wellKnownFeatureChanges.added.map((k) => `\`${k}\``).join(', ')}`);
    }
    if (report.wellKnownFeatureChanges.removed.length > 0) {
      lines.push(`- Removed feature flags: ${report.wellKnownFeatureChanges.removed.map((k) => `\`${k}\``).join(', ')}`);
    }
  }

  if (report.orgRepoChanges.added.length > 0 || report.orgRepoChanges.removed.length > 0) {
    lines.push('', '### Fluxer GitHub Org Repository Changes', '');
    if (report.orgRepoChanges.added.length > 0) {
      lines.push(`- New repositories: ${report.orgRepoChanges.added.map((r) => `\`fluxerapp/${r}\``).join(', ')}`);
    }
    if (report.orgRepoChanges.removed.length > 0) {
      lines.push(`- Removed/private repositories: ${report.orgRepoChanges.removed.map((r) => `\`fluxerapp/${r}\``).join(', ')}`);
    }
  }

  if (report.warnings.length > 0) {
    lines.push('', '### Non-Fatal Warnings', '');
    for (const w of report.warnings) {
      lines.push(`- ${w}`);
    }
  }

  lines.push(
    '',
    '---',
    'After syncing Nanofluxer with upstream changes, refresh the baseline snapshot with `bun run upstream:update-baseline`.',
    '',
  );

  return lines.join('\n');
}

/** Reads the routes from the real application, so it does not matter how they were registered. */
export function collectLocalRoutes(): Set<string> {
  const db = openDatabase(':memory:');
  const store = new EphemeralStore();
  try {
    const config = loadConfig({ admin: { webEnabled: true }, push: { enabled: false } }, {});
    const app = createHttpApp({ config, db, store, snowflakes: new SnowflakeGenerator({ workerId: 1 }) });
    const routes = app.routes.filter((route) => route.method !== 'ALL' && !/^\/v1(\/|$)/.test(route.path));
    return new Set(routes.map((route) => `${route.method} ${normalizePath(route.path.replace(/\{[^/]*\}/g, ''))}`));
  } finally {
    store.dispose();
    db.close();
  }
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

interface CliArgs {
  jsonOutput: boolean;
  markdownOutput: boolean;
  failOnDrift: boolean;
  updateBaseline: boolean;
  baselinePath: string;
  markdownOutPath: string | null;
  jsonOutPath: string | null;
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  let jsonOutput = false;
  let markdownOutput = false;
  let failOnDrift = false;
  let updateBaseline = false;
  let baselinePath = DEFAULT_BASELINE_PATH;
  let markdownOutPath: string | null = null;
  let jsonOutPath: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--json') jsonOutput = true;
    else if (arg === '--markdown') markdownOutput = true;
    else if (arg === '--fail-on-drift') failOnDrift = true;
    else if (arg === '--update-baseline') updateBaseline = true;
    else if (arg === '--baseline' && argv[i + 1]) {
      baselinePath = argv[++i]!;
    } else if (arg.startsWith('--baseline=')) {
      baselinePath = arg.slice('--baseline='.length);
    } else if (arg === '--markdown-out' && argv[i + 1]) {
      markdownOutPath = argv[++i]!;
    } else if (arg.startsWith('--markdown-out=')) {
      markdownOutPath = arg.slice('--markdown-out='.length);
    } else if (arg === '--json-out' && argv[i + 1]) {
      jsonOutPath = argv[++i]!;
    } else if (arg.startsWith('--json-out=')) {
      jsonOutPath = arg.slice('--json-out='.length);
    }
  }

  return {
    jsonOutput,
    markdownOutput,
    failOnDrift,
    updateBaseline,
    baselinePath,
    markdownOutPath,
    jsonOutPath,
  };
}

async function readBaselineFile(path: string): Promise<UpstreamBaseline | null> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return null;
  }
  return (await file.json()) as UpstreamBaseline;
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const localRoutes = collectLocalRoutes();
  const localEvents = await collectLocalEvents();
  const warnings: string[] = [];

  const specRes = await fetch(OPENAPI_URL, { headers: { 'User-Agent': 'nanofluxer-upstream-check' } });
  if (!specRes.ok) {
    console.error(`Failed to fetch ${OPENAPI_URL}: HTTP ${specRes.status}`);
    process.exit(1);
  }
  const fluxerVersion = specRes.headers.get('x-fluxer-version') ?? 'unknown';
  const spec = (await specRes.json()) as {
    info?: { version?: string };
    paths?: Record<string, Record<string, unknown>>;
    components?: { schemas?: Record<string, unknown> };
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
    } else {
      warnings.push(`Gateway events doc fetch returned HTTP ${eventsRes.status}`);
    }
  } catch (err) {
    warnings.push(`Gateway events doc fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // OpenAPI schema snapshot
  const currentSchemas = extractSchemaSnapshot(spec.components?.schemas ?? {}, TRACKED_SCHEMA_NAMES);

  // Live .well-known/fluxer keys & feature flags
  let wellKnownKeys: string[] | null = null;
  let wellKnownFeatureKeys: string[] | null = null;
  try {
    const wkRes = await fetch(WELL_KNOWN_URL, { headers: { 'User-Agent': 'nanofluxer-upstream-check' } });
    if (wkRes.ok) {
      const wk = (await wkRes.json()) as { features?: Record<string, unknown>; [key: string]: unknown };
      wellKnownKeys = Object.keys(wk).sort();
      wellKnownFeatureKeys =
        wk.features && typeof wk.features === 'object' ? Object.keys(wk.features).sort() : [];
    } else {
      warnings.push(`Well-known discovery fetch returned HTTP ${wkRes.status}`);
    }
  } catch (err) {
    warnings.push(`Well-known discovery fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // fluxerapp GitHub organization repositories
  let orgRepos: string[] | null = null;
  try {
    const ghHeaders: Record<string, string> = { 'User-Agent': 'nanofluxer-upstream-check' };
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    if (token) {
      ghHeaders.Authorization = `Bearer ${token}`;
    }
    const reposRes = await fetch(ORG_REPOS_URL, { headers: ghHeaders });
    if (reposRes.ok) {
      const reposJson = (await reposRes.json()) as unknown;
      if (Array.isArray(reposJson)) {
        orgRepos = reposJson
          .map((r) => (r && typeof r === 'object' ? (r as { name?: unknown }).name : null))
          .filter((name): name is string => typeof name === 'string')
          .sort();
      } else {
        warnings.push('GitHub org repos API did not return an array');
      }
    } else {
      warnings.push(`GitHub org repos fetch returned HTTP ${reposRes.status}`);
    }
  } catch (err) {
    warnings.push(`GitHub org repos fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const existingBaseline = await readBaselineFile(args.baselinePath).catch((err) => {
    warnings.push(`Failed to read baseline file ${args.baselinePath}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });

  if (args.updateBaseline) {
    const nextBaseline: UpstreamBaseline = {
      fluxerVersion,
      updatedAt: new Date().toISOString(),
      orgRepos: orgRepos ?? existingBaseline?.orgRepos ?? [],
      wellKnownKeys: wellKnownKeys ?? existingBaseline?.wellKnownKeys ?? [],
      wellKnownFeatureKeys: wellKnownFeatureKeys ?? existingBaseline?.wellKnownFeatureKeys ?? [],
      trackedSchemas: currentSchemas,
    };
    await Bun.write(args.baselinePath, `${JSON.stringify(nextBaseline, null, 2)}\n`);
    console.log(
      `Updated ${args.baselinePath} (X-Fluxer-Version: ${nextBaseline.fluxerVersion}, ` +
        `${Object.keys(nextBaseline.trackedSchemas).length} schemas, ` +
        `${nextBaseline.orgRepos.length} org repos, ` +
        `${nextBaseline.wellKnownKeys.length} well-known keys).`,
    );
    return;
  }

  if (!existingBaseline) {
    warnings.push(`Baseline file ${args.baselinePath} not found; skipped schema/discovery/org repo diffing.`);
  }

  const schemaChanges = existingBaseline
    ? diffSchemaSnapshots(existingBaseline.trackedSchemas, currentSchemas, TRACKED_SCHEMA_NAMES)
    : [];
  const wellKnownKeyChanges =
    existingBaseline && wellKnownKeys
      ? diffKeySets(existingBaseline.wellKnownKeys, wellKnownKeys)
      : { added: [], removed: [] };
  const wellKnownFeatureChanges =
    existingBaseline && wellKnownFeatureKeys
      ? diffKeySets(existingBaseline.wellKnownFeatureKeys, wellKnownFeatureKeys)
      : { added: [], removed: [] };
  const orgRepoChanges =
    existingBaseline && orgRepos
      ? diffOrgRepos(existingBaseline.orgRepos, orgRepos)
      : { added: [], removed: [] };

  const draftReport = {
    fluxerVersion,
    openApiVersion: spec.info?.version ?? 'unknown',
    baselineVersion: existingBaseline?.fluxerVersion ?? null,
    localRoutesCount: localRoutes.size,
    totalUpstreamRoutes,
    matchedCount: matched.length,
    outOfScopeCount: outOfScope.length,
    missingInScopeCount: missingInScope.length,
    missingInScope: missingInScope.sort(),
    totalUpstreamEvents,
    missingEvents: missingEvents.sort(),
    schemaChanges,
    wellKnownKeyChanges,
    wellKnownFeatureChanges,
    orgRepoChanges,
    warnings,
  };

  const report: UpstreamReport = {
    ...draftReport,
    hasDrift: computeHasDrift(draftReport),
  };

  const markdown = formatMarkdownReport(report);

  if (args.markdownOutPath) {
    await Bun.write(args.markdownOutPath, markdown);
  }
  if (args.jsonOutPath) {
    await Bun.write(args.jsonOutPath, `${JSON.stringify(report, null, 2)}\n`);
  }

  if (args.jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
  } else if (args.markdownOutput) {
    console.log(markdown);
  } else {
    console.log(`Fluxer Upstream Parity Check`);
    console.log(`  X-Fluxer-Version   : ${report.fluxerVersion}`);
    console.log(`  Baseline version   : ${report.baselineVersion ?? 'none'}`);
    console.log(`  OpenAPI paths/ops  : ${Object.keys(spec.paths ?? {}).length} paths / ${report.totalUpstreamRoutes} operations`);
    console.log(`  Local routes       : ${report.localRoutesCount}`);
    console.log(`  Matched            : ${report.matchedCount}`);
    console.log(`  Out of scope       : ${report.outOfScopeCount}`);
    console.log(`  Missing (in-scope) : ${report.missingInScopeCount}`);
    console.log(`  Schema diffs       : ${report.schemaChanges.length}`);
    console.log(
      `  Well-known diffs   : +${report.wellKnownKeyChanges.added.length}/-${report.wellKnownKeyChanges.removed.length} keys, ` +
        `+${report.wellKnownFeatureChanges.added.length}/-${report.wellKnownFeatureChanges.removed.length} features`,
    );
    console.log(`  Org repo diffs     : +${report.orgRepoChanges.added.length}/-${report.orgRepoChanges.removed.length}`);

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

    if (report.schemaChanges.length > 0) {
      console.log('\nTracked OpenAPI Schema Changes:');
      for (const sc of report.schemaChanges) {
        console.log(
          `  - ${sc.schema}: +props[${sc.addedProperties.join(',')}] -props[${sc.removedProperties.join(',')}] +req[${sc.addedRequired.join(',')}]`,
        );
      }
    }

    if (report.orgRepoChanges.added.length > 0) {
      console.log('\nNew fluxerapp GitHub repositories:');
      for (const repo of report.orgRepoChanges.added) {
        console.log(`  - fluxerapp/${repo}`);
      }
    }

    if (report.warnings.length > 0) {
      console.log('\nWarnings:');
      for (const w of report.warnings) {
        console.log(`  - ${w}`);
      }
    }
  }

  if (args.failOnDrift && report.hasDrift) {
    process.exit(2);
  }
}

if (import.meta.main) {
  await main();
}
