import { BBox } from './types';
import { DrawingText, ImportedPart } from './dxf-import';
import { removeDiacritics } from './math';

/**
 * ĐỌC SỐ LƯỢNG TỪ CHỮ TRONG BẢN VẼ PHÔI — TypeScript thuần.
 *  - Tiêu đề nhóm:  "TỦ ĐIỆN TN KT : 500x400x220 ( 20 TỦ)", "TỦ ĐIỆN 02 1400x700x250 : 5 CAI" → nhóm × 20 / × 5.
 *  - Nhãn chi tiết: "SL:5P", "SL 10", "SL=20C" → TỔNG số tấm cần cắt của chi tiết đó (đã nhân số bộ).
 * Quy tắc:
 *  - Bản vẽ có khung bao (ô chữ nhật viền chứa bảng phôi) → CHỈ chi tiết trong khung được chọn; ngoài khung
 *    (hình chiếu tủ, hình minh hoạ) mặc định BỎ.
 *  - Nhãn SL ghi DƯỚI chi tiết → ưu tiên gán cho chi tiết ngay phía trên nhãn.
 *  - Chi tiết có nhãn SL → số lượng = SL.
 *  - Không khung: chi tiết không nhãn thuộc nhóm có dùng nhãn → hình chiếu → BỎ; nhóm không dùng nhãn → số bộ nhóm.
 *  - Không thuộc nhóm nào → 1.
 * Đổi số bộ của nhóm: chi tiết theo nhóm = số bộ mới; chi tiết có nhãn = SL × (số bộ mới / số bộ gốc).
 */

export interface QtyGroup {
  id: string;
  title: string;
  count: number;
  x: number;
  y: number;
  h: number;
}

export interface PartQty {
  group: string | null;
  /** Số ghi trên nhãn SL (null = không có nhãn). */
  label: number | null;
  /** Nằm trong khung bao bảng phôi. */
  inFrame: boolean;
  include: boolean;
}

export interface QtyPlan {
  groups: QtyGroup[];
  byPart: Record<string, PartQty>;
  /** Số nhãn SL đọc được / gán được cho chi tiết. */
  labels: number;
  labelsUsed: number;
}

const UNIT = '(TU|CAI|BO|CHIEC)';

/** Số bộ trong tiêu đề nhóm, null nếu không phải tiêu đề. */
export function parseGroupCount(text: string): number | null {
  if (parseSlLabel(text) !== null) return null;
  const t = removeDiacritics(text).toUpperCase();
  const m = t.match(new RegExp(`\\(\\s*(\\d+)\\s*${UNIT}\\s*\\)`)) ?? t.match(new RegExp(`[:\\-]\\s*(\\d+)\\s*${UNIT}\\b`));
  return m ? Number(m[1]) : null;
}

/** Số trên nhãn "SL:5P" / "SL 10" / "SL=20C"; null nếu không phải nhãn SL. */
export function parseSlLabel(text: string): number | null {
  const t = removeDiacritics(text).toUpperCase().replace(/\s+/g, '');
  const m = t.match(/^SL[:=.]?(\d+)(P|C|CAI|TAM|CT|PCS|CHIEC)?$/);
  return m ? Number(m[1]) : null;
}

/** Khoảng cách từ điểm tới hình bao (0 nếu nằm trong). */
const distToBox = (x: number, y: number, b: ImportedPart['world']): number =>
  Math.hypot(Math.max(b.minX - x, 0, x - b.maxX), Math.max(b.minY - y, 0, y - b.maxY));

export function assignQuantities(parts: ImportedPart[], texts: DrawingText[], keyOf: (p: ImportedPart) => string, frames: BBox[] = []): QtyPlan {
  const inFrame = parts.map((p) => frames.some((f) => p.world.minX >= f.minX && p.world.maxX <= f.maxX && p.world.minY >= f.minY && p.world.maxY <= f.maxY));
  const groups: QtyGroup[] = [];
  const labels: { n: number; x: number; y: number; h: number }[] = [];
  for (const t of texts) {
    const sl = parseSlLabel(t.text);
    if (sl !== null) {
      // tâm nhãn ≈ điểm chèn + nửa bề rộng chữ (≈ 0,6·h mỗi ký tự)
      labels.push({ n: sl, x: t.x + (t.text.length * 0.6 * t.h) / 2, y: t.y + t.h / 2, h: t.h });
      continue;
    }
    const n = parseGroupCount(t.text);
    if (n !== null) groups.push({ id: `g${groups.length + 1}`, title: t.text, count: n, x: t.x, y: t.y, h: t.h });
  }

  // nhãn ↔ chi tiết: ghép cặp gần nhất trước (1 nhãn ↔ 1 chi tiết), chỉ trong bán kính 10·cỡ chữ (≥ 300 mm).
  // Nhãn ghi DƯỚI chi tiết: chi tiết nằm dưới nhãn hoặc ngoài khung (khi có khung) bị tính xa gấp 3.
  const pairs: { l: number; p: number; d: number }[] = [];
  labels.forEach((l, li) => {
    const lim = Math.max(10 * l.h, 300);
    parts.forEach((p, pi) => {
      let d = distToBox(l.x, l.y, p.world);
      if (d > lim) return;
      if (p.world.maxY < l.y) d *= 3; // chi tiết nằm hẳn dưới nhãn
      if (frames.length && !inFrame[pi]) d *= 3;
      pairs.push({ l: li, p: pi, d });
    });
  });
  pairs.sort((a, b) => a.d - b.d);
  const labelOf = new Map<number, number>();
  const usedLabel = new Set<number>();
  for (const pr of pairs) {
    if (usedLabel.has(pr.l) || labelOf.has(pr.p)) continue;
    usedLabel.add(pr.l);
    labelOf.set(pr.p, labels[pr.l].n);
  }

  // chi tiết ↔ nhóm: tiêu đề gần nhất nằm PHÍA TRÊN mép trên chi tiết
  const groupOf = parts.map((p) => {
    let best: QtyGroup | null = null,
      bestD = Infinity;
    for (const g of groups) {
      if (g.y < p.world.maxY - g.h) continue;
      const gw = g.title.length * 0.6 * g.h;
      const dx = Math.max(p.world.minX - (g.x + gw), 0, g.x - p.world.maxX);
      const d = Math.hypot(dx, g.y - p.world.maxY);
      if (d < bestD) {
        bestD = d;
        best = g;
      }
    }
    return best;
  });
  const groupUsesLabels = new Set(parts.map((_, i) => (labelOf.has(i) ? groupOf[i]?.id : undefined)).filter((x): x is string => !!x));

  const byPart: Record<string, PartQty> = {};
  parts.forEach((p, i) => {
    const g = groupOf[i];
    const label = labelOf.get(i) ?? null;
    const include = frames.length ? inFrame[i] : label !== null || !g || !groupUsesLabels.has(g.id);
    byPart[keyOf(p)] = { group: g?.id ?? null, label, inFrame: inFrame[i], include };
  });
  return { groups, byPart, labels: labels.length, labelsUsed: usedLabel.size };
}

/** Số lượng cuối của 1 chi tiết theo kế hoạch + số bộ nhóm (có thể đã sửa). */
export function planQty(q: PartQty | undefined, groups: QtyGroup[], countOf: (g: QtyGroup) => number): number {
  if (!q) return 1;
  const g = q.group ? groups.find((x) => x.id === q.group) : undefined;
  if (q.label !== null) return g && g.count > 0 ? Math.round((q.label * countOf(g)) / g.count) : q.label;
  return g ? countOf(g) : 1;
}
