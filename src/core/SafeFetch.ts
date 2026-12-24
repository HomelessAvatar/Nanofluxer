// SPDX-License-Identifier: AGPL-3.0-or-later

import { lookup as dnsLookup } from 'node:dns';
import http, { type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { brotliDecompressSync, constants as zlib, gunzipSync, inflateSync } from 'node:zlib';

const MAX_REDIRECTS = 5;
const ALLOWED_PORTS = new Set(['', '80', '443', '8080', '8443']);
const USER_AGENT = 'Mozilla/5.0 (compatible; NanofluxerBot/1.0; link previews)';

const reserved = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const) {
  reserved.addSubnet(network, prefix, 'ipv4');
}
const globalIpv6 = new BlockList();
globalIpv6.addSubnet('2000::', 3, 'ipv6');
const tunnelledIpv6 = new BlockList();
// Teredo, 6to4, ORCHID and documentation ranges can embed or stand in for other addresses.
for (const [network, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  tunnelledIpv6.addSubnet(network, prefix, 'ipv6');
}

/** True for globally routable unicast addresses, false for private, loopback, link-local and reserved ones. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !reserved.check(address, 'ipv4');
  if (family === 6) return globalIpv6.check(address, 'ipv6') && !tunnelledIpv6.check(address, 'ipv6');
  return false;
}

export interface SafeFetchOptions {
  headers?: Record<string, string>;
  /** Limit for connecting and receiving the response headers, redirects included. */
  timeoutMs?: number;
  /** Replaces the public-address rule; for tests that talk to a local server. */
  isAllowedAddress?: (address: string) => boolean;
}

export interface SafeResponse {
  url: URL;
  status: number;
  headers: IncomingHttpHeaders;
  /** Unread body. The caller must consume or destroy it. */
  body: IncomingMessage;
}

export type SafeFetch = (url: string | URL, options?: SafeFetchOptions) => Promise<SafeResponse>;

/** Resolves a host once and hands the checked address to the socket, so DNS cannot change in between. */
function guardedLookup(isAllowed: (address: string) => boolean): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, '', 0);
      if (addresses.length === 0 || !addresses.every((entry) => isAllowed(entry.address))) {
        return callback(new Error('Address is not public'), '', 0);
      }
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

function requestOnce(url: URL, options: SafeFetchOptions, timeoutMs: number): Promise<IncomingMessage> {
  const isAllowed = options.isAllowedAddress ?? isPublicAddress;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Unsupported protocol');
  if (!options.isAllowedAddress && !ALLOWED_PORTS.has(url.port)) throw new Error('Port is not allowed');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // Sockets skip DNS for literal addresses, so the lookup guard would never see them.
  if (isIP(host) && !isAllowed(host)) throw new Error('Address is not public');

  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).get(
      url,
      {
        agent: false,
        lookup: guardedLookup(isAllowed),
        headers: { 'User-Agent': USER_AGENT, 'Accept-Encoding': 'identity', ...options.headers },
      },
      (response) => {
        clearTimeout(timer);
        resolve(response);
      },
    );
    const timer = setTimeout(() => request.destroy(new Error('Request timed out')), timeoutMs);
    request.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** GET for addresses chosen by users: only public hosts, also after every redirect. */
export const safeFetch: SafeFetch = async (input, options = {}) => {
  const deadline = Date.now() + (options.timeoutMs ?? 8000);
  let url = new URL(input);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await requestOnce(url, options, Math.max(1, deadline - Date.now()));
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (status < 300 || status >= 400 || status === 304 || !location) {
      return { url, status, headers: response.headers, body: response };
    }
    response.destroy();
    url = new URL(location, url);
  }
  throw new Error('Too many redirects');
};

/** Reads at most `maxBytes` of the body, then drops the connection. Compressed bodies are unpacked. */
export async function readBody(response: SafeResponse, maxBytes: number, timeoutMs = 8000): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  const timer = setTimeout(() => response.body.destroy(new Error('Response timed out')), timeoutMs);
  try {
    for await (const chunk of response.body) {
      chunks.push(chunk as Buffer);
      size += (chunk as Buffer).length;
      if (size >= maxBytes) break;
    }
  } finally {
    clearTimeout(timer);
    response.body.destroy();
  }
  const raw = Buffer.concat(chunks).subarray(0, maxBytes);
  const limits = { maxOutputLength: maxBytes * 8 };
  switch (response.headers['content-encoding']?.trim().toLowerCase()) {
    case 'gzip':
    case 'x-gzip':
      return gunzipSync(raw, { ...limits, finishFlush: zlib.Z_SYNC_FLUSH });
    case 'deflate':
      return inflateSync(raw, { ...limits, finishFlush: zlib.Z_SYNC_FLUSH });
    case 'br':
      return brotliDecompressSync(raw, { ...limits, finishFlush: zlib.BROTLI_OPERATION_FLUSH });
    default:
      return raw;
  }
}
