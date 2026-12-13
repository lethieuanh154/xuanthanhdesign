import { BBox, Polyline, Pt } from './types';
import { bboxOfPoints, removeDiacritics, tessellate } from './math';
import { DxfBuilder } from './dxf';
import { NEST_LAYERS } from './nest-dxf';

/**
 * BẢN VẼ CHI TIẾT — trình vẽ 2D `/sap-ton-dxf/thiet-ke`. TypeScript thuần, KHÔNG phụ thuộc Angular / DOM.
 * Toạ độ mm, trục Y hướng LÊN (giống CAD). Hình tham số (chữ nhật, tròn, đa giác đều, rãnh ovan…) giữ nguyên
 * tham số để sửa kích thước bằng số; khi xuất mới đổi sang Polyline có bulge / CIRCLE.
 * Quy ước xưởng: nét `cut` = cắt (layer CUT, trắng), `bend` = đường gấp (layer BEND, xanh lá ACI 3).
 */

export type SkRole = 'cut' | 'bend';

interface SkBase {
  id: string;
  /** Mặc định 'cut'. */
  role?: SkRole;
}
export interface SkLine extends SkBase {
  t: 'line';
  a: Pt;
  b: Pt;
}
export interface SkPoly extends SkBase {
  t: 'poly';
  pts: Pt[];
  closed: boolean;
}
/** (x, y) = góc dưới trái; `r` = bán kính bo 4 góc. */
export interface SkRect extends SkBase {
  t: 'rect';
  x: number;
  y: number;
  w: number;
  h: number;
  r?: number;
}
export interface SkCircle extends SkBase {
  t: 'circle';
  c: Pt;
  r: number;
}
/** Cung ngược chiều kim đồng hồ từ góc `a0` tới `a1` (độ). */
export interface SkArc extends SkBase {
  t: 'arc';
  c: Pt;
  r: number;
  a0: number;
  a1: number;
}
/** Đa giác đều: `n` cạnh, dài `side`, đỉnh đầu ở góc `rot` (độ) quanh tâm. */
export interface SkNgon extends SkBase {
  t: 'ngon';
  c: Pt;
  n: number;
  side: number;
  rot: number;
}
/** Rãnh ovan: tổng dài `len`, rộng `wid`, trục nghiêng `ang` (độ). */
export interface SkSlot extends SkBase {
  t: 'slot';
  c: Pt;
  len: number;
  wid: number;
  ang: number;
}
export type SkShape = SkLine | SkPoly | SkRect | SkCircle | SkArc | SkNgon | SkSlot;

export interface SketchPart {
  id: string;
  name: string;
  /** Số phôi cần cắt. */
  qty: number;
  /** Độ dày tôn (mm) — ghi chú. */
  thick?: number;
  note?: string;
  shapes: SkShape[];
  taoLuc: number;
  suaLuc: number;
}

export interface SketchDesign {
  id: string;
  name: string;
  parts: SketchPart[];
  taoLuc: number;
  suaLuc: number;
}

export const SHAPE_NAMES: Record<SkShape['t'], string> = {
  line: 'Đoạn thẳng',
  poly: 'Đường gấp khúc',
  rect: 'Chữ nhật',
  circle: 'Đường tròn',
  arc: 'Cung tròn',
  ngon: 'Đa giác đều',
  slot: 'Rãnh ovan',
};

const D2R = Math.PI / 180;
const EPS = 1e-6;
const norm360 = (a: number): number => ((a % 360) + 360) % 360;
const sub = (a: Pt, b: Pt): Pt => ({ x: a.x - b.x, y: a.y - b.y });
const dist = (a: Pt, b: Pt): number => Math.hypot(a.x - b.x, a.y - b.y);
const mid = (a: Pt, b: Pt): Pt => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const polar = (c: Pt, r: number, deg: number): Pt => ({ x: c.x + r * Math.cos(deg * D2R), y: c.y + r * Math.sin(deg * D2R) });

export const roleOf = (s: SkShape): SkRole => s.role ?? 'cut';

export function newId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

/** Số đo gọn: 92 / 8.5 / 12.35. */
export function fmtMm(v: number): string {
  return String(Math.round(v * 100) / 100);
}

// ───────────── hình → đa tuyến ─────────────

export function ngonVertices(s: SkNgon): Pt[] {
  const n = Math.max(3, Math.round(s.n));
  const R = s.side / (2 * Math.sin(Math.PI / n));
  return Array.from({ length: n }, (_, i) => polar(s.c, R, s.rot + (i * 360) / n));
}

/** Arc sweep (độ, 0 < sweep ≤ 360). */
export function arcSweep(s: SkArc): number {
  return norm360(s.a1 - s.a0) || 360;
}

/** Đổi hình sang 1 đa tuyến (bulge theo chuẩn DXF). */
export function shapePoly(s: SkShape): Polyline {
  switch (s.t) {
    case 'line':
      return { kind: 'poly', pts: [s.a, s.b], closed: false };
    case 'poly':
      return { kind: 'poly', pts: s.pts, closed: s.closed };
    case 'rect': {
      const r = Math.max(0, Math.min(s.r ?? 0, s.w / 2, s.h / 2));
      const { x, y, w, h } = s;
      if (r < EPS) return { kind: 'poly', pts: [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }], closed: true };
      const b = Math.tan(Math.PI / 8); // cung 90°
      return {
        kind: 'poly',
        pts: [
          { x: x + r, y },
          { x: x + w - r, y },
          { x: x + w, y: y + r },
          { x: x + w, y: y + h - r },
          { x: x + w - r, y: y + h },
          { x: x + r, y: y + h },
          { x, y: y + h - r },
          { x, y: y + r },
        ],
        bulges: [0, b, 0, b, 0, b, 0, b],
        closed: true,
      };
    }
    case 'circle':
      return { kind: 'poly', pts: [polar(s.c, s.r, 0), polar(s.c, s.r, 180)], bulges: [1, 1], closed: true };
    case 'arc': {
      const sw = arcSweep(s);
      if (sw >= 360 - EPS) return shapePoly({ id: s.id, t: 'circle', c: s.c, r: s.r });
      return { kind: 'poly', pts: [polar(s.c, s.r, s.a0), polar(s.c, s.r, s.a0 + sw)], bulges: [Math.tan((sw * D2R) / 4)], closed: false };
    }
    case 'ngon':
      return { kind: 'poly', pts: ngonVertices(s), closed: true };
    case 'slot': {
      if (s.len <= s.wid + EPS) return shapePoly({ id: s.id, t: 'circle', c: s.c, r: s.wid / 2 });
      const h = (s.len - s.wid) / 2,
        r = s.wid / 2;
      const u = { x: Math.cos(s.ang * D2R), y: Math.sin(s.ang * D2R) },
        n = { x: -u.y, y: u.x };
      const p1 = { x: s.c.x - u.x * h, y: s.c.y - u.y * h },
        p2 = { x: s.c.x + u.x * h, y: s.c.y + u.y * h };
      return {
        kind: 'poly',
        pts: [
          { x: p1.x - n.x * r, y: p1.y - n.y * r },
          { x: p2.x - n.x * r, y: p2.y - n.y * r },
          { x: p2.x + n.x * r, y: p2.y + n.y * r },
          { x: p1.x + n.x * r, y: p1.y + n.y * r },
        ],
        bulges: [0, 1, 0, 1],
        closed: true,
      };
    }
  }
}

/** Điểm để vẽ / chọn (cung chia nhỏ). */
export function flatten(s: SkShape): { pts: Pt[]; closed: boolean } {
  const p = shapePoly(s);
  return { pts: tessellate(p, 24), closed: p.closed };
}

export function shapeBox(s: SkShape): BBox {
  if (s.t === 'circle') return { minX: s.c.x - s.r, minY: s.c.y - s.r, maxX: s.c.x + s.r, maxY: s.c.y + s.r };
  if (s.t === 'rect') return { minX: s.x, minY: s.y, maxX: s.x + s.w, maxY: s.y + s.h };
  return bboxOfPoints(flatten(s).pts);
}

export function shapesBox(shapes: readonly SkShape[]): BBox | null {
  if (!shapes.length) return null;
  return shapes.map(shapeBox).reduce((a, b) => ({ minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) }));
}

/** Điểm tham chiếu (tâm) — dùng đo vị trí / kéo giãn. */
export function shapeCenter(s: SkShape): Pt {
  if (s.t === 'circle' || s.t === 'arc' || s.t === 'ngon' || s.t === 'slot') return s.c;
  const b = shapeBox(s);
  return { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
}

/** Hình có "tâm" (lỗ tròn, rãnh…) → đo vị trí tới tâm; còn lại đo tới mép. */
const centered = (s: SkShape): boolean => s.t === 'circle' || s.t === 'arc' || s.t === 'ngon' || s.t === 'slot';

// ───────────── chọn / bắt điểm ─────────────

function segDist(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x,
    dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  const t = l2 < EPS ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

/** Khoảng cách từ điểm tới nét của hình (mm). */
export function hitDist(s: SkShape, p: Pt): number {
  const { pts, closed } = flatten(s);
  let d = Infinity;
  const n = pts.length;
  for (let i = 0; i < (closed ? n : n - 1); i++) d = Math.min(d, segDist(p, pts[i], pts[(i + 1) % n]));
  return d;
}

export type SnapKind = 'end' | 'mid' | 'center' | 'quad';

export function snapPoints(s: SkShape): { p: Pt; kind: SnapKind }[] {
  const out: { p: Pt; kind: SnapKind }[] = [];
  if (s.t === 'circle') {
    out.push({ p: s.c, kind: 'center' });
    for (const a of [0, 90, 180, 270]) out.push({ p: polar(s.c, s.r, a), kind: 'quad' });
    return out;
  }
  const poly = shapePoly(s);
  const n = poly.pts.length;
  poly.pts.forEach((p) => out.push({ p, kind: 'end' }));
  for (let i = 0; i < (poly.closed ? n : n - 1); i++) {
    const a = poly.pts[i],
      b = poly.pts[(i + 1) % n];
    if (Math.abs(poly.bulges?.[i] ?? 0) < EPS) out.push({ p: mid(a, b), kind: 'mid' });
  }
  if (s.t === 'arc') out.push({ p: s.c, kind: 'center' }, { p: polar(s.c, s.r, s.a0 + arcSweep(s) / 2), kind: 'mid' });
  if (s.t === 'ngon' || s.t === 'slot' || s.t === 'rect') out.push({ p: shapeCenter(s), kind: 'center' });
  if (s.t === 'slot') {
    const u = { x: Math.cos(s.ang * D2R), y: Math.sin(s.ang * D2R) };
    out.push({ p: { x: s.c.x + (u.x * s.len) / 2, y: s.c.y + (u.y * s.len) / 2 }, kind: 'quad' }, { p: { x: s.c.x - (u.x * s.len) / 2, y: s.c.y - (u.y * s.len) / 2 }, kind: 'quad' });
  }
  return out;
}

/** Đường tròn qua 3 điểm → cung từ a tới b đi qua m. null nếu thẳng hàng. */
export function arcFrom3(a: Pt, b: Pt, m: Pt): { c: Pt; r: number; a0: number; a1: number } | null {
  const d = 2 * (a.x * (m.y - b.y) + m.x * (b.y - a.y) + b.x * (a.y - m.y));
  if (Math.abs(d) < EPS) return null;
  const a2 = a.x * a.x + a.y * a.y,
    m2 = m.x * m.x + m.y * m.y,
    b2 = b.x * b.x + b.y * b.y;
  const c = { x: (a2 * (m.y - b.y) + m2 * (b.y - a.y) + b2 * (a.y - m.y)) / d, y: (a2 * (b.x - m.x) + m2 * (a.x - b.x) + b2 * (m.x - a.x)) / d };
  const ang = (p: Pt): number => norm360(Math.atan2(p.y - c.y, p.x - c.x) / D2R);
  const aa = ang(a),
    ab = ang(b),
    am = ang(m);
  // m nằm trên cung CCW a → b ?
  const ccw = norm360(am - aa) < norm360(ab - aa);
  return ccw ? { c, r: dist(c, a), a0: aa, a1: ab } : { c, r: dist(c, a), a0: ab, a1: aa };
}

// ───────────── kích thước ─────────────

export interface SkDim {
  key: string;
  value: number;
  /** Đoạn đo (vẽ nhãn ở giữa, đẩy ra ngoài hình). */
  a: Pt;
  b: Pt;
  /** Tiền tố hiển thị: Ø, R… */
  prefix?: string;
  /** false = chỉ dùng để bấm đúp vào cạnh (không vẽ nhãn — tránh trùng). */
  label: boolean;
}

/** Kích thước sửa được của 1 hình. */
export function shapeDims(s: SkShape): SkDim[] {
  switch (s.t) {
    case 'line':
      return [{ key: 'len', value: dist(s.a, s.b), a: s.a, b: s.b, label: true }];
    case 'poly': {
      const n = s.pts.length;
      const out: SkDim[] = [];
      for (let i = 0; i < (s.closed ? n : n - 1); i++) {
        const a = s.pts[i],
          b = s.pts[(i + 1) % n];
        out.push({ key: `e${i}`, value: dist(a, b), a, b, label: true });
      }
      return out;
    }
    case 'rect': {
      const { x, y, w, h } = s;
      const out: SkDim[] = [
        { key: 'w', value: w, a: { x, y }, b: { x: x + w, y }, label: true },
        { key: 'w', value: w, a: { x, y: y + h }, b: { x: x + w, y: y + h }, label: false },
        { key: 'h', value: h, a: { x: x + w, y }, b: { x: x + w, y: y + h }, label: true },
        { key: 'h', value: h, a: { x, y }, b: { x, y: y + h }, label: false },
      ];
      const r = s.r ?? 0;
      if (r > EPS) {
        const p = { x: x + w - r + r * Math.SQRT1_2, y: y + h - r + r * Math.SQRT1_2 };
        out.push({ key: 'r', value: r, a: p, b: p, prefix: 'R', label: true });
      }
      return out;
    }
    case 'circle':
      return [{ key: 'd', value: s.r * 2, a: polar(s.c, s.r, 225), b: polar(s.c, s.r, 45), prefix: 'Ø', label: true }];
    case 'arc': {
      const m = polar(s.c, s.r, s.a0 + arcSweep(s) / 2);
      return [{ key: 'r', value: s.r, a: m, b: m, prefix: 'R', label: true }];
    }
    case 'ngon': {
      const v = ngonVertices(s);
      return [{ key: 'side', value: s.side, a: v[0], b: v[1], label: true }];
    }
    case 'slot': {
      const u = { x: Math.cos(s.ang * D2R), y: Math.sin(s.ang * D2R) },
        n = { x: -u.y, y: u.x };
      const hl = s.len / 2,
        hw = s.wid / 2;
      return [
        { key: 'len', value: s.len, a: { x: s.c.x - u.x * hl - n.x * hw, y: s.c.y - u.y * hl - n.y * hw }, b: { x: s.c.x + u.x * hl - n.x * hw, y: s.c.y + u.y * hl - n.y * hw }, label: true },
        { key: 'wid', value: s.wid, a: { x: s.c.x + u.x * hl - n.x * hw, y: s.c.y + u.y * hl - n.y * hw }, b: { x: s.c.x + u.x * hl + n.x * hw, y: s.c.y + u.y * hl + n.y * hw }, label: true },
      ];
    }
  }
}

/**
 * Vị trí hình so với mép chi tiết (`box` = hình bao các hình còn lại): pL/pR/pB/pT = cách mép trái / phải /
 * dưới / trên. Lỗ tròn, rãnh, đa giác, cung đo tới TÂM; chữ nhật, đường đo tới MÉP hình.
 */
export function positionDims(s: SkShape, box: BBox): SkDim[] {
  const sb = shapeBox(s);
  const c = shapeCenter(s);
  const cen = centered(s);
  const l = cen ? c.x : sb.minX,
    r = cen ? c.x : sb.maxX,
    b = cen ? c.y : sb.minY,
    t = cen ? c.y : sb.maxY;
  return [
    { key: 'pL', value: l - box.minX, a: { x: box.minX, y: c.y }, b: { x: l, y: c.y }, label: true },
    { key: 'pR', value: box.maxX - r, a: { x: r, y: c.y }, b: { x: box.maxX, y: c.y }, label: true },
    { key: 'pB', value: b - box.minY, a: { x: c.x, y: box.minY }, b: { x: c.x, y: b }, label: true },
    { key: 'pT', value: box.maxY - t, a: { x: c.x, y: t }, b: { x: c.x, y: box.maxY }, label: true },
  ];
}

// ───────────── biến đổi ─────────────

export function translateShape<T extends SkShape>(s: T, dx: number, dy: number): T {
  const mv = (p: Pt): Pt => ({ x: p.x + dx, y: p.y + dy });
  switch (s.t) {
    case 'line':
      return { ...s, a: mv(s.a), b: mv(s.b) };
    case 'poly':
      return { ...s, pts: s.pts.map(mv) };
    case 'rect':
      return { ...s, x: s.x + dx, y: s.y + dy };
    default:
      return { ...s, c: mv((s as SkCircle).c) };
  }
}

export type SkTransform = 'rot90' | 'mirX' | 'mirY';

/** Xoay 90° ngược chiều kim đồng hồ / lật ngang (qua đường dọc x = o.x) / lật dọc (qua y = o.y). */
export function transformShape(s: SkShape, m: SkTransform, o: Pt): SkShape {
  const f = (p: Pt): Pt =>
    m === 'rot90' ? { x: o.x - (p.y - o.y), y: o.y + (p.x - o.x) } : m === 'mirX' ? { x: 2 * o.x - p.x, y: p.y } : { x: p.x, y: 2 * o.y - p.y };
  const ang = (a: number): number => (m === 'rot90' ? a + 90 : m === 'mirX' ? 180 - a : -a);
  switch (s.t) {
    case 'line':
      return { ...s, a: f(s.a), b: f(s.b) };
    case 'poly':
      return { ...s, pts: s.pts.map(f) };
    case 'rect': {
      const c = f({ x: s.x + s.w / 2, y: s.y + s.h / 2 });
      const w = m === 'rot90' ? s.h : s.w,
        h = m === 'rot90' ? s.w : s.h;
      return { ...s, x: c.x - w / 2, y: c.y - h / 2, w, h };
    }
    case 'circle':
      return { ...s, c: f(s.c) };
    case 'arc':
      return m === 'rot90' ? { ...s, c: f(s.c), a0: norm360(s.a0 + 90), a1: norm360(s.a1 + 90) } : { ...s, c: f(s.c), a0: norm360(ang(s.a1)), a1: norm360(ang(s.a0)) };
    case 'ngon':
      return { ...s, c: f(s.c), rot: norm360(ang(s.rot)) };
    case 'slot':
      return { ...s, c: f(s.c), ang: norm360(ang(s.ang)) };
  }
}

/**
 * Kéo giãn kiểu STRETCH của CAD theo hướng `u`, thêm `d` mm.
 * - `edge`: điểm có hình chiếu ≥ `thr` dời `d` (dùng cho chính đa giác đang sửa — `thr` = đầu cạnh).
 * - `mid`: `thr` = giữa chi tiết; điểm nửa xa dời `d`, điểm đúng giữa dời `d/2` (giữ đối xứng), nửa gần đứng yên.
 *   Lỗ, rãnh, ô chữ nhật dời nguyên khối theo TÂM → lỗ gần mép phải đi theo mép phải, giữ khoảng cách tới mép.
 */
export function stretchShape(s: SkShape, u: Pt, thr: number, d: number, mode: 'edge' | 'mid' = 'mid'): SkShape {
  const tol = 1e-3;
  const k = (p: Pt): number => {
    const q = p.x * u.x + p.y * u.y;
    if (mode === 'edge') return q >= thr - tol ? 1 : 0;
    return q > thr + tol ? 1 : q >= thr - tol ? 0.5 : 0;
  };
  const mv = (p: Pt): Pt => {
    const f = k(p) * d;
    return f ? { x: p.x + u.x * f, y: p.y + u.y * f } : p;
  };
  switch (s.t) {
    case 'line':
      return { ...s, a: mv(s.a), b: mv(s.b) };
    case 'poly':
      return { ...s, pts: s.pts.map(mv) };
    default: {
      const f = k(shapeCenter(s)) * d;
      return f ? translateShape(s, u.x * f, u.y * f) : s;
    }
  }
}

/**
 * Sửa 1 kích thước (`key` từ `shapeDims` / `positionDims`) của hình `id` thành `v` (mm).
 * `stretchAll` = cạnh biên (chữ nhật, đa giác kín) kéo theo các hình khác nằm phía bên kia (lỗ gần mép phải
 * dời theo mép phải, đường gấp dài ra…) — giống STRETCH trong AutoCAD.
 */
export function editDim(shapes: readonly SkShape[], id: string, key: string, v: number, box: BBox | null, stretchAll = true): SkShape[] {
  const s = shapes.find((x) => x.id === id);
  if (!s || !Number.isFinite(v)) return [...shapes];
  const replace = (n: SkShape): SkShape[] => shapes.map((x) => (x.id === id ? n : x));
  /** `mid` = hình chiếu giữa hình đang sửa theo `u` — các hình khác kéo theo kiểu `mid`. */
  const stretch = (u: Pt, midThr: number, d: number, self: SkShape): SkShape[] =>
    shapes.map((x) => (x.id === id ? self : stretchAll ? stretchShape(x, u, midThr, d, 'mid') : x));

  // vị trí so với mép chi tiết
  if (key[0] === 'p' && box) {
    const cur = positionDims(s, box).find((d) => d.key === key);
    if (!cur) return [...shapes];
    const dv = v - cur.value;
    const [dx, dy] = key === 'pL' ? [dv, 0] : key === 'pR' ? [-dv, 0] : key === 'pB' ? [0, dv] : [0, -dv];
    return replace(translateShape(s, dx, dy));
  }
  if (v <= 0 && key !== 'r') return [...shapes];
  switch (s.t) {
    case 'line': {
      const l = dist(s.a, s.b);
      if (l < EPS) return [...shapes];
      return replace({ ...s, b: { x: s.a.x + ((s.b.x - s.a.x) / l) * v, y: s.a.y + ((s.b.y - s.a.y) / l) * v } });
    }
    case 'poly': {
      const i = Number(key.slice(1));
      const n = s.pts.length;
      const a = s.pts[i],
        b = s.pts[(i + 1) % n];
      const l = dist(a, b);
      if (!a || !b || l < EPS) return [...shapes];
      const u = { x: (b.x - a.x) / l, y: (b.y - a.y) / l };
      const d = v - l;
      if (!s.closed) {
        // đường hở: dời đỉnh cuối cạnh và mọi đỉnh sau nó (giữ hướng, giữ độ dài các cạnh khác)
        return replace({ ...s, pts: s.pts.map((p, k) => (k > i ? { x: p.x + u.x * d, y: p.y + u.y * d } : p)) });
      }
      const thr = b.x * u.x + b.y * u.y;
      const qs = s.pts.map((p) => p.x * u.x + p.y * u.y);
      return stretch(u, (Math.min(...qs) + Math.max(...qs)) / 2, d, stretchShape(s, u, thr, d, 'edge'));
    }
    case 'rect': {
      if (key === 'r') return replace({ ...s, r: Math.max(0, Math.min(v, s.w / 2, s.h / 2)) });
      if (key === 'w') return stretch({ x: 1, y: 0 }, s.x + s.w / 2, v - s.w, { ...s, w: v });
      if (key === 'h') return stretch({ x: 0, y: 1 }, s.y + s.h / 2, v - s.h, { ...s, h: v });
      return [...shapes];
    }
    case 'circle':
      return key === 'd' ? replace({ ...s, r: v / 2 }) : [...shapes];
    case 'arc':
      return key === 'r' && v > 0 ? replace({ ...s, r: v }) : [...shapes];
    case 'ngon':
      return key === 'side' ? replace({ ...s, side: v }) : [...shapes];
    case 'slot':
      if (key === 'len') return replace({ ...s, len: Math.max(v, s.wid) });
      if (key === 'wid') return replace({ ...s, wid: Math.min(v, s.len) });
      return [...shapes];
  }
}

// ───────────── xem trước (SVG) ─────────────

/** Ảnh thu nhỏ: đường dẫn SVG (Y lật xuống) — dùng cho danh sách chi tiết. */
export function sketchSvg(shapes: readonly SkShape[]): { viewBox: string; cut: string; bend: string } {
  const box = shapesBox(shapes);
  if (!box) return { viewBox: '0 0 10 10', cut: '', bend: '' };
  const pad = Math.max(box.maxX - box.minX, box.maxY - box.minY) * 0.06 + 1;
  let cut = '',
    bend = '';
  for (const s of shapes) {
    const { pts, closed } = flatten(s);
    if (!pts.length) continue;
    const d = pts.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)} ${(-p.y).toFixed(1)}`).join('') + (closed ? 'Z' : '');
    if (roleOf(s) === 'bend') bend += d;
    else cut += d;
  }
  return { viewBox: `${box.minX - pad} ${-box.maxY - pad} ${box.maxX - box.minX + 2 * pad} ${box.maxY - box.minY + 2 * pad}`, cut, bend };
}

// ───────────── xuất DXF ─────────────

export interface SketchDxfOptions {
  /** Ghi nhãn `SL:nP` dưới mỗi chi tiết (trang Sắp tôn đọc số lượng từ nhãn này) + tên chi tiết phía trên. */
  labels?: boolean;
  /** Bề rộng 1 hàng chi tiết (mm). */
  rowWidth?: number;
  /** Khe giữa các chi tiết (mm). */
  gap?: number;
}

/** Cỡ chữ nhãn (mm). */
const LABEL_H = 25;

/**
 * Bản vẽ phôi DXF (R12, mm) gồm các chi tiết xếp thành hàng (trên → dưới, trái → phải, canh mép trên —
 * để trang Sắp tôn đánh mã CT01, CT02… đúng thứ tự danh sách). Layer `CUT` trắng = cắt, `BEND` xanh lá = gấp,
 * `TEXT` = nhãn. Đường tròn ghi CIRCLE; hình khác ghi POLYLINE (cung = bulge).
 */
export function sketchToDxf(parts: readonly Pick<SketchPart, 'name' | 'qty' | 'thick' | 'shapes'>[], opt: SketchDxfOptions = {}): string {
  const labels = opt.labels ?? true;
  const rowW = opt.rowWidth ?? 6000;
  const gap = opt.gap ?? 200;
  const th = LABEL_H;
  const b = new DxfBuilder(NEST_LAYERS);
  let x = 0,
    yTop = 0,
    rowH = 0;
  for (const p of parts) {
    const box = shapesBox(p.shapes);
    if (!box) continue;
    const w = box.maxX - box.minX,
      h = box.maxY - box.minY;
    if (x > 0 && x + w > rowW) {
      yTop -= rowH + gap + (labels ? th * 2 : 0);
      x = 0;
      rowH = 0;
    }
    const dx = x - box.minX,
      dy = yTop - h - box.minY;
    for (const s of p.shapes) {
      const layer = roleOf(s) === 'bend' ? 'BEND' : 'CUT';
      if (s.t === 'circle') b.circle(layer, s.c.x + dx, s.c.y + dy, s.r);
      else b.polyline(layer, shapePoly(s), dx, dy);
    }
    if (labels) {
      const sl = `SL:${Math.max(0, Math.floor(p.qty))}P`;
      // nhãn SL canh giữa dưới chi tiết (trang Sắp tôn ước tâm nhãn = điểm chèn + 0,3·cỡ chữ·số ký tự)
      b.text('TEXT', x + w / 2 - sl.length * 0.3 * th, yTop - h - 30 - th, th, sl, false);
      // tên chi tiết phía trên — bỏ ":" "-" "( )" để không bị đọc nhầm thành tiêu đề nhóm "( 20 TỦ)" / ": 5 CÁI"
      const name = (removeDiacritics(p.name).replace(/[:()\-]/g, ' ').trim() + (p.thick ? ` ${fmtMm(p.thick)}mm` : '')).trim();
      if (name) b.text('TEXT', x, yTop + 15, th * 0.8, name, false);
    }
    rowH = Math.max(rowH, h + (labels ? 30 + th : 0));
    x += w + gap;
  }
  return b.build();
}
