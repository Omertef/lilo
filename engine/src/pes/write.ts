import { nearestPecIndex } from "./pec-palette";
import { colorBlocks, type PlanStitch, type StitchPlan } from "../stitch/plan";

/** Which point of the design's bounding box lands on the machine origin (the hoop centre). */
export interface Origin {
  h: "left" | "center" | "right";
  v: "top" | "center" | "bottom";
}
export const CENTER_ORIGIN: Origin = { h: "center", v: "center" };

/** Shift a plan so the chosen anchor of its needle bounding box is at (0, 0). Returns a copy. */
export function applyOrigin(plan: StitchPlan, origin: Origin = CENTER_ORIGIN): StitchPlan {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of plan.stitches) {
    if (s.type !== "stitch") continue;
    minX = Math.min(minX, s.x);
    maxX = Math.max(maxX, s.x);
    minY = Math.min(minY, s.y);
    maxY = Math.max(maxY, s.y);
  }
  if (!Number.isFinite(minX)) return plan;
  const ax = origin.h === "left" ? minX : origin.h === "right" ? maxX : (minX + maxX) / 2;
  const ay = origin.v === "top" ? minY : origin.v === "bottom" ? maxY : (minY + maxY) / 2;
  return { ...plan, stitches: plan.stitches.map((s) => ({ ...s, x: s.x - ax, y: s.y - ay })) };
}

const ICON_W = 48;
const ICON_H = 38;
const ICON_STRIDE = ICON_W / 8;

/** The blank 48x38 PEC thumbnail: an empty rounded frame (same bytes pyembroidery/stitchjs write). */
function blankIcon(): Uint8Array {
  const g = new Uint8Array(ICON_STRIDE * ICON_H);
  const set = (x: number, y: number) => {
    g[y * ICON_STRIDE + (x >> 3)] |= 1 << (x & 7);
  };
  // top/bottom edges x 4..43 at rows 1 and 36; chamfers at rows 2-3 / 34-35; straight sides x=1 and x=46.
  for (let x = 4; x <= 43; x++) {
    set(x, 1);
    set(x, 36);
  }
  const chamfer: [number, number, number][] = [
    [2, 3, 44],
    [3, 2, 45],
    [34, 2, 45],
    [35, 3, 44],
  ];
  for (const [y, l, r] of chamfer) {
    set(l, y);
    set(r, y);
  }
  for (let y = 4; y <= 33; y++) {
    set(1, y);
    set(46, y);
  }
  return g;
}

function drawIcon(points: readonly [number, number][], bounds: { minX: number; minY: number; maxX: number; maxY: number }, buffer: number): Uint8Array {
  const g = blankIcon();
  const w = Math.max(bounds.maxX - bounds.minX, 1e-6);
  const h = Math.max(bounds.maxY - bounds.minY, 1e-6);
  const scale = Math.min((ICON_W - buffer) / w, (ICON_H - buffer) / h);
  const tx = ICON_W / 2 - ((bounds.minX + bounds.maxX) / 2) * scale;
  const ty = ICON_H / 2 - ((bounds.minY + bounds.maxY) / 2) * scale;
  const mark = (x: number, y: number) => {
    const ix = Math.floor(x * scale + tx);
    const iy = Math.floor(y * scale + ty);
    if (ix < 2 || ix > 45 || iy < 4 || iy > 33) return; // stay inside the frame
    g[iy * ICON_STRIDE + (ix >> 3)] |= 1 << (ix & 7);
  };
  let prev: [number, number] | null = null;
  for (const p of points) {
    if (prev) {
      const steps = Math.max(1, Math.ceil(Math.hypot(p[0] - prev[0], p[1] - prev[1]) * scale));
      for (let i = 1; i <= steps; i++) mark(prev[0] + ((p[0] - prev[0]) * i) / steps, prev[1] + ((p[1] - prev[1]) * i) / steps);
    } else mark(p[0], p[1]);
    prev = p;
  }
  return g;
}

export interface WritePesOptions {
  /** Name shown on the machine (first 8 chars are used; the rest is dropped). */
  label?: string;
}

const MASK7 = 0b01111111;
const FLAG_LONG = 0x8000;
const JUMP_FLAG = 0x1000;
const TRIM_FLAG = 0x2000;

class Bytes {
  readonly data: number[] = [];
  byte(...b: number[]) {
    for (const v of b) this.data.push(v & 0xff);
  }
  str(s: string) {
    for (const c of s) this.data.push(c.charCodeAt(0) & 0xff);
  }
  i16le(v: number) {
    this.byte(v, v >> 8);
  }
  /** 16-bit big-endian word. */
  i16be(v: number) {
    this.byte(v >> 8, v);
  }
  fill(v: number, n: number) {
    for (let i = 0; i < n; i++) this.data.push(v);
  }
  i32le(v: number) {
    this.byte(v, v >> 8, v >> 16, v >> 24);
  }
  f32le(v: number) {
    const b = new Uint8Array(new Float32Array([v]).buffer);
    this.byte(...b);
  }
  /** Length-prefixed (16-bit) ASCII string, as in the PES section names. */
  str16(s: string) {
    this.i16le(s.length);
    this.str(s);
  }
  patch16(at: number, v: number) {
    this.data[at] = v & 0xff;
    this.data[at + 1] = (v >> 8) & 0xff;
  }
  patch32(at: number, v: number) {
    for (let k = 0; k < 4; k++) this.data[at + k] = (v >> (8 * k)) & 0xff;
  }
}

/**
 * The PES design section (version 1): `CEmbOne` (transform + size) and `CSewSeg` (the stitches as
 * segments: stitch runs flag 0, jumps flag 1, each with its PEC colour index, then the colour log).
 * Embroidery software (Wilcom, Hatch, PE-Design) reads this section; machines read the PEC block.
 * Layout follows pyembroidery's PesWriter `write_version_1` (MIT).
 */
function writePesSection(out: Bytes, plan: StitchPlan, pecIndices: number[]) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of plan.stitches) {
    if (s.type !== "stitch") continue;
    minX = Math.min(minX, s.x);
    maxX = Math.max(maxX, s.x);
    minY = Math.min(minY, s.y);
    maxY = Math.max(maxY, s.y);
  }
  const u = (mm: number) => mm * 10; // 0.1 mm
  const width = u(maxX - minX);
  const height = u(maxY - minY);

  out.i16le(1); // scale to fit
  out.i16le(1); // hoop 130 x 180
  out.i16le(1); // one block object
  out.i16le(0xffff);
  out.i16le(0x0000);

  // ---- CEmbOne ----
  out.str16("CEmbOne");
  out.fill(0, 16); // two empty bounding boxes (8 x int16)
  const hoopW = 1300;
  const hoopH = 1800;
  const transX = 350 + hoopW / 2 - width / 2;
  const transY = 100 + height + hoopH / 2 - height / 2;
  out.f32le(1);
  out.f32le(0);
  out.f32le(0);
  out.f32le(1);
  out.f32le(transX);
  out.f32le(transY);
  out.i16le(1);
  out.i16le(0);
  out.i16le(0);
  out.i16le(Math.trunc(width));
  out.i16le(Math.trunc(height));
  out.fill(0, 8);
  const sectionCountAt = out.data.length;
  out.i16le(0); // patched below
  out.i16le(0xffff);
  out.i16le(0x0000);

  // ---- CSewSeg ----
  out.str16("CSewSeg");
  const ax = minX;
  const ay = maxY; // pyembroidery: adjust by (left + cx, bottom + cy) = (minX, maxY)
  const colorLog: [number, number][] = [];
  let section = 0;
  let prevColor = -1;
  let block = 0;
  let color = pecIndices[0] ?? 0;
  let lastX = 0;
  let lastY = 0;
  let first = true;
  const emit = (pts: [number, number][], flag: number) => {
    if (!first) out.i16le(0x8003); // section end
    first = false;
    if (color !== prevColor) {
      colorLog.push([section, color]);
      prevColor = color;
    }
    out.i16le(flag);
    out.i16le(color);
    out.i16le(pts.length);
    for (const [x, y] of pts) {
      out.i16le(Math.trunc(u(x - ax)));
      out.i16le(Math.trunc(u(y - ay)));
    }
    section++;
  };
  const st = plan.stitches;
  let i = 0;
  while (i < st.length) {
    const t = st[i].type;
    if (t === "colorChange") {
      block++;
      color = pecIndices[Math.min(block, pecIndices.length - 1)] ?? color;
      i++;
      continue;
    }
    if (t === "stitch") {
      const pts: [number, number][] = [];
      while (i < st.length && st[i].type === "stitch") {
        pts.push([st[i].x, st[i].y]);
        lastX = st[i].x;
        lastY = st[i].y;
        i++;
      }
      emit(pts, 0);
    } else {
      // jump / trim run: from the last needle point to where the run ends
      let end = st[i];
      while (i < st.length && (st[i].type === "jump" || st[i].type === "trim")) end = st[i++];
      emit(
        [
          [lastX, lastY],
          [end.x, end.y],
        ],
        1,
      );
    }
  }
  out.i16le(colorLog.length);
  for (const [sec, c] of colorLog) {
    out.i16le(sec);
    out.i16le(c);
  }
  out.patch16(sectionCountAt, section);
  out.i16le(0x0000);
  out.i16le(0x0000); // no more blocks
}

function writeShort(out: Bytes, v: number) {
  out.byte(v & MASK7);
}
function writeLong(out: Bytes, v: number, flag: number) {
  const word = (v & 0x0fff) | FLAG_LONG | flag;
  out.byte(word >> 8, word);
}

/**
 * Write a PES (version 1, full: PES design section + PEC block) file with the design's real colours.
 *
 * Layout: `#PES0001`, PEC offset, the PES section (CEmbOne + CSewSeg, read by embroidery software
 * such as Wilcom), then a PEC block (read by machines): label, the per-block palette indices
 * (nearest of the 64 Brother PEC colours, by CIEDE2000), stitch stream, then one 48x38 thumbnail
 * for the whole design plus one per colour block.
 *
 * The stitch block starts with a 20-byte header: `00 00`, 3-byte block length, `31 ff f0`, width,
 * height, `0x1e0`, `0x1b0` (all little-endian 16-bit), then two big-endian words
 * `0x9000 | -minX` and `0x9000 | -minY` (0.1 mm). Stitch bytes follow at +20.
 *
 * The plan's coordinates are written as-is (0.1 mm units), so call `applyOrigin` first. Stitch
 * deltas up to +-204.7 mm are representable; `validatePlan` keeps jumps below that.
 */
export function writePes(plan: StitchPlan, options: WritePesOptions = {}): Uint8Array {
  const blocks = colorBlocks(plan);
  if (blocks.length === 0 || plan.stitches.every((s) => s.type !== "stitch")) {
    throw new Error("Nothing to export: the design has no stitches.");
  }
  if (blocks.length > 255) throw new Error("Too many colour changes for PES (max 255 colours).");

  // The colour list: one PEC slot per colour block (blocks are in thread-index order of appearance).
  const pecIndices = blocks.map((b) => nearestPecIndex(plan.threads[b.threadIndex].hex));

  const out = new Bytes();
  out.str("#PES0001");
  out.i32le(0); // PEC block offset, patched below
  writePesSection(out, plan, pecIndices);
  out.patch32(8, out.data.length);

  // ---- PEC header (512 bytes) ----
  const label = (options.label ?? "Lilo").replace(/\.[^.]*$/, "").replace(/[^\x20-\x7e]/g, "_").slice(0, 8);
  out.str("LA:" + label.padEnd(16, " ") + "\r");
  out.fill(0x20, 12);
  out.byte(0xff, 0x00, ICON_STRIDE, ICON_H);
  out.fill(0x20, 12);
  out.byte(pecIndices.length - 1, ...pecIndices);
  out.fill(0x20, 463 - pecIndices.length);

  // ---- stitch block ----
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of plan.stitches) {
    if (s.type !== "stitch") continue;
    minX = Math.min(minX, s.x);
    maxX = Math.max(maxX, s.x);
    minY = Math.min(minY, s.y);
    maxY = Math.max(maxY, s.y);
  }
  const blockStart = out.data.length;
  out.byte(0, 0);
  out.byte(0, 0, 0); // graphics offset, patched below
  out.byte(0x31, 0xff, 0xf0);
  out.i16le(Math.round((maxX - minX) * 10));
  out.i16le(Math.round((maxY - minY) * 10));
  out.i16le(0x1e0);
  out.i16le(0x1b0);
  // Two big-endian words the machine reads as the design's offset from the hoop centre:
  // 0x9000 | (-min in 0.1 mm & 0xfff). Without them the stitch stream starts 4 bytes too early.
  out.i16be(0x9000 | (-Math.round(minX * 10) & 0x0fff));
  out.i16be(0x9000 | (-Math.round(minY * 10) & 0x0fff));

  let colorTwo = true;
  let xx = 0;
  let yy = 0;
  for (const s of plan.stitches) {
    if (s.type === "colorChange") {
      out.byte(0xfe, 0xb0, colorTwo ? 2 : 1);
      colorTwo = !colorTwo;
      continue;
    }
    const dx = Math.round(s.x * 10) - xx;
    const dy = Math.round(s.y * 10) - yy;
    if (Math.abs(dx) > 2047 || Math.abs(dy) > 2047) {
      throw new Error(`Move of ${(Math.max(Math.abs(dx), Math.abs(dy)) / 10).toFixed(1)} mm exceeds the PES limit; run validatePlan first.`);
    }
    xx += dx;
    yy += dy;
    if (s.type === "stitch") {
      if (dx >= -64 && dx <= 63 && dy >= -64 && dy <= 63) {
        writeShort(out, dx);
        writeShort(out, dy);
      } else {
        writeLong(out, dx, 0);
        writeLong(out, dy, 0);
      }
    } else {
      const flag = s.type === "trim" ? TRIM_FLAG : JUMP_FLAG;
      writeLong(out, dx, flag);
      writeLong(out, dy, flag);
    }
  }
  out.byte(0xff);
  const blockLength = out.data.length - blockStart;
  out.data[blockStart + 2] = blockLength & 0xff;
  out.data[blockStart + 3] = (blockLength >> 8) & 0xff;
  out.data[blockStart + 4] = (blockLength >> 16) & 0xff;

  // ---- thumbnails: whole design, then one per colour block ----
  const bounds = { minX, minY, maxX, maxY };
  const needle = (list: readonly PlanStitch[]): [number, number][] =>
    list.filter((s) => s.type === "stitch").map((s) => [s.x, s.y]);
  out.data.push(...drawIcon(needle(plan.stitches), bounds, 4));
  for (const b of blocks) out.data.push(...drawIcon(needle(plan.stitches.slice(b.start, b.end)), bounds, 5));

  return Uint8Array.from(out.data);
}
