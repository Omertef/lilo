import { hexToRgb } from "../color";
import { DESIGN_VERSION, DEFAULT_HOOP, type Design, type RunObject, type Pt } from "../model";
import { DEFAULT_CATALOGUE_ID, getCatalogue, nearestThread, toDesignThread, type ThreadEntry } from "../threads";
import type { AutoDigitizeResult, ImageDataLike, PaletteChip } from "./types";
import type { UnitsToMm } from "./cleanup";

/**
 * Line-art digitizing: a drawing made of lines (ink sketch, coloring page, outline logo) becomes
 * running stitches along the centre of every line. No fills, no satin.
 *
 *   grey -> threshold (Otsu) -> remove specks -> thin to a 1 px skeleton (Zhang-Suen)
 *   -> graph (junctions, ends, edges) -> prune spurs -> smooth + simplify in mm
 *   -> sewing order: walk the graph, retrace sewn lines to reach the next unsewn one when that is
 *      short, otherwise jump (trim) -> one run object per continuous path.
 */

export type LineRunType = "single" | "triple";

export interface LineArtOptions {
  /** Finished size (mm). One side: the other follows the aspect ratio. Neither: longest side 100 mm. */
  widthMm?: number;
  heightMm?: number;
  /** single = 1 pass, triple = bean stitch (forward-back-forward), bolder line. Default single. */
  runType: LineRunType;
  /** Stitch length (mm). Default 2.0 (detail follows curves well; 2.5 is faster on smooth art). */
  stitchLengthMm: number;
  /** 0-255 luminance cut; null = automatic (Otsu). Pixels darker than this are line. */
  threshold: number | null;
  /** Dead-end branches shorter than this (mm) are removed (noise, line-end blobs). Default 0.8. */
  pruneMm: number;
  /** Max distance (mm) sewn twice to reach the next line instead of a jump + trim. Default 12. */
  maxRetraceMm: number;
  /** Paths shorter than this (mm) are dropped. Default 0.6. */
  minPathMm: number;
  /** How far the stitched line may leave the drawn centre (mm). Default 0.12. */
  simplifyMm: number;
  /** Thread catalogue; the line colour snaps to its nearest thread. */
  catalogueId?: string;
  threads?: ThreadEntry[];
}

export const DEFAULT_LINEART_OPTIONS: LineArtOptions = {
  runType: "single",
  stitchLengthMm: 2.0,
  threshold: null,
  pruneMm: 0.8,
  maxRetraceMm: 12,
  minPathMm: 0.6,
  simplifyMm: 0.12,
};

// ---------------------------------------------------------------- raster stages

/** Bilinear resample of the luminance so thin lines are several pixels wide before thinning. */
function luminance(img: ImageDataLike, scale: number): { w: number; h: number; g: Float32Array; rgb: Float32Array } {
  const sw = img.width;
  const sh = img.height;
  const w = Math.max(1, Math.round(sw * scale));
  const h = Math.max(1, Math.round(sh * scale));
  const g = new Float32Array(w * h);
  const rgb = new Float32Array(w * h * 3);
  const d = img.data;
  const px = (x: number, y: number, c: number) => {
    const i = (y * sw + x) * 4;
    const a = d[i + 3] / 255; // transparent = white paper
    return d[i + c] * a + 255 * (1 - a);
  };
  for (let y = 0; y < h; y++) {
    const fy = Math.min(sh - 1, Math.max(0, (y + 0.5) / scale - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(sw - 1, Math.max(0, (x + 0.5) / scale - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const tx = fx - x0;
      const o = y * w + x;
      for (let c = 0; c < 3; c++) {
        const v =
          (px(x0, y0, c) * (1 - tx) + px(x1, y0, c) * tx) * (1 - ty) + (px(x0, y1, c) * (1 - tx) + px(x1, y1, c) * tx) * ty;
        rgb[o * 3 + c] = v;
      }
      g[o] = 0.299 * rgb[o * 3] + 0.587 * rgb[o * 3 + 1] + 0.114 * rgb[o * 3 + 2];
    }
  }
  return { w, h, g, rgb };
}

function otsu(g: Float32Array): number {
  const hist = new Float64Array(256);
  for (const v of g) hist[Math.max(0, Math.min(255, Math.round(v)))]++;
  const total = g.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let thr = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) {
      best = between;
      thr = t;
    }
  }
  return thr;
}

/** Removes 8-connected foreground components smaller than `minPx`. */
function removeSpecks(m: Uint8Array, w: number, h: number, minPx: number): void {
  const seen = new Uint8Array(w * h);
  const stack: number[] = [];
  const comp: number[] = [];
  for (let s = 0; s < w * h; s++) {
    if (!m[s] || seen[s]) continue;
    comp.length = 0;
    stack.push(s);
    seen[s] = 1;
    while (stack.length) {
      const p = stack.pop()!;
      comp.push(p);
      const x = p % w;
      const y = (p / w) | 0;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const q = ny * w + nx;
          if (m[q] && !seen[q]) {
            seen[q] = 1;
            stack.push(q);
          }
        }
    }
    if (comp.length < minPx) for (const p of comp) m[p] = 0;
  }
}

/** Fills background holes smaller than `maxPx` (pin-holes inside thick strokes give fake loops). */
function fillPinholes(m: Uint8Array, w: number, h: number, maxPx: number): void {
  const inv = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) inv[i] = m[i] ? 0 : 1;
  const seen = new Uint8Array(w * h);
  const stack: number[] = [];
  const comp: number[] = [];
  for (let s = 0; s < w * h; s++) {
    if (!inv[s] || seen[s]) continue;
    comp.length = 0;
    let touchesEdge = false;
    stack.push(s);
    seen[s] = 1;
    while (stack.length) {
      const p = stack.pop()!;
      comp.push(p);
      const x = p % w;
      const y = (p / w) | 0;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) touchesEdge = true;
      const nb = [p - 1, p + 1, p - w, p + w];
      const ok = [x > 0, x < w - 1, y > 0, y < h - 1];
      for (let k = 0; k < 4; k++) {
        const q = nb[k];
        if (ok[k] && inv[q] && !seen[q]) {
          seen[q] = 1;
          stack.push(q);
        }
      }
    }
    if (!touchesEdge && comp.length <= maxPx) for (const p of comp) m[p] = 1;
  }
}

/** Zhang-Suen thinning, in place. */
function thin(m: Uint8Array, w: number, h: number): void {
  const del: number[] = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (let step = 0; step < 2; step++) {
      del.length = 0;
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          const i = y * w + x;
          if (!m[i]) continue;
          const p2 = m[i - w], p3 = m[i - w + 1], p4 = m[i + 1], p5 = m[i + w + 1];
          const p6 = m[i + w], p7 = m[i + w - 1], p8 = m[i - 1], p9 = m[i - w - 1];
          const b = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (b < 2 || b > 6) continue;
          const seq = [p2, p3, p4, p5, p6, p7, p8, p9, p2];
          let a = 0;
          for (let k = 0; k < 8; k++) if (!seq[k] && seq[k + 1]) a++;
          if (a !== 1) continue;
          if (step === 0 ? p2 * p4 * p6 || p4 * p6 * p8 : p2 * p4 * p8 || p2 * p6 * p8) continue;
          del.push(i);
        }
      }
      if (del.length) changed = true;
      for (const i of del) m[i] = 0;
    }
  }
  // Remove staircase corners (a pixel whose two 4-neighbours at a right angle are both set) so
  // every pixel of a line has exactly two neighbours.
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (!m[i]) continue;
      const n = m[i - w], s = m[i + w], e = m[i + 1], wv = m[i - 1];
      const corner = (n && e && !m[i + w - 1]) || (e && s && !m[i - w - 1]) || (s && wv && !m[i - w + 1]) || (wv && n && !m[i + w + 1]);
      if (!corner) continue;
      let cnt = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if ((dx || dy) && m[i + dy * w + dx]) cnt++;
      if (cnt === 2) m[i] = 0;
    }
}

// ---------------------------------------------------------------- skeleton graph

interface Edge {
  a: number; // node ids
  b: number;
  px: number[]; // pixel indices a -> b (inclusive of both node pixels)
  len: number; // mm
  removed?: boolean;
}

function neighbours(m: Uint8Array, w: number, h: number, i: number, out: number[]): number[] {
  out.length = 0;
  const x = i % w;
  const y = (i / w) | 0;
  for (let dy = -1; dy <= 1; dy++)
    for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const q = ny * w + nx;
      if (m[q]) out.push(q);
    }
  return out;
}

function buildGraph(m: Uint8Array, w: number, h: number, mmPerPx: number) {
  const nb: number[] = [];
  const deg = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) if (m[i]) deg[i] = neighbours(m, w, h, i, nb).length;
  // nodes: pixels with degree != 2; adjacent junction pixels merged into one node
  const nodeOf = new Int32Array(w * h).fill(-1);
  const nodePx: number[][] = [];
  for (let i = 0; i < w * h; i++) {
    if (!m[i] || deg[i] === 2 || nodeOf[i] >= 0) continue;
    const id = nodePx.length;
    const cluster: number[] = [];
    const st = [i];
    nodeOf[i] = id;
    while (st.length) {
      const p = st.pop()!;
      cluster.push(p);
      if (deg[p] > 2)
        for (const q of neighbours(m, w, h, p, [])) if (deg[q] > 2 && nodeOf[q] < 0) {
          nodeOf[q] = id;
          st.push(q);
        }
    }
    nodePx.push(cluster);
  }
  const edges: Edge[] = [];
  const visited = new Uint8Array(w * h);
  const dist = (p: number, q: number) => Math.hypot((p % w) - (q % w), ((p / w) | 0) - ((q / w) | 0));
  const walk = (start: number, first: number, startNode: number) => {
    const px = [start, first];
    let prev = start;
    let cur = first;
    while (nodeOf[cur] < 0) {
      visited[cur] = 1;
      const ns = neighbours(m, w, h, cur, nb).filter((q) => q !== prev && !(nodeOf[q] === startNode && px.length === 2 && q !== start && false));
      // degree-2 pixel: exactly one way forward (prefer unvisited)
      let next = ns.find((q) => !visited[q] && nodeOf[q] < 0) ?? ns.find((q) => nodeOf[q] >= 0);
      if (next === undefined) break;
      px.push(next);
      prev = cur;
      cur = next;
    }
    let len = 0;
    for (let k = 1; k < px.length; k++) len += dist(px[k - 1], px[k]);
    const endNode = nodeOf[cur] >= 0 ? nodeOf[cur] : -1;
    return { px, len: len * mmPerPx, endNode };
  };
  for (let n = 0; n < nodePx.length; n++) {
    for (const p of nodePx[n]) {
      for (const q of neighbours(m, w, h, p, [])) {
        if (nodeOf[q] === n) continue;
        if (nodeOf[q] >= 0) {
          // node touching node directly
          if (nodeOf[q] > n) edges.push({ a: n, b: nodeOf[q], px: [p, q], len: dist(p, q) * mmPerPx });
          continue;
        }
        if (visited[q]) continue;
        const r = walk(p, q, n);
        if (r.endNode < 0) continue;
        edges.push({ a: n, b: r.endNode, px: r.px, len: r.len });
      }
    }
  }
  // closed loops with no node at all (an "O"): make a node on them
  for (let i = 0; i < w * h; i++) {
    if (!m[i] || visited[i] || nodeOf[i] >= 0 || deg[i] !== 2) continue;
    const id = nodePx.length;
    nodePx.push([i]);
    nodeOf[i] = id;
    const first = neighbours(m, w, h, i, nb)[0];
    const r = walk(i, first, id);
    edges.push({ a: id, b: id, px: r.px, len: r.len });
  }
  return { nodePx, edges };
}

function pruneSpurs(nodeCount: number, edges: Edge[], maxMm: number): void {
  for (let pass = 0; pass < 3; pass++) {
    const deg = new Int32Array(nodeCount);
    for (const e of edges) if (!e.removed) {
      deg[e.a]++;
      deg[e.b]++;
    }
    let any = false;
    for (const e of edges) {
      if (e.removed || e.a === e.b) continue;
      const leafA = deg[e.a] === 1;
      const leafB = deg[e.b] === 1;
      // a spur: one end free, the other on a junction (3+); isolated short dashes are kept by minPathMm
      if (e.len < maxMm && ((leafA && deg[e.b] >= 3) || (leafB && deg[e.a] >= 3))) {
        e.removed = true;
        any = true;
        deg[e.a]--;
        deg[e.b]--;
      }
    }
    if (!any) break;
  }
}

// ---------------------------------------------------------------- geometry helpers

function smooth(pts: Pt[], passes: number, closed: boolean): Pt[] {
  let p = pts;
  for (let k = 0; k < passes; k++) {
    const q: Pt[] = p.map((v) => [v[0], v[1]] as Pt);
    for (let i = 0; i < p.length; i++) {
      if (!closed && (i === 0 || i === p.length - 1)) continue;
      const a = p[(i - 1 + p.length) % p.length];
      const b = p[(i + 1) % p.length];
      q[i] = [(a[0] + 2 * p[i][0] + b[0]) / 4, (a[1] + 2 * p[i][1] + b[1]) / 4];
    }
    p = q;
  }
  return p;
}

function rdp(pts: Pt[], tol: number): Pt[] {
  if (pts.length < 3) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const st: [number, number][] = [[0, pts.length - 1]];
  while (st.length) {
    const [s, e] = st.pop()!;
    const [ax, ay] = pts[s];
    const [bx, by] = pts[e];
    const dx = bx - ax;
    const dy = by - ay;
    const L = Math.hypot(dx, dy) || 1e-9;
    let best = -1;
    let bi = -1;
    for (let i = s + 1; i < e; i++) {
      const d = Math.abs((pts[i][0] - ax) * dy - (pts[i][1] - ay) * dx) / L;
      if (d > best) {
        best = d;
        bi = i;
      }
    }
    if (best > tol && bi > 0) {
      keep[bi] = 1;
      st.push([s, bi], [bi, e]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

const plen = (p: Pt[]) => {
  let s = 0;
  for (let i = 1; i < p.length; i++) s += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]);
  return s;
};

// ---------------------------------------------------------------- sewing order

interface GEdge {
  a: number;
  b: number;
  pts: Pt[]; // mm, a -> b
  len: number;
  sewn: boolean;
}

/**
 * Walks every edge once. When the current node has no unsewn edge left, travels back over already
 * sewn edges (shortest path) to the nearest node that has one, if that costs <= maxRetrace mm;
 * otherwise ends the path (the planner adds a jump + trim) and starts at the nearest free end.
 * Prefers starting at a dead end so a line is sewn in one go rather than from the middle.
 */
interface Seg {
  pts: Pt[];
  travel: boolean;
}

function sewOrder(nodePos: Pt[], edges: GEdge[], maxRetrace: number): Seg[][] {
  const adj: number[][] = nodePos.map(() => []);
  edges.forEach((e, i) => {
    adj[e.a].push(i);
    if (e.b !== e.a) adj[e.b].push(i);
  });
  const unsewnAt = (n: number) => adj[n].some((i) => !edges[i].sewn);
  const deg = (n: number) => adj[n].length;
  const paths: Seg[][] = [];
  let remaining = edges.length;
  let pos: Pt = [-1e6, -1e6]; // start near the top-left
  const d2 = (p: Pt, q: Pt) => (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2;

  const ptsFrom = (e: GEdge, from: number): Pt[] => (e.a === from ? e.pts : e.pts.slice().reverse());
  const other = (e: GEdge, n: number) => (e.a === n ? e.b : e.a);

  while (remaining > 0) {
    // start: nearest node with unsewn edges, odd-degree (dead end / branch) first
    let start = -1;
    let bestScore = Infinity;
    for (let n = 0; n < nodePos.length; n++) {
      if (!unsewnAt(n)) continue;
      const free = adj[n].filter((i) => !edges[i].sewn).length;
      const score = Math.sqrt(d2(nodePos[n], pos)) + (free % 2 === 1 ? 0 : 5) + (deg(n) === 1 ? -2 : 0);
      if (score < bestScore) {
        bestScore = score;
        start = n;
      }
    }
    const path: Seg[] = [];
    const push = (pts: Pt[], travel: boolean) => {
      const last = path[path.length - 1];
      if (last && last.travel === travel) for (let k = 1; k < pts.length; k++) last.pts.push(pts[k]);
      else path.push({ pts: pts.slice(), travel });
    };
    let cur = start;
    let heading: Pt | null = null;
    for (;;) {
      const free = adj[cur].filter((i) => !edges[i].sewn);
      if (free.length) {
        // continue as straight as possible
        let pick = free[0];
        if (heading && free.length > 1) {
          let best = -Infinity;
          for (const i of free) {
            const p = ptsFrom(edges[i], cur);
            const q = p[Math.min(p.length - 1, 3)];
            const v: Pt = [q[0] - p[0][0], q[1] - p[0][1]];
            const L = Math.hypot(v[0], v[1]) || 1;
            const dot = (v[0] * heading[0] + v[1] * heading[1]) / L;
            if (dot > best) {
              best = dot;
              pick = i;
            }
          }
        }
        const e = edges[pick];
        const seg = ptsFrom(e, cur);
        push(seg, false);
        e.sewn = true;
        remaining--;
        const n = seg.length;
        const a = seg[Math.max(0, n - 4)];
        const b = seg[n - 1];
        const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
        heading = [(b[0] - a[0]) / L, (b[1] - a[1]) / L];
        cur = other(e, cur);
        continue;
      }
      // dead end: Dijkstra over sewn edges to the nearest node with unsewn edges
      const dist = new Map<number, number>([[cur, 0]]);
      const via = new Map<number, number>();
      const open = new Set<number>([cur]);
      let target = -1;
      while (open.size) {
        let u = -1;
        let du = Infinity;
        for (const n of open) if (dist.get(n)! < du) {
          du = dist.get(n)!;
          u = n;
        }
        open.delete(u);
        if (du > maxRetrace) break;
        if (unsewnAt(u)) {
          target = u;
          break;
        }
        for (const i of adj[u]) {
          const e = edges[i];
          const v = other(e, u);
          const nd = du + e.len;
          if (nd < (dist.get(v) ?? Infinity)) {
            dist.set(v, nd);
            via.set(v, i);
            open.add(v);
          }
        }
      }
      if (target < 0) break;
      // retrace: rebuild route target <- ... <- cur, then append forward
      const route: number[] = [];
      for (let n = target; n !== cur; ) {
        const i = via.get(n)!;
        route.push(i);
        n = other(edges[i], n);
      }
      route.reverse();
      let n = cur;
      for (const i of route) {
        push(ptsFrom(edges[i], n), true);
        n = other(edges[i], n);
      }
      cur = target;
      heading = null;
    }
    if (path.length) {
      paths.push(path);
      const l = path[path.length - 1].pts;
      pos = l[l.length - 1];
    } else break;
  }
  return paths;
}

// ---------------------------------------------------------------- main

export function autoDigitizeLineArt(image: ImageDataLike, options: Partial<LineArtOptions> = {}): AutoDigitizeResult {
  const o: LineArtOptions = { ...DEFAULT_LINEART_OPTIONS, ...options };
  const threads = o.threads ?? getCatalogue(o.catalogueId || DEFAULT_CATALOGUE_ID).threads;

  // Work at a resolution where the lines are a few pixels wide: longest side ~1600 px.
  const longest = Math.max(image.width, image.height);
  const scale = Math.max(0.25, Math.min(4, 1600 / longest));
  const { w, h, g, rgb } = luminance(image, scale);

  // Threshold. Light lines on a dark page are inverted (decided by the border colour).
  let border = 0;
  let bn = 0;
  for (let x = 0; x < w; x++) {
    border += g[x] + g[(h - 1) * w + x];
    bn += 2;
  }
  for (let y = 0; y < h; y++) {
    border += g[y * w] + g[y * w + w - 1];
    bn += 2;
  }
  const darkPage = border / bn < 128;
  const thr = o.threshold ?? otsu(g);
  const m = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) m[i] = (darkPage ? g[i] > thr : g[i] < thr) ? 1 : 0;

  // line colour: the darker half of the line pixels (anti-aliased edges would grey it)
  const inkG: number[] = [];
  for (let i = 0; i < w * h; i++) if (m[i]) inkG.push(g[i]);
  if (inkG.length === 0) throw new Error("No lines found in the picture. Try a different threshold.");
  inkG.sort((a, b) => a - b);
  const core = inkG[Math.floor(inkG.length / 2)]; // median: keep the half furthest from the paper
  let r = 0, gg = 0, b = 0, n = 0;
  for (let i = 0; i < w * h; i++) if (m[i] && (darkPage ? g[i] >= core : g[i] <= core)) {
    r += rgb[i * 3];
    gg += rgb[i * 3 + 1];
    b += rgb[i * 3 + 2];
    n++;
  }
  const lineHex = "#" + [r, gg, b].map((v) => Math.round(v / Math.max(n, 1)).toString(16).padStart(2, "0")).join("");
  const thread = nearestThread(hexToRgb(lineHex), threads).thread;

  removeSpecks(m, w, h, Math.max(6, Math.round(w * h * 2e-6)));
  fillPinholes(m, w, h, Math.max(4, Math.round(w * h * 4e-6)));
  thin(m, w, h);

  // Size: bounding box of the skeleton -> requested mm.
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < w * h; i++) if (m[i]) {
    const x = i % w;
    const y = (i / w) | 0;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  const bw = Math.max(1, x1 - x0);
  const bh = Math.max(1, y1 - y0);
  let mmPerPx: number;
  if (o.widthMm && o.heightMm) mmPerPx = Math.min(o.widthMm / bw, o.heightMm / bh);
  else if (o.widthMm) mmPerPx = o.widthMm / bw;
  else if (o.heightMm) mmPerPx = o.heightMm / bh;
  else mmPerPx = 100 / Math.max(bw, bh);
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const toMm = (i: number): Pt => [((i % w) - cx) * mmPerPx, (((i / w) | 0) - cy) * mmPerPx];

  const { nodePx, edges } = buildGraph(m, w, h, mmPerPx);
  pruneSpurs(nodePx.length, edges, o.pruneMm);

  // node positions = centroid of the junction cluster
  const nodePos: Pt[] = nodePx.map((c) => {
    let sx = 0, sy = 0;
    for (const p of c) {
      const q = toMm(p);
      sx += q[0];
      sy += q[1];
    }
    return [sx / c.length, sy / c.length];
  });
  const smoothPasses = Math.max(1, Math.round(0.25 / mmPerPx));
  const gEdges: GEdge[] = [];
  for (const e of edges) {
    if (e.removed) continue;
    let pts = e.px.map(toMm);
    pts[0] = nodePos[e.a];
    pts[pts.length - 1] = nodePos[e.b];
    pts = smooth(pts, smoothPasses, false);
    pts = rdp(pts, o.simplifyMm);
    gEdges.push({ a: e.a, b: e.b, pts, len: plen(pts), sewn: false });
  }
  // drop lonely specks (an edge whose both ends are free and that is tiny)
  const degree = new Int32Array(nodePos.length);
  for (const e of gEdges) {
    degree[e.a]++;
    degree[e.b]++;
  }
  const kept = gEdges.filter((e) => !(e.len < o.minPathMm && degree[e.a] <= 1 && degree[e.b] <= 1));

  const chains = sewOrder(nodePos, kept, o.maxRetraceMm).filter((c) => plen(c.flatMap((g) => g.pts)) >= o.minPathMm);

  const dt = toDesignThread(thread);
  const single = { stitchLengthMm: o.stitchLengthMm, repeats: 1 as const, type: "single" as const };
  const triple = { stitchLengthMm: o.stitchLengthMm, repeats: 3 as const, type: "triple" as const };
  // Single: one run per continuous chain (the retraced parts are simply sewn twice).
  // Triple: the drawn lines are bean stitch, the stretches that only travel over a sewn line are a
  // plain run, so no spot gets six passes.
  const pieces: { path: Pt[]; travel: boolean }[] = [];
  for (const chain of chains) {
    if (o.runType === "single") {
      const path: Pt[] = [];
      for (const g of chain) for (const p of g.pts) if (!path.length || p !== path[path.length - 1]) path.push(p);
      pieces.push({ path, travel: false });
    } else for (const g of chain) pieces.push({ path: g.pts, travel: g.travel });
  }
  const objects: RunObject[] = pieces
    .filter((q) => q.path.length >= 2)
    .map((q, i) => ({
      id: `obj-${i + 1}`,
      name: `${dt.name} ${q.travel ? "travel" : "line"} ${i + 1}`,
      kind: "run",
      threadId: dt.id,
      geometry: { path: q.path, closed: false, nodes: q.path.map((p) => ({ p })) },
      params: o.runType === "triple" && !q.travel ? { ...triple } : { ...single },
    }));
  const design: Design = { version: DESIGN_VERSION, unitsMm: 1, hoop: DEFAULT_HOOP, threads: [dt], objects };

  const imageToMm: UnitsToMm = { scale: mmPerPx * scale, cx: cx / scale, cy: cy / scale };
  const palette: PaletteChip[] = [{ thread, sourceHex: lineHex, share: 1 }];
  return {
    design,
    svg: "",
    palette,
    imageWidth: image.width,
    imageHeight: image.height,
    imageToMm,
    imageOrigin: [0, 0],
    traceRegions: [],
  };
}

/**
 * Is this picture a line drawing (dark thin lines on a plain light page, or the reverse)?
 * Used by `style: "auto"`. Checks: a two-tone histogram, ink covering under 25% of the page,
 * and thin strokes (few ink pixels have ink all round them at a 5 px radius on a ~500 px image).
 */
export function looksLikeLineArt(image: ImageDataLike): boolean {
  const scale = Math.min(1, 500 / Math.max(image.width, image.height));
  const { w, h, g, rgb } = luminance(image, scale);
  const thr = otsu(g);
  let border = 0;
  let bn = 0;
  for (let x = 0; x < w; x++) {
    border += g[x] + g[(h - 1) * w + x];
    bn += 2;
  }
  const darkPage = border / bn < 128;
  const ink = new Uint8Array(w * h);
  let inkN = 0;
  let inkSat = 0;
  let paperVar = 0;
  let paperMean = 0;
  let paperN = 0;
  for (let i = 0; i < w * h; i++) {
    const isInk = darkPage ? g[i] > thr : g[i] < thr;
    if (isInk) {
      ink[i] = 1;
      inkN++;
      const r = rgb[i * 3], gg = rgb[i * 3 + 1], b = rgb[i * 3 + 2];
      inkSat += Math.max(r, gg, b) - Math.min(r, gg, b);
    } else {
      paperN++;
      paperMean += g[i];
    }
  }
  if (inkN === 0 || paperN === 0) return false;
  paperMean /= paperN;
  for (let i = 0; i < w * h; i++) if (!ink[i]) paperVar += (g[i] - paperMean) ** 2;
  const paperSd = Math.sqrt(paperVar / paperN);
  const coverage = inkN / (w * h);
  // thin strokes: share of ink pixels that are deep inside a solid area
  const R = 2;
  let deep = 0;
  for (let y = R; y < h - R; y++)
    for (let x = R; x < w - R; x++) {
      const i = y * w + x;
      if (!ink[i]) continue;
      let all = true;
      for (let dy = -R; dy <= R && all; dy++) for (let dx = -R; dx <= R; dx++) if (!ink[i + dy * w + dx]) { all = false; break; }
      if (all) deep++;
    }
  const solidShare = deep / inkN;
  const colourful = inkSat / inkN > 60;
  return coverage < 0.25 && solidShare < 0.2 && paperSd < 25 && !colourful;
}
