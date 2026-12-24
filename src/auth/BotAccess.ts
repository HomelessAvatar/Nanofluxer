// SPDX-License-Identifier: AGPL-3.0-or-later

/** Everything a bot token may call. Account, friend, call and favourite routes are for people only. */
const ALLOWED: ReadonlyArray<[methods: string, path: RegExp]> = [
  ['GET', /^\/(gateway\/bot|applications\/@me|oauth2\/applications\/@me|users\/@me|users\/\d+(\/profile)?|users\/@me\/guilds)$/],
  ['DELETE', /^\/users\/@me\/guilds\/\d+$/],
  ['GET POST', /^\/users\/@me\/channels$/],
  ['GET DELETE', /^\/invites\/[^/]+$/],
  ['GET', /^\/(emojis|stickers)\/\d+\/(metadata|source)$/],
  ['POST', /^\/(attachments\/refresh-urls|search\/messages)$/],
  ['*', /^\/stage-instances(\/\d+)?$/],
  ['*', /^\/webhooks\/\d+$/],
  ['*', /^\/(guilds|channels)\/.+$/],
];

const DENIED: ReadonlyArray<RegExp> = [
  /^\/guilds\/\d+\/(delete|transfer-ownership)$/,
  /^\/channels\/\d+\/(call(\/.*)?|recipients\/.*|pins\/ack|post-data)$/,
  /^\/channels\/\d+\/(messages\/(\d+\/)?(ack|memes))$/,
  /^\/channels\/\d+\/polls\/\d+\/answers\/@me$/,
];

/** Whether a bot token may be used for this request. Mount prefixes such as `/v1` are ignored. */
export function isBotRequestAllowed(method: string, path: string): boolean {
  const route = path.replace(/^(\/v1){1,2}(?=\/)/, '').replace(/\/$/, '');
  const verb = method === 'HEAD' ? 'GET' : method;
  if (verb === 'DELETE' && /^\/guilds\/\d+$/.test(route)) return false;
  if (DENIED.some((pattern) => pattern.test(route))) return false;
  return ALLOWED.some(([methods, pattern]) => (methods === '*' || methods.split(' ').includes(verb)) && pattern.test(route));
}
