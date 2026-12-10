import { ImportedPart, pointInPolygon } from './dxf-import';
import { bboxOfPoints, polygonArea, segmentHitsBBox } from './math';
import { localToSheet, type PackSheet } from './rect-pack';
import type { Pt } from './types';

/**
 * VÙNG TRỐNG TRÊN TẤM ĐÃ XẾP — để lấp chi tiết nhỏ (part-in-part). TypeScript thuần.
 * Lỗ khoét của chi tiết lớn (ô thiết bị, rãnh tay nắm, lỗ bát giác…) vốn thành phôi vụn; lỗ đủ lớn được dùng làm
 * chỗ đặt chi tiết khác. Lỗ gần chữ nhật dùng cả hình bao; lỗ khác (bát giác, tròn…) dùng các ô chữ nhật lớn nhất
 * nằm gọn trong lỗ.
 */

/** Hình chữ nhật: (x, y) = góc TRÊN TRÁI, trục Y hướng XUỐNG (như vị trí xếp). */
export interface GapRegion {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Lỗ không chữ nhật: các ô chữ nhật tối đại nằm trong lỗ (cùng hệ toạ độ, chồng nhau được). Không có = cả vùng. */
  free?: GapRegion[];
}

/** Lỗ có diện tích ≥ tỉ lệ này × hình bao → coi là chữ nhật, dùng cả hình bao. */
const RECT_FILL = 0.95;
/** Số ô chữ nhật tối đa giữ lại cho 1 lỗ không chữ nhật (rải đều từ ô dẹt ngang tới ô dẹt dọc). */
const MAX_FREE = 8;
/** Số ô lưới theo cạnh dài của lỗ khi dò ô chữ nhật nội tiếp. */
const GRID = 100;

/** Ô chữ nhật tối đại (cạnh ≥ `minSide`) nằm gọn trong đa giác — toạ độ đa giác (Y lên). */
function innerRects(poly: Pt[], minSide: number): GapRegion[] {
  const b = bboxOfPoints(poly);
  const bw = b.maxX - b.minX,
    bh = b.maxY - b.minY;
  const cell = Math.max(0.5, Math.max(bw, bh) / GRID);
  const nx = Math.floor(bw / cell),
    ny = Math.floor(bh / cell);
  if (nx < 1 || ny < 1) return [];
  const ox = b.minX + (bw - nx * cell) / 2,
    oy = b.minY + (bh - ny * cell) / 2;
  const cw = nx + 1;
  const corner = new Uint8Array(cw * (ny + 1));
  for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) corner[j * cw + i] = pointInPolygon({ x: ox + i * cell, y: oy + j * cell }, poly) ? 1 : 0;
  const cellIn = (i: number, j: number): boolean => !!(corner[j * cw + i] & corner[j * cw + i + 1] & corner[(j + 1) * cw + i] & corner[(j + 1) * cw + i + 1]);

  // mỗi hàng: cột cao (số ô liền nhau tới hàng này) → mở rộng trái/phải → ứng viên; mọi ô tối đại đều có mặt
  const minCells = minSide / cell - 1e-9;
  const height = new Int32Array(nx);
  const cand = new Map<string, [number, number, number, number]>();
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) height[i] = cellIn(i, j) ? height[i] + 1 : 0;
    for (let i = 0; i < nx; i++) {
      const hg = height[i];
      if (hg < minCells || (i > 0 && height[i - 1] === hg)) continue;
      let l = i,
        r = i;
      while (l > 0 && height[l - 1] >= hg) l--;
      while (r < nx - 1 && height[r + 1] >= hg) r++;
      if (r - l + 1 >= minCells) cand.set(`${l},${r},${j}`, [l, r + 1, j - hg + 1, j + 1]);
    }
  }
  // bỏ ô nằm gọn trong ô khác
  const all = [...cand.values()].sort((a, b) => (b[1] - b[0]) * (b[3] - b[2]) - (a[1] - a[0]) * (a[3] - a[2]));
  const kept: [number, number, number, number][] = [];
  for (const a of all) if (!kept.some((k) => a[0] >= k[0] && a[1] <= k[1] && a[2] >= k[2] && a[3] <= k[3])) kept.push(a);

  const inside = (r: GapRegion): boolean => {
    const e = 1e-4;
    const box = { minX: r.x + e, minY: r.y + e, maxX: r.x + r.w - e, maxY: r.y + r.h - e };
    return poly.every((p, k) => !segmentHitsBBox(p, poly[(k + 1) % poly.length], box));
  };
  const rects = kept
    .map(([i0, i1, j0, j1]) => ({ x: ox + i0 * cell, y: oy + j0 * cell, w: (i1 - i0) * cell, h: (j1 - j0) * cell }))
    .filter(inside)
    .sort((a, b) => a.w - b.w);
  if (rects.length <= MAX_FREE) return rects;
  const big = rects.reduce((a, r) => (r.w * r.h > a.w * a.h ? r : a));
  const pick = new Set([big, rects[0], rects[rects.length - 1]]);
  for (let k = 1; pick.size < MAX_FREE && k < MAX_FREE - 1; k++) pick.add(rects[Math.round((k * (rects.length - 1)) / (MAX_FREE - 1))]);
  return [...pick];
}

const holeCache = new WeakMap<ImportedPart, Map<number, GapRegion[][]>>();

/**
 * Ô chữ nhật dùng được trong từng lỗ khoét (cạnh ngắn ≥ `minSide`) của chi tiết — toạ độ chi tiết chưa xoay,
 * gốc ở góc TRÊN TRÁI hình bao, Y xuống. Mỗi phần tử = 1 lỗ (các ô của cùng 1 lỗ chồng nhau được).
 */
export function partHoleRects(part: ImportedPart, minSide: number): GapRegion[][] {
  let m = holeCache.get(part);
  if (!m) holeCache.set(part, (m = new Map()));
  const hit = m.get(minSide);
  if (hit) return hit;
  const out: GapRegion[][] = [];
  for (const h of part.holes) {
    const b = bboxOfPoints(h);
    const bw = b.maxX - b.minX,
      bh = b.maxY - b.minY;
    if (Math.min(bw, bh) < minSide) continue;
    const rects = polygonArea(h) >= RECT_FILL * bw * bh ? [{ x: b.minX, y: b.minY, w: bw, h: bh }] : innerRects(h, minSide);
    // Y lên → Y xuống
    if (rects.length) out.push(rects.map((r) => ({ x: r.x, y: part.h - (r.y + r.h), w: r.w, h: r.h })));
  }
  m.set(minSide, out);
  return out;
}

/**
 * Lỗ khoét có cạnh ngắn ≥ `minSide` của các chi tiết trên tấm, đổi sang toạ độ tấm (có xét chi tiết xoay 90°).
 * Lỗ không chữ nhật: vùng = hình bao các ô, `free` = các ô.
 */
export function holeRegions(sheet: PackSheet, parts: ReadonlyMap<string, ImportedPart>, minSide: number): GapRegion[] {
  const out: GapRegion[] = [];
  for (const pl of sheet.placements) {
    const part = parts.get(pl.id);
    if (!part) continue;
    for (const rects of partHoleRects(part, minSide)) {
      const free = rects.map((r) => localToSheet(pl, part.w, part.h, r));
      if (free.length === 1) {
        out.push(free[0]);
        continue;
      }
      const x = Math.min(...free.map((r) => r.x)),
        y = Math.min(...free.map((r) => r.y));
      const w = Math.max(...free.map((r) => r.x + r.w)) - x,
        h = Math.max(...free.map((r) => r.y + r.h)) - y;
      out.push({ x, y, w, h, free });
    }
  }
  return out;
}
