/**
 * Happy TAP + MON.
 *
 * TAP is a Tajima DST without its 512-byte header (checked byte for byte against Wilcom's TAP and
 * DST exports of the same designs). MON is the 1 KB summary Happy machines show next to it: the
 * DST header values in binary and as text. Layout taken from Wilcom EmbroideryStudio's MON files:
 *   0x00  8-char upper-case name, "TAP2", name length (28), 28-char upper-case name, "$"
 *   0x2E  u32 stitch count, u16 colour changes, i16 AX, i16 AY (end point, 0.1 mm, +y up),
 *         u16 +X, -X, +Y, -Y (extents), u16 width, height, u8 1
 *   0x80  0x40
 *   0x100 text slots of 8 bytes, each ending in "$": name, stitches, colour changes, AX, AY,
 *         width, height (mm), +X, -Y (mm), "HAPPY"
 */
import { ByteWriter, FormatError } from "./io";
import { bounds, countCmd } from "./pattern";
import { readDst, writeDst } from "./dst";
import { transcode } from "./transcode";
import type { EmbPattern } from "./types";

const DST_HEADER = 512;

export function writeTap(pattern: EmbPattern): Uint8Array {
  const dst = writeDst(pattern);
  let end = dst.length;
  if (dst[end - 1] === 0x1a) end--; // Wilcom's DST has a trailing EOF byte that its TAP drops
  return dst.slice(DST_HEADER, end);
}

export function readTap(bytes: Uint8Array): EmbPattern {
  if (bytes.length < 3)
    throw new FormatError("This is too small to be a TAP file.");
  const withHeader = new Uint8Array(DST_HEADER + bytes.length);
  withHeader.fill(0x20, 0, DST_HEADER);
  withHeader.set(new TextEncoder().encode("LA:\r"), 0);
  withHeader.set(bytes, DST_HEADER);
  const p = readDst(withHeader);
  delete p.name;
  return p;
}

const mm = (v: number) =>
  (v < 0 ? "-" : " ") + (Math.abs(v) / 10).toFixed(1).padStart(5, " ");

/** The numbers a MON stores: those of the matching DST header (0.1 mm). */
export interface MonValues {
  name: string;
  stitches: number;
  colorChanges: number;
  ax: number;
  ay: number;
  plusX: number;
  minusX: number;
  plusY: number;
  minusY: number;
}

export function writeMon(pattern: EmbPattern): Uint8Array {
  // same numbers as the DST/TAP written from this pattern
  const p = transcode(pattern, {
    maxStitch: 121,
    maxJump: 121,
    fullJump: false,
    threadChange: "colorChange",
  });
  const b = bounds(p);
  const last = p.stitches[p.stitches.length - 1];
  const ax = last ? Math.trunc(last.x) : 0;
  const ay = last ? -Math.trunc(last.y) : 0;
  const st = p.stitches.length; // as in writeDst's ST: field
  const co = countCmd(p, "colorChange");
  const plusX = Math.abs(b.maxX);
  const minusX = Math.abs(b.minX);
  const plusY = Math.abs(b.maxY); // as in writeDst's +Y:/-Y: fields
  const minusY = Math.abs(b.minY);
  return encodeMon({
    name: p.name ?? "Untitled",
    stitches: st,
    colorChanges: co,
    ax,
    ay,
    plusX,
    minusX,
    plusY,
    minusY,
  });
}

export function encodeMon(v: MonValues): Uint8Array {
  const {
    stitches: st,
    colorChanges: co,
    ax,
    ay,
    plusX,
    minusX,
    plusY,
    minusY,
  } = v;
  const width = plusX + minusX;
  const height = plusY + minusY;
  const name = v.name.toUpperCase().replace(/[^\x20-\x7e]/g, "_");

  const out = new ByteWriter();
  out.ascii(name.slice(0, 8).padEnd(8, " "));
  out.ascii("TAP2");
  out.u8(28);
  out.ascii(name.slice(0, 28).padEnd(28, " "));
  out.ascii("$");
  out.padTo(0x2e, 0);
  out.u32le(st);
  out.u16le(co);
  out.u16le(ax);
  out.u16le(ay);
  out.u16le(plusX);
  out.u16le(minusX);
  out.u16le(plusY);
  out.u16le(minusY);
  out.u16le(width);
  out.u16le(height);
  out.u8(1);
  out.padTo(0x80, 0);
  out.u8(0x40);
  out.padTo(0x100, 0);
  const slot = (s: string) => {
    const start = out.length;
    out.ascii(s + "$");
    out.padTo(start + 8, 0);
  };
  slot(name.slice(0, 8).padEnd(8, " ").slice(0, 8));
  out.padTo(0x110, 0);
  slot(String(st).padStart(6, " "));
  slot(String(co).padStart(3, " "));
  out.padTo(0x120, 0);
  slot(mm(ax));
  slot(mm(ay));
  slot(mm(width));
  slot(mm(height));
  slot(mm(plusX));
  slot(mm(-minusY));
  out.ascii("HAPPY$  ");
  out.padTo(1024, 0);
  return out.done();
}
