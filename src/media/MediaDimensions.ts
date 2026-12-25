// SPDX-License-Identifier: AGPL-3.0-or-later

const IMAGE_HEAD_BYTES = 512 * 1024;
const MAX_BOXES = 1000;
const MAX_MOVIE_HEADER_BYTES = 4 * 1024 * 1024;

export interface Dimensions {
  width: number;
  height: number;
}

/** Content type without parameters such as `codecs`. */
export function baseContentType(contentType: string): string {
  return contentType.split(';', 1)[0]!.trim().toLowerCase();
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

const WEBM = {
  segment: 0x18538067,
  cluster: 0x1f43b675,
  tracks: 0x1654ae6b,
  trackEntry: 0xae,
  video: 0xe0,
  pixelWidth: 0xb0,
  pixelHeight: 0xba,
  displayWidth: 0x54b0,
  displayHeight: 0x54ba,
  displayUnit: 0x54b2,
};

/** Header of a WebM element. An unknown size, as in recordings made by browsers, reaches up to `limit`. */
function readElement(data: Buffer, offset: number, limit: number): { id: number; content: number; end: number } | null {
  const idLength = Math.clz32(data[0] ?? 0) - 23;
  if (idLength > 4 || data.length <= idLength) return null;
  const sizeLength = Math.clz32(data[idLength]!) - 23;
  if (sizeLength > 8 || data.length < idLength + sizeLength) return null;
  let size = data[idLength]! & (0xff >> sizeLength);
  let unknown = size === 0xff >> sizeLength;
  for (const byte of data.subarray(idLength + 1, idLength + sizeLength)) {
    size = size * 256 + byte;
    unknown &&= byte === 0xff;
  }
  const content = offset + idLength + sizeLength;
  const end = unknown ? limit : content + size;
  return end > limit ? null : { id: data.readUIntBE(0, idLength), content, end };
}

function childElements(data: Buffer): Array<{ id: number; data: Buffer }> {
  const elements: Array<{ id: number; data: Buffer }> = [];
  for (let offset = 0; offset < data.length && elements.length < MAX_BOXES; ) {
    const element = readElement(data.subarray(offset, offset + 12), offset, data.length);
    if (!element) break;
    elements.push({ id: element.id, data: data.subarray(element.content, element.end) });
    offset = element.end;
  }
  return elements;
}

/** Display size of the first video track of a WebM file. */
async function webmDimensions(read: ReadRange, size: number): Promise<Dimensions | null> {
  let tracks: Buffer | null = null;
  for (let offset = 0, count = 0; offset < size && count < MAX_BOXES; count += 1) {
    const element = readElement(await read(offset, 12), offset, size);
    if (!element || element.id === WEBM.cluster) return null;
    if (element.id === WEBM.tracks) {
      if (element.end - element.content > MAX_MOVIE_HEADER_BYTES) return null;
      tracks = await read(element.content, element.end - element.content);
      break;
    }
    offset = element.id === WEBM.segment ? element.content : element.end;
  }
  if (!tracks) return null;

  for (const track of childElements(tracks).filter((element) => element.id === WEBM.trackEntry)) {
    const video = childElements(track.data).find((element) => element.id === WEBM.video);
    if (!video) continue;
    const values = new Map(
      childElements(video.data)
        .filter(({ data }) => data.length > 0 && data.length <= 6)
        .map(({ id, data }) => [id, data.readUIntBE(0, data.length)]),
    );
    const width = values.get(WEBM.pixelWidth) ?? 0;
    const height = values.get(WEBM.pixelHeight) ?? 0;
    if (width === 0 || height === 0) continue;
    // Other units than pixels only describe a ratio.
    const inPixels = (values.get(WEBM.displayUnit) ?? 0) === 0;
    return {
      width: (inPixels && values.get(WEBM.displayWidth)) || width,
      height: (inPixels && values.get(WEBM.displayHeight)) || height,
    };
  }
  return null;
}

/** Clients only show a picture or video inline when they know its size. Returns null for anything unreadable. */
export async function readDimensions(mimeType: string, size: number, read: ReadRange): Promise<Dimensions | null> {
  const contentType = baseContentType(mimeType);
  try {
    if (contentType === 'video/webm') return await webmDimensions(read, size);
    if (contentType === 'video/mp4' || contentType === 'video/quicktime') return await videoDimensions(read, size);
    if (!contentType.startsWith('image/') || contentType === 'image/svg+xml') return null;
    const { width, height } = await new Bun.Image(await read(0, Math.min(size, IMAGE_HEAD_BYTES))).metadata();
    return width > 0 && height > 0 ? { width, height } : null;
  } catch {
    return null;
  }
}
