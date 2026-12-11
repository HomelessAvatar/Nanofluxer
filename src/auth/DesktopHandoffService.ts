// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, ConflictError, UnauthorizedError } from '../core/Errors';
import {
  type AuthService,
  parseSessionClientInfo,
  type SessionClientInfo,
  type SessionOrigin,
  type UserPartialResponse,
} from './AuthService';

export const DESKTOP_HANDOFF_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const DESKTOP_HANDOFF_CODE_LENGTH = 12;
const HANDOFF_TTL_MS = 5 * 60 * 1000;
const HANDOFF_USED_TTL_MS = 15 * 60 * 1000;
const MAX_INFO_LOOKUPS = 3;

export type DesktopHandoffReturnMethod = 'deep_link' | 'code';

interface HandoffCodeData {
  createdAt: number;
  expiresAt: number;
  origin: SessionOrigin;
  infoLookupCount: number;
  pollSecretHash: string;
  returnUri: string | null;
  denied: boolean;
}

interface HandoffTokenData {
  token: string;
  userId: string;
  pollSecretHash: string;
  grantHash?: string;
  expiresAt: number;
}

export interface HandoffInitiateResult {
  code: string;
  expires_at: string;
  poll_secret: string;
  return_method: DesktopHandoffReturnMethod;
}

export interface HandoffInfoResult {
  status: 'pending' | 'expired';
  client_info: SessionClientInfo | null;
  return_method?: DesktopHandoffReturnMethod;
}

export interface HandoffStatusResult {
  status: 'pending' | 'completed' | 'denied' | 'expired';
  token?: string;
  user_id?: string;
  user?: UserPartialResponse;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function secretMatchesHash(secret: string | undefined | null, expectedHash: string | undefined | null): boolean {
  if (!secret || !expectedHash) return false;
  const actualBuf = Buffer.from(sha256Hex(secret), 'hex');
  const expectedBuf = Buffer.from(expectedHash, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

function randomBase64Url(bytes: number): string {
  return randomBytes(bytes).toString('base64url');
}

export function normalizeDesktopHandoffCode(value: string): string {
  return value.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

export function formatDesktopHandoffCode(value: string): string {
  const normalized = normalizeDesktopHandoffCode(value).slice(0, DESKTOP_HANDOFF_CODE_LENGTH);
  if (normalized.length <= 6) return normalized;
  return `${normalized.slice(0, 6)}-${normalized.slice(6)}`;
}

function requireNormalizedCode(code: string): string {
  const normalized = normalizeDesktopHandoffCode(code);
  if (
    normalized.length !== DESKTOP_HANDOFF_CODE_LENGTH ||
    !Array.from(normalized).every((ch) => DESKTOP_HANDOFF_CODE_ALPHABET.includes(ch))
  ) {
    throw new BadRequestError({
      code: APIErrorCodes.INVALID_FORM_BODY,
      message: 'Invalid handoff code',
    });
  }
  return normalized;
}

function generateNormalizedCode(): string {
  const maxUnbiased = 256 - (256 % DESKTOP_HANDOFF_CODE_ALPHABET.length);
  let code = '';
  while (code.length < DESKTOP_HANDOFF_CODE_LENGTH) {
    const bytes = randomBytes(DESKTOP_HANDOFF_CODE_LENGTH - code.length);
    for (let i = 0; i < bytes.length && code.length < DESKTOP_HANDOFF_CODE_LENGTH; i++) {
      const byte = bytes[i]!;
      if (byte < maxUnbiased) {
        code += DESKTOP_HANDOFF_CODE_ALPHABET[byte % DESKTOP_HANDOFF_CODE_ALPHABET.length];
      }
    }
  }
  return code;
}

/** Manages browser-to-desktop login handoff sessions using EphemeralStore. */
export class DesktopHandoffService {
  constructor(private readonly authService: AuthService) {}

  private codeKey(normalizedCode: string): string {
    return `handoff:code:${normalizedCode}`;
  }

  private approverKey(normalizedCode: string): string {
    return `handoff:approver:${normalizedCode}`;
  }

  private tokenKey(normalizedCode: string): string {
    return `handoff:token:${normalizedCode}`;
  }

  private usedKey(normalizedCode: string): string {
    return `handoff:used:${normalizedCode}`;
  }

  initiateHandoff(args: { origin: SessionOrigin; returnUri?: string | null }): HandoffInitiateResult {
    const store = this.authService.getEphemeralStore();
    const normalizedCode = generateNormalizedCode();
    const pollSecret = randomBase64Url(32);
    const now = Date.now();
    const expiresAt = now + HANDOFF_TTL_MS;
    const returnUri = args.returnUri ?? null;

    const normalizedOrigin: SessionOrigin = {
      ...args.origin,
      userAgent: args.origin.userAgent?.trim() || 'Fluxer Desktop',
    };

    const data: HandoffCodeData = {
      createdAt: now,
      expiresAt,
      origin: normalizedOrigin,
      infoLookupCount: 0,
      pollSecretHash: sha256Hex(pollSecret),
      returnUri,
      denied: false,
    };

    store.putFlowState(this.codeKey(normalizedCode), data, HANDOFF_TTL_MS);

    return {
      code: formatDesktopHandoffCode(normalizedCode),
      expires_at: new Date(expiresAt).toISOString(),
      poll_secret: pollSecret,
      return_method: returnUri ? 'deep_link' : 'code',
    };
  }

  getHandoffInfo(code: string): HandoffInfoResult {
    const store = this.authService.getEphemeralStore();
    const normalizedCode = requireNormalizedCode(code);
    const data = store.getFlowState<HandoffCodeData>(this.codeKey(normalizedCode));

    if (!data || data.denied) {
      if (!data && store.getFlowState<boolean>(this.usedKey(normalizedCode))) {
        throw new ConflictError({
          code: APIErrorCodes.BAD_REQUEST,
          message: 'This handoff code has already been used',
        });
      }
      return { status: 'expired', client_info: null };
    }

    if (data.infoLookupCount >= MAX_INFO_LOOKUPS) {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'Handoff code info lookup limit exceeded',
      });
    }

    const remainingMs = Math.max(1, data.expiresAt - Date.now());
    data.infoLookupCount += 1;
    store.putFlowState(this.codeKey(normalizedCode), data, remainingMs);
    store.putFlowState(this.approverKey(normalizedCode), { approvedAt: Date.now() }, remainingMs);

    const parsedClientInfo = parseSessionClientInfo(data.origin.userAgent) ?? {
      platform: 'Nanofluxer Desktop',
      os: null,
      browser: null,
      device: 'desktop',
      location: null,
    };

    return {
      status: 'pending',
      client_info: parsedClientInfo,
      return_method: data.returnUri ? 'deep_link' : 'code',
    };
  }

  completeHandoff(args: {
    code: string;
    sessionToken?: string | null;
    expectedUserId?: string | null;
    returnMethod?: DesktopHandoffReturnMethod;
  }): { return_url: string } | null {
    const store = this.authService.getEphemeralStore();
    const normalizedCode = requireNormalizedCode(args.code);
    const sessionToken = args.sessionToken?.trim();

    if (!sessionToken) {
      throw new UnauthorizedError({ message: 'Authentication required to approve handoff' });
    }

    const approver = store.getFlowState<{ approvedAt: number }>(this.approverKey(normalizedCode));
    const data = store.getFlowState<HandoffCodeData>(this.codeKey(normalizedCode));

    if (!approver || !data || data.denied) {
      if (store.getFlowState<boolean>(this.usedKey(normalizedCode))) {
        throw new ConflictError({
          code: APIErrorCodes.BAD_REQUEST,
          message: 'This handoff code has already been used',
        });
      }
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'Invalid or expired handoff code',
      });
    }

    const returnMethod: DesktopHandoffReturnMethod = args.returnMethod ?? 'code';
    if (returnMethod === 'deep_link' && !data.returnUri) {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'Deep link return is not enabled for this handoff session',
      });
    }

    const resolved = this.authService.resolveSession(sessionToken);
    if (!resolved) {
      throw new UnauthorizedError({ message: 'Invalid or expired session token' });
    }
    if (args.expectedUserId && resolved.user.id !== args.expectedUserId) {
      throw new UnauthorizedError({ message: 'Session user does not match expected user_id' });
    }

    const remainingMs = Math.max(1, data.expiresAt - Date.now());
    const created = this.authService.createSessionForUser(resolved.user, data.origin);
    const grant = returnMethod === 'deep_link' ? randomBase64Url(32) : null;

    const tokenData: HandoffTokenData = {
      token: created.token,
      userId: created.user_id,
      pollSecretHash: data.pollSecretHash,
      ...(grant ? { grantHash: sha256Hex(grant) } : {}),
      expiresAt: data.expiresAt,
    };

    store.putFlowState(this.tokenKey(normalizedCode), tokenData, remainingMs);
    store.deleteFlowState(this.codeKey(normalizedCode));
    store.deleteFlowState(this.approverKey(normalizedCode));
    store.putFlowState(this.usedKey(normalizedCode), true, HANDOFF_USED_TTL_MS);

    if (grant && data.returnUri) {
      const params = new URLSearchParams({
        code: formatDesktopHandoffCode(normalizedCode),
        grant,
      });
      return { return_url: `${data.returnUri}?${params.toString()}` };
    }

    return null;
  }

  denyHandoff(code: string): void {
    const store = this.authService.getEphemeralStore();
    const normalizedCode = requireNormalizedCode(code);
    const approver = store.getFlowState<{ approvedAt: number }>(this.approverKey(normalizedCode));
    const data = store.getFlowState<HandoffCodeData>(this.codeKey(normalizedCode));

    if (!approver || !data) {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'Invalid or expired handoff code',
      });
    }

    const remainingMs = Math.max(1, data.expiresAt - Date.now());
    store.putFlowState(this.codeKey(normalizedCode), { ...data, denied: true }, remainingMs);
    store.deleteFlowState(this.approverKey(normalizedCode));
  }

  getHandoffStatus(code: string, pollSecret?: string | null, grant?: string | null): HandoffStatusResult {
    const store = this.authService.getEphemeralStore();
    const normalizedCode = requireNormalizedCode(code);
    const tokenData = store.getFlowState<HandoffTokenData>(this.tokenKey(normalizedCode));

    if (tokenData) {
      if (!secretMatchesHash(pollSecret, tokenData.pollSecretHash)) {
        return { status: 'pending' };
      }
      if (tokenData.grantHash && !secretMatchesHash(grant, tokenData.grantHash)) {
        return { status: 'pending' };
      }

      store.deleteFlowState(this.tokenKey(normalizedCode));
      const user = this.authService.getUserById(tokenData.userId);
      return {
        status: 'completed',
        token: tokenData.token,
        user_id: tokenData.userId,
        ...(user ? { user: this.authService.toPartialUser(user) } : {}),
      };
    }

    const data = store.getFlowState<HandoffCodeData>(this.codeKey(normalizedCode));
    if (data) {
      return { status: data.denied ? 'denied' : 'pending' };
    }

    return { status: 'expired' };
  }

  cancelHandoff(code: string, pollSecret: string): void {
    const store = this.authService.getEphemeralStore();
    const normalizedCode = requireNormalizedCode(code);
    const data = store.getFlowState<HandoffCodeData>(this.codeKey(normalizedCode));
    const tokenData = store.getFlowState<HandoffTokenData>(this.tokenKey(normalizedCode));
    const expectedHash = data?.pollSecretHash ?? tokenData?.pollSecretHash;

    if (!secretMatchesHash(pollSecret, expectedHash)) {
      throw new BadRequestError({
        code: APIErrorCodes.BAD_REQUEST,
        message: 'Invalid handoff code or poll secret',
      });
    }

    store.deleteFlowState(this.codeKey(normalizedCode));
    store.deleteFlowState(this.tokenKey(normalizedCode));
    store.deleteFlowState(this.approverKey(normalizedCode));
  }
}
