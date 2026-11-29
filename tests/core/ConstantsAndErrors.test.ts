// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  APIErrorCodes,
  AuditLogActionType,
  ChannelTypes,
  FLUXER_EPOCH as CONSTANT_EPOCH,
  GatewayCloseCodes,
  GatewayOpcodes,
  HttpStatus,
  PermissionBits,
} from '../../src/core/Constants';
import {
  ApiError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  InternalServerError,
  MissingAccessError,
  MissingPermissionsError,
  NotFoundError,
  PayloadTooLargeError,
  RateLimitError,
  UnauthorizedError,
  ValidationError,
  errorHandler,
  notFoundHandler,
} from '../../src/core/Errors';

describe('Constants', () => {
  test('matches fluxerapp/fluxer wire constants and permission bits', () => {
    expect(CONSTANT_EPOCH).toBe(1420070400000);
    expect(ChannelTypes.GUILD_TEXT).toBe(0);
    expect(ChannelTypes.DM).toBe(1);
    expect(ChannelTypes.GUILD_VOICE).toBe(2);
    expect(ChannelTypes.GROUP_DM).toBe(3);
    expect(ChannelTypes.GUILD_CATEGORY).toBe(4);
    expect(ChannelTypes.GUILD_ANNOUNCEMENT).toBe(5);
    expect(ChannelTypes.ANNOUNCEMENT_THREAD).toBe(10);
    expect(ChannelTypes.PUBLIC_THREAD).toBe(11);
    expect(ChannelTypes.PRIVATE_THREAD).toBe(12);
    expect(ChannelTypes.GUILD_FORUM).toBe(15);
    expect(ChannelTypes.GUILD_MEDIA).toBe(16);

    expect(GatewayOpcodes.DISPATCH).toBe(0);
    expect(GatewayOpcodes.HEARTBEAT).toBe(1);
    expect(GatewayOpcodes.IDENTIFY).toBe(2);
    expect(GatewayOpcodes.VOICE_STATE_UPDATE).toBe(4);
    expect(GatewayOpcodes.RESUME).toBe(6);
    expect(GatewayOpcodes.HELLO).toBe(10);
    expect(GatewayOpcodes.HEARTBEAT_ACK).toBe(11);
    expect(GatewayOpcodes.LAZY_REQUEST).toBe(14);

    expect(GatewayCloseCodes.AUTHENTICATION_FAILED).toBe(4004);
    expect(GatewayCloseCodes.SESSION_TIMEOUT).toBe(4009);

    expect(AuditLogActionType.GUILD_UPDATE).toBe(1);
    expect(AuditLogActionType.MEMBER_BAN_ADD).toBe(22);
    expect(AuditLogActionType.THREAD_CREATE).toBe(110);

    expect(PermissionBits.ADMINISTRATOR).toBe(1n << 3n);
    expect(PermissionBits.VIEW_CHANNEL).toBe(1n << 10n);
    expect(PermissionBits.SEND_MESSAGES).toBe(1n << 11n);
    expect(PermissionBits.MANAGE_THREADS).toBe(1n << 34n);
    expect(PermissionBits.CREATE_PUBLIC_THREADS).toBe(1n << 35n);
    expect(PermissionBits.CREATE_PRIVATE_THREADS).toBe(1n << 36n);
    expect(PermissionBits.SEND_MESSAGES_IN_THREADS).toBe(1n << 38n);
  });
});

describe('Errors & Hono errorHandler', () => {
  test('ApiError subclasses expose status, code, message, and JSON payload', async () => {
    const err = new MissingPermissionsError();
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(HttpStatus.FORBIDDEN);
    expect(err.code).toBe(APIErrorCodes.MISSING_PERMISSIONS);
    expect(err.toJSON()).toEqual({
      code: APIErrorCodes.MISSING_PERMISSIONS,
      message: 'Missing Permissions',
    });

    const rate = new RateLimitError({ retryAfterSeconds: 2.5, global: false });
    expect(rate.status).toBe(429);
    expect(rate.headers?.['Retry-After']).toBe('3');
    expect(rate.toJSON().retry_after).toBe(2.5);
  });

  test('errorHandler serializes ApiError, ValidationError, and unexpected errors', async () => {
    const app = new Hono();
    app.onError(errorHandler);
    app.notFound(notFoundHandler);

    app.get('/bad', () => {
      throw new BadRequestError({ message: 'Invalid input' });
    });
    app.get('/unauth', () => {
      throw new UnauthorizedError();
    });
    app.get('/access', () => {
      throw new MissingAccessError();
    });
    app.get('/conflict', () => {
      throw new ConflictError();
    });
    app.get('/large', () => {
      throw new PayloadTooLargeError(1024);
    });
    app.get('/forbidden', () => {
      throw new ForbiddenError();
    });
    app.get('/not-found-err', () => {
      throw new NotFoundError();
    });
    app.get('/internal', () => {
      throw new InternalServerError();
    });
    app.get('/zod', () => {
      const parsed = z.object({ username: z.string().min(3) }).safeParse({ username: 'a' });
      if (!parsed.success) {
        throw ValidationError.fromZodError(parsed.error);
      }
      return new Response('ok');
    });
    app.get('/crash', () => {
      throw new Error('database connection exploded');
    });

    const badRes = await app.request('/bad');
    expect(badRes.status).toBe(400);
    expect(await badRes.json()).toEqual({ code: 'BAD_REQUEST', message: 'Invalid input' });

    const zodRes = await app.request('/zod');
    expect(zodRes.status).toBe(400);
    const zodBody = (await zodRes.json()) as { code: string; errors: Array<{ path: string }> };
    expect(zodBody.code).toBe('VALIDATION_ERROR');
    expect(zodBody.errors[0]?.path).toBe('username');

    const unauthRes = await app.request('/unauth');
    expect(unauthRes.status).toBe(401);
    expect((await unauthRes.json()) as { code: string }).toMatchObject({ code: 'UNAUTHORIZED' });

    const crashRes = await app.request('/crash');
    expect(crashRes.status).toBe(500);
    expect(await crashRes.json()).toEqual({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal Server Error',
    });

    const missingRes = await app.request('/does-not-exist');
    expect(missingRes.status).toBe(404);
    expect(await missingRes.json()).toEqual({
      code: 'NOT_FOUND',
      message: 'Not Found',
    });
  });
});
