// SPDX-License-Identifier: AGPL-3.0-or-later

const toDataUri = (type: string, data: Buffer) => `data:${type};base64,${data.toString('base64')}`;

/** 1x1 PNG. */
export const PNG_IMAGE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const FRAME = Buffer.from('21f904000a0000002c000000000100010000020244', 'hex');

/** GIF with two 1x1 frames. */
export const ANIMATED_GIF = toDataUri(
  'image/gif',
  Buffer.concat([
    Buffer.from('474946383961010001008000000000ffffffff', 'hex').subarray(0, 19),
    FRAME,
    Buffer.from('0100', 'hex'),
    FRAME,
    Buffer.from('01003b', 'hex'),
  ]),
);

function riffChunk(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.write(type);
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body, Buffer.alloc(body.length % 2)]);
}

/** WebP with two 8x8 frames, built from a still one. */
export async function animatedWebp(): Promise<string> {
  const png = Buffer.from(PNG_IMAGE.split(',')[1]!, 'base64');
  const still = Buffer.from(await new Bun.Image(png).resize(8, 8).webp().bytes());
  const hasExtendedHeader = still.toString('latin1', 12, 16) === 'VP8X';
  const picture = still.subarray(hasExtendedHeader ? 30 : 12);
  const canvas = Buffer.from([0x12, 0, 0, 0, 7, 0, 0, 7, 0, 0]);
  const frame = Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 0, 7, 0, 0, 7, 0, 0, 100, 0, 0, 0]), picture]);
  const body = Buffer.concat([
    Buffer.from('WEBP'),
    riffChunk('VP8X', canvas),
    riffChunk('ANIM', Buffer.alloc(6)),
    riffChunk('ANMF', frame),
    riffChunk('ANMF', frame),
  ]);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length);
  return toDataUri('image/webp', Buffer.concat([Buffer.from('RIFF'), size, body]));
}
