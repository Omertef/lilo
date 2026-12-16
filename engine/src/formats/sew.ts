/**
 * Janome SEW (older Memory Craft machines).
 *
 * Layout, checked against SEW files written by Wilcom EmbroideryStudio:
 *   0x0000  u16 colour-block count N (max 12), then N x u16 thread numbers (Janome SEW palette)
 *   0x001A  12 x u16 0x0008
 *   0x0032  N x u16: 2-byte words in each block's stitch data (stitch = 1, jump = 2, the colour
 *           change that ends the block = 2; the end code is not counted)
 *   0x004A  preview images, each [bytes per row, rows] + 1-bit rows (MSB = left pixel):
 *           whole design 48 x 32; per colour block 12 x (24 x 22) then 12 x (64 x 48);
 *           whole design at 1 px per mm
 *   0x1D78  stitches: (dx, dy) signed bytes, +y up, 0.1 mm. 0x80 escapes a 4-byte command:
 *           80 02 dx dy = jump, 80 01 00 00 = colour change; 80 10 = end.
 * The design origin sits at (+18 mm, -10 mm) from the file origin, reached by jumps of <= 9 mm.
 * Reader follows pyembroidery's SewReader (MIT); palette from pyembroidery's EmbThreadSew (MIT).
 */
import { deltaE2000, hexToRgb, rgbToLab, type Lab } from "../color";
import { ByteReader, ByteWriter, FormatError, signed8 } from "./io";
import { intToHex, PatternBuilder, threadOrFiller } from "./pattern";
import { transcode } from "./transcode";
import type { EmbPattern, EmbThread } from "./types";

const STITCH_START = 0x1d78;
const MAX_BLOCKS = 12;
/** Wilcom splits larger designs into several SEW files (-a, -b, ...); none of its files exceed this. */
export const SEW_MAX_WORDS = 30000;
const ORIGIN_X = 180; // 0.1 mm
const ORIGIN_Y = -100; // +y up
const MAX_MOVE = 127; // signed byte

export const SEW_COLORS: readonly [number, string][] = [
  [0x000000, "Unknown"],
  [0x000000, "Black"],
  [0xffffff, "White"],
  [0xffff17, "Sunflower"],
  [0xfaa060, "Hazel"],
  [0x5c7649, "Green Dust"],
  [0x40c030, "Green"],
  [0x65c2c8, "Sky"],
  [0xac80be, "Purple"],
  [0xf5bccb, "Pink"],
  [0xff0000, "Red"],
  [0xc08000, "Brown"],
  [0x0000f0, "Blue"],
  [0xe4c35d, "Gold"],
  [0xa52a2a, "Dark Brown"],
  [0xd5b0d4, "Pale Violet"],
  [0xfcf294, "Pale Yellow"],
  [0xf0d0c0, "Pale Pink"],
  [0xffc000, "Peach"],
  [0xc9a480, "Beige"],
  [0x9b3d4b, "Wine Red"],
  [0xa0b8cc, "Pale Sky"],
  [0x7fc21c, "Yellow Green"],
  [0xb9b9b9, "Silver Grey"],
  [0xa0a0a0, "Grey"],
  [0x98d6bd, "Pale Aqua"],
  [0xb8f0f0, "Baby Blue"],
  [0x368ba0, "Powder Blue"],
  [0x4f83ab, "Bright Blue"],
  [0x386a91, "Slate Blue"],
  [0x00206b, "Nave Blue"],
  [0xe5c5ca, "Salmon Pink"],
  [0xf9676b, "Coral"],
  [0xe3311f, "Burnt Orange"],
  [0xe2a188, "Cinnamon"],
  [0xb59474, "Umber"],
  [0xe4cf99, "Blonde"],
  [0xe1cb00, "Sunflower"],
  [0xe1add4, "Orchid Pink"],
  [0xc3007e, "Peony Purple"],
  [0x80004b, "Burgundy"],
  [0xa060b0, "Royal Purple"],
  [0xc04020, "Cardinal Red"],
  [0xcae0c0, "Opal Green"],
  [0x899856, "Moss Green"],
  [0x00aa00, "Meadow Green"],
  [0x218a21, "Dark Green"],
  [0x5dae94, "Aquamarine"],
  [0x4cbf8f, "Emerald Green"],
  [0x007772, "Peacock Green"],
  [0x707070, "Dark Grey"],
  [0xf2ffff, "Ivory White"],
  [0xb15818, "Hazel"],
  [0xcb8a07, "Toast"],
  [0xf7927b, "Salmon"],
  [0x98692d, "Cocoa Brown"],
  [0xa27148, "Sienna"],
  [0x7b554a, "Sepia"],
  [0x4f3946, "Dark Sepia"],
  [0x523a97, "Violet Blue"],
  [0x0000a0, "Blue Ink"],
  [0x0096de, "Solar Blue"],
  [0xb2dd53, "Green Dust"],
  [0xfa8fbb, "Crimson"],
  [0xde649e, "Floral Pink"],
  [0xb55066, "Wine"],
  [0x5e5747, "Olive Drab"],
  [0x4c881f, "Meadow"],
  [0xe4dc79, "Canary Yellow"],
  [0xcb8a1a, "Toast"],
  [0xc6aa42, "Beige"],
  [0xecb02c, "Honey Dew"],
  [0xf88040, "Tangerine"],
  [0xffe505, "Ocean Blue"],
  [0xfa7a7a, "Sepia"],
  [0x6be000, "Royal Purple"],
  [0x386cae, "Yellow Ocher"],
  [0xd0bab0, "Beige Grey"],
  [0xe3be81, "Bamboo"],
];

const SEW_LABS: Lab[] = SEW_COLORS.map(([c]) =>
  rgbToLab(...hexToRgb(intToHex(c))),
);

/** SEW thread number (1..78) closest to `hex`. */
export function nearestSew(hex: string): number {
  const lab = rgbToLab(...hexToRgb(hex));
  let best = 1;
  let bestD = Infinity;
  for (let i = 1; i < SEW_LABS.length; i++) {
    const d = deltaE2000(lab, SEW_LABS[i]);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

// ---------------------------------------------------------------- previews

class Bitmap {
  readonly bits: Uint8Array;
  constructor(
    readonly bytesPerRow: number,
    readonly rows: number,
  ) {
    this.bits = new Uint8Array(bytesPerRow * rows);
  }
  set(x: number, y: number) {
    const xi = Math.round(x);
    const yi = Math.round(y);
    if (xi < 0 || yi < 0 || xi >= this.bytesPerRow * 8 || yi >= this.rows)
      return;
    this.bits[yi * this.bytesPerRow + (xi >> 3)] |= 0x80 >> (xi & 7);
  }
  line(x0: number, y0: number, x1: number, y1: number) {
    const n = Math.max(
      1,
      Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0))),
    );
    for (let i = 0; i <= n; i++)
      this.set(x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * i) / n);
  }
  write(out: ByteWriter) {
    out.u8(this.bytesPerRow, this.rows);
    out.bytes(this.bits);
  }
}

type Seg = [number, number, number, number];

/** Stitched segments (0.1 mm, +y down) per colour block. */
function segmentsByBlock(p: EmbPattern): Seg[][] {
  const blocks: Seg[][] = [[]];
  let px = 0;
  let py = 0;
  let pen = false;
  for (const s of p.stitches) {
    if (s.cmd === "colorChange") {
      blocks.push([]);
      pen = false;
    } else if (s.cmd === "stitch") {
      if (pen) blocks[blocks.length - 1].push([px, py, s.x, s.y]);
      pen = true;
    } else if (s.cmd === "jump" || s.cmd === "trim") pen = false;
    px = s.x;
    py = s.y;
  }
  return blocks;
}

function draw(
  bmp: Bitmap,
  segs: Seg[],
  box: { minX: number; minY: number; w: number; h: number },
  margin: number,
  scale?: number,
) {
  const W = bmp.bytesPerRow * 8;
  const H = bmp.rows;
  const k =
    scale ??
    Math.min(
      (W - 2 * margin) / Math.max(box.w, 1),
      (H - 2 * margin) / Math.max(box.h, 1),
    );
  const ox = (W - box.w * k) / 2;
  const oy = (H - box.h * k) / 2;
  for (const [x0, y0, x1, y1] of segs)
    bmp.line(
      ox + (x0 - box.minX) * k,
      oy + (y0 - box.minY) * k,
      ox + (x1 - box.minX) * k,
      oy + (y1 - box.minY) * k,
    );
}

// ---------------------------------------------------------------- writer

export function writeSew(pattern: EmbPattern): Uint8Array {
  // fullJump false: the stitch after a jump covers its last leg, as in Wilcom's SEW (and DST)
  const p = transcode(pattern, {
    maxStitch: 121,
    maxJump: MAX_MOVE,
    fullJump: false,
    threadChange: "colorChange",
  });
  const blocks = segmentsByBlock(p);
  const nBlocks = blocks.length;
  if (nBlocks > MAX_BLOCKS) {
    throw new FormatError(
      `SEW files hold at most ${MAX_BLOCKS} colour blocks; this design has ${nBlocks}. Reduce the colours or split the design.`,
    );
  }

  // stitch data first (we need the per-block word counts for the header)
  const data = new ByteWriter();
  const words: number[] = [0];
  const jump = (dx: number, dy: number) => {
    data.u8(0x80, 0x02, dx, -dy);
    words[words.length - 1] += 2;
  };
  // file origin -> design origin
  for (let left = 2; left > 0; left--) jump(ORIGIN_X / 2, -ORIGIN_Y / 2);
  let xx = 0;
  let yy = 0;
  for (const s of p.stitches) {
    const dx = Math.round(s.x - xx);
    const dy = Math.round(s.y - yy);
    xx += dx;
    yy += dy;
    if (s.cmd === "stitch") {
      // |dx|, |dy| <= 121 after transcode, so a stitch never starts with the 0x80 escape byte
      data.u8(dx, -dy);
      words[words.length - 1] += 1;
    } else if (s.cmd === "jump" || s.cmd === "trim") {
      if (dx || dy) jump(dx, dy);
    } else if (s.cmd === "colorChange" || s.cmd === "stop") {
      if (dx || dy) jump(dx, dy);
      data.u8(0x80, 0x01, 0, 0);
      words[words.length - 1] += 2;
      words.push(0);
    }
  }
  data.u8(0x80, 0x10);
  const total = words.reduce((a, b) => a + b, 0);
  if (total > SEW_MAX_WORDS) {
    throw new FormatError(
      `This design is too large for one SEW file (${total} records, max ${SEW_MAX_WORDS}). Split it into parts.`,
    );
  }

  // ---- header ----
  const out = new ByteWriter();
  const threads = Array.from({ length: nBlocks }, (_, i) =>
    threadOrFiller(p, i),
  );
  out.u16le(nBlocks);
  for (const t of threads) out.u16le(nearestSew(t.hex));
  out.padTo(0x1a, 0);
  for (let i = 0; i < 12; i++) out.u16le(0x0008);
  for (let i = 0; i < nBlocks; i++) out.u16le(words[i] ?? 0);
  out.padTo(0x4a, 0);

  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const b of blocks)
    for (const [x0, y0, x1, y1] of b) {
      minX = Math.min(minX, x0, x1);
      maxX = Math.max(maxX, x0, x1);
      minY = Math.min(minY, y0, y1);
      maxY = Math.max(maxY, y0, y1);
    }
  if (!Number.isFinite(minX)) minX = minY = maxX = maxY = 0;
  const box = { minX, minY, w: maxX - minX, h: maxY - minY };
  const all = blocks.flat();

  const main = new Bitmap(6, 32);
  draw(main, all, box, 1);
  main.write(out);
  for (let i = 0; i < 12; i++) {
    const bmp = new Bitmap(3, 22);
    if (i < nBlocks) draw(bmp, blocks[i], box, 1);
    bmp.write(out);
  }
  for (let i = 0; i < 12; i++) {
    const bmp = new Bitmap(8, 48);
    if (i < nBlocks) draw(bmp, blocks[i], box, 1);
    bmp.write(out);
  }
  // 1 px per mm, at most 128 x 90 px (as Wilcom's files); larger designs are scaled down to fit
  const k = Math.min(
    0.1,
    (128 - 3) / Math.max(box.w, 1),
    (90 - 3) / Math.max(box.h, 1),
  );
  const full = new Bitmap(
    Math.min(16, Math.max(1, Math.ceil((box.w * k + 3) / 8))),
    Math.min(90, Math.max(1, Math.round(box.h * k + 3))),
  );
  draw(full, all, box, 0, k);
  full.write(out);
  if (out.length > STITCH_START) throw new FormatError("SEW header overflow.");
  out.padTo(STITCH_START, 0);
  out.bytes(data.done());
  return out.done();
}

// ---------------------------------------------------------------- reader

export function readSew(bytes: Uint8Array): EmbPattern {
  if (bytes.length < STITCH_START + 2)
    throw new FormatError("This is too small to be a SEW file.");
  const r = new ByteReader(bytes, "SEW file");
  const n = r.u16le();
  if (n > 64) throw new FormatError("This does not look like a SEW file.");
  const threads: EmbThread[] = [];
  for (let i = 0; i < n; i++) {
    const idx = r.u16le() % SEW_COLORS.length;
    const [c, name] = SEW_COLORS[idx];
    threads.push({
      hex: intToHex(c),
      name,
      code: String(idx),
      brand: "Janome",
    });
  }
  r.seek(STITCH_START);
  const out = new PatternBuilder();
  for (const t of threads) out.addThread(t);
  while (r.remaining >= 2) {
    const b0 = r.u8();
    const b1 = r.u8();
    if (b0 !== 0x80) {
      out.stitch(signed8(b0), -signed8(b1));
      continue;
    }
    if (r.remaining < 2) break;
    const c0 = r.u8();
    const c1 = r.u8();
    if (b1 & 1) out.colorChange();
    else if (b1 === 0x02 || b1 === 0x04) out.move(signed8(c0), -signed8(c1));
    else if (b1 === 0x10) out.stitch(signed8(c0), -signed8(c1));
    else break;
  }
  out.end();
  const p = out.build();
  // file origin -> design origin; the moves that only bring the needle there are not design data
  for (const st of p.stitches) {
    st.x -= ORIGIN_X;
    st.y += ORIGIN_Y;
  }
  let lead = 0;
  while (lead < p.stitches.length && p.stitches[lead].cmd === "jump") lead++;
  if (lead > 0) p.stitches.splice(0, lead);
  return p;
}
