// Tiny generated image headers for the app art tests. No real picture: only
// the bytes that the header checks read.

const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0));
const be32 = (value: number) => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const le32 = (value: number) => [value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255];
const le24 = (value: number) => [value & 255, (value >>> 8) & 255, (value >>> 16) & 255];
const pngChunk = (tag: string, data: number[]) => [...be32(data.length), ...ascii(tag), ...data, 0, 0, 0, 0];

export const png = (width: number, height: number, { animated = false, tail = [] as number[] } = {}) => Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ...pngChunk('IHDR', [...be32(width), ...be32(height), 8, 6, 0, 0, 0]),
  ...(animated ? pngChunk('acTL', [...be32(2), ...be32(0)]) : []),
  ...pngChunk('IDAT', [0]),
  ...pngChunk('IEND', []),
  ...tail,
]);

export const jpeg = (width: number, height: number) => Uint8Array.from([
  0xff, 0xd8,
  0xff, 0xe0, 0x00, 0x10, ...ascii('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
  0xff, 0xc0, 0x00, 0x0b, 8, (height >> 8) & 255, height & 255, (width >> 8) & 255, width & 255, 1, 1, 0x11, 0,
  0xff, 0xd9,
]);

const riff = (chunks: number[]) => Uint8Array.from([...ascii('RIFF'), ...le32(chunks.length + 4), ...ascii('WEBP'), ...chunks]);
const webpChunk = (tag: string, data: number[]) => [...ascii(tag), ...le32(data.length), ...data, ...(data.length % 2 ? [0] : [])];

export const webpExtended = (width: number, height: number, { animated = false, animChunk = false } = {}) => riff([
  ...webpChunk('VP8X', [animated ? 0x02 : 0, 0, 0, 0, ...le24(width - 1), ...le24(height - 1)]),
  ...(animChunk ? webpChunk('ANIM', [0, 0, 0, 0, 0, 0]) : []),
]);

export const webpLossless = (width: number, height: number) => riff(
  webpChunk('VP8L', [0x2f, ...le32(((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14))]),
);

export const webpLossy = (width: number, height: number) => riff(
  webpChunk('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, width & 255, (width >> 8) & 0x3f, height & 255, (height >> 8) & 0x3f]),
);

export const svgWithScript = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>fetch("//x")</script></svg>');
export const gif = Uint8Array.from([...ascii('GIF89a'), 1, 0, 1, 0, 0, 0, 0]);
export const html = new TextEncoder().encode('<!doctype html><script>alert(1)</script>');

export const padded = (bytes: Uint8Array, length: number) => {
  const out = new Uint8Array(length);
  out.set(bytes);
  return out;
};

export const SAFE_PNG_URI = 'data:image/png;base64,iVBORw0KGgo=';
export const SAFE_WEBP_URI = 'data:image/webp;base64,UklGRg==';
