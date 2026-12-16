import { describe, expect, it } from "vitest";
import { writeDst, readDst } from "./dst";
import {
  FormatError,
  planToPattern,
  readEmbroidery,
  writeEmbroidery,
} from "./index";
import { readSew, SEW_COLORS, writeSew } from "./sew";
import { encodeMon, readTap, writeMon, writeTap } from "./tap";
import { islandsPlan, samplePlan } from "./test-plans";
import type { EmbPattern } from "./types";

const u16 = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8);
const text = (b: Uint8Array, at: number, n: number) =>
  String.fromCharCode(...b.subarray(at, at + n));
const needles = (p: EmbPattern) =>
  p.stitches
    .filter((s) => s.cmd === "stitch")
    .map((s) => [Math.round(s.x) || 0, Math.round(s.y) || 0]);
const sample = () => planToPattern(samplePlan(), "sample");
const islands = () => planToPattern(islandsPlan(), "islands");

function colours(n: number): EmbPattern {
  const stitches: EmbPattern["stitches"] = [];
  const threads: EmbPattern["threads"] = [];
  for (let i = 0; i < n; i++) {
    threads.push({ hex: i % 2 ? "#ff0000" : "#000000" });
    for (let k = 0; k < 4; k++)
      stitches.push({ x: i * 20 + k * 5, y: k * 3, cmd: "stitch" });
    if (i < n - 1) stitches.push({ x: i * 20 + 15, y: 9, cmd: "colorChange" });
  }
  stitches.push({ x: (n - 1) * 20 + 15, y: 9, cmd: "end" });
  return { stitches, threads, name: "c" };
}

describe("TAP (Happy)", () => {
  it("is the DST body without its 512-byte header", () => {
    for (const p of [sample(), islands()]) {
      const dst = writeDst(p);
      expect([...writeTap(p)]).toEqual([...dst.subarray(512)]);
    }
  });
  it("reads back the same needle positions as the DST", () => {
    const p = islands();
    expect(needles(readTap(writeTap(p)))).toEqual(
      needles(readDst(writeDst(p))),
    );
    const r = readEmbroidery(writeEmbroidery(islandsPlan(), "tap"), "tap");
    expect(r.plan.stitches.some((s) => s.type === "stitch")).toBe(true);
  });
});

describe("MON (Happy TAP summary)", () => {
  // values of a real Wilcom export (Naruto leaf village): its MON bytes are checked below
  const mon = encodeMon({
    name: "Naruto leaf village",
    stitches: 10089,
    colorChanges: 1,
    ax: 95,
    ay: -368,
    plusX: 922,
    minusX: 3,
    plusY: 2,
    minusY: 423,
  });
  it("is 1 KB with the binary header Wilcom writes", () => {
    expect(mon.length).toBe(1024);
    expect(text(mon, 0, 12)).toBe("NARUTO LTAP2");
    expect(mon[12]).toBe(28);
    expect(text(mon, 13, 29)).toBe("NARUTO LEAF VILLAGE         $");
    expect([...mon.subarray(0x2e, 0x45)]).toEqual([
      0x69, 0x27, 0, 0, 0x01, 0, 0x5f, 0, 0x90, 0xfe, 0x9a, 0x03, 0x03, 0, 0x02,
      0, 0xa7, 0x01, 0x9d, 0x03, 0xa9, 0x01, 0x01,
    ]);
    expect(mon[0x80]).toBe(0x40);
  });
  it("repeats the values as text slots", () => {
    expect(text(mon, 0x100, 9)).toBe("NARUTO L$");
    expect(text(mon, 0x110, 7)).toBe(" 10089$");
    expect(text(mon, 0x118, 4)).toBe("  1$");
    expect(text(mon, 0x120, 7)).toBe("   9.5$");
    expect(text(mon, 0x128, 7)).toBe("- 36.8$");
    expect(text(mon, 0x140, 7)).toBe("  92.2$");
    expect(text(mon, 0x148, 7)).toBe("- 42.3$");
    expect(text(mon, 0x150, 8)).toBe("HAPPY$  ");
  });
  it("is written from a design with the DST header's numbers", () => {
    const p = islands();
    const m = writeMon(p);
    const head = new TextDecoder("latin1").decode(writeDst(p).subarray(0, 512));
    const st = Number(/ST:\s*(\d+)/.exec(head)![1]);
    expect(m[0x2e] | (m[0x2f] << 8)).toBe(st);
    expect(writeEmbroidery(islandsPlan(), "mon").length).toBe(1024);
  });
});

describe("SEW (Janome)", () => {
  it("round-trips every needle position and colour change", () => {
    for (const p of [sample(), islands(), colours(5)]) {
      const want = needles(p);
      const back = readSew(writeSew(p));
      expect(needles(back), p.name).toEqual(want);
      const cc = (q: EmbPattern) =>
        q.stitches.filter((s) => s.cmd === "colorChange").length;
      expect(cc(back)).toBe(cc(p));
    }
  });
  it("writes Wilcom's header layout", () => {
    const b = writeSew(colours(3));
    expect(u16(b, 0)).toBe(3);
    expect([u16(b, 2), u16(b, 4), u16(b, 6)]).toEqual([1, 10, 1]); // black, red, black in the SEW palette
    for (let i = 0; i < 12; i++) expect(u16(b, 0x1a + 2 * i)).toBe(8);
    expect([b[0x4a], b[0x4b]]).toEqual([6, 32]); // whole-design preview 48 x 32
    expect([b[0x10c], b[0x10d]]).toEqual([3, 22]); // first per-colour preview 24 x 22
    expect([b[0x43c], b[0x43d]]).toEqual([8, 48]); // first per-colour preview 64 x 48
    expect([b[0x1d78], b[0x1d79], b[0x1d7a], b[0x1d7b]]).toEqual([
      0x80, 0x02, 90, 0xce,
    ]); // origin legs (9, -5 mm)
    expect([b[b.length - 2], b[b.length - 1]]).toEqual([0x80, 0x10]);
  });
  it("stores, per colour block, the number of 2-byte words of its stitch data", () => {
    const b = writeSew(islands());
    const n = u16(b, 0);
    let words = 0;
    for (let i = 0; i < n; i++) words += u16(b, 0x32 + 2 * i);
    expect(words * 2).toBe(b.length - 0x1d78 - 2); // everything but the end code
  });
  it("snaps colours to the Janome SEW palette", () => {
    expect(SEW_COLORS).toHaveLength(79);
    const back = readSew(writeSew(colours(2)));
    expect(back.threads.map((t) => t.name)).toEqual(["Black", "Red"]);
  });
  it("refuses more than 12 colour blocks", () => {
    expect(() => writeSew(colours(13))).toThrow(FormatError);
  });
  it("is offered by the generic writer and reader", () => {
    const bytes = writeEmbroidery(samplePlan(), "sew");
    const r = readEmbroidery(bytes, "sew");
    expect(r.plan.stitches.some((s) => s.type === "stitch")).toBe(true);
  });
});
