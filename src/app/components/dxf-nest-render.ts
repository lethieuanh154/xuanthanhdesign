import { BBox, DetectResult, ExplodedDxf, ImportedPart, PackSheet, Pt, RawPath, Remnant, sheetRemnant } from '../geometry';

/**
 * Vẽ bằng Canvas 2D thuần — dùng chung cho khung xem (bên trong Konva.Shape) và xuất JPG (canvas ẩn).
 * Đơn vị vẽ là mm; `k` = số px màn hình trên 1 mm ở mức zoom hiện tại (để nét luôn mảnh đều).
 */

export const NEST_BG = '#1f252d';
/** Đường gấp (chấn) — xanh lá theo quy ước bản vẽ phôi của xưởng. */
export const BEND_GREEN = '#3ddc5a';
/** Chi tiết phụ lấp phôi vụn (lỗ khoét / phần tôn dư). */
export const FILL_CYAN = '#5fd3ff';

export interface NestDrawOpts {
  titles: boolean;
  codes: boolean;
  /** 'white' = nét trắng như phần mềm CAM; 'drawing' = giữ màu nét của bản vẽ gốc. */
  colorMode: 'white' | 'drawing';
  /** Chi tiết đang trỏ chuột trong danh sách (key) — tô vàng. */
  highlight?: string | null;
  /** Tổng số tấm của phương án (khi vẽ riêng từng tấm) — mặc định = số tấm đang vẽ. */
  total?: number;
  /** Có giá trị (lề tôn, mm) → khoanh phần tôn dư lớn nhất mỗi tấm + ghi kích thước. */
  remnantMargin?: number;
}

/** Phần dư nhỏ hơn (cạnh ngắn, mm) không khoanh — chỉ là phôi vụn. */
export const REMNANT_MIN = 50;
const remnantCache = new WeakMap<PackSheet, { margin: number; r: Remnant | null }>();

/** Phần tôn dư lớn nhất của tấm (cache theo tấm — tính lại khi đổi lề). */
export function remnantOf(s: PackSheet, margin: number): Remnant | null {
  const c = remnantCache.get(s);
  if (c && c.margin === margin) return c.r;
  const r = sheetRemnant(s, margin, 0);
  remnantCache.set(s, { margin, r });
  return r;
}

export interface NestLayout {
  /** Góc trên trái từng tấm (mm). */
  boxes: { x: number; y: number }[];
  W: number;
  H: number;
  titleH: number;
}

/** Xếp các tấm thành hàng (tối đa `perRow` tấm/hàng), có lề và chỗ ghi tiêu đề; mỗi tấm có thể khác khổ. */
export function nestLayout(sizes: { w: number; h: number }[], titles: boolean, perRow = 6): NestLayout {
  const big = sizes.reduce((a, s) => Math.max(a, s.w, s.h), 1);
  const gap = Math.round(big * 0.06);
  const titleH = titles ? Math.round(big * 0.035) : 0;
  const pad = gap;
  const boxes: { x: number; y: number }[] = [];
  let y = pad + titleH,
    W = 0;
  for (let r = 0; r * perRow < sizes.length; r++) {
    const row = sizes.slice(r * perRow, (r + 1) * perRow);
    let x = pad;
    for (const s of row) {
      boxes.push({ x, y });
      x += s.w + gap;
    }
    W = Math.max(W, x - gap + pad);
    y += Math.max(...row.map((s) => s.h)) + titleH + gap;
  }
  return { boxes, W: Math.max(W, 2 * pad), H: Math.max(y - gap - titleH + pad, 2 * pad), titleH };
}

function polyPath(c: CanvasRenderingContext2D, pts: Pt[], tf: (p: Pt) => Pt, closed: boolean): void {
  if (!pts.length) return;
  const a = tf(pts[0]);
  c.moveTo(a.x, a.y);
  for (let i = 1; i < pts.length; i++) {
    const b = tf(pts[i]);
    c.lineTo(b.x, b.y);
  }
  if (closed) c.closePath();
}

/** Toạ độ cục bộ chi tiết (Y lên) → toạ độ tấm (Y xuống), có xoay 90° ngược chiều kim đồng hồ. */
function placeTf(part: ImportedPart, x: number, y: number, rotated: boolean, flip = false): (p: Pt) => Pt {
  const tf = rotated ? (p: Pt): Pt => ({ x: x + (part.h - p.y), y: y + (part.w - p.x) }) : (p: Pt): Pt => ({ x: x + p.x, y: y + (part.h - p.y) });
  return flip ? (p) => tf({ x: part.w - p.x, y: part.h - p.y }) : tf;
}

export function drawNest(
  c: CanvasRenderingContext2D,
  k: number,
  sheets: PackSheet[],
  parts: ReadonlyMap<string, ImportedPart>,
  lay: NestLayout,
  opts: NestDrawOpts,
): void {
  const lw = 1.25 / k;
  const white = '#eef1f4';
  sheets.forEach((s, i) => {
    const o = lay.boxes[i];
    if (!o) return;
    const sheet = { w: s.sheetW, h: s.sheetH };
    // tấm tôn
    c.fillStyle = '#262d36';
    c.fillRect(o.x, o.y, sheet.w, sheet.h);
    c.strokeStyle = '#5d6874';
    c.lineWidth = lw;
    c.strokeRect(o.x, o.y, sheet.w, sheet.h);
    if (opts.titles) {
      const net = s.placements.reduce((a, p) => a + (parts.get(p.id)?.area ?? 0), 0);
      const pct = Math.round((net / (sheet.w * sheet.h)) * 1000) / 10;
      c.fillStyle = '#cfd6dd';
      c.font = `600 ${lay.titleH * 0.55}px Inter, 'Segoe UI', Arial, sans-serif`;
      c.textBaseline = 'alphabetic';
      c.textAlign = 'left';
      const nFill = s.placements.filter((p) => p.filler).length;
      const info = s.whole ? 'sắp sẵn' : `${s.placements.length - nFill} chi tiết${nFill ? ` + ${nFill} phụ` : ''} · ${pct}%`;
      c.fillText(`Tấm ${s.index}/${opts.total ?? sheets.length} · ${sheet.w}×${sheet.h} · ${info}`, o.x, o.y - lay.titleH * 0.3);
    }
    // phần tôn dư lớn nhất — khoanh nét đứt cam + kích thước (để dành ghép chi tiết khác)
    const rm = opts.remnantMargin !== undefined ? remnantOf(s, opts.remnantMargin) : null;
    if (rm && Math.min(rm.w, rm.h) >= REMNANT_MIN) {
      c.fillStyle = 'rgba(255, 167, 38, 0.07)';
      c.fillRect(o.x + rm.x, o.y + rm.y, rm.w, rm.h);
      c.strokeStyle = '#ffa726';
      c.lineWidth = 1.2 * lw;
      c.setLineDash([10 / k, 6 / k]);
      c.strokeRect(o.x + rm.x, o.y + rm.y, rm.w, rm.h);
      c.setLineDash([]);
      const label = `Dư ${Math.round(rm.w)}×${Math.round(rm.h)}`;
      const vertical = rm.h > rm.w * 1.5;
      const fs = Math.min(Math.max(12 / k, 30), (vertical ? rm.w : rm.h) * 0.5, ((vertical ? rm.h : rm.w) / label.length) * 1.6);
      c.save();
      c.translate(o.x + rm.x + rm.w / 2, o.y + rm.y + rm.h / 2);
      if (vertical) c.rotate(-Math.PI / 2);
      c.fillStyle = '#ffa726';
      c.font = `700 ${fs}px Inter, 'Segoe UI', Arial, sans-serif`;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(label, 0, 0);
      c.restore();
    }
    for (const pl of s.placements) {
      const part = parts.get(pl.id);
      if (!part) continue;
      const tf = placeTf(part, o.x + pl.x, o.y + pl.y, pl.rotated, pl.flip);
      const hi = opts.highlight === pl.id;
      if (hi) {
        c.beginPath();
        polyPath(c, part.outline, tf, true);
        c.fillStyle = 'rgba(255, 212, 0, 0.18)';
        c.fill();
      }
      // nét phụ (đường chấn…) vẽ trước, mờ hơn
      c.lineWidth = lw * 0.8;
      for (const l of part.lines) {
        c.beginPath();
        polyPath(c, l.pts, tf, false);
        c.strokeStyle = opts.colorMode === 'drawing' && !l.auto ? l.color : BEND_GREEN; // quy ước: gấp = xanh lá
        c.stroke();
      }
      c.lineWidth = lw;
      // chi tiết phụ lấp phôi vụn: xanh lơ để phân biệt
      const col = (drawingColor: string): string => (hi ? '#ffd400' : opts.colorMode === 'drawing' ? drawingColor : pl.filler ? FILL_CYAN : white);
      // biên dạng hở: bao lồi chỉ là hình tính toán, không vẽ — hình thật nằm trong `cuts`
      if (part.outlineExact) {
        c.beginPath();
        polyPath(c, part.outline, tf, true);
        c.strokeStyle = col(part.color);
        c.stroke();
      }
      part.holes.forEach((h, j) => {
        c.beginPath();
        polyPath(c, h, tf, true);
        c.strokeStyle = col(part.holeColors[j]);
        c.stroke();
      });
      for (const k2 of part.cuts) {
        c.beginPath();
        polyPath(c, k2.pts, tf, k2.closed);
        c.strokeStyle = col(k2.color);
        c.stroke();
      }
      if (opts.codes) {
        const fs = Math.min(Math.max(14 / k, 40), Math.min(pl.w, pl.h) / 3);
        c.fillStyle = '#ffd400';
        c.font = `700 ${fs}px Inter, 'Segoe UI', Arial, sans-serif`;
        c.textAlign = 'center';
        c.textBaseline = 'middle';
        const cx = pl.x + pl.w / 2;
        let cy = pl.y + pl.h / 2;
        // tâm rơi vào chi tiết nằm trong lỗ khoét → dời nhãn lên sát mép trên để khỏi đè
        if (!pl.nested && s.placements.some((q) => q.nested && cx >= q.x && cx <= q.x + q.w && cy >= q.y && cy <= q.y + q.h)) cy = pl.y + fs * 0.9;
        c.fillText(part.code, o.x + cx, o.y + cy);
      }
    }
  });
}

export type LayerMode = 'cut' | 'show' | 'off';

/** Bản vẽ gốc: nét mờ + chi tiết nhận dạng (xanh = đưa vào sắp tôn, xám đứt = bỏ), nét hở màu đỏ. */
export function drawSource(
  c: CanvasRenderingContext2D,
  k: number,
  ex: ExplodedDxf,
  det: DetectResult,
  roleOf: (p: RawPath) => LayerMode,
  included: (key: string) => boolean,
  keyOf: (p: ImportedPart) => string,
  highlight: string | null,
  labelOf: (p: ImportedPart) => string = (p) => p.code,
): void {
  const ext = ex.extents;
  const W = (p: Pt): Pt => ({ x: p.x - ext.minX, y: ext.maxY - p.y });
  const lw = 1 / k;
  // 0) khung bảng phôi (đã bỏ khỏi danh sách chi tiết) — viền trắng đứt
  c.beginPath();
  for (const f of det.frames) polyPath(c, f, W, true);
  c.strokeStyle = '#cfd6dd';
  c.lineWidth = 1.5 * lw;
  c.setLineDash([10 / k, 6 / k]);
  c.stroke();
  c.setLineDash([]);
  // 1) toàn bộ nét theo layer — gộp 1 path cho mỗi nhóm để vẽ nhanh
  for (const mode of ['show', 'cut'] as const) {
    c.beginPath();
    for (const p of ex.paths) if (roleOf(p) === mode) polyPath(c, p.pts, W, p.closed);
    c.strokeStyle = mode === 'cut' ? '#56606b' : '#2f7a3f'; // nét gấp: xanh lá tối
    c.lineWidth = lw;
    c.stroke();
  }
  // 2) chi tiết
  for (const part of det.parts) {
    const key = keyOf(part);
    const on = included(key);
    const hi = highlight === key;
    const tf = (p: Pt): Pt => W({ x: p.x + part.world.minX, y: p.y + part.world.minY });
    // vùng chi tiết (biên dạng thật hoặc bao lồi) — tô nền
    c.beginPath();
    polyPath(c, part.outline, tf, true);
    for (const h of part.holes) polyPath(c, h, tf, true);
    if (on || hi) {
      c.fillStyle = hi ? 'rgba(255, 212, 0, 0.22)' : part.outlineExact ? 'rgba(57, 255, 20, 0.09)' : 'rgba(255, 152, 0, 0.10)';
      c.fill('evenodd');
    }
    // nét: xanh = biên dạng kín; cam = biên dạng hở (vẽ bao lồi đứt nét + nét thật)
    const stroke = hi ? '#ffd400' : !on ? '#8a96a3' : part.outlineExact ? '#39ff14' : '#ff9800';
    c.strokeStyle = stroke;
    c.lineWidth = (on ? 1.4 : 1) * lw;
    c.setLineDash(on && part.outlineExact ? [] : [6 / k, 4 / k]);
    c.beginPath();
    polyPath(c, part.outline, tf, true);
    c.stroke();
    c.setLineDash([]);
    c.beginPath();
    for (const h of part.holes) polyPath(c, h, tf, true);
    for (const q of part.cuts) polyPath(c, q.pts, tf, q.closed);
    c.lineWidth = lw;
    c.stroke();
    // đường gấp tự nhận từ nét trắng — nét đứt xanh để soát
    const autos = part.lines.filter((l) => l.auto);
    if (autos.length) {
      c.beginPath();
      for (const l of autos) polyPath(c, l.pts, tf, false);
      c.strokeStyle = hi ? '#ffd400' : BEND_GREEN;
      c.lineWidth = 1.6 * lw;
      c.setLineDash([8 / k, 4 / k]);
      c.stroke();
      c.setLineDash([]);
    }
    // mã chi tiết
    const fs = Math.min(13 / k, Math.min(part.w, part.h) / 3);
    if (fs * k >= 6) {
      c.fillStyle = on ? '#ffd400' : '#8a96a3';
      c.font = `700 ${fs}px Inter, 'Segoe UI', Arial, sans-serif`;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      const m = W({ x: (part.world.minX + part.world.maxX) / 2, y: (part.world.minY + part.world.maxY) / 2 });
      c.fillText(labelOf(part), m.x, m.y);
    }
  }
  // 3) nét layer cắt bị bỏ (đường lẻ, nhóm quá nhỏ)
  c.beginPath();
  for (const o of det.ignored) polyPath(c, o, W, false);
  c.strokeStyle = '#ff5252';
  c.lineWidth = 1.2 * lw;
  c.stroke();
}

/** Toạ độ thế giới của điểm trên khung xem bản vẽ gốc. */
export function sourceToWorld(ext: BBox, p: Pt): Pt {
  return { x: p.x + ext.minX, y: ext.maxY - p.y };
}
