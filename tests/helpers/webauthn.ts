// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';

function cborHead(major: number, value: number): Buffer {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value < 256) return Buffer.from([(major << 5) | 24, value]);
  return Buffer.from([(major << 5) | 25, value >> 8, value & 0xff]);
}

function cbor(value: number | string | Buffer | Map<number | string, unknown>): Buffer {
  if (typeof value === 'number') return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (typeof value === 'string') return Buffer.concat([cborHead(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value]);
  const parts = [cborHead(5, value.size)];
  for (const [k, v] of value) parts.push(cbor(k), cbor(v as Parameters<typeof cbor>[0]));
  return Buffer.concat(parts);
}

/** Software authenticator producing genuine WebAuthn registration and assertion payloads for tests. */
export class FakeAuthenticator {
  readonly credentialId = randomBytes(32).toString('base64url');
  private readonly privateKey: KeyObject;
  private readonly cose: Buffer;
  private counter = 0;

  constructor(
    private readonly algorithm: 'ES256' | 'EdDSA' | 'RS256' = 'ES256',
    private readonly origin = 'https://chat.example.com',
    private readonly rpId = 'chat.example.com',
  ) {
    const { publicKey, privateKey } =
      algorithm === 'ES256'
        ? generateKeyPairSync('ec', { namedCurve: 'P-256' })
        : algorithm === 'EdDSA'
          ? generateKeyPairSync('ed25519')
          : generateKeyPairSync('rsa', { modulusLength: 2048 });
    this.privateKey = privateKey;
    const jwk = publicKey.export({ format: 'jwk' }) as Record<string, string>;
    const b = (v: string | undefined) => Buffer.from(v!, 'base64url');
    const entries: Array<[number, unknown]> =
      algorithm === 'ES256'
        ? [[1, 2], [3, -7], [-1, 1], [-2, b(jwk.x)], [-3, b(jwk.y)]]
        : algorithm === 'EdDSA'
          ? [[1, 1], [3, -8], [-1, 6], [-2, b(jwk.x)]]
          : [[1, 3], [3, -257], [-1, b(jwk.n)], [-2, b(jwk.e)]];
    this.cose = cbor(new Map(entries));
  }

  private authData(attested: boolean): Buffer {
    this.counter += 1;
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const head = [
      createHash('sha256').update(this.rpId).digest(),
      Buffer.from([attested ? 0x45 : 0x05]),
      count,
    ];
    if (!attested) return Buffer.concat(head);
    const id = Buffer.from(this.credentialId, 'base64url');
    return Buffer.concat([...head, Buffer.alloc(16), Buffer.from([id.length >> 8, id.length & 0xff]), id, this.cose]);
  }

  private clientData(type: string, challenge: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }));
  }

  register(challenge: string) {
    const attestation = new Map<string, unknown>([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', this.authData(true)],
    ]);
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: this.clientData('webauthn.create', challenge).toString('base64url'),
        attestationObject: cbor(attestation).toString('base64url'),
      },
    };
  }

  assert(challenge: string) {
    const authData = this.authData(false);
    const clientData = this.clientData('webauthn.get', challenge);
    const signed = Buffer.concat([authData, createHash('sha256').update(clientData).digest()]);
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientData.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: sign(this.algorithm === 'EdDSA' ? null : 'sha256', signed, this.privateKey).toString('base64url'),
      },
    };
  }
}

type RequestableApp = { request: (path: string, init?: RequestInit) => Response | Promise<Response> };

/** Registers `authenticator` for the session behind `token` through the public HTTP routes. */
export async function registerPasskey(
  app: RequestableApp,
  token: string,
  authenticator: FakeAuthenticator,
  name = 'Security Key',
  password = 'Password123!',
): Promise<Response> {
  const headers = { Authorization: token, 'Content-Type': 'application/json' };
  const optionsRes = await app.request('/v1/users/@me/mfa/webauthn/credentials/registration-options', {
    method: 'POST',
    headers,
    body: JSON.stringify({ password }),
  });
  const { challenge } = (await optionsRes.json()) as { challenge: string };
  return app.request('/v1/users/@me/mfa/webauthn/credentials', {
    method: 'POST',
    headers,
    body: JSON.stringify({ name, challenge, response: authenticator.register(challenge) }),
  });
}
