// SPDX-License-Identifier: AGPL-3.0-or-later

import type { AppConfig } from '../config/Config';
import type { SafeFetch } from '../core/SafeFetch';
import type { AppDatabase } from '../db/Database';
import { type FetchLike, GifService } from '../ecosystem/GifService';
import { ExternalMediaService } from './ExternalMediaService';
import { LinkPreviewService } from './LinkPreviewService';

/** Everything that contacts other sites on behalf of members. */
export interface OutboundServices {
  externalMedia: ExternalMediaService;
  gifService: GifService;
  /** Missing when the operator turned link previews off. */
  linkPreviews?: LinkPreviewService;
}

export function createOutboundServices(
  config: AppConfig,
  db: AppDatabase,
  overrides: { fetch?: SafeFetch; gifFetch?: FetchLike } = {},
): OutboundServices {
  const { publicUrl } = config.server;
  const externalMedia = new ExternalMediaService({ db, publicUrl, fetch: overrides.fetch });
  const gifService = new GifService({ media: externalMedia, apiKey: config.gif.klipyApiKey, fetchFn: overrides.gifFetch });
  const linkPreviews = config.linkPreviews.enabled
    ? new LinkPreviewService({ media: externalMedia, publicUrl, resolvers: [(url) => gifService.previewShareUrl(url)] })
    : undefined;
  return { externalMedia, gifService, linkPreviews };
}
