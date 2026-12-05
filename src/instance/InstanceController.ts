// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Hono } from 'hono';
import type { AppEnv } from '../auth/AuthMiddleware';
import type { AppConfig } from '../config/Config';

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

  const defaultSsoProvider: SsoProviderHook = () => ({
    enabled: oidcReady,
    enforced: oidcReady && config.registration.mode === 'sso_only',
    username_from_provider: false,
    display_name: oidcReady ? config.oidc.providerName : null,
    button_label: null,
    redirect_uri: `${publicUrl}/auth/sso/callback`,
  });

  const defaultPushProvider: PushConfigProviderHook = () => ({
    public_vapid_key: config.push.vapidPublicKey ?? null,
  });

  const ssoProvider = deps.ssoProvider ?? defaultSsoProvider;
  const pushConfigProvider = deps.pushConfigProvider ?? defaultPushProvider;

  app.get('/_health', (ctx) => ctx.text('OK'));

  app.get('/.well-known/fluxer', async (ctx) => {
    ctx.header('Access-Control-Allow-Origin', '*');
    const [sso, push] = await Promise.all([ssoProvider(), pushConfigProvider()]);
    const emailsEnabled = config.email.driver !== 'none';

    return ctx.json({
      codename: 'nanofluxer',
      api_code_version: 1,
      endpoints: {
        api: `${publicUrl}/v1`,
        api_client: `${publicUrl}/v1`,
        api_public: `${publicUrl}/v1`,
        gateway: `${wsBaseUrl}/gateway`,
        media: `${publicUrl}/media`,
        upload_relay: `${publicUrl}/media/upload`,
        static_cdn: `${publicUrl}/static`,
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
        discovery_enabled: false,
        account_identity: 'email',
        tag_style: 'none',
        identifier_first: false,
        instant_accounts: false,
        email_codes: false,
        date_of_birth_step: false,
        email_delivery_state: emailsEnabled ? 'on' : 'off_disabled',
        verification_basis:
          emailsEnabled && config.registration.requireEmailVerification
            ? 'confirmed_email'
            : 'local_credential',
      },
      gif: {
        provider: 'none',
        display_name: 'None',
        attribution_required: false,
      },
      sso,
      registration: {
        mode: mapRegistrationMode(config.registration.mode),
        admin_registration_urls_enabled: false,
      },
      community: {
        single_community: false,
        single_community_guild_id: null,
        direct_messages_disabled: false,
        friends_disabled: false,
        personal_notes_enabled: true,
        guild_create_access: true,
      },
      services: {
        gif_enabled: false,
        youtube_enabled: false,
        bluesky_enabled: false,
        connection_providers: [],
      },
      limits: {
        version: 2,
        traitDefinitions: [],
        rules: [],
        defaultsHash: '0',
      },
      push,
      app_public: {
        branding: {
          product_name: 'Nanofluxer',
          icon_url: null,
          symbol_url: null,
          logo_url: null,
          wordmark_url: null,
          favicon_url: null,
          favicon_dark_url: null,
          theme_color: null,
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
