// SPDX-License-Identifier: AGPL-3.0-or-later

const MAX_EDGE = 1280;
const TIMEOUT_MS = 15_000;
const MAX_PIXELS = 8192 * 4320;

/** Only these containers are opened: others, such as playlists, could point FFmpeg at further files. */
const DEMUXERS: Record<string, string> = {
  'video/mp4': 'mov',
  'video/quicktime': 'mov',
  'video/webm': 'matroska',
};

let queue: Promise<unknown> = Promise.resolve();

async function run(command: string, demuxer: string, file: string): Promise<Uint8Array | null> {
  const longest = 'max(iw*sar,ih)';
  const factor = `min(1,${MAX_EDGE}/${longest})`;
  const args = [
    ...['-nostdin', '-hide_banner', '-loglevel', 'error', '-threads', '1'],
    ...['-protocol_whitelist', 'file', '-max_pixels', String(MAX_PIXELS)],
    ...['-f', demuxer, '-i', `file:${file}`],
    ...['-map', '0:v:0', '-frames:v', '1', '-vf', `scale=w='iw*sar*${factor}':h='ih*${factor}',setsar=1`],
    ...['-filter_threads', '1', '-c:v', 'png', '-threads', '1', '-f', 'image2pipe', 'pipe:1'],
  ];
  try {
    const process = Bun.spawn([command, ...args], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      windowsHide: true,
      timeout: TIMEOUT_MS,
      killSignal: 'SIGKILL',
      // The secrets in the environment of the server are none of its business.
      env: { PATH: Bun.env.PATH, SystemRoot: Bun.env.SystemRoot },
    });
    const picture = await new Response(process.stdout).arrayBuffer();
    if ((await process.exited) !== 0 || picture.byteLength === 0) return null;
    return await new Bun.Image(new Uint8Array(picture)).webp({ quality: 80 }).bytes();
  } catch {
    return null;
  }
}

/** First frame of a video as WebP, made by FFmpeg. Null when FFmpeg is missing or cannot read the file. */
export function extractVideoStill(command: string, contentType: string, file: string): Promise<Uint8Array | null> {
  const demuxer = DEMUXERS[contentType];
  if (!command || !demuxer) return Promise.resolve(null);
  // One at a time, so that a channel full of videos cannot occupy the whole server.
  const still = queue.then(() => run(command, demuxer, file));
  queue = still;
  return still;
}
