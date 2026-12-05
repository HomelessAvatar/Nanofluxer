// SPDX-License-Identifier: AGPL-3.0-or-later

export interface VapidKeyPair {
  publicKey: string;
  privateKey: string;
}

interface EcJwk {
  kty: string;
  crv: string;
  x?: string;
  y?: string;
  d?: string;
  [key: string]: unknown;
}

const textEncoder = new TextEncoder();

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.length;
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/** Generates a VAPID ECDSA P-256 key pair encoded as base64url raw keys. */
export async function generateVapidKeyPair(): Promise<VapidKeyPair> {
  const keyPair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;

  const rawPublic = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
  const jwk = (await crypto.subtle.exportKey('jwk', keyPair.privateKey)) as EcJwk;
  if (!jwk.d) {
    throw new Error('Failed to export VAPID private key scalar');
  }

  return {
    publicKey: toBase64Url(rawPublic),
    privateKey: jwk.d,
  };
}

async function importVapidPrivateKey(vapidKeys: VapidKeyPair): Promise<CryptoKey> {
  const trimmedPrivate = vapidKeys.privateKey.trim();
  if (trimmedPrivate.startsWith('{')) {
    const parsed = JSON.parse(trimmedPrivate) as EcJwk;
    return (crypto.subtle.importKey as (
      format: string,
      keyData: unknown,
      algorithm: unknown,
      extractable: boolean,
      keyUsages: string[],
    ) => Promise<CryptoKey>)('jwk', parsed, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  }

  const rawPub = fromBase64Url(vapidKeys.publicKey.trim());
  if (rawPub.length !== 65 || rawPub[0] !== 0x04) {
    throw new Error('Invalid VAPID public key: expected 65-byte uncompressed P-256 point');
  }
  const rawPriv = fromBase64Url(trimmedPrivate);
  if (rawPriv.length !== 32) {
    throw new Error('Invalid VAPID private key: expected 32-byte P-256 scalar');
  }

  const jwk: EcJwk = {
    kty: 'EC',
    crv: 'P-256',
    x: toBase64Url(rawPub.slice(1, 33)),
    y: toBase64Url(rawPub.slice(33, 65)),
    d: trimmedPrivate,
  };

  return (crypto.subtle.importKey as (
    format: string,
    keyData: unknown,
    algorithm: unknown,
    extractable: boolean,
    keyUsages: string[],
  ) => Promise<CryptoKey>)('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
}

/** Signs a VAPID ES256 JWT (RFC 8292) using pure `crypto.subtle`. */
export async function signVapidJwt(
  audience: string,
  subject: string,
  vapidKeys: VapidKeyPair,
  expirationSeconds = 12 * 3600,
): Promise<string> {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const header = toBase64Url(textEncoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = toBase64Url(
    textEncoder.encode(
      JSON.stringify({
        aud: audience,
        exp: nowSeconds + expirationSeconds,
        sub: subject,
      }),
    ),
  );
  const signingInput = `${header}.${payload}`;
  const privateKey = await importVapidPrivateKey(vapidKeys);
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      privateKey,
      toArrayBuffer(textEncoder.encode(signingInput)),
    ),
  );

  return `${signingInput}.${toBase64Url(signature)}`;
}

/**
 * Encrypts a Web Push payload using RFC 8291 (`aes128gcm`) and pure `crypto.subtle`.
 */
export async function encryptAes128Gcm(
  plaintext: Uint8Array | string,
  p256dhBase64Url: string,
  authBase64Url: string,
): Promise<Uint8Array> {
  const uaPublicBytes = fromBase64Url(p256dhBase64Url);
  if (uaPublicBytes.length !== 65 || uaPublicBytes[0] !== 0x04) {
    throw new Error('Invalid p256dh key: expected 65-byte uncompressed P-256 point');
  }
  const authSecret = fromBase64Url(authBase64Url);
  if (authSecret.length !== 16) {
    throw new Error('Invalid auth secret: expected 16 bytes');
  }

  const plaintextBytes = typeof plaintext === 'string' ? textEncoder.encode(plaintext) : plaintext;

  const uaPublicKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(uaPublicBytes),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );

  const asKeyPair = (await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  )) as CryptoKeyPair;

  const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey));
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: uaPublicKey },
      asKeyPair.privateKey,
      256,
    ),
  );

  const salt = crypto.getRandomValues(new Uint8Array(16));

  // RFC 8291 Section 3.3: IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_public || as_public, 32)
  const keyInfo = concatBytes(textEncoder.encode('WebPush: info\0'), uaPublicBytes, asPublicBytes);
  const ecdhHkdfKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(ecdhSecret),
    'HKDF',
    false,
    ['deriveBits'],
  );
  const ikm = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: toArrayBuffer(authSecret),
        info: toArrayBuffer(keyInfo),
      },
      ecdhHkdfKey,
      256,
    ),
  );

  const prkKey = await crypto.subtle.importKey('raw', toArrayBuffer(ikm), 'HKDF', false, ['deriveBits']);
  const cekBytes = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: toArrayBuffer(salt),
        info: toArrayBuffer(textEncoder.encode('Content-Encoding: aes128gcm\0')),
      },
      prkKey,
      128,
    ),
  );
  const nonceBytes = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: toArrayBuffer(salt),
        info: toArrayBuffer(textEncoder.encode('Content-Encoding: nonce\0')),
      },
      prkKey,
      96,
    ),
  );

  const cekKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(cekBytes),
    { name: 'AES-GCM' },
    false,
    ['encrypt'],
  );

  // RFC 8188 final record delimiter 0x02
  const record = concatBytes(plaintextBytes, new Uint8Array([0x02]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(nonceBytes), tagLength: 128 },
      cekKey,
      toArrayBuffer(record),
    ),
  );

  // RFC 8188 header: salt (16) || rs (4 BE) || idlen (1) || keyid (65)
  const header = new Uint8Array(16 + 4 + 1 + asPublicBytes.length);
  header.set(salt, 0);
  const view = new DataView(header.buffer);
  view.setUint32(16, 4096, false);
  header[20] = asPublicBytes.length;
  header.set(asPublicBytes, 21);

  return concatBytes(header, ciphertext);
}

function decodePemPkcs8(pem: string): Uint8Array {
  const base64 = pem
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Signs a JWT using a PKCS#8 PEM private key (ES256 for APNs, RS256 for FCM OAuth2) via pure `crypto.subtle`. */
export async function signPkcs8Jwt(
  alg: 'ES256' | 'RS256',
  headerFields: Record<string, unknown>,
  payloadFields: Record<string, unknown>,
  pkcs8Pem: string,
): Promise<string> {
  const header = toBase64Url(textEncoder.encode(JSON.stringify({ ...headerFields, alg })));
  const payload = toBase64Url(textEncoder.encode(JSON.stringify(payloadFields)));
  const signingInput = `${header}.${payload}`;
  const keyBytes = decodePemPkcs8(pkcs8Pem);

  const importAlg =
    alg === 'ES256'
      ? ({ name: 'ECDSA', namedCurve: 'P-256' } as const)
      : ({ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const);
  const signAlg =
    alg === 'ES256'
      ? ({ name: 'ECDSA', hash: 'SHA-256' } as const)
      : ({ name: 'RSASSA-PKCS1-v1_5' } as const);

  const key = await crypto.subtle.importKey('pkcs8', toArrayBuffer(keyBytes), importAlg, false, ['sign']);
  const sig = new Uint8Array(
    await crypto.subtle.sign(signAlg, key, toArrayBuffer(textEncoder.encode(signingInput))),
  );
  return `${signingInput}.${toBase64Url(sig)}`;
}
