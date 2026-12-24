// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Subprocess } from 'bun';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AppConfig } from '../config/Config';
import type { AppDatabase } from '../db/Database';
import { generateLiveKitConfigYaml, resolveLiveKitCredentials } from '../voice/LiveKitService';

export interface SupervisorOptions {
  config: AppConfig;
  db?: AppDatabase;
  runtimeDir?: string;
  livekitSecret?: string;
  livekitBin?: string;
  caddyBin?: string;
  enableLivekit?: boolean;
  enableCaddy?: boolean;
  webappRoot?: string;
}

export interface GeneratedSupervisorConfigs {
  runtimeDir: string;
  livekitConfigPath: string;
  caddyfilePath: string;
}

interface ManagedProcessState {
  name: string;
  command: string[];
  proc: Subprocess | null;
  restarts: number;
  stopped: boolean;
  restartTimer: ReturnType<typeof setTimeout> | null;
}

function parsePublicHost(publicUrl: string): string {
  try {
    const parsed = new URL(publicUrl);
    return parsed.host;
  } catch {
    return ':80';
  }
}

function parseLiveKitUpstream(internalUrl: string): string {
  try {
    const parsed = new URL(internalUrl);
    return parsed.host;
  } catch {
    return '127.0.0.1:17880';
  }
}

/** Generates a Caddyfile for single-host reverse proxying (API/Gateway, LiveKit, optional media, and fluxer_app SPA). */
export function generateCaddyfile(config: AppConfig, webappRoot = '/srv/fluxer_app'): string {
  const siteAddress = parsePublicHost(config.server.publicUrl);
  const appUpstream = `${config.server.host}:${config.server.port}`;
  const livekitUpstream = parseLiveKitUpstream(config.voice.livekitInternalUrl);

  const lines: string[] = [
    `${siteAddress} {`,
    `  encode zstd gzip`,
    '',
    `  @api path /.well-known/* /_health /v1/* /gateway* /auth/callback /admin* /brand/* /media* /internal/*`,
    `  handle @api {`,
    `    reverse_proxy ${appUpstream}`,
    `  }`,
    '',
  ];

  if (config.voice.enabled) {
    lines.push(
      `  handle_path /livekit* {`,
      `    reverse_proxy ${livekitUpstream}`,
      `  }`,
      '',
    );
  }

  if (config.media.publicCaddyServe) {
    lines.push(
      `  handle_path /media/* {`,
      `    root * ${resolve(config.media.dataDir)}`,
      `    file_server`,
      `  }`,
      '',
    );
  }

  lines.push(
    `  handle {`,
    `    root * ${webappRoot}`,
    `    try_files {path} /index.html`,
    `    file_server`,
    `  }`,
    `}`,
    '',
  );

  return lines.join('\n');
}

/** Manages sidecar `livekit-server` and `caddy` processes alongside the Nanofluxer server. */
export class Supervisor {
  private readonly config: AppConfig;
  private readonly runtimeDir: string;
  private readonly livekitSecret: string;
  private readonly livekitBin: string;
  private readonly caddyBin: string;
  private readonly enableLivekit: boolean;
  private readonly enableCaddy: boolean;
  private readonly webappRoot: string;
  private readonly processes = new Map<string, ManagedProcessState>();
  private stopping = false;

  constructor(options: SupervisorOptions) {
    this.config = options.config;
    this.runtimeDir = resolve(options.runtimeDir ?? './data/supervisor');
    this.livekitBin = options.livekitBin ?? 'livekit-server';
    this.caddyBin = options.caddyBin ?? 'caddy';
    this.enableLivekit = options.enableLivekit ?? options.config.voice.enabled;
    this.enableCaddy = options.enableCaddy ?? true;
    this.webappRoot = options.webappRoot ?? '/srv/fluxer_app';

    const explicitSecret = options.livekitSecret?.trim();
    if (explicitSecret) {
      this.livekitSecret = explicitSecret;
    } else if (this.enableLivekit || options.config.voice.livekitApiSecret.trim() || options.db) {
      this.livekitSecret = resolveLiveKitCredentials(options.config, options.db).apiSecret;
    } else {
      this.livekitSecret = '';
    }
  }

  /** Writes `livekit.yaml` and `Caddyfile` into the supervisor runtime directory. */
  writeConfigs(): GeneratedSupervisorConfigs {
    mkdirSync(this.runtimeDir, { recursive: true });
    const livekitConfigPath = join(this.runtimeDir, 'livekit.yaml');
    const caddyfilePath = join(this.runtimeDir, 'Caddyfile');

    if (this.livekitSecret) {
      const livekitYaml = generateLiveKitConfigYaml(this.config, this.livekitSecret);
      // The file holds the LiveKit secret, so other local users must not read it.
      writeFileSync(livekitConfigPath, livekitYaml, { encoding: 'utf8', mode: 0o600 });
      chmodSync(livekitConfigPath, 0o600);
    }
    const caddyfile = generateCaddyfile(this.config, this.webappRoot);
    writeFileSync(caddyfilePath, caddyfile, 'utf8');

    return {
      runtimeDir: this.runtimeDir,
      livekitConfigPath,
      caddyfilePath,
    };
  }

  /** Starts configured sidecar processes (skipping any binary not found in PATH). */
  start(): GeneratedSupervisorConfigs {
    this.stopping = false;
    const files = this.writeConfigs();

    if (this.enableLivekit && Bun.which(this.livekitBin)) {
      this.spawnManaged('livekit', [this.livekitBin, '--config', files.livekitConfigPath]);
    }

    if (this.enableCaddy && Bun.which(this.caddyBin)) {
      this.spawnManaged('caddy', [this.caddyBin, 'run', '--config', files.caddyfilePath]);
    }

    return files;
  }

  /** Stops all managed sidecar processes gracefully. */
  async stop(): Promise<void> {
    this.stopping = true;
    const waits: Promise<unknown>[] = [];
    for (const state of this.processes.values()) {
      state.stopped = true;
      if (state.restartTimer) {
        clearTimeout(state.restartTimer);
        state.restartTimer = null;
      }
      if (state.proc) {
        state.proc.kill('SIGTERM');
        waits.push(state.proc.exited.catch(() => undefined));
      }
    }
    await Promise.all(waits);
    this.processes.clear();
  }

  getStatus(): Array<{ name: string; running: boolean; pid: number | null; restarts: number }> {
    return Array.from(this.processes.values()).map((state) => ({
      name: state.name,
      running: state.proc !== null && state.proc.exitCode === null,
      pid: state.proc?.pid ?? null,
      restarts: state.restarts,
    }));
  }

  private spawnManaged(name: string, command: string[]): void {
    const existing = this.processes.get(name);
    const state: ManagedProcessState = existing ?? {
      name,
      command,
      proc: null,
      restarts: 0,
      stopped: false,
      restartTimer: null,
    };
    this.processes.set(name, state);

    const proc = Bun.spawn(command, {
      stdout: 'inherit',
      stderr: 'inherit',
    });
    state.proc = proc;

    void proc.exited.then((code) => {
      if (this.stopping || state.stopped) return;
      state.restarts += 1;
      const delayMs = Math.min(30_000, 1000 * 2 ** Math.min(state.restarts - 1, 5));
      console.error(`[supervisor] ${name} exited (${code}); restarting in ${delayMs}ms`);
      state.restartTimer = setTimeout(() => {
        state.restartTimer = null;
        if (!this.stopping && !state.stopped) {
          this.spawnManaged(name, command);
        }
      }, delayMs);
    });
  }
}
