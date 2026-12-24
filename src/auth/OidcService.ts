// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createLocalJWKSet, errors as JoseErrors, type JSONWebKeySet, type JWTPayload, jwtVerify } from 'jose';
import type { AppConfig } from '../config/Config';
import { APIErrorCodes, HttpStatus } from '../core/Constants';
import {
  ApiError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  ValidationError,
} from '../core/Errors';
import type { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import { NoopEmailDriver } from '../email/EmailDriver';
import type { SsoPublicStatus } from '../instance/InstanceController';
import type { EphemeralStore } from '../runtime/EphemeralStore';
import { AuthService, isLockedOut, type AuthTokenResult, type SessionOrigin, type UserRecord } from './AuthService';

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface OidcDiscoveryMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint?: string;
  jwks_uri?: string;
  token_endpoint_auth_methods_supported?: string[];
}

export interface OidcStartResult {
  authorization_url: string;
  state: string;
  redirect_uri: string;
  client_binding: string;
}

export type OidcCompleteResult =
  | (AuthTokenResult & { redirect_to: string })
  | { linked: true; redirect_to: string };

export interface OidcStartOptions {
  redirectUri?: string;
  userId?: string;
}

export interface UserSsoStatus {
  linked: boolean;
  provider_name: string | null;
  subject: string | null;
  email: string | null;
  can_unlink: boolean;
}

export interface OidcCompleteOptions {
  clientBinding?: string;
  origin?: SessionOrigin;
}

export interface OidcServiceDeps {
  db: AppDatabase;
  config: AppConfig;
  snowflakes: SnowflakeGenerator;
  store: EphemeralStore;
  authService?: AuthService;
  fetch?: FetchLike;
  now?: () => number;
}

interface DiscoveryCacheEntry {
  metadata: OidcDiscoveryMetadata;
  fetchedAt: number;
}

interface JwksCacheEntry {
  resolver: ReturnType<typeof createLocalJWKSet>;
  fetchedAt: number;
}

interface ResolvedOidcClaims {
  sub: string;
  email: string | null;
  emailVerified: boolean;
  preferredUsername: string | null;
  name: string | null;
}

const DISCOVERY_CACHE_TTL_MS = 60 * 60 * 1000;
const JWKS_CACHE_TTL_MS = 60 * 60 * 1000;
export const SSO_MOBILE_CALLBACK_URI = 'fluxer://auth/sso/callback';
const ID_TOKEN_ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
  'Ed25519',
];

function normalizeIssuer(issuer: string): string {
  return issuer.trim().replace(/\/+$/, '');
}

function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url');
}

function sanitizeRedirectTo(redirectTo?: string): string | undefined {
  const trimmed = redirectTo?.trim();
  if (!trimmed || trimmed.length > 2048 || !trimmed.startsWith('/')) {
    return undefined;
  }
  if (/[\\\p{Cc}]/u.test(trimmed)) {
    return undefined;
  }
  const base = 'https://redirect.invalid';
  let parsed: URL;
  try {
    parsed = new URL(trimmed, base);
  } catch {
    return undefined;
  }
  if (parsed.origin !== base) {
    return undefined;
  }
  const path = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  if (path.startsWith('//') || path.startsWith('/\\')) {
    return undefined;
  }
  return path;
}

function sanitizeUsernameSeed(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);
  const lower = cleaned.toLowerCase();
  if (!cleaned || lower === 'everyone' || lower === 'here' || lower.includes('fluxer') || lower.includes('system')) {
    return 'user';
  }
  return cleaned;
}

function coerceEmailVerified(value: unknown): boolean | undefined {
  if (value === true || value === false) return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  return undefined;
}

function readStringClaim(record: Record<string, unknown> | JWTPayload | null, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' ? value : undefined;
}

function readTrimmedClaim(record: Record<string, unknown> | JWTPayload | null, key: string): string | null {
  return readStringClaim(record, key)?.trim() || null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJsonWebKeySet(value: unknown): value is JSONWebKeySet {
  return isPlainRecord(value) && Array.isArray(value.keys) && value.keys.every(isPlainRecord);
}

function ssoUnavailable(message: string): ApiError {
  return new ApiError({
    code: APIErrorCodes.SSO_PROVIDER_UNAVAILABLE,
    message,
    status: HttpStatus.SERVICE_UNAVAILABLE,
  });
}

function formEncode(value: string): string {
  return new URLSearchParams({ v: value }).toString().slice(2);
}

/** Handles OIDC discovery, PKCE/state validation, JWKS ID token verification, and safe account linking. */
export class OidcService {
  private readonly db: AppDatabase;
  private readonly config: AppConfig;
  private readonly snowflakes: SnowflakeGenerator;
  private readonly store: EphemeralStore;
  private readonly authService: AuthService;
  private readonly fetchFn: FetchLike;
  private readonly now: () => number;

  private readonly discoveryCache = new Map<string, DiscoveryCacheEntry>();
  private readonly discoveryInFlight = new Map<string, Promise<OidcDiscoveryMetadata>>();
  private readonly jwksCache = new Map<string, JwksCacheEntry>();
  private readonly jwksInFlight = new Map<string, Promise<JwksCacheEntry>>();

  constructor(deps: OidcServiceDeps) {
    this.db = deps.db;
    this.config = deps.config;
    this.snowflakes = deps.snowflakes;
    this.store = deps.store;
    this.authService =
      deps.authService ??
      new AuthService({
        db: deps.db,
        config: deps.config,
        snowflakes: deps.snowflakes,
        store: deps.store,
        email: new NoopEmailDriver(),
      });
    this.fetchFn = deps.fetch ?? ((input, init) => fetch(input, init));
    this.now = deps.now ?? (() => Date.now());
  }

  private getDefaultRedirectUri(): string {
    const publicUrl = this.config.server.publicUrl.replace(/\/+$/, '');
    return `${publicUrl}/auth/sso/callback`;
  }

  private isConfigured(): boolean {
    return (
      this.config.oidc.enabled &&
      this.config.oidc.issuerUrl.trim().length > 0 &&
      this.config.oidc.clientId.trim().length > 0
    );
  }

  getPublicStatus(): SsoPublicStatus {
    const ready = this.isConfigured();
    return {
      enabled: ready,
      enforced: ready && this.config.registration.mode === 'sso_only',
      username_from_provider: false,
      display_name: ready ? this.config.oidc.providerName : null,
      button_label: null,
      redirect_uri: this.getDefaultRedirectUri(),
    };
  }

  getUserSsoStatus(userId: string): UserSsoStatus {
    const user = this.authService.getUserById(userId);
    const link = this.db.sqlite
      .query(
        `SELECT issuer, subject, email
         FROM user_oidc_links
         WHERE user_id = ?
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(userId) as { issuer: string; subject: string; email: string | null } | null;

    if (!link) {
      return {
        linked: false,
        provider_name: null,
        subject: null,
        email: null,
        can_unlink: false,
      };
    }

    return {
      linked: true,
      provider_name: this.config.oidc.providerName || link.issuer,
      subject: link.subject,
      email: link.email ?? null,
      can_unlink: user?.password_hash !== null && user?.password_hash !== undefined,
    };
  }

  unlinkUserSso(userId: string): void {
    const user = this.authService.getUserById(userId);
    if (!user || user.password_hash === null) {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'Cannot unlink SSO without a local password set',
      });
    }

    this.db.writeTransaction(() => {
      this.db.sqlite.query('DELETE FROM user_oidc_links WHERE user_id = ?').run(userId);
    });
    this.authService.emitUserUpdate(userId);
  }

  private assertConfigured(): string {
    if (!this.isConfigured()) {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'OIDC SSO is not enabled on this instance',
      });
    }
    return normalizeIssuer(this.config.oidc.issuerUrl);
  }

  private resolveRedirectUri(requested?: string): string {
    const defaultUri = this.getDefaultRedirectUri();
    const trimmed = requested?.trim();
    if (!trimmed || trimmed === defaultUri) {
      return defaultUri;
    }
    const publicUrl = this.config.server.publicUrl.replace(/\/+$/, '');
    if (
      trimmed === `${publicUrl}/auth/sso/callback` ||
      trimmed === `${publicUrl}/auth/callback` ||
      (this.config.admin.webEnabled && trimmed === `${publicUrl}/admin`) ||
      trimmed === SSO_MOBILE_CALLBACK_URI
    ) {
      return trimmed;
    }
    throw ValidationError.fromPath('redirect_uri', 'INVALID_URL_FORMAT', 'Invalid SSO redirect_uri');
  }

  async discover(issuerUrl: string): Promise<OidcDiscoveryMetadata> {
    const normalized = normalizeIssuer(issuerUrl);
    const cached = this.discoveryCache.get(normalized);
    if (cached && this.now() - cached.fetchedAt < DISCOVERY_CACHE_TTL_MS) {
      return cached.metadata;
    }

    const existingPromise = this.discoveryInFlight.get(normalized);
    if (existingPromise) {
      return existingPromise;
    }

    const promise = this.fetchDiscovery(normalized).finally(() => {
      this.discoveryInFlight.delete(normalized);
    });
    this.discoveryInFlight.set(normalized, promise);
    return promise;
  }

  private async fetchDiscovery(normalizedIssuer: string): Promise<OidcDiscoveryMetadata> {
    let discoveryUrl: string;
    try {
      const parsed = new URL(`${normalizedIssuer}/.well-known/openid-configuration`);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error('Unsupported protocol');
      }
      discoveryUrl = parsed.toString();
    } catch {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'Invalid OIDC issuerUrl configuration',
      });
    }

    let response: Response;
    try {
      response = await this.fetchFn(discoveryUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
    } catch (error) {
      throw ssoUnavailable(`Failed to reach OIDC discovery endpoint: ${(error as Error).message}`);
    }

    if (!response.ok) {
      throw ssoUnavailable(`OIDC discovery endpoint returned HTTP ${response.status}`);
    }

    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw ssoUnavailable('OIDC discovery response was not valid JSON');
    }

    if (!isPlainRecord(json)) {
      throw ssoUnavailable('OIDC discovery response was not a JSON object');
    }

    const discoveredIssuer = typeof json.issuer === 'string' ? json.issuer : null;
    const authorizationEndpoint = typeof json.authorization_endpoint === 'string' ? json.authorization_endpoint : null;
    const tokenEndpoint = typeof json.token_endpoint === 'string' ? json.token_endpoint : null;
    const jwksUri = typeof json.jwks_uri === 'string' ? json.jwks_uri : undefined;
    const userinfoEndpoint = typeof json.userinfo_endpoint === 'string' ? json.userinfo_endpoint : undefined;

    if (!discoveredIssuer || normalizeIssuer(discoveredIssuer) !== normalizedIssuer) {
      throw ssoUnavailable('OIDC discovery issuer mismatch');
    }
    if (!authorizationEndpoint || !tokenEndpoint || !jwksUri) {
      throw ssoUnavailable('OIDC discovery metadata missing required endpoints');
    }

    const metadata: OidcDiscoveryMetadata = {
      issuer: discoveredIssuer,
      authorization_endpoint: authorizationEndpoint,
      token_endpoint: tokenEndpoint,
      userinfo_endpoint: userinfoEndpoint,
      jwks_uri: jwksUri,
      token_endpoint_auth_methods_supported: Array.isArray(json.token_endpoint_auth_methods_supported)
        ? json.token_endpoint_auth_methods_supported.filter((v): v is string => typeof v === 'string')
        : undefined,
    };

    this.discoveryCache.set(normalizedIssuer, {
      metadata,
      fetchedAt: this.now(),
    });

    return metadata;
  }

  async startLogin(redirectTo?: string, options: OidcStartOptions = {}): Promise<OidcStartResult> {
    const issuer = this.assertConfigured();
    const metadata = await this.discover(issuer);
    const redirectUri = this.resolveRedirectUri(options.redirectUri);

    const state = randomBytes(16).toString('hex');
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = sha256Base64Url(codeVerifier);
    const nonce = randomBytes(16).toString('base64url');
    const clientBinding = randomBytes(32).toString('base64url');

    this.store.putOidcState(state, {
      codeVerifier,
      redirectTo: sanitizeRedirectTo(redirectTo),
      userId: options.userId,
      nonce,
      clientBindingHash: sha256Base64Url(clientBinding),
      redirectUri,
    });

    const authUrl = new URL(metadata.authorization_endpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', this.config.oidc.clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('scope', 'openid email profile');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('nonce', nonce);

    return {
      authorization_url: authUrl.toString(),
      state,
      redirect_uri: redirectUri,
      client_binding: clientBinding,
    };
  }

  async completeLogin(
    code: string,
    state: string,
    options: OidcCompleteOptions = {},
  ): Promise<OidcCompleteResult> {
    const issuer = this.assertConfigured();
    if (!code.trim() || !state.trim()) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_TOKEN,
        message: 'Missing OIDC authorization code or state',
      });
    }

    const stateEntry = this.store.takeOidcState(state);
    if (!stateEntry) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_TOKEN,
        message: 'Invalid or expired SSO state',
      });
    }

    const isMobileCallback = stateEntry.redirectUri === SSO_MOBILE_CALLBACK_URI;
    if (stateEntry.clientBindingHash) {
      if (options.clientBinding === undefined || options.clientBinding === '') {
        if (!isMobileCallback) {
          throw new BadRequestError({
            code: APIErrorCodes.INVALID_TOKEN,
            message: 'Missing SSO client binding',
          });
        }
      } else {
        const actual = Buffer.from(sha256Base64Url(options.clientBinding), 'utf8');
        const expected = Buffer.from(stateEntry.clientBindingHash, 'utf8');
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
          throw new BadRequestError({
            code: APIErrorCodes.INVALID_TOKEN,
            message: 'Invalid SSO client binding',
          });
        }
      }
    }

    const metadata = await this.discover(issuer);
    const redirectUri = stateEntry.redirectUri ?? this.getDefaultRedirectUri();
    const tokens = await this.exchangeAuthorizationCode(metadata, {
      code,
      codeVerifier: stateEntry.codeVerifier,
      redirectUri,
    });

    const claims = await this.resolveVerifiedClaims(tokens, metadata, stateEntry.nonce);
    const canonicalIssuer = normalizeIssuer(metadata.issuer);
    const redirectTo = stateEntry.redirectTo ?? '';

    if (stateEntry.userId) {
      this.linkAuthenticatedUser(stateEntry.userId, canonicalIssuer, claims);
      this.authService.emitUserUpdate(stateEntry.userId);
      return { linked: true, redirect_to: redirectTo };
    }

    const user = this.resolveOrProvisionUser(canonicalIssuer, claims);
    const session = this.authService.createSessionForUser(user, options.origin);
    return {
      ...session,
      redirect_to: redirectTo,
    };
  }

  private async exchangeAuthorizationCode(
    metadata: OidcDiscoveryMetadata,
    params: { code: string; codeVerifier: string; redirectUri: string },
  ): Promise<{ id_token?: string; access_token?: string }> {
    const clientSecret = this.config.oidc.clientSecret;
    const supportedMethods = metadata.token_endpoint_auth_methods_supported;
    const usePost =
      Boolean(clientSecret) &&
      Boolean(supportedMethods?.includes('client_secret_post')) &&
      !supportedMethods?.includes('client_secret_basic');

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: params.redirectUri,
      client_id: this.config.oidc.clientId,
      code_verifier: params.codeVerifier,
    });

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    };

    if (clientSecret) {
      if (usePost) {
        body.set('client_secret', clientSecret);
      } else {
        const credentials = `${formEncode(this.config.oidc.clientId)}:${formEncode(clientSecret)}`;
        headers.Authorization = `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`;
      }
    }

    let response: Response;
    try {
      response = await this.fetchFn(metadata.token_endpoint, {
        method: 'POST',
        headers,
        body: body.toString(),
      });
    } catch (error) {
      throw ssoUnavailable(`OIDC token exchange failed: ${(error as Error).message}`);
    }

    if (response.status >= 500) {
      throw ssoUnavailable(`OIDC token endpoint returned HTTP ${response.status}`);
    }

    if (!response.ok) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_TOKEN,
        message: 'OIDC authorization code exchange was rejected',
      });
    }

    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw ssoUnavailable('OIDC token endpoint returned invalid JSON');
    }

    if (!isPlainRecord(json)) {
      throw ssoUnavailable('OIDC token response was not a JSON object');
    }

    return {
      id_token: typeof json.id_token === 'string' ? json.id_token : undefined,
      access_token: typeof json.access_token === 'string' ? json.access_token : undefined,
    };
  }

  private async getJwksResolver(jwksUri: string, forceReload = false): Promise<ReturnType<typeof createLocalJWKSet>> {
    const cached = this.jwksCache.get(jwksUri);
    if (!forceReload && cached && this.now() - cached.fetchedAt < JWKS_CACHE_TTL_MS) {
      return cached.resolver;
    }

    if (!forceReload) {
      const existing = this.jwksInFlight.get(jwksUri);
      if (existing) {
        return (await existing).resolver;
      }
    }

    const promise = this.fetchJwks(jwksUri).finally(() => {
      this.jwksInFlight.delete(jwksUri);
    });
    this.jwksInFlight.set(jwksUri, promise);
    return (await promise).resolver;
  }

  private async fetchJwks(jwksUri: string): Promise<JwksCacheEntry> {
    let response: Response;
    try {
      response = await this.fetchFn(jwksUri, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
    } catch (error) {
      throw ssoUnavailable(`Failed to fetch OIDC JWKS: ${(error as Error).message}`);
    }

    if (response.status >= 500) {
      throw ssoUnavailable(`OIDC JWKS endpoint returned HTTP ${response.status}`);
    }
    if (!response.ok) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_TOKEN,
        message: 'Failed to load OIDC signing keys',
      });
    }

    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw ssoUnavailable('OIDC JWKS response was not valid JSON');
    }

    if (!isJsonWebKeySet(json)) {
      throw ssoUnavailable('OIDC JWKS response was not a valid JWK Set');
    }

    const entry: JwksCacheEntry = {
      resolver: createLocalJWKSet(json),
      fetchedAt: this.now(),
    };
    this.jwksCache.set(jwksUri, entry);
    return entry;
  }

  private async verifyIdToken(
    idToken: string,
    metadata: OidcDiscoveryMetadata,
    expectedNonce: string | undefined,
  ): Promise<JWTPayload> {
    if (!metadata.jwks_uri) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_TOKEN,
        message: 'OIDC provider returned an id_token without a jwks_uri',
      });
    }

    const normalizedIssuer = normalizeIssuer(metadata.issuer);
    const verifyOptions = {
      issuer: [normalizedIssuer, `${normalizedIssuer}/`],
      audience: this.config.oidc.clientId,
      algorithms: ID_TOKEN_ALGORITHMS,
      requiredClaims: ['sub', 'exp', 'iat'],
      clockTolerance: 10,
      currentDate: new Date(this.now()),
    };

    let payload: JWTPayload;
    try {
      const jwks = await this.getJwksResolver(metadata.jwks_uri);
      ({ payload } = await jwtVerify(idToken, jwks, verifyOptions));
    } catch (error) {
      if (error instanceof JoseErrors.JWKSNoMatchingKey) {
        try {
          const reloaded = await this.getJwksResolver(metadata.jwks_uri, true);
          ({ payload } = await jwtVerify(idToken, reloaded, verifyOptions));
        } catch (retryError) {
          if (retryError instanceof ApiError) throw retryError;
          throw new BadRequestError({
            code: APIErrorCodes.INVALID_TOKEN,
            message: 'Invalid OIDC id_token',
          });
        }
      } else if (error instanceof ApiError) {
        throw error;
      } else {
        throw new BadRequestError({
          code: APIErrorCodes.INVALID_TOKEN,
          message: 'Invalid OIDC id_token',
        });
      }
    }

    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if ((audiences.length > 1 || payload.azp !== undefined) && payload.azp !== this.config.oidc.clientId) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_TOKEN,
        message: 'OIDC id_token authorized party (azp) mismatch',
      });
    }

    if (expectedNonce && (typeof payload.nonce !== 'string' || payload.nonce !== expectedNonce)) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_TOKEN,
        message: 'OIDC id_token missing or mismatched nonce',
      });
    }

    return payload;
  }

  private async fetchUserInfo(userinfoEndpoint: string, accessToken: string): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await this.fetchFn(userinfoEndpoint, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
      });
    } catch (error) {
      throw ssoUnavailable(`OIDC userinfo request failed: ${(error as Error).message}`);
    }

    if (response.status >= 500) {
      throw ssoUnavailable(`OIDC userinfo endpoint returned HTTP ${response.status}`);
    }
    if (!response.ok) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_TOKEN,
        message: 'OIDC userinfo request was rejected',
      });
    }

    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw ssoUnavailable('OIDC userinfo response was not valid JSON');
    }

    if (!isPlainRecord(json)) {
      throw ssoUnavailable('OIDC userinfo response was not a JSON object');
    }

    return json;
  }

  private async resolveVerifiedClaims(
    tokens: { id_token?: string; access_token?: string },
    metadata: OidcDiscoveryMetadata,
    expectedNonce: string | undefined,
  ): Promise<ResolvedOidcClaims> {
    if (!tokens.id_token) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_TOKEN,
        message: 'OIDC token response missing required id_token',
      });
    }
    const idClaims = await this.verifyIdToken(tokens.id_token, metadata, expectedNonce);
    const userInfo =
      tokens.access_token && metadata.userinfo_endpoint
        ? await this.fetchUserInfo(metadata.userinfo_endpoint, tokens.access_token)
        : null;

    const idSub = readStringClaim(idClaims, 'sub');
    const infoSub = userInfo ? readStringClaim(userInfo, 'sub') : undefined;
    if (userInfo && (!idSub || !infoSub || idSub !== infoSub)) {
      throw new ForbiddenError({
        code: APIErrorCodes.ACCESS_DENIED,
        message: 'OIDC subject mismatch between id_token and userinfo',
      });
    }

    const rawSub = (idSub ?? infoSub ?? '').trim();
    if (!rawSub || rawSub.length > 1024) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_TOKEN,
        message: 'OIDC claims missing valid subject (sub)',
      });
    }

    const rawIdEmail = idClaims ? readStringClaim(idClaims, 'email') : undefined;
    const rawInfoEmail = userInfo ? readStringClaim(userInfo, 'email') : undefined;
    const idEmail = rawIdEmail?.trim().toLowerCase();
    const infoEmail = rawInfoEmail?.trim().toLowerCase();

    if (idEmail && infoEmail && idEmail !== infoEmail) {
      throw new ForbiddenError({
        code: APIErrorCodes.ACCESS_DENIED,
        message: 'OIDC email mismatch between id_token and userinfo',
      });
    }

    const email = idEmail || infoEmail || null;
    let emailVerified = false;
    if (email !== null) {
      const verifiedFlags: boolean[] = [];
      if (idClaims && idEmail === email) {
        const flag = coerceEmailVerified(idClaims.email_verified);
        if (flag !== undefined) verifiedFlags.push(flag);
      }
      if (userInfo && infoEmail === email) {
        const flag = coerceEmailVerified(userInfo.email_verified);
        if (flag !== undefined) verifiedFlags.push(flag);
      }
      emailVerified = !verifiedFlags.includes(false) && verifiedFlags.includes(true);
    }

    return {
      sub: rawSub,
      email,
      emailVerified,
      preferredUsername:
        readTrimmedClaim(idClaims, 'preferred_username') ?? readTrimmedClaim(userInfo, 'preferred_username'),
      name: readTrimmedClaim(idClaims, 'name') ?? readTrimmedClaim(userInfo, 'name'),
    };
  }

  private assertEmailDomainAllowed(claims: ResolvedOidcClaims): void {
    const allowedDomains = this.config.oidc.allowedDomains.map((d) => d.trim().toLowerCase()).filter(Boolean);
    if (allowedDomains.length === 0) {
      return;
    }
    if (!claims.email || !claims.emailVerified) {
      throw new ForbiddenError({
        code: APIErrorCodes.EMAIL_VERIFICATION_REQUIRED,
        message: 'A verified email address is required for allowedDomains enforcement',
      });
    }
    const domain = claims.email.split('@')[1]?.toLowerCase() ?? '';
    if (!allowedDomains.includes(domain)) {
      throw new ForbiddenError({
        code: APIErrorCodes.ACCESS_DENIED,
        message: 'Email domain is not allowed for SSO on this instance',
      });
    }
  }

  private linkAuthenticatedUser(userId: string, issuer: string, claims: ResolvedOidcClaims): void {
    this.assertEmailDomainAllowed(claims);

    this.db.writeTransaction(() => {
      const user = this.authService.getUserById(userId);
      if (!user || user.disabled || user.is_bot) {
        throw new ForbiddenError({
          code: APIErrorCodes.ACCESS_DENIED,
          message: 'Account cannot be linked to SSO',
        });
      }

      const existingLink = this.db.sqlite
        .query('SELECT user_id FROM user_oidc_links WHERE issuer = ? AND subject = ?')
        .get(issuer, claims.sub) as { user_id: string } | null;

      if (existingLink) {
        if (existingLink.user_id !== user.id) {
          throw new ConflictError({
            code: APIErrorCodes.CONFLICT,
            message: 'This OIDC identity is already linked to another account',
          });
        }
        return;
      }

      this.db.sqlite
        .query(
          `INSERT INTO user_oidc_links (id, user_id, issuer, subject, email, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.snowflakes.generateString(),
          user.id,
          issuer,
          claims.sub,
          claims.emailVerified ? claims.email : null,
          new Date(this.now()).toISOString(),
        );
    });
  }

  private resolveOrProvisionUser(issuer: string, claims: ResolvedOidcClaims): UserRecord {
    this.assertEmailDomainAllowed(claims);

    return this.db.writeTransaction(() => {
      const existingLink = this.db.sqlite
        .query('SELECT user_id FROM user_oidc_links WHERE issuer = ? AND subject = ?')
        .get(issuer, claims.sub) as { user_id: string } | null;

      if (existingLink) {
        const linkedUser = this.authService.getUserById(existingLink.user_id);
        if (!linkedUser || isLockedOut(linkedUser) || linkedUser.is_bot) {
          throw new ForbiddenError({
            code: APIErrorCodes.ACCESS_DENIED,
            message: 'Account is disabled or unavailable',
          });
        }
        return linkedUser;
      }

      if (claims.email) {
        const existingByEmail = this.authService.getUserByEmail(claims.email);
        if (existingByEmail) {
          // Review Focus #1: NEVER link or log into an existing local account unless email_verified === true
          if (!claims.emailVerified) {
            throw new ForbiddenError({
              code: APIErrorCodes.EMAIL_VERIFICATION_REQUIRED,
              message: 'Refusing to link unverified OIDC email to an existing local account',
            });
          }
          if (!this.config.oidc.allowVerifiedEmailLinking) {
            throw new ForbiddenError({
              code: APIErrorCodes.ACCESS_DENIED,
              message: 'Automatic linking to existing accounts by email is disabled',
            });
          }
          if (!existingByEmail.email_verified) {
            throw new ForbiddenError({
              code: APIErrorCodes.EMAIL_VERIFICATION_REQUIRED,
              message: 'Refusing to link OIDC identity to an unverified local account',
            });
          }
          if (isLockedOut(existingByEmail) || existingByEmail.is_bot) {
            throw new ForbiddenError({
              code: APIErrorCodes.ACCESS_DENIED,
              message: 'Account is disabled or unavailable',
            });
          }

          this.db.sqlite
            .query(
              `INSERT INTO user_oidc_links (id, user_id, issuer, subject, email, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(
              this.snowflakes.generateString(),
              existingByEmail.id,
              issuer,
              claims.sub,
              claims.email,
              new Date(this.now()).toISOString(),
            );

          return existingByEmail;
        }
      }

      if (!this.config.oidc.autoRegister) {
        throw new ForbiddenError({
          code: APIErrorCodes.SSO_REQUIRED,
          message: 'Automatic SSO account registration is disabled on this instance',
        });
      }

      const userId = this.snowflakes.generateString();
      const nowIso = new Date(this.now()).toISOString();
      const username = this.allocateAvailableUsername(claims);
      const globalName = claims.name ? claims.name.slice(0, 32) : null;

      this.db.sqlite
        .query(
          `INSERT INTO users (
            id, username, discriminator, global_name, email, email_verified,
            password_hash, created_at, updated_at
          ) VALUES (?, ?, '0000', ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          userId,
          username,
          globalName,
          claims.email,
          claims.email !== null && claims.emailVerified ? 1 : 0,
          nowIso,
          nowIso,
        );

      this.db.sqlite
        .query(
          `INSERT INTO user_oidc_links (id, user_id, issuer, subject, email, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(this.snowflakes.generateString(), userId, issuer, claims.sub, claims.email, nowIso);

      return this.authService.getUserById(userId)!;
    });
  }

  private allocateAvailableUsername(claims: ResolvedOidcClaims): string {
    const rawSeed =
      claims.preferredUsername?.split('@')[0] ??
      claims.name ??
      claims.email?.split('@')[0] ??
      `sso_${claims.sub.slice(0, 12)}`;
    const base = sanitizeUsernameSeed(rawSeed);
    let candidate = base;
    for (let attempt = 0; attempt < 20; attempt++) {
      const existing = this.db.sqlite
        .query("SELECT id FROM users WHERE LOWER(username) = LOWER(?) AND discriminator = '0000'")
        .get(candidate);
      if (!existing) {
        return candidate;
      }
      const suffix = randomBytes(2).readUInt16BE(0) % 10000;
      candidate = `${base.slice(0, 26)}_${suffix}`;
    }
    return `user_${randomBytes(4).toString('hex')}`;
  }
}
