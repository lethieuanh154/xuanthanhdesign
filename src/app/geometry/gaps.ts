import { ImportedPart } from './dxf-import';
import { bboxOfPoints, polygonArea } from './math';
import type { PackSheet } from './rect-pack';

/**
 * VÙNG TRỐNG TRÊN TẤM ĐÃ XẾP — để lấp chi tiết nhỏ (part-in-part). TypeScript thuần.
 * Lỗ khoét của chi tiết lớn (ô thiết bị, rãnh tay nắm trên cửa…) vốn thành phôi vụn; lỗ gần chữ nhật đủ lớn
 * được dùng làm chỗ đặt chi tiết phụ.
 */

/** Hình chữ nhật trên tấm: (x, y) = góc TRÊN TRÁI, trục Y hướng XUỐNG (như vị trí xếp). */
export interface GapRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Lỗ khoét gần chữ nhật (diện tích ≥ 95% hình bao) có cạnh ngắn ≥ `minSide` của các chi tiết trên tấm,
 * đổi sang toạ độ tấm (có xét chi tiết xoay 90°).
 */
export function holeRegions(sheet: PackSheet, parts: ReadonlyMap<string, ImportedPart>, minSide: number): GapRegion[] {
  const out: GapRegion[] = [];
  for (const pl of sheet.placements) {
    const part = parts.get(pl.id);
    if (!part) continue;
    for (const h of part.holes) {
      const b = bboxOfPoints(h);
      const bw = b.maxX - b.minX,
        bh = b.maxY - b.minY;
      if (Math.min(bw, bh) < minSide || polygonArea(h) < 0.95 * bw * bh) continue;
      // cục bộ (Y lên) → tấm (Y xuống); xoay 90° ngược chiều kim đồng hồ: (x, y) → (h − y, w − x)
      out.push(
        pl.rotated
          ? { x: pl.x + (part.h - b.maxY), y: pl.y + (part.w - b.maxX), w: bh, h: bw }
          : { x: pl.x + b.minX, y: pl.y + (part.h - b.maxY), w: bw, h: bh },
      );
    }
  }
  return out;
}
