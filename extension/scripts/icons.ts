// Draws the extension icon (a "Z" on a green rounded square) as PNG with no
// image dependencies: raw RGBA rows, zlib, CRC.
import { deflateSync } from "node:zlib";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf: Uint8Array, crc = 0): number {
  let c = ~crc >>> 0;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

export function iconPng(size: number): Buffer {
  const px = Buffer.alloc(size * (size * 4 + 1));
  const r = size * 0.18;
  const inset = size * 0.22;
  const stroke = Math.max(2, size * 0.13);
  for (let y = 0; y < size; y++) {
    px[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const cx = Math.max(r - x - 0.5, 0, x + 0.5 - (size - r));
      const cy = Math.max(r - y - 0.5, 0, y + 0.5 - (size - r));
      const inside = cx * cx + cy * cy <= r * r;
      const fx = x + 0.5;
      const fy = y + 0.5;
      const lo = inset;
      const hi = size - inset;
      const inZ =
        fx >= lo && fx <= hi && fy >= lo && fy <= hi &&
        (fy <= lo + stroke || fy >= hi - stroke ||
          Math.abs(fy - lo - ((hi - fx) / (hi - lo)) * (hi - lo)) <= stroke * 0.75);
      const o = y * (size * 4 + 1) + 1 + x * 4;
      if (!inside) continue;
      const [R, G, B] = inZ ? [255, 255, 255] : [19, 138, 54];
      px[o] = R;
      px[o + 1] = G;
      px[o + 2] = B;
      px[o + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(px)),
    chunk("IEND", new Uint8Array()),
  ]);
}
