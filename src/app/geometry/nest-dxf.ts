import { Pt } from './types';
import { DxfBuilder } from './dxf';
import { ImportedPart } from './dxf-import';
import { PackSheet } from './rect-pack';

/**
 * XUẤT DXF CÁC TẤM ĐÃ SẮP (cho phần mềm CAM laser, ví dụ 2D CutAhead) — TypeScript thuần.
 * - DXF R12, mm; mỗi tấm: gốc (0,0) ở góc DƯỚI TRÁI tấm tôn, trục Y lên.
 * - Layer theo quy ước xưởng: CUT = đường cắt (TRẮNG, ACI 7); BEND = đường gấp (XANH LÁ, ACI 3 — tuỳ chọn, đặt
 *   không cắt trong CAM); MARK = khung tấm (vàng, tuỳ chọn); TEXT = nhãn tấm.
 * - Vòng kín gần tròn → CIRCLE thật (máy chạy cung mượt hơn đa giác).
 * - Cắt chung cạnh (`commonLine`): chi tiết xếp sát nhau (khe 0) → mọi đoạn cắt THẲNG HÀNG + CHỒNG NHAU được
 *   gộp lại thành 1 đường, để cạnh chung chỉ cắt 1 lần. Khi đó biên dạng ngoài xuất dạng các LINE rời
 *   (CAM tự nối); lỗ vẫn là vòng kín.
 */

/** Bảng layer của file DXF tấm: cắt = trắng, gấp = xanh lá (quy ước bản vẽ phôi của xưởng). */
export const NEST_LAYERS: { name: string; color: number }[] = [
  { name: 'CUT', color: 7 },
  { name: 'BEND', color: 3 },
  { name: 'MARK', color: 2 },
  { name: 'TEXT', color: 7 },
];

export interface NestDxfOptions {
  /** Gộp đường cắt trùng nhau giữa các chi tiết sát nhau (cắt 1 lần). */
  commonLine: boolean;
  /** Xuất cả đường gấp / nét "Chấn" (layer BEND, xanh lá). */
  includeBends: boolean;
  /** Vẽ khung tấm tôn (layer MARK) — CAM có thể cắt nhầm, mặc định tắt. */
  sheetFrame: boolean;
}

type Seg = [Pt, Pt];

/** Toạ độ cục bộ chi tiết (Y lên, gốc góc dưới trái hình bao) → toạ độ DXF trên tấm (Y lên, gốc góc dưới trái tấm). */
function partToSheet(part: ImportedPart, x: number, y: number, rotated: boolean, sheetH: number, ox: number, flip = false): (p: Pt) => Pt {
  // vị trí xếp (x, y) là góc TRÊN TRÁI theo trục Y xuống — giống khung xem / JPG
  const tf = rotated
    ? (p: Pt): Pt => ({ x: ox + x + (part.h - p.y), y: sheetH - (y + (part.w - p.x)) })
    : (p: Pt): Pt => ({ x: ox + x + p.x, y: sheetH - (y + (part.h - p.y)) });
  // xoay 180° trong khung chi tiết (ghép cặp lồng nhau)
  return flip ? (p) => tf({ x: part.w - p.x, y: part.h - p.y }) : tf;
}

/** Vòng kín gần như đường tròn đều → { tâm, bán kính }. */
export function asCircle(pts: Pt[]): { cx: number; cy: number; r: number } | null {
  if (pts.length < 12) return null;
  const cx = pts.reduce((a, p) => a + p.x, 0) / pts.length,
    cy = pts.reduce((a, p) => a + p.y, 0) / pts.length;
  const rs = pts.map((p) => Math.hypot(p.x - cx, p.y - cy));
  const r = rs.reduce((a, b) => a + b, 0) / rs.length;
  if (r < 0.2) return null;
  const tol = Math.max(0.05, r * 0.01);
  return rs.every((x) => Math.abs(x - r) <= tol) ? { cx, cy, r } : null;
}

/**
 * Gộp các đoạn thẳng hàng chồng lên nhau thành 1 (hợp các khoảng). Đoạn cong (nhiều đoạn ngắn) cũng đi qua đây
 * nhưng hiếm khi trùng nhau nên giữ nguyên.
 */
export function mergeCollinear(segs: Seg[], tol = 0.05): Seg[] {
  const groups = new Map<string, { d: Pt; c: number; iv: [number, number][] }>();
  for (const [a, b] of segs) {
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 1e-6) continue;
    let d = { x: (b.x - a.x) / len, y: (b.y - a.y) / len };
    if (d.x < -1e-9 || (Math.abs(d.x) <= 1e-9 && d.y < 0)) d = { x: -d.x, y: -d.y };
    const c = d.x * a.y - d.y * a.x; // khoảng cách có dấu từ gốc tới đường thẳng
    const key = `${Math.round(Math.atan2(d.y, d.x) * 1e5)}|${Math.round(c / tol)}`;
    const t1 = d.x * a.x + d.y * a.y,
      t2 = d.x * b.x + d.y * b.y;
    const g = groups.get(key) ?? { d, c, iv: [] };
    g.iv.push([Math.min(t1, t2), Math.max(t1, t2)]);
    groups.set(key, g);
  }
  const out: Seg[] = [];
  for (const { d, c, iv } of groups.values()) {
    iv.sort((p, q) => p[0] - q[0]);
    let [s, e] = iv[0];
    const at = (t: number): Pt => ({ x: t * d.x - c * d.y, y: t * d.y + c * d.x });
    for (let i = 1; i <= iv.length; i++) {
      if (i < iv.length && iv[i][0] <= e + tol) {
        e = Math.max(e, iv[i][1]);
        continue;
      }
      out.push([at(s), at(e)]);
      if (i < iv.length) [s, e] = iv[i];
    }
  }
  return out;
}

/** Thêm các đoạn của đường gấp khúc vào `out` (không dùng push(...): mảng lớn vượt giới hạn số tham số). */
const addSegs = (out: Seg[], pts: Pt[], closed: boolean): void => {
  const n = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < n; i++) out.push([pts[i], pts[(i + 1) % pts.length]]);
};

/** Ghi 1 tấm vào builder, dịch ngang `ox` (dùng cho file gộp). */
function writeSheet(b: DxfBuilder, sheet: PackSheet, parts: ReadonlyMap<string, ImportedPart>, opt: NestDxfOptions, ox: number): void {
  const H = sheet.sheetH;
  const loops = (pts: Pt[]): void => {
    const c = asCircle(pts);
    if (c) b.circle('CUT', c.cx, c.cy, c.r);
    else b.polyline('CUT', { kind: 'poly', pts, closed: true }, 0, 0);
  };
  const shared: Seg[] = []; // đường biên + nét cắt hở → gộp khi cắt chung cạnh
  for (const pl of sheet.placements) {
    const part = parts.get(pl.id);
    if (!part) continue;
    const tf = partToSheet(part, pl.x, pl.y, pl.rotated, H, ox, pl.flip);
    const outline = part.outline.map(tf);
    if (part.outlineExact) {
      if (opt.commonLine) addSegs(shared, outline, true);
      else b.polyline('CUT', { kind: 'poly', pts: outline, closed: true }, 0, 0);
    }
    for (const h of part.holes) {
      const pts = h.map(tf);
      // cắt chung cạnh: mép lỗ khoét cũng gộp (chi tiết phụ đặt sát mép lỗ → cạnh trùng chỉ cắt 1 lần)
      if (opt.commonLine && !asCircle(pts)) addSegs(shared, pts, true);
      else loops(pts);
    }
    for (const k of part.cuts) {
      const pts = k.pts.map(tf);
      if (k.closed && !opt.commonLine) loops(pts);
      else if (k.closed && asCircle(pts)) loops(pts);
      else if (opt.commonLine) addSegs(shared, pts, k.closed);
      else b.polyline('CUT', { kind: 'poly', pts, closed: false }, 0, 0);
    }
    if (opt.includeBends) for (const l of part.lines) b.polyline('BEND', { kind: 'poly', pts: l.pts.map(tf), closed: false }, 0, 0);
  }
  for (const [p, q] of mergeCollinear(shared)) b.line('CUT', p.x, p.y, q.x, q.y);
  if (opt.sheetFrame)
    b.polyline(
      'MARK',
      {
        kind: 'poly',
        closed: true,
        pts: [
          { x: ox, y: 0 },
          { x: ox + sheet.sheetW, y: 0 },
          { x: ox + sheet.sheetW, y: H },
          { x: ox, y: H },
        ],
      },
      0,
      0,
    );
}

/** DXF 1 tấm, gốc (0,0) ở góc dưới trái tấm. */
export function sheetToDxf(sheet: PackSheet, parts: ReadonlyMap<string, ImportedPart>, opt: NestDxfOptions): string {
  const b = new DxfBuilder(NEST_LAYERS);
  writeSheet(b, sheet, parts, opt, 0);
  return b.build();
}

/** DXF gộp: các tấm đặt cạnh nhau theo trục X, cách nhau `spacing` mm, khung tấm + nhãn "TAM n" ở layer MARK/TEXT. */
export function sheetsToCombinedDxf(sheets: PackSheet[], parts: ReadonlyMap<string, ImportedPart>, opt: NestDxfOptions, spacing = 300): string {
  const b = new DxfBuilder(NEST_LAYERS);
  let ox = 0;
  for (const s of sheets) {
    writeSheet(b, s, parts, { ...opt, sheetFrame: true }, ox);
    b.text('TEXT', ox + s.sheetW / 2, s.sheetH + 80, 60, `TAM ${s.index}/${sheets.length} - ${s.sheetW}x${s.sheetH}`);
    ox += s.sheetW + spacing;
  }
  return b.build();
}
