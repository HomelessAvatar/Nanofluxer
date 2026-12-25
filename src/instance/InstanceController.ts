// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Hono } from 'hono';
import type { AppEnv } from '../auth/AuthMiddleware';
import type { AppConfig } from '../config/Config';
import type { AppDatabase } from '../db/Database';
import avatar0Path from '../assets/brand/avatars/0.png' with { type: 'file' };
import avatar1Path from '../assets/brand/avatars/1.png' with { type: 'file' };
import avatar2Path from '../assets/brand/avatars/2.png' with { type: 'file' };
import avatar3Path from '../assets/brand/avatars/3.png' with { type: 'file' };
import avatar4Path from '../assets/brand/avatars/4.png' with { type: 'file' };
import avatar5Path from '../assets/brand/avatars/5.png' with { type: 'file' };
import faviconIcoPath from '../assets/brand/favicon.ico' with { type: 'file' };
import faviconPngPath from '../assets/brand/favicon.png' with { type: 'file' };
import iconPngPath from '../assets/brand/icon.png' with { type: 'file' };
import logoPngPath from '../assets/brand/logo.png' with { type: 'file' };
import logoSvgText from '../assets/brand/logo.svg' with { type: 'text' };
import symbolPngPath from '../assets/brand/symbol.png' with { type: 'file' };

/** Clients pick one by user ID and color the profile to match, so number and background colors have to stay. */
const DEFAULT_AVATAR_PATHS = [avatar0Path, avatar1Path, avatar2Path, avatar3Path, avatar4Path, avatar5Path];
const FLUXER_STATIC_CDN = 'https://fluxerstatic.com';

export interface InstanceSettings {
  product_name: string;
  discovery_enabled: boolean;
  registration_mode: AppConfig['registration']['mode'];
  require_email_verification: boolean;
  direct_messages_disabled: boolean;
  friends_disabled: boolean;
  guild_create_access: boolean;
  max_screen_share_resolution: number;
  max_screen_share_frame_rate: number;
  max_screen_share_bitrate: number;
  max_camera_resolution: number;
  max_attachment_size_mb: number;
  icon_url: string | null;
  logo_url: string | null;
  favicon_url: string | null;
  theme_color: string | null;
}

export const DEFAULT_INSTANCE_SETTINGS: InstanceSettings = {
  product_name: 'Nanofluxer',
  discovery_enabled: true,
  registration_mode: 'open',
  require_email_verification: false,
  direct_messages_disabled: false,
  friends_disabled: false,
  guild_create_access: true,
  max_screen_share_resolution: 2160,
  max_screen_share_frame_rate: 120,
  max_screen_share_bitrate: 50_000_000,
  max_camera_resolution: 1080,
  max_attachment_size_mb: 25,
  icon_url: null,
  logo_url: null,
  favicon_url: null,
  theme_color: null,
};

export function getInstanceSettings(db?: AppDatabase, config?: AppConfig): InstanceSettings {
  const base: InstanceSettings = {
    ...DEFAULT_INSTANCE_SETTINGS,
    ...(config
      ? {
          registration_mode: config.registration.mode,
          require_email_verification: config.registration.requireEmailVerification,
        }
      : {}),
  };
  if (!db) return base;
  try {
    const row = db.sqlite
      .query("SELECT value FROM instance_config WHERE key = 'instance_settings'")
      .get() as { value: string } | null;
    if (!row) return base;
    const parsed = JSON.parse(row.value) as Partial<InstanceSettings>;
    return { ...base, ...parsed };
  } catch {
    return base;
  }
}

export function updateInstanceSettings(
  db: AppDatabase,
  patch: Partial<InstanceSettings>,
  config?: AppConfig,
): InstanceSettings {
  return db.writeTransaction(() => {
    const current = getInstanceSettings(db, config);
    const next: InstanceSettings = { ...current };
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) {
        (next as unknown as Record<string, unknown>)[k] = v;
      }
    }
    db.sqlite
      .query(
        `INSERT INTO instance_config (key, value, updated_at)
         VALUES ('instance_settings', ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify(next));
    return next;
  });
}

export interface SsoPublicStatus {
  enabled: boolean;
  enforced: boolean;
  username_from_provider: boolean;
  display_name: string | null;
  button_label: string | null;
  redirect_uri: string;
}

export interface PushDiscoveryConfig {
  public_vapid_key: string | null;
  delivery_mode?: 'direct' | 'external_relay' | 'hybrid';
}

export type SsoProviderHook = () => SsoPublicStatus | Promise<SsoPublicStatus>;
export type PushConfigProviderHook = () => PushDiscoveryConfig | Promise<PushDiscoveryConfig>;

export interface InstanceControllerDeps {
  config: AppConfig;
  db?: AppDatabase;
  ssoProvider?: SsoProviderHook;
  pushConfigProvider?: PushConfigProviderHook;
}

function toWebSocketBase(publicUrl: string): string {
  return publicUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
}

function mapRegistrationMode(mode: AppConfig['registration']['mode']): 'open' | 'closed' | 'approval' {
  switch (mode) {
    case 'open':
      return 'open';
    case 'invite_only':
    case 'sso_only':
      return 'closed';
  }
}

/** Registers instance discovery (`/.well-known/fluxer`) and health check (`/_health`) routes. */
export function InstanceController(app: Hono<AppEnv>, deps: InstanceControllerDeps): void {
  const { config } = deps;
  const publicUrl = config.server.publicUrl.replace(/\/+$/, '');
  const wsBaseUrl = toWebSocketBase(publicUrl);

  const oidcReady =
    config.oidc.enabled &&
    config.oidc.issuerUrl.trim().length > 0 &&
    config.oidc.clientId.trim().length > 0;

  const defaultSsoProvider: SsoProviderHook = () => {
    const settings = getInstanceSettings(deps.db, config);
    return {
      enabled: oidcReady,
      enforced: oidcReady && settings.registration_mode === 'sso_only',
      username_from_provider: false,
      display_name: oidcReady ? config.oidc.providerName : null,
      button_label: null,
      redirect_uri: `${publicUrl}/auth/sso/callback`,
    };
  };

  const defaultPushProvider: PushConfigProviderHook = () => ({
    public_vapid_key: config.push.vapidPublicKey ?? null,
  });

  const ssoProvider = deps.ssoProvider ?? defaultSsoProvider;
  const pushConfigProvider = deps.pushConfigProvider ?? defaultPushProvider;

  app.get('/_health', (ctx) => ctx.text('OK'));

  const serveBinaryAsset = (filePath: string, contentType: string) => async () => {
    const data = await Bun.file(filePath).arrayBuffer();
    return new Response(data, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=86400',
        'Access-Control-Allow-Origin': '*',
      },
    });
  };

  app.get('/brand/logo.png', serveBinaryAsset(logoPngPath, 'image/png'));
  app.get('/brand/icon.png', serveBinaryAsset(iconPngPath, 'image/png'));
  app.get('/brand/symbol.png', serveBinaryAsset(symbolPngPath, 'image/png'));
  app.get('/brand/favicon.png', serveBinaryAsset(faviconPngPath, 'image/png'));
  app.get('/brand/favicon.ico', serveBinaryAsset(faviconIcoPath, 'image/x-icon'));
  app.get('/favicon.ico', serveBinaryAsset(faviconIcoPath, 'image/x-icon'));
  app.get('/brand/logo.svg', (ctx) =>
    ctx.body(logoSvgText as unknown as string, 200, {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'public, max-age=86400',
    }),
  );

  DEFAULT_AVATAR_PATHS.forEach((path, index) => {
    app.get(`/brand/static/avatars/${index}.png`, serveBinaryAsset(path, 'image/png'));
  });
  // Standard emojis and badges are not part of this server.
  app.get('/brand/static/:folder{emoji|badges}/:file{[\\w-]+\\.(?:svg|webp|png)}', (ctx) => {
    ctx.header('Access-Control-Allow-Origin', '*');
    ctx.header('Cache-Control', 'public, max-age=86400');
    return ctx.redirect(`${FLUXER_STATIC_CDN}/${ctx.req.param('folder')}/${ctx.req.param('file')}${new URL(ctx.req.url).search}`);
  });

  app.get('/.well-known/fluxer', async (ctx) => {
    ctx.header('Access-Control-Allow-Origin', '*');
    const gifEnabled = config.gif.klipyApiKey.trim().length > 0;
    const [sso, push] = await Promise.all([ssoProvider(), pushConfigProvider()]);
    const emailsEnabled = config.email.driver !== 'none';
    const settings = getInstanceSettings(deps.db, config);

    return ctx.json({
      codename: 'tungsten',
      api_code_version: 1,
      endpoints: {
        api: `${publicUrl}/v1`,
        api_client: `${publicUrl}/v1`,
        api_public: `${publicUrl}/v1`,
        gateway: `${wsBaseUrl}/gateway`,
        media: `${publicUrl}/media`,
        upload_relay: `${publicUrl}/media/upload`,
        static_cdn: config.server.staticCdnUrl?.replace(/\/+$/, '') ?? `${publicUrl}/brand/static`,
        marketing: publicUrl,
        admin: `${publicUrl}/admin`,
        invite: `${publicUrl}/invite`,
        gift: `${publicUrl}/gift`,
        webapp: publicUrl,
      },
      captcha: {
        provider: 'none',
      },
      features: {
        voice_enabled: config.voice.enabled,
        stripe_enabled: false,
        premium_enabled: false,
        stripe_serviceable: false,
        self_hosted: true,
        presigned_attachment_uploads: false,
        proxy_attachments_through_api: !config.media.publicCaddyServe,
        emails_enabled: emailsEnabled,
        phone_verification_enabled: false,
        discovery_enabled: settings.discovery_enabled,
        account_identity: 'email',
        tag_style: 'none',
        identifier_first: false,
        instant_accounts: false,
        email_codes: false,
        date_of_birth_step: false,
        email_delivery_state: emailsEnabled ? 'on' : 'off_disabled',
        verification_basis:
          emailsEnabled && settings.require_email_verification
            ? 'confirmed_email'
            : 'local_credential',
      },
      gif: {
        provider: gifEnabled ? 'klipy' : 'none',
        display_name: gifEnabled ? 'Klipy' : 'None',
        attribution_required: false,
      },
      sso,
      registration: {
        mode: mapRegistrationMode(settings.registration_mode),
        admin_registration_urls_enabled: false,
      },
      community: {
        single_community: false,
        single_community_guild_id: null,
        direct_messages_disabled: settings.direct_messages_disabled,
        friends_disabled: settings.friends_disabled,
        personal_notes_enabled: true,
        guild_create_access: settings.guild_create_access,
      },
      services: {
        gif_enabled: gifEnabled,
        youtube_enabled: false,
        bluesky_enabled: false,
        connection_providers: [],
      },
      limits: {
        version: 2,
        traitDefinitions: [],
        rules: [
          {
            id: 'default',
            overrides: {
              max_screen_share_resolution: settings.max_screen_share_resolution,
              max_screen_share_frame_rate: settings.max_screen_share_frame_rate,
              max_screen_share_bitrate: settings.max_screen_share_bitrate,
              max_camera_resolution: settings.max_camera_resolution,
              max_attachment_size: settings.max_attachment_size_mb * 1024 * 1024,
            },
          },
        ],
        defaultsHash: '0',
      },
      push,
      app_public: {
        branding: {
          product_name: settings.product_name,
          icon_url: settings.icon_url ?? `${publicUrl}/brand/icon.png`,
          symbol_url: settings.icon_url ? null : `${publicUrl}/brand/symbol.png`,
          logo_url: settings.logo_url ?? `${publicUrl}/brand/logo.png`,
          wordmark_url: null,
          favicon_url: settings.favicon_url ?? `${publicUrl}/brand/favicon.png`,
          favicon_dark_url: settings.favicon_url ?? `${publicUrl}/brand/favicon.png`,
          theme_color: settings.theme_color ?? '#B8324F',
          status_page_url: null,
          status_page_instatus: false,
          status_page_incident_history_url: null,
          premium_product_name: 'Premium',
          premium_info_url: null,
          sign_in_backdrop_url: null,
          premium_page_color: null,
          premium_showcase_expressions_url: null,
          premium_showcase_profile_url: null,
          premium_showcase_stream_url: null,
          premium_showcase_upload_url: null,
          custom_css: null,
          upload_limit_message: null,
          trusted_domains: [],
        },
        setup: {
          configured: true,
          admin_url: config.admin.webEnabled ? `${publicUrl}/admin` : null,
        },
        legal: {
          terms_url: null,
          privacy_url: null,
          guidelines_url: null,
        },
        registration: {
          collect_date_of_birth: false,
        },
      },
      age_policy: {
        geos: [],
      },
    });
  });
}
