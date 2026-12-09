// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/config/Config';

describe('Config', () => {
  test('defaults to open/cli-friendly v0.3.24 settings with 7881/7882 LiveKit ports', () => {
    const cfg = loadConfig({}, {});
    expect(cfg.version).toBe('0.3.24');
    expect(cfg.email.driver).toBe('none');
    expect(cfg.admin.webEnabled).toBe(false);
    expect(cfg.registration.mode).toBe('open');
    expect(cfg.voice.tcpPort).toBe(7881);
    expect(cfg.voice.udpPort).toBe(7882);
    expect(cfg.server.port).toBe(18080);
    expect(cfg.db.path).toBe('./data/nanofluxer.db');
    expect(cfg.oidc.enabled).toBe(false);
    expect(cfg.media.maxFileSizeBytes).toBeGreaterThan(0);
    expect(cfg.push.enabled).toBe(true);
  });

  test('merges deep partial overrides cleanly without clobbering sibling defaults', () => {
    const cfg = loadConfig(
      {
        server: { port: 19090 },
        admin: { webEnabled: true },
        voice: { livekitApiKey: 'devkey', livekitApiSecret: 'secret' },
      },
      {},
    );
    expect(cfg.server.port).toBe(19090);
    expect(cfg.server.host).toBe('127.0.0.1');
    expect(cfg.admin.webEnabled).toBe(true);
    expect(cfg.voice.tcpPort).toBe(7881);
    expect(cfg.voice.udpPort).toBe(7882);
    expect(cfg.voice.livekitApiKey).toBe('devkey');
  });

  test('loads TOML config file and applies environment overrides', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nanofluxer-cfg-'));
    try {
      const tomlPath = join(dir, 'nanofluxer.toml');
      writeFileSync(
        tomlPath,
        [
          '[server]',
          'port = 28080',
          '[registration]',
          'mode = "invite_only"',
          '[email]',
          'driver = "resend"',
          'from = "bot@example.com"',
        ].join('\n'),
        'utf8',
      );
      const cfg = loadConfig(
        { configPath: tomlPath },
        {
          NANOFLUXER_ADMIN_WEB: 'true',
          NANOFLUXER_VOICE_TCP_PORT: '7901',
        },
      );
      expect(cfg.server.port).toBe(28080);
      expect(cfg.registration.mode).toBe('invite_only');
      expect(cfg.email.driver).toBe('resend');
      expect(cfg.email.from).toBe('bot@example.com');
      expect(cfg.admin.webEnabled).toBe(true);
      expect(cfg.voice.tcpPort).toBe(7901);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('derives admin.cliOnly = false when config file sets admin.webEnabled = true', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nanofluxer-cfg-admin-'));
    try {
      const tomlPath = join(dir, 'nanofluxer.toml');
      writeFileSync(
        tomlPath,
        [
          '[admin]',
          'webEnabled = true',
        ].join('\n'),
        'utf8',
      );
      const cfg = loadConfig({ configPath: tomlPath }, {});
      expect(cfg.admin.webEnabled).toBe(true);
      expect(cfg.admin.cliOnly).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects invalid config values via zod validation', () => {
    expect(() =>
      loadConfig({
        registration: { mode: 'invalid_mode' as unknown as 'open' },
      }),
    ).toThrow();
    expect(() =>
      loadConfig({
        server: { port: -1 },
      }),
    ).toThrow();
  });
});
