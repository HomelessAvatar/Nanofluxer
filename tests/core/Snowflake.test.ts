// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from 'bun:test';
import {
  FLUXER_EPOCH,
  MAX_SEQUENCE,
  MAX_WORKER_ID,
  SnowflakeGenerator,
  createSnowflake,
  isValidSnowflake,
  parseSnowflake,
} from '../../src/core/Snowflake';

describe('Snowflake', () => {
  test('encodes relative to FLUXER_EPOCH (1420070400000) and stays monotonic', () => {
    const now = 1_700_000_000_000;
    const gen = new SnowflakeGenerator({ workerId: 3, now: () => now });
    const a = gen.generate();
    const b = gen.generate();
    expect(b > a).toBe(true);
    const parts = parseSnowflake(b);
    expect(parts.workerId).toBe(3);
    expect(parts.sequence).toBe(1);
    expect(parts.timestamp.getTime()).toBe(now);
    expect(FLUXER_EPOCH).toBe(1420070400000n);
  });

  test('parseSnowflake accepts both string and bigint IDs', () => {
    const now = 1_710_000_000_123;
    const id = createSnowflake({ timestamp: now, workerId: 42, sequence: 7 });
    const fromBigInt = parseSnowflake(id);
    const fromString = parseSnowflake(id.toString());
    expect(fromString).toEqual(fromBigInt);
    expect(fromString.timestamp.getTime()).toBe(now);
    expect(fromString.workerId).toBe(42);
    expect(fromString.sequence).toBe(7);
  });

  test('handles clock regression without moving backwards and rolls sequence on next tick', () => {
    let now = 1_700_000_000_000;
    const gen = new SnowflakeGenerator({ workerId: 1, now: () => now });
    const first = gen.generate();
    now = 1_699_999_999_000; // clock moved backwards
    const second = gen.generate();
    expect(second > first).toBe(true);
    expect(parseSnowflake(second).timestamp.getTime()).toBe(1_700_000_000_000);
    expect(parseSnowflake(second).sequence).toBe(1);

    now = 1_700_000_000_005;
    const third = gen.generate();
    expect(parseSnowflake(third).sequence).toBe(0);
    expect(parseSnowflake(third).timestamp.getTime()).toBe(1_700_000_000_005);
  });

  test('validates workerId bounds and snowflake values', () => {
    expect(() => new SnowflakeGenerator({ workerId: -1 })).toThrow();
    expect(() => new SnowflakeGenerator({ workerId: Number(MAX_WORKER_ID) + 1 })).toThrow();
    expect(() => parseSnowflake('not-a-snowflake')).toThrow();
    expect(() => parseSnowflake(-1n)).toThrow();
    expect(MAX_SEQUENCE).toBe(4095n);
    const valid = createSnowflake({ timestamp: 1_700_000_000_000, workerId: 0, sequence: 0 });
    expect(isValidSnowflake(valid)).toBe(true);
    expect(isValidSnowflake(-5n)).toBe(false);
  });
});
