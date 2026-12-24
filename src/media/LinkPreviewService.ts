// SPDX-License-Identifier: AGPL-3.0-or-later

import { readBody } from '../core/SafeFetch';
import { contentTypeOf, type EmbedMedia, type ExternalMediaService, mediaKindOf, parseHttpUrl } from './ExternalMediaService';

const MAX_URLS_PER_MESSAGE = 5;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_JSON_BYTES = 256 * 1024;
const CACHE_LIMIT = 500;
const CACHE_TTL_MS = 30 * 60_000;
const EMPTY_CACHE_TTL_MS = 5 * 60_000;
const MAX_RUNNING = 4;
const MAX_WAITING = 100;

export interface Embed {
  type: string;
  url?: string;
  title?: string;
  description?: string;
  color?: number;
  author?: { name: string; url?: string; icon_url?: string; proxy_icon_url?: string };
  provider?: { name: string; url?: string };
  footer?: { text: string; icon_url?: string; proxy_icon_url?: string };
  thumbnail?: EmbedMedia;
  image?: EmbedMedia;
  video?: EmbedMedia;
  audio?: EmbedMedia;
  [key: string]: unknown;
}

/** Resolves share links of a GIF provider that needs an API instead of page metadata. */
export type EmbedResolver = (url: URL) => Promise<Embed | null | undefined>;

/** Finds the links of a message that get a preview. Code, `<https://...>` and repeated links are skipped. */
export function extractPreviewUrls(content: string, ignoredHosts: ReadonlySet<string> = new Set()): string[] {
  const text = content.replace(/```[\s\S]*?(```|$)/g, ' ').replace(/(`+)[^`][\s\S]*?\1/g, ' ');
  const urls = new Set<string>();
  for (const match of text.matchAll(/(<)?(https?:\/\/[^\s<>"]+)(>)?/gi)) {
    if (match[1] && match[3]) continue;
    let raw = match[2]!;
    for (;;) {
      const trimmed = raw.replace(/[.,!?;:'*_~|\]]+$/, '');
      const unbalanced = trimmed.endsWith(')') && trimmed.split(')').length > trimmed.split('(').length;
      const next = unbalanced ? trimmed.slice(0, -1) : trimmed;
      if (next === raw) break;
      raw = next;
    }
    const url = parseHttpUrl(raw);
    if (!url || ignoredHosts.has(url.host)) continue;
    urls.add(url.toString());
    if (urls.size >= MAX_URLS_PER_MESSAGE) break;
  }
  return [...urls];
}

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (whole, decimal, hex, name) => {
    if (name) return NAMED_ENTITIES[String(name).toLowerCase()] ?? whole;
    const code = decimal ? Number(decimal) : Number.parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

function clean(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const characters = [...value.replace(/\s+/g, ' ').trim()];
  if (characters.length === 0) return undefined;
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : characters.join('');
}

function decodeHtml(bytes: Buffer, contentTypeHeader: string): string {
  const charset =
    /charset=["']?([\w-]+)/i.exec(contentTypeHeader)?.[1] ??
    /<meta[^>]+charset=["']?([\w-]+)/i.exec(bytes.toString('latin1', 0, 2048))?.[1] ??
    'utf-8';
  try {
    return new TextDecoder(charset as 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** Collects `<meta>` values (first one wins) and the page title. */
export function readPageMetadata(html: string): Map<string, string> {
  const meta = new Map<string, string>();
  let title = '';
  new HTMLRewriter()
    .on('meta', {
      element(element) {
        const key = (element.getAttribute('property') ?? element.getAttribute('name'))?.trim().toLowerCase();
        const content = element.getAttribute('content');
        if (key && content?.trim() && !meta.has(key)) meta.set(key, decodeEntities(content.trim()));
      },
    })
    .on('head > title', {
      text(chunk) {
        title += chunk.text;
      },
    })
    .transform(html);
  if (title.trim()) meta.set('title', decodeEntities(title));
  return meta;
}

function youtubeVideoId(url: URL): string | null {
  const host = url.hostname.replace(/^(www|m|music)\./, '');
  const [first, second] = url.pathname.split('/').filter(Boolean);
  let id: string | null | undefined;
  if (host === 'youtu.be') id = first;
  else if (host === 'youtube.com') {
    id = first === 'watch' ? url.searchParams.get('v') : ['shorts', 'live', 'embed'].includes(first ?? '') ? second : null;
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

/** Turns links into the embeds that clients show below a message. */
export class LinkPreviewService {
  private readonly media: ExternalMediaService;
  private readonly ignoredHosts: ReadonlySet<string>;
  private readonly resolvers: EmbedResolver[];
  private readonly cache = new Map<string, { embeds: Embed[]; expiresAt: number }>();
  private readonly inFlight = new Map<string, Promise<Embed[]>>();
  private readonly waiting: Array<() => void> = [];
  private running = 0;

  constructor(deps: { media: ExternalMediaService; publicUrl: string; resolvers?: EmbedResolver[] }) {
    this.media = deps.media;
    const ownHost = parseHttpUrl(deps.publicUrl)?.host;
    this.ignoredHosts = new Set(ownHost ? [ownHost] : []);
    this.resolvers = [(url) => this.resolveYouTube(url), ...(deps.resolvers ?? [])];
  }

  /** Previews for every link in the text, in order. */
  async previewContent(content: string): Promise<Embed[]> {
    const urls = extractPreviewUrls(content, this.ignoredHosts);
    return (await Promise.all(urls.map((url) => this.preview(url)))).flat();
  }

  async preview(input: string): Promise<Embed[]> {
    const url = parseHttpUrl(input);
    if (!url || this.ignoredHosts.has(url.host)) return [];
    const key = url.toString();
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.embeds;

    const known = this.inFlight.get(key);
    if (known) return known;
    const task = this.withSlot(() => this.resolve(url))
      .then((embed) => {
        const embeds = embed ? [embed] : [];
        if (this.cache.size >= CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value!);
        this.cache.set(key, { embeds, expiresAt: Date.now() + (embed ? CACHE_TTL_MS : EMPTY_CACHE_TTL_MS) });
        return embeds;
      })
      .catch(() => [])
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, task);
    return task;
  }

  /** Adds proxy URLs and sizes to embeds sent by webhooks and API users. */
  async completeEmbeds(embeds: Embed[]): Promise<Embed[]> {
    return Promise.all(
      embeds.map(async (embed) => {
        const next: Embed = { ...embed };
        for (const slot of ['image', 'thumbnail'] as const) {
          const url = parseHttpUrl(embed[slot]?.url)?.toString();
          if (!url || embed[slot]?.proxy_url) continue;
          const found = await this.withSlot(() => this.media.probe(url)).catch(() => null);
          if (found) next[slot] = { ...found, description: embed[slot]?.description };
        }
        for (const slot of ['author', 'footer'] as const) {
          const icon = parseHttpUrl(embed[slot]?.icon_url)?.toString();
          if (icon) Object.assign(next, { [slot]: { ...embed[slot], proxy_icon_url: this.media.proxyUrl(icon) } });
        }
        return next;
      }),
    );
  }

  private async withSlot<T>(work: () => Promise<T>): Promise<T> {
    if (this.running >= MAX_RUNNING) {
      if (this.waiting.length >= MAX_WAITING) throw new Error('Too many link previews are waiting');
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.running += 1;
    }
    try {
      return await work();
    } finally {
      // A waiting task takes over this slot, so the count only drops when nobody waits.
      const next = this.waiting.shift();
      if (next) next();
      else this.running -= 1;
    }
  }

  private async resolve(url: URL): Promise<Embed | null> {
    for (const resolver of this.resolvers) {
      const embed = await resolver(url);
      if (embed !== undefined) return embed;
    }

    const response = await this.media.fetch(url, { headers: { Accept: 'text/html,application/xhtml+xml,image/*,video/*,*/*;q=0.5' } });
    const contentType = contentTypeOf(response);
    const kind = mediaKindOf(contentType);
    if (kind) {
      const media = await this.media.describe(response.url.toString(), response);
      return media && { type: kind, url: url.toString(), [kind === 'image' ? 'thumbnail' : kind]: media };
    }
    if (response.status !== 200 || !['text/html', 'application/xhtml+xml'].includes(contentType)) {
      response.body.destroy();
      return null;
    }
    const html = decodeHtml(await readBody(response, MAX_HTML_BYTES), response.headers['content-type'] ?? '');
    return this.buildPageEmbed(url, response.url, readPageMetadata(html));
  }

  private async buildPageEmbed(url: URL, pageUrl: URL, meta: Map<string, string>): Promise<Embed | null> {
    const pick = (...keys: string[]) => keys.map((key) => meta.get(key)).find(Boolean);
    const title = clean(pick('og:title', 'twitter:title', 'title'), 70);
    const description = clean(pick('og:description', 'twitter:description', 'description'), 350);
    const imageUrl = parseHttpUrl(pick('og:image:secure_url', 'og:image', 'og:image:url', 'twitter:image', 'twitter:image:src'), pageUrl);
    if (!pick('og:title', 'twitter:title', 'og:description', 'twitter:description', 'description') && !imageUrl) return null;

    const embed: Embed = { type: 'link', url: url.toString(), title, description };
    const color = /^#([0-9a-f]{6})$/i.exec(pick('theme-color') ?? '');
    if (color) embed.color = Number.parseInt(color[1]!, 16);
    const siteName = clean(pick('og:site_name'), 256);
    if (siteName) embed.provider = { name: siteName, url: pageUrl.origin };

    const image = imageUrl ? await this.media.probe(imageUrl.toString()) : null;
    if (image?.width) embed.thumbnail = { ...image, description: clean(pick('og:image:alt', 'twitter:image:alt'), 4096) };
    if (pick('twitter:card') === 'summary_large_image') embed.type = 'article';

    const videoUrl = parseHttpUrl(pick('og:video:secure_url', 'og:video', 'og:video:url'), pageUrl);
    if (videoUrl && pick('og:video:type')?.toLowerCase().startsWith('video/')) {
      const video = await this.media.probe(videoUrl.toString());
      if (video?.content_type?.startsWith('video/')) {
        const width = Number(pick('og:video:width'));
        const height = Number(pick('og:video:height'));
        embed.video = width > 0 && height > 0 && width < 10_000 && height < 10_000 ? { ...video, width, height } : video;
        embed.type = /(^|\.)tenor\.com$/.test(pageUrl.hostname) && embed.thumbnail ? 'gifv' : 'video';
      }
    }
    return embed;
  }

  private async resolveYouTube(url: URL): Promise<Embed | null | undefined> {
    const id = youtubeVideoId(url);
    if (!id) return undefined;
    const watchUrl = `https://www.youtube.com/watch?v=${id}`;
    const response = await this.media.fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watchUrl)}`);
    if (response.status !== 200) {
      response.body.destroy();
      return null;
    }
    const data = JSON.parse((await readBody(response, MAX_JSON_BYTES)).toString('utf8')) as Record<string, unknown>;
    const player = `https://www.youtube.com/embed/${id}`;
    const isShort = url.pathname.startsWith('/shorts/');
    const author = clean(data.author_name, 256);
    const thumbnail = parseHttpUrl(data.thumbnail_url)?.toString();
    return {
      type: 'video',
      url: url.toString(),
      title: clean(data.title, 70),
      color: 0xff0000,
      author: author ? { name: author, url: parseHttpUrl(data.author_url)?.toString() } : undefined,
      provider: { name: 'YouTube', url: 'https://www.youtube.com' },
      thumbnail: (thumbnail && (await this.media.probe(thumbnail))) || undefined,
      // Clients open the player address in a frame, it is not a media file.
      video: { url: player, proxy_url: player, width: isShort ? 720 : 1280, height: isShort ? 1280 : 720, flags: 0 },
    };
  }
}
