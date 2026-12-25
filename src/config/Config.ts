// SPDX-License-Identifier: AGPL-3.0-or-later

import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends Array<infer U>
    ? Array<U>
    : T[K] extends object
      ? DeepPartial<T[K]>
      : T[K];
};

const SmtpConfigSchema = z.object({
  host: z.string().default('127.0.0.1'),
  port: z.number().int().min(1).max(65535).default(587),
  secure: z.boolean().default(false),
  username: z.string().optional(),
  password: z.string().optional(),
});

const AppConfigSchema = z.object({
  version: z.string().min(1).default('0.5.4'),
  server: z
    .object({
      host: z.string().min(1).default('127.0.0.1'),
      port: z.number().int().min(1).max(65535).default(18080),
      publicUrl: z.string().min(1).default('http://127.0.0.1:18080'),
      /** Where clients load default avatars, standard emojis and badges. This server does not host them. */
      staticCdnUrl: z.string().url().default('https://fluxerstatic.com'),
      trustProxy: z.boolean().default(true),
      corsOrigins: z.array(z.string()).default([]),
    })
    .default({}),
  db: z
    .object({
      path: z.string().min(1).default('./data/nanofluxer.db'),
      busyTimeoutMs: z.number().int().min(0).default(5000),
    })
    .default({}),
  email: z
    .object({
      driver: z.enum(['none', 'resend', 'smtp']).default('none'),
      from: z.string().min(1).default('noreply@localhost'),
      resendApiKey: z.string().optional(),
      smtp: SmtpConfigSchema.optional(),
    })
    .default({}),
  registration: z
    .object({
      mode: z.enum(['open', 'invite_only', 'sso_only']).default('open'),
      requireEmailVerification: z.boolean().default(false),
      minAge: z.number().int().min(0).default(13),
    })
    .default({}),
  oidc: z
    .object({
      enabled: z.boolean().default(false),
      providerName: z.string().min(1).default('SSO'),
      issuerUrl: z.string().default(''),
      clientId: z.string().default(''),
      clientSecret: z.string().default(''),
      autoRegister: z.boolean().default(true),
      allowVerifiedEmailLinking: z.boolean().default(false),
      allowedDomains: z.array(z.string()).default([]),
    })
    .default({}),
  voice: z
    .object({
      enabled: z.boolean().default(true),
      livekitUrl: z.string().default('ws://127.0.0.1:17880'),
      livekitInternalUrl: z.string().default('http://127.0.0.1:17880'),
      livekitApiKey: z.string().default(''),
      livekitApiSecret: z.string().default(''),
      tcpPort: z.number().int().min(1).max(65535).default(7881),
      udpPort: z.number().int().min(1).max(65535).default(7882),
    })
    .default({}),
  media: z
    .object({
      dataDir: z.string().min(1).default('./data/media'),
      maxFileSizeBytes: z.number().int().positive().default(25 * 1024 * 1024),
      signingSecret: z.string().default(''),
      signedReadUrls: z.boolean().default(true),
      readUrlTtlSeconds: z.number().int().positive().default(3600),
      uploadUrlTtlSeconds: z.number().int().positive().default(900),
      publicCaddyServe: z.boolean().default(false),
      ffmpegPath: z.string().default('ffmpeg'),
    })
    .default({}),
  linkPreviews: z.object({ enabled: z.boolean().default(true) }).default({}),
  gif: z.object({ klipyApiKey: z.string().default('') }).default({}),
  push: z
    .object({
      enabled: z.boolean().default(true),
      vapidSubject: z.string().default('mailto:admin@localhost'),
      vapidPublicKey: z.string().optional(),
      vapidPrivateKey: z.string().optional(),
      fcmProjectId: z.string().optional(),
      fcmServiceAccountJson: z.string().optional(),
      apnsKeyId: z.string().optional(),
      apnsTeamId: z.string().optional(),
      apnsBundleId: z.string().optional(),
      apnsPrivateKey: z.string().optional(),
    })
    .default({}),
  admin: z
    .object({
      webEnabled: z.boolean().default(false),
      cliOnly: z.boolean().default(true),
      setupToken: z.string().optional(),
    })
    .default({}),
});

export type AppConfig = z.infer<typeof AppConfigSchema>;
export type ConfigOverrides = DeepPartial<AppConfig> & { configPath?: string };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const existing = result[key];
    if (isPlainRecord(existing) && isPlainRecord(value)) {
      result[key] = deepMerge(existing, value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function parseBooleanEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') return true;
  if (normalized === '0' || normalized === 'false' || normalized === 'no') return false;
  return undefined;
}

function parseIntEnv(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : Number.NaN;
}

function readConfigFile(configPath: string): Record<string, unknown> {
  const raw = readFileSync(configPath, 'utf8');
  if (configPath.endsWith('.toml')) {
    return Bun.TOML.parse(raw) as Record<string, unknown>;
  }
  return JSON.parse(raw) as Record<string, unknown>;
}

function resolveFileConfig(explicitPath: string | undefined, env: Record<string, string | undefined>): Record<string, unknown> {
  const candidate = explicitPath ?? env.NANOFLUXER_CONFIG;
  if (candidate) {
    if (!existsSync(candidate)) {
      throw new Error(`Config file not found: ${candidate}`);
    }
    return readConfigFile(candidate);
  }
  for (const defaultPath of ['nanofluxer.toml', 'nanofluxer.json']) {
    if (existsSync(defaultPath)) {
      return readConfigFile(defaultPath);
    }
  }
  return {};
}

function envToPartialConfig(env: Record<string, string | undefined>): Record<string, unknown> {
  const adminWeb = parseBooleanEnv(env.NANOFLUXER_ADMIN_WEB);
  return {
    server: {
      host: env.NANOFLUXER_HOST,
      port: parseIntEnv(env.NANOFLUXER_PORT),
      publicUrl: env.NANOFLUXER_PUBLIC_URL,
      staticCdnUrl: env.NANOFLUXER_STATIC_CDN_URL,
      trustProxy: parseBooleanEnv(env.NANOFLUXER_TRUST_PROXY),
    },
    db: {
      path: env.NANOFLUXER_DB_PATH,
      busyTimeoutMs: parseIntEnv(env.NANOFLUXER_DB_BUSY_TIMEOUT_MS),
    },
    email: {
      driver: env.NANOFLUXER_EMAIL_DRIVER,
      from: env.NANOFLUXER_EMAIL_FROM,
      resendApiKey: env.NANOFLUXER_RESEND_API_KEY,
    },
    registration: {
      mode: env.NANOFLUXER_REGISTRATION_MODE,
      requireEmailVerification: parseBooleanEnv(env.NANOFLUXER_REQUIRE_EMAIL_VERIFICATION),
    },
    oidc: {
      enabled: parseBooleanEnv(env.NANOFLUXER_OIDC_ENABLED),
      providerName: env.NANOFLUXER_OIDC_PROVIDER_NAME,
      issuerUrl: env.NANOFLUXER_OIDC_ISSUER_URL,
      clientId: env.NANOFLUXER_OIDC_CLIENT_ID,
      clientSecret: env.NANOFLUXER_OIDC_CLIENT_SECRET,
      autoRegister: parseBooleanEnv(env.NANOFLUXER_OIDC_AUTO_REGISTER),
      allowVerifiedEmailLinking: parseBooleanEnv(env.NANOFLUXER_OIDC_ALLOW_VERIFIED_EMAIL_LINKING),
    },
    voice: {
      enabled: parseBooleanEnv(env.NANOFLUXER_VOICE_ENABLED),
      livekitUrl: env.NANOFLUXER_LIVEKIT_URL,
      livekitInternalUrl: env.NANOFLUXER_LIVEKIT_INTERNAL_URL,
      livekitApiKey: env.NANOFLUXER_LIVEKIT_API_KEY,
      livekitApiSecret: env.NANOFLUXER_LIVEKIT_API_SECRET,
      tcpPort: parseIntEnv(env.NANOFLUXER_VOICE_TCP_PORT),
      udpPort: parseIntEnv(env.NANOFLUXER_VOICE_UDP_PORT),
    },
    media: {
      dataDir: env.NANOFLUXER_MEDIA_DIR,
      maxFileSizeBytes: parseIntEnv(env.NANOFLUXER_MEDIA_MAX_FILE_SIZE),
      signingSecret: env.NANOFLUXER_MEDIA_SIGNING_SECRET,
      signedReadUrls: parseBooleanEnv(env.NANOFLUXER_MEDIA_SIGNED_READS),
      publicCaddyServe: parseBooleanEnv(env.NANOFLUXER_MEDIA_PUBLIC_CADDY_SERVE),
      ffmpegPath: env.NANOFLUXER_FFMPEG_PATH,
    },
    linkPreviews: { enabled: parseBooleanEnv(env.NANOFLUXER_LINK_PREVIEWS) },
    gif: { klipyApiKey: env.NANOFLUXER_KLIPY_API_KEY },
    push: {
      enabled: parseBooleanEnv(env.NANOFLUXER_PUSH_ENABLED),
      vapidSubject: env.NANOFLUXER_VAPID_SUBJECT,
    },
    admin: {
      webEnabled: adminWeb,
      cliOnly: adminWeb === undefined ? undefined : !adminWeb,
      setupToken: env.NANOFLUXER_SETUP_TOKEN,
    },
  };
}

function stripUndefined(obj: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (isPlainRecord(value)) {
      const nested = stripUndefined(value);
      if (Object.keys(nested).length > 0) {
        cleaned[key] = nested;
      }
    } else {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

/** Loads, merges (file -> env -> explicit overrides), and validates Nanofluxer configuration. */
export function loadConfig(
  overrides: ConfigOverrides = {},
  env: Record<string, string | undefined> = process.env,
): AppConfig {
  const { configPath, ...overrideFields } = overrides;
  const fileConfig = resolveFileConfig(configPath, env);
  const envConfig = stripUndefined(envToPartialConfig(env));
  const explicitOverrides = stripUndefined(overrideFields as Record<string, unknown>);

  let merged = deepMerge({}, fileConfig);
  merged = deepMerge(merged, envConfig);
  merged = deepMerge(merged, explicitOverrides);

  if (isPlainRecord(merged.admin) && typeof merged.admin.webEnabled === 'boolean' && merged.admin.cliOnly === undefined) {
    merged.admin = { ...merged.admin, cliOnly: !merged.admin.webEnabled };
  }

  const parsed = AppConfigSchema.parse(merged);
  if (overrideFields.admin?.webEnabled !== undefined && overrideFields.admin?.cliOnly === undefined) {
    parsed.admin.cliOnly = !parsed.admin.webEnabled;
  }
  return parsed;
}
