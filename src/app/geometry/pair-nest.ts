import type { PackItem, PackPlacement, PackSheet } from './rect-pack';
import { polygonArea } from './math';
import { localToSheet } from './rect-pack';
import type { Pt } from './types';

/**
 * GHÉP CẶP LỒNG NHAU (chi tiết vát góc, hình thang, chữ L…) — TypeScript thuần.
 * Hai bản sao cùng chi tiết (bản thứ 2 xoay 180° hoặc giữ nguyên) được trượt sát nhau theo ĐƯỜNG BIÊN THẬT (không
 * theo hình bao) cho tới khi chạm: cạnh vát chiếc này gài vào cạnh vát chiếc kia, dùng chung đường cắt. Cặp nào có
 * hình bao nhỏ hơn rõ rệt so với 2 hình bao rời được thay bằng 1 "cụm" khi xếp tấm; cụm lại ghép đôi tiếp được
 * (chuỗi so le 4, 8… chiếc) nếu vẫn lợi.
 *
 * Trượt chính xác: với mỗi độ lệch dọc `dy`, khoảng cách ngang nhỏ nhất để B không chồng A
 * = max theo y của (mép phải A(y) − mép trái B(y)). Trên mỗi khoảng giữa 2 đỉnh liên tiếp, mép phải/trái là 1 cạnh
 * thẳng (các cạnh không cắt nhau) → chỉ cần xét 2 đầu khoảng. `dy` thử = mọi cách gióng đỉnh của A với đỉnh của B.
 */

/** Thành viên của cụm: góc trên trái trong khung cụm (Y xuống); `flip` = xoay 180°. */
export interface PairMember {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  flip: boolean;
}

export interface PairOptions {
  sheetW: number;
  sheetH: number;
  margin: number;
  gap: number;
  allowRotate: boolean;
  /** Số mức ghép đôi tối đa (1 = chỉ ghép cặp; mặc định MAX_LEVEL). */
  maxLevel?: number;
}

export interface PairNest {
  /** Danh sách để xếp: các bản sao được gom thành cụm (id riêng) nếu lợi. */
  items: PackItem[];
  /** Số chi tiết nằm trong cụm ghép. */
  count: number;
  /** Cụm lớn nhất đã dùng (2, 4…; 0 = không ghép). */
  maxGroup: number;
  /** Thành viên của cụm (`undefined` nếu không phải cụm). */
  members(id: string): PairMember[] | undefined;
  /** Ô lỗ khoét của 1 mục (cụm → lỗ của các thành viên, đổi sang khung cụm); `base` = ô lỗ của chi tiết. */
  holes(id: string, base: (id: string) => Box[][]): Box[][];
  /** Bung cụm sau khi xếp thành các chi tiết (giữ `nested` / `filler`). */
  expand(sheets: PackSheet[]): PackSheet[];
  /** Đổi id cụm trong danh sách không xếp được về id chi tiết. */
  unplaced(ids: string[]): string[];
}

type Box = { x: number; y: number; w: number; h: number };

/** Cụm phải nhỏ hơn 2 hình bao rời ít nhất tỉ lệ này mới dùng. */
const MIN_GAIN = 0.04;
/** Chi tiết có biên dạng ≥ tỉ lệ này × hình bao (gần chữ nhật) → không ghép. */
const RECT_FILL = 0.97;
/** Số mức ghép đôi tối đa (2, 4, 8, 16 chiếc). */
const MAX_LEVEL = 4;
/** Số độ lệch thử tối đa cho 1 hướng. */
const MAX_SHIFTS = 400;
const EPS = 1e-6;

/** Hình (Y lên, khung [0,w]×[0,h]): các đa giác biên + thành viên (góc DƯỚI trái, Y lên). */
interface Shape {
  w: number;
  h: number;
  polys: Pt[][];
  members: PairMember[];
}

/** Cạnh trên 1 khoảng y: x = x0 + k·(y − y0). */
type Edge = { x0: number; y0: number; k: number };
const xAt = (e: Edge, y: number): number => e.x0 + e.k * (y - e.y0);

/** Mép trái (`lo`) / phải (`hi`) theo từng khoảng y giữa các đỉnh. */
interface Profile {
  ys: number[];
  lo: (Edge | null)[];
  hi: (Edge | null)[];
}

function profile(polys: Pt[][]): Profile {
  const ys = [...new Set(polys.flatMap((p) => p.map((q) => Math.round(q.y * 1e6) / 1e6)))].sort((a, b) => a - b);
  const edges: { ya: number; yb: number; e: Edge }[] = [];
  for (const p of polys)
    for (let i = 0; i < p.length; i++) {
      const a = p[i],
        b = p[(i + 1) % p.length];
      if (Math.abs(a.y - b.y) < EPS) continue;
      const [u, v] = a.y < b.y ? [a, b] : [b, a];
      edges.push({ ya: u.y, yb: v.y, e: { x0: u.x, y0: u.y, k: (v.x - u.x) / (v.y - u.y) } });
    }
  const lo: (Edge | null)[] = [],
    hi: (Edge | null)[] = [];
  for (let k = 0; k + 1 < ys.length; k++) {
    const m = (ys[k] + ys[k + 1]) / 2;
    let l: Edge | null = null,
      r: Edge | null = null,
      lx = Infinity,
      rx = -Infinity;
    for (const { ya, yb, e } of edges) {
      if (ya > m || yb < m) continue;
      const x = xAt(e, m);
      if (x < lx) (lx = x), (l = e);
      if (x > rx) (rx = x), (r = e);
    }
    lo.push(l);
    hi.push(r);
  }
  return { ys, lo, hi };
}

/** Khoảng chứa y (ys[k] ≤ y < ys[k+1]). */
function interval(ys: number[], y: number): number {
  let a = 0,
    b = ys.length - 2;
  while (a < b) {
    const m = (a + b + 1) >> 1;
    if (ys[m] <= y) a = m;
    else b = m - 1;
  }
  return a;
}

/** Dịch ngang nhỏ nhất của B (đã nâng `dy`) để không chồng A; null nếu không cùng dải y. */
function slide(A: Profile, B: Profile, dy: number): number | null {
  const y0 = Math.max(A.ys[0], B.ys[0] + dy),
    y1 = Math.min(A.ys[A.ys.length - 1], B.ys[B.ys.length - 1] + dy);
  if (y1 - y0 <= EPS) return null;
  const cuts = [...new Set([y0, y1, ...A.ys.filter((y) => y > y0 && y < y1), ...B.ys.map((y) => y + dy).filter((y) => y > y0 && y < y1)])].sort((a, b) => a - b);
  let dx = -Infinity;
  for (let i = 0; i + 1 < cuts.length; i++) {
    const a = cuts[i],
      b = cuts[i + 1];
    if (b - a <= 1e-9) continue;
    const m = (a + b) / 2;
    const ea = A.hi[interval(A.ys, m)],
      eb = B.lo[interval(B.ys, m - dy)];
    if (!ea || !eb) continue;
    dx = Math.max(dx, xAt(ea, a) - xAt(eb, a - dy), xAt(ea, b) - xAt(eb, b - dy));
  }
  return dx === -Infinity ? null : dx;
}

const swapXY = (polys: Pt[][]): Pt[][] => polys.map((p) => p.map((q) => ({ x: q.y, y: q.x })));

function flipShape(s: Shape): Shape {
  return {
    w: s.w,
    h: s.h,
    polys: s.polys.map((p) => p.map((q) => ({ x: s.w - q.x, y: s.h - q.y }))),
    members: s.members.map((m) => ({ ...m, x: s.w - m.x - m.w, y: s.h - m.y - m.h, flip: !m.flip })),
  };
}

/** Ghép A với B đặt tại (dx, dy), dời gốc về góc dưới trái hình bao chung. */
function combine(A: Shape, B: Shape, dx: number, dy: number): Shape {
  const ox = -Math.min(0, dx),
    oy = -Math.min(0, dy);
  const mv = (s: Shape, x: number, y: number): Pick<Shape, 'polys' | 'members'> => ({
    polys: s.polys.map((p) => p.map((q) => ({ x: q.x + x, y: q.y + y }))),
    members: s.members.map((m) => ({ ...m, x: m.x + x, y: m.y + y })),
  });
  const a = mv(A, ox, oy),
    b = mv(B, dx + ox, dy + oy);
  return { w: Math.max(A.w, dx + B.w) + ox, h: Math.max(A.h, dy + B.h) + oy, polys: [...a.polys, ...b.polys], members: [...a.members, ...b.members] };
}

/** Các độ lệch dọc: gióng mọi đỉnh của A với mọi đỉnh của B (trong dải chồng nhau), tối đa MAX_SHIFTS. */
function shifts(A: Profile, B: Profile, hA: number, hB: number): number[] {
  const set = new Set<number>([0]);
  for (const ya of A.ys) for (const yb of B.ys) {
    const d = Math.round((ya - yb) * 1e6) / 1e6;
    if (d > -hB + EPS && d < hA - EPS) set.add(d);
  }
  const all = [...set].sort((a, b) => a - b);
  if (all.length <= MAX_SHIFTS) return all;
  const pick = new Set([0]);
  for (let k = 0; k < MAX_SHIFTS - 1; k++) pick.add(all[Math.round((k * (all.length - 1)) / (MAX_SHIFTS - 2))]);
  return [...pick];
}

/** Cách ghép đôi tốt nhất của hình `s` với chính nó (B giữ nguyên / xoay 180°, trượt ngang / dọc). */
function bestPair(s: Shape, fits: (w: number, h: number) => boolean): Shape | null {
  let best: { area: number; flip: boolean; dx: number; dy: number } | null = null;
  const flipped = flipShape(s);
  for (const flip of [true, false]) {
    const B = flip ? flipped : s;
    for (const vertical of [false, true]) {
      // trượt dọc = trượt ngang trên hình đã đổi trục x ↔ y
      const pa = profile(vertical ? swapXY(s.polys) : s.polys),
        pb = profile(vertical ? swapXY(B.polys) : B.polys);
      const [w, h] = vertical ? [s.h, s.w] : [s.w, s.h];
      for (const dy of shifts(pa, pb, h, h)) {
        const dx = slide(pa, pb, dy);
        if (dx === null) continue;
        const W = Math.max(w, dx + w) - Math.min(0, dx),
          H = Math.max(h, dy + h) - Math.min(0, dy);
        const area = W * H;
        if (best && area >= best.area - EPS) continue;
        const [rw, rh] = vertical ? [H, W] : [W, H];
        if (!fits(rw, rh)) continue;
        best = { area, flip, dx: vertical ? dy : dx, dy: vertical ? dx : dy };
      }
    }
  }
  if (!best || best.area > (1 - MIN_GAIN) * 2 * s.w * s.h) return null;
  return combine(s, best.flip ? flipped : s, best.dx, best.dy);
}

/**
 * Gom bản sao các chi tiết thành cụm ghép lồng nhau. `outlines` = id → biên dạng ngoài (toạ độ chi tiết, Y lên,
 * khung [0,w]×[0,h]). Chỉ khi cắt chung cạnh (khe 0).
 */
export function pairParts(items: PackItem[], outlines: ReadonlyMap<string, Pt[]>, o: PairOptions): PairNest {
  const binW = o.sheetW - 2 * o.margin,
    binH = o.sheetH - 2 * o.margin;
  const fits = (w: number, h: number): boolean => (w <= binW + EPS && h <= binH + EPS) || (o.allowRotate && h <= binW + EPS && w <= binH + EPS);
  const comps = new Map<string, { w: number; h: number; members: PairMember[] }>();
  const out: PackItem[] = [];
  const maxLevel = Math.min(MAX_LEVEL, o.maxLevel ?? MAX_LEVEL);
  let count = 0,
    maxGroup = 0;
  for (const it of items) {
    const poly = outlines.get(it.id);
    let qty = Math.max(0, Math.floor(it.qty));
    if (o.gap > 0 || qty < 2 || !poly || poly.length < 3 || polygonArea(poly) >= RECT_FILL * it.w * it.h || !fits(it.w, it.h)) {
      out.push(it);
      continue;
    }
    // các mức: 1, 2, 4… chiếc — mức sau chỉ có khi ghép đôi mức trước vẫn lợi
    const levels: Shape[] = [{ w: it.w, h: it.h, polys: [poly], members: [{ id: it.id, x: 0, y: 0, w: it.w, h: it.h, flip: false }] }];
    while (levels.length <= maxLevel && 2 ** levels.length <= qty) {
      const next = bestPair(levels[levels.length - 1], fits);
      if (!next) break;
      levels.push(next);
    }
    for (let L = levels.length - 1; L >= 1; L--) {
      const n = Math.floor(qty / 2 ** L);
      if (!n) continue;
      const s = levels[L];
      const id = `${it.id}\u0002x${2 ** L}`;
      // thành viên: Y lên → Y xuống trong khung cụm
      comps.set(id, { w: s.w, h: s.h, members: s.members.map((m) => ({ ...m, y: s.h - m.y - m.h })) });
      out.push({ id, w: s.w, h: s.h, qty: n });
      qty -= n * 2 ** L;
      count += n * 2 ** L;
      maxGroup = Math.max(maxGroup, 2 ** L);
    }
    if (qty) out.push({ ...it, qty });
  }
  return {
    items: count ? out : items,
    count,
    maxGroup,
    members: (id) => comps.get(id)?.members,
    holes: (id, base) => {
      const ms = comps.get(id)?.members;
      if (!ms) return base(id);
      return ms.flatMap((m) =>
        base(m.id).map((rects) =>
          rects.map((r) => (m.flip ? { x: m.x + m.w - r.x - r.w, y: m.y + m.h - r.y - r.h, w: r.w, h: r.h } : { x: m.x + r.x, y: m.y + r.y, w: r.w, h: r.h })),
        ),
      );
    },
    expand: (sheets) =>
      sheets.map((s) => {
        if (!s.placements.some((pl) => comps.has(pl.id))) return s;
        const placements: PackPlacement[] = [];
        for (const pl of s.placements) {
          const cm = comps.get(pl.id);
          if (!cm) {
            placements.push(pl);
            continue;
          }
          for (const m of cm.members) {
            const flip = m.flip !== !!pl.flip;
            placements.push({
              id: m.id,
              ...localToSheet(pl, cm.w, cm.h, m),
              rotated: pl.rotated,
              ...(pl.filler ? { filler: pl.filler } : {}),
              ...(pl.nested ? { nested: true as const } : {}),
              ...(flip ? { flip: true as const } : {}),
            });
          }
        }
        return { ...s, placements };
      }),
    unplaced: (ids) => ids.flatMap((id) => comps.get(id)?.members.map((m) => m.id) ?? [id]),
  };
}
