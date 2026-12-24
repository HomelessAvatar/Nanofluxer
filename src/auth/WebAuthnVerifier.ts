// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash, createPublicKey, type KeyObject, timingSafeEqual, verify as verifySignature } from 'node:crypto';

const FLAG_USER_PRESENT = 0x01;
const FLAG_ATTESTED_CREDENTIAL = 0x40;
const MAX_CBOR_DEPTH = 16;

type CborValue = number | bigint | string | boolean | null | Buffer | CborValue[] | Map<CborValue, CborValue>;

/** Raised for any malformed or unverifiable WebAuthn payload. */
export class WebAuthnVerificationError extends Error {}

export interface WebAuthnRelyingParty {
  rpId: string;
  isAllowedOrigin: (origin: string) => boolean;
}

interface AuthenticatorData {
  signCount: number;
  credentialId: Buffer | null;
  publicKey: KeyObject | null;
}

function fail(message: string): never {
  throw new WebAuthnVerificationError(message);
}

function decodeBase64Url(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) fail('Invalid base64url value');
  return Buffer.from(value, 'base64url');
}

/** Decodes the first CBOR item (definite lengths only, as mandated by CTAP2) and returns it with its end offset. */
function decodeCbor(buf: Buffer, start = 0, depth = 0): { value: CborValue; end: number } {
  if (depth > MAX_CBOR_DEPTH || start >= buf.length) fail('Malformed CBOR');
  const initial = buf[start]!;
  const major = initial >> 5;
  const info = initial & 0x1f;
  let offset = start + 1;

  let arg: number;
  if (info < 24) {
    arg = info;
  } else {
    const size = { 24: 1, 25: 2, 26: 4, 27: 8 }[info];
    if (!size || offset + size > buf.length) fail('Malformed CBOR');
    if (size === 8) {
      const big = buf.readBigUInt64BE(offset);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) fail('CBOR integer out of range');
      arg = Number(big);
    } else {
      arg = buf.readUIntBE(offset, size);
    }
    offset += size;
  }

  switch (major) {
    case 0:
      return { value: arg, end: offset };
    case 1:
      return { value: -1 - arg, end: offset };
    case 2:
    case 3: {
      const end = offset + arg;
      if (end > buf.length) fail('Malformed CBOR');
      const bytes = buf.subarray(offset, end);
      return { value: major === 2 ? bytes : bytes.toString('utf8'), end };
    }
    case 4: {
      const items: CborValue[] = [];
      for (let i = 0; i < arg; i += 1) {
        const item = decodeCbor(buf, offset, depth + 1);
        items.push(item.value);
        offset = item.end;
      }
      return { value: items, end: offset };
    }
    case 5: {
      const map = new Map<CborValue, CborValue>();
      for (let i = 0; i < arg; i += 1) {
        const key = decodeCbor(buf, offset, depth + 1);
        const value = decodeCbor(buf, key.end, depth + 1);
        map.set(key.value, value.value);
        offset = value.end;
      }
      return { value: map, end: offset };
    }
    case 7:
      if (info === 20 || info === 21) return { value: info === 21, end: offset };
      if (info === 22) return { value: null, end: offset };
      return fail('Unsupported CBOR value');
    default:
      return fail('Unsupported CBOR type');
  }
}

function coseToPublicKey(cose: CborValue): KeyObject {
  if (!(cose instanceof Map)) fail('Invalid credential public key');
  const bytes = (label: number): string => {
    const value = cose.get(label);
    if (!Buffer.isBuffer(value)) return fail('Invalid credential public key');
    return value.toString('base64url');
  };
  const keyType = cose.get(1);
  const algorithm = cose.get(3);

  let jwk: Record<string, string>;
  if (keyType === 2 && algorithm === -7 && cose.get(-1) === 1) {
    jwk = { kty: 'EC', crv: 'P-256', x: bytes(-2), y: bytes(-3) };
  } else if (keyType === 1 && algorithm === -8 && cose.get(-1) === 6) {
    jwk = { kty: 'OKP', crv: 'Ed25519', x: bytes(-2) };
  } else if (keyType === 3 && algorithm === -257) {
    jwk = { kty: 'RSA', n: bytes(-1), e: bytes(-2) };
  } else {
    return fail('Unsupported credential algorithm');
  }
  try {
    return createPublicKey({ key: jwk, format: 'jwk' });
  } catch {
    return fail('Invalid credential public key');
  }
}

function parseAuthenticatorData(data: Buffer, rpId: string): AuthenticatorData {
  if (data.length < 37) fail('Authenticator data is too short');
  const expectedRpHash = createHash('sha256').update(rpId).digest();
  if (!timingSafeEqual(data.subarray(0, 32), expectedRpHash)) fail('Relying party mismatch');
  const flags = data[32]!;
  if ((flags & FLAG_USER_PRESENT) === 0) fail('User presence is required');

  let credentialId: Buffer | null = null;
  let publicKey: KeyObject | null = null;
  if ((flags & FLAG_ATTESTED_CREDENTIAL) !== 0) {
    if (data.length < 55) fail('Attested credential data is too short');
    const idEnd = 55 + data.readUInt16BE(53);
    if (idEnd > data.length) fail('Attested credential data is too short');
    credentialId = data.subarray(55, idEnd);
    publicKey = coseToPublicKey(decodeCbor(data, idEnd).value);
  }
  return { signCount: data.readUInt32BE(33), credentialId, publicKey };
}

function verifyClientData(
  raw: Buffer,
  expected: { type: 'webauthn.create' | 'webauthn.get'; challenge: string; isAllowedOrigin: (origin: string) => boolean },
): void {
  let parsed: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return fail('Invalid client data');
  }
  if (!parsed || parsed.type !== expected.type) fail('Unexpected client data type');
  if (typeof parsed.challenge !== 'string' || parsed.challenge.replace(/=+$/, '') !== expected.challenge) {
    fail('Challenge mismatch');
  }
  if (typeof parsed.origin !== 'string' || !expected.isAllowedOrigin(parsed.origin)) {
    fail('Origin is not allowed');
  }
  if (parsed.crossOrigin === true) fail('Cross-origin ceremonies are not allowed');
}

/** Validates a registration ceremony and returns the credential to store (public key as base64url SPKI). */
export function verifyWebAuthnRegistration(args: {
  relyingParty: WebAuthnRelyingParty;
  challenge: string;
  credentialId: string;
  clientDataJSON: string;
  attestationObject: string;
}): { credentialId: string; publicKey: string; signCount: number } {
  verifyClientData(decodeBase64Url(args.clientDataJSON), {
    type: 'webauthn.create',
    challenge: args.challenge,
    isAllowedOrigin: args.relyingParty.isAllowedOrigin,
  });
  const attestation = decodeCbor(decodeBase64Url(args.attestationObject)).value;
  const authData = attestation instanceof Map ? attestation.get('authData') : null;
  if (!Buffer.isBuffer(authData)) return fail('Attestation object has no authenticator data');

  const parsed = parseAuthenticatorData(authData, args.relyingParty.rpId);
  if (!parsed.credentialId || !parsed.publicKey) return fail('Attested credential data is missing');
  if (!parsed.credentialId.equals(decodeBase64Url(args.credentialId))) fail('Credential ID mismatch');

  return {
    credentialId: parsed.credentialId.toString('base64url'),
    publicKey: (parsed.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64url'),
    signCount: parsed.signCount,
  };
}

/** Validates an assertion signature against the stored public key and returns the new signature counter. */
export function verifyWebAuthnAssertion(args: {
  relyingParty: WebAuthnRelyingParty;
  challenge: string;
  publicKey: string;
  storedSignCount: number;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
}): { signCount: number } {
  let key: KeyObject;
  try {
    key = createPublicKey({ key: Buffer.from(args.publicKey, 'base64url'), format: 'der', type: 'spki' });
  } catch {
    return fail('Stored credential has no usable public key');
  }

  const clientData = decodeBase64Url(args.clientDataJSON);
  verifyClientData(clientData, {
    type: 'webauthn.get',
    challenge: args.challenge,
    isAllowedOrigin: args.relyingParty.isAllowedOrigin,
  });
  const authData = decodeBase64Url(args.authenticatorData);
  const { signCount } = parseAuthenticatorData(authData, args.relyingParty.rpId);

  const signed = Buffer.concat([authData, createHash('sha256').update(clientData).digest()]);
  const digest = key.asymmetricKeyType === 'ed25519' ? null : 'sha256';
  let valid = false;
  try {
    valid = verifySignature(digest, signed, key, decodeBase64Url(args.signature));
  } catch {
    valid = false;
  }
  if (!valid) fail('Invalid signature');

  // A counter that does not advance signals a cloned authenticator; synced passkeys always report 0.
  if ((signCount > 0 || args.storedSignCount > 0) && signCount <= args.storedSignCount) {
    fail('Signature counter did not advance');
  }
  return { signCount };
}
