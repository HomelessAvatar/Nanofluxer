// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from 'bun:test';
import {
  classifyOutOfScope,
  computeHasDrift,
  diffKeySets,
  diffOrgRepos,
  diffSchemaSnapshots,
  extractSchemaSnapshot,
  formatMarkdownReport,
  normalizePath,
  type UpstreamReport,
} from '../../scripts/check-upstream';

describe('scripts/check-upstream helpers', () => {
  test('normalizePath strips /v1, trailing slashes, and unifies path params', () => {
    expect(normalizePath('/v1/guilds/{guild_id}/roles/:role_id/')).toBe('/guilds/:_/roles/:_');
    expect(normalizePath('/.well-known/fluxer')).toBe('/.well-known/fluxer');
    expect(normalizePath('/v1/')).toBe('/');
  });

  test('classifyOutOfScope classifies intentionally excluded subsystems and keeps core routes in scope', () => {
    expect(classifyOutOfScope('POST', '/stripe/webhook')).toBe('Billing/Stripe/OperatorPass/Donations');
    expect(classifyOutOfScope('GET', '/admin/api/status')).toBe('Admin');
    expect(classifyOutOfScope('GET', '/channels/:_/messages')).toBeNull();
  });

  test('extractSchemaSnapshot extracts sorted properties and required arrays', () => {
    const snapshot = extractSchemaSnapshot(
      {
        UserPrivateResponse: {
          properties: { username: {}, id: {}, email: {} },
          required: ['username', 'id'],
        },
        StageInstanceResponse: {
          properties: { topic: {}, id: {} },
        },
      },
      ['UserPrivateResponse', 'StageInstanceResponse', 'MissingSchema'],
    );

    expect(snapshot).toEqual({
      UserPrivateResponse: {
        properties: ['email', 'id', 'username'],
        required: ['id', 'username'],
      },
      StageInstanceResponse: {
        properties: ['id', 'topic'],
        required: [],
      },
    });
  });

  test('diffSchemaSnapshots detects added/removed properties, required fields, and missing schemas', () => {
    const baseline = {
      UserPrivateResponse: { properties: ['id', 'username'], required: ['id'] },
      RemovedSchema: { properties: ['foo'], required: ['foo'] },
    };
    const current = {
      UserPrivateResponse: { properties: ['avatar_color', 'id'], required: ['avatar_color', 'id'] },
    };

    const diffs = diffSchemaSnapshots(baseline, current, ['UserPrivateResponse', 'RemovedSchema']);
    expect(diffs).toEqual([
      {
        schema: 'RemovedSchema',
        missingSchema: true,
        addedProperties: [],
        removedProperties: ['foo'],
        addedRequired: [],
        removedRequired: ['foo'],
      },
      {
        schema: 'UserPrivateResponse',
        addedProperties: ['avatar_color'],
        removedProperties: ['username'],
        addedRequired: ['avatar_color'],
        removedRequired: [],
      },
    ]);
  });

  test('diffOrgRepos and diffKeySets detect new fluxerapp repositories and key changes', () => {
    expect(diffOrgRepos(['fluxer', 'flutter_client'], ['flutter_client', 'fluxer', 'fluxer-voice-rs'])).toEqual({
      added: ['fluxer-voice-rs'],
      removed: [],
    });
    expect(diffKeySets(['voice_enabled'], ['premium_enabled', 'voice_enabled'])).toEqual({
      added: ['premium_enabled'],
      removed: [],
    });
  });

  test('computeHasDrift returns false when clean and true on any parity drift', () => {
    const clean: UpstreamReport = {
      fluxerVersion: '2026.1215.35342',
      openApiVersion: '1.0',
      baselineVersion: '2026.1215.35342',
      localRoutesCount: 466,
      totalUpstreamRoutes: 476,
      matchedCount: 376,
      outOfScopeCount: 100,
      missingInScopeCount: 0,
      missingInScope: [],
      totalUpstreamEvents: 92,
      missingEvents: [],
      schemaChanges: [],
      wellKnownKeyChanges: { added: [], removed: [] },
      wellKnownFeatureChanges: { added: [], removed: [] },
      orgRepoChanges: { added: [], removed: [] },
      warnings: [],
      hasDrift: false,
    };

    expect(computeHasDrift(clean)).toBe(false);
    expect(computeHasDrift({ ...clean, missingInScope: ['POST /v1/polls'] })).toBe(true);
    expect(computeHasDrift({ ...clean, missingEvents: ['VOICE_CHANNEL_EFFECT_SEND'] })).toBe(true);
    expect(
      computeHasDrift({
        ...clean,
        schemaChanges: [
          {
            schema: 'MessageResponseSchema',
            addedProperties: ['shared_client_theme'],
            removedProperties: [],
            addedRequired: [],
            removedRequired: [],
          },
        ],
      }),
    ).toBe(true);
    expect(computeHasDrift({ ...clean, wellKnownKeyChanges: { added: ['new_key'], removed: [] } })).toBe(true);
    expect(computeHasDrift({ ...clean, wellKnownFeatureChanges: { added: ['dave_e2ee'], removed: [] } })).toBe(true);
    expect(computeHasDrift({ ...clean, orgRepoChanges: { added: ['fluxer-voice-rs'], removed: [] } })).toBe(true);

    // Removals alone in wellKnown/orgRepos do not trigger drift
    expect(computeHasDrift({ ...clean, orgRepoChanges: { added: [], removed: ['archived-repo'] } })).toBe(false);
  });

  test('formatMarkdownReport renders drift sections cleanly without em dashes', () => {
    const report: UpstreamReport = {
      fluxerVersion: '2026.1220.40000',
      openApiVersion: '1.0',
      baselineVersion: '2026.1215.35342',
      localRoutesCount: 466,
      totalUpstreamRoutes: 478,
      matchedCount: 376,
      outOfScopeCount: 100,
      missingInScopeCount: 1,
      missingInScope: ['POST /v1/channels/{channel_id}/threads'],
      totalUpstreamEvents: 93,
      missingEvents: ['STAGE_SPEAKER_UPDATE'],
      schemaChanges: [
        {
          schema: 'UserPrivateResponse',
          addedProperties: ['pronouns'],
          removedProperties: [],
          addedRequired: ['pronouns'],
          removedRequired: [],
        },
      ],
      wellKnownKeyChanges: { added: [], removed: [] },
      wellKnownFeatureChanges: { added: ['dave_e2ee'], removed: [] },
      orgRepoChanges: { added: ['fluxer-voice-rs'], removed: [] },
      warnings: [],
      hasDrift: true,
    };

    const md = formatMarkdownReport(report);
    expect(md).not.toContain('\u2014');
    expect(md).toContain('POST /v1/channels/{channel_id}/threads');
    expect(md).toContain('STAGE_SPEAKER_UPDATE');
    expect(md).toContain('UserPrivateResponse');
    expect(md).toContain('+prop: `pronouns`');
    expect(md).toContain('+required: `pronouns`');
    expect(md).toContain('dave_e2ee');
    expect(md).toContain('fluxerapp/fluxer-voice-rs');
    expect(md).toContain('bun run upstream:update-baseline');
  });
});
