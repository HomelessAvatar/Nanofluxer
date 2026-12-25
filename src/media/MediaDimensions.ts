// SPDX-License-Identifier: AGPL-3.0-or-later

const IMAGE_HEAD_BYTES = 512 * 1024;
const MAX_BOXES = 1000;
const MAX_MOVIE_HEADER_BYTES = 4 * 1024 * 1024;

export interface Dimensions {
  width: number;
  height: number;
}

/** Reads `length` bytes from `start`, or fewer at the end of the file. */
export type ReadRange = (start: number, length: number) => Promise<Buffer>;

interface Box {
  type: string;
  start: number;
  end: number;
}

function readBoxHeader(header: Buffer, offset: number, limit: number): { type: string; content: number; end: number } | null {
  if (header.length < 8) return null;
  let size = header.readUInt32BE(0);
  let headerSize = 8;
  if (size === 1) {
    if (header.length < 16) return null;
    size = Number(header.readBigUInt64BE(8));
    headerSize = 16;
  } else if (size === 0) {
    size = limit - offset;
  }
  if (size < headerSize || offset + size > limit) return null;
  return { type: header.toString('latin1', 4, 8), content: offset + headerSize, end: offset + size };
}

function childBoxes(data: Buffer, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  for (let offset = start; offset < end && boxes.length < MAX_BOXES; ) {
    const box = readBoxHeader(data.subarray(offset, Math.min(offset + 16, end)), offset, end);
    if (!box) break;
    boxes.push({ type: box.type, start: box.content, end: box.end });
    offset = box.end;
  }
  return boxes;
}

/** Display size of the first visible track of an MP4 or QuickTime file, with phone rotation applied. */
async function videoDimensions(read: ReadRange, size: number): Promise<Dimensions | null> {
  let movie: Buffer | null = null;
  for (let offset = 0, count = 0; offset < size && count < MAX_BOXES; count += 1) {
    const box = readBoxHeader(await read(offset, 16), offset, size);
    if (!box) return null;
    if (box.type === 'moov') {
      if (box.end - box.content > MAX_MOVIE_HEADER_BYTES) return null;
      movie = await read(box.content, box.end - box.content);
      break;
    }
    offset = box.end;
  }
  if (!movie) return null;

  for (const track of childBoxes(movie, 0, movie.length).filter((box) => box.type === 'trak')) {
    const header = childBoxes(movie, track.start, track.end).find((box) => box.type === 'tkhd');
    if (!header) continue;
    const matrix = header.start + (movie[header.start] === 1 ? 52 : 40);
    if (matrix + 44 > header.end) continue;
    const width = Math.round(movie.readUInt32BE(matrix + 36) / 65536);
    const height = Math.round(movie.readUInt32BE(matrix + 40) / 65536);
    if (width === 0 || height === 0) continue;
    const quarterTurn = movie.readInt32BE(matrix) === 0 && movie.readInt32BE(matrix + 4) !== 0;
    return quarterTurn ? { width: height, height: width } : { width, height };
  }
  return null;
}

/** Clients only show a picture or video inline when they know its size. Returns null for anything unreadable. */
export async function readDimensions(contentType: string, size: number, read: ReadRange): Promise<Dimensions | null> {
  try {
    if (contentType === 'video/mp4' || contentType === 'video/quicktime') return await videoDimensions(read, size);
    if (!contentType.startsWith('image/') || contentType === 'image/svg+xml') return null;
    const { width, height } = await new Bun.Image(await read(0, Math.min(size, IMAGE_HEAD_BYTES))).metadata();
    return width > 0 && height > 0 ? { width, height } : null;
  } catch {
    return null;
  }
}
