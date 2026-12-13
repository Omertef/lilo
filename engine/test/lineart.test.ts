import { describe, expect, it } from "vitest";
import { autoDigitize, autoDigitizeLineArt, looksLikeLineArt } from "../src/autodigitize";
import { initVtracerNode } from "../src/node";
import { designToStitchPlan, planStats, validatePlan } from "../src/stitch";
import { badge, kLogo, thinLines } from "./fixtures/fixtures";

describe("line art", () => {
  it("detects line drawings and leaves colour logos alone", () => {
    expect(looksLikeLineArt(thinLines())).toBe(true);
    expect(looksLikeLineArt(kLogo())).toBe(false);
    expect(looksLikeLineArt(badge())).toBe(false);
  });

  it("sews only runs, in one thread, at the requested size", () => {
    const r = autoDigitizeLineArt(thinLines(), { widthMm: 80 });
    const kinds = new Set(r.design.objects.map((o) => o.kind));
    expect([...kinds]).toEqual(["run"]);
    expect(r.design.threads).toHaveLength(1);
    // three separate strokes: wave, circle, diagonal -> at most a few paths
    expect(r.design.objects.length).toBeGreaterThanOrEqual(3);
    expect(r.design.objects.length).toBeLessThanOrEqual(6);
    const { plan } = validatePlan(designToStitchPlan(r.design), r.design.hoop);
    const xs = plan.stitches.map((s) => s.x);
    const w = Math.max(...xs) - Math.min(...xs);
    expect(w).toBeGreaterThan(76);
    expect(w).toBeLessThan(84);
  });

  it("triple run sews each line three times", () => {
    const single = autoDigitizeLineArt(thinLines(), { widthMm: 80, runType: "single" });
    const triple = autoDigitizeLineArt(thinLines(), { widthMm: 80, runType: "triple" });
    const n = (d: typeof single.design) => planStats(validatePlan(designToStitchPlan(d), d.hoop).plan).stitchCount;
    expect(triple.design.objects.every((o) => o.kind === "run" && o.params.repeats === 3)).toBe(true);
    expect(n(triple.design)).toBeGreaterThan(2.5 * n(single.design));
  });

  it("style option routes autoDigitize; unset keeps the colour pipeline", async () => {
    await initVtracerNode();
    const line = await autoDigitize(thinLines(), { style: "auto", widthMm: 80 });
    expect(line.design.objects.every((o) => o.kind === "run")).toBe(true);
    const colour = await autoDigitize(kLogo(), { style: "auto", widthMm: 80 });
    expect(colour.design.objects.some((o) => o.kind !== "run")).toBe(true);
    const classic = await autoDigitize(thinLines(), { widthMm: 80 });
    expect(classic.svg.length).toBeGreaterThan(0); // traced by vtracer, not the line-art path
  });
});
