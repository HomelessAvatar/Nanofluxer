// SPDX-License-Identifier: AGPL-3.0-or-later

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Tests that do not choose a media directory must not write into the repository.
const mediaDir = mkdtempSync(join(tmpdir(), 'nf-test-media-'));
process.env.NANOFLUXER_MEDIA_DIR ??= mediaDir;
process.on('exit', () => rmSync(mediaDir, { recursive: true, force: true }));
