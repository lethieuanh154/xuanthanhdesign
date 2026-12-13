import { Pt } from './types';
import type { ImportedPart } from './dxf-import';

/**
 * TỰ NHẬN ĐƯỜNG GẤP vẽ bằng nét cắt (bản vẽ không tô xanh lá).
 * TypeScript thuần, không phụ thuộc Angular.
 *
 * Ý tưởng: đường cắt luôn có ít nhất 1 phía KHÔNG phải tôn (phía ngoài tấm hoặc trong lỗ);
 * đường gấp nằm giữa tấm nên CẢ HAI phía đều là tôn. Cách thử:
 *  1. vẽ mọi nét của chi tiết (biên, lỗ, nét cắt) lên lưới ô vuông (~1 mm), nét dày 3 ô để bịt khe < 1 ô;
 *  2. loang từ viền lưới vào → các ô "ngoài tấm" (kể cả rãnh / hốc hở ra ngoài);
 *  3. vùng kín MẢNH (rộng TB ≤ 30 mm) lọt giữa tấm, không chạm biên ngoài (rãnh / gân vẽ chồng nét) → không phải tôn;
 *  4. với mỗi đoạn thẳng của nét cắt (dài ≥ minLen): lấy mẫu 2 bên tại 25 / 50 / 75 % chiều dài —
 *     ≥ 2/3 điểm mẫu có cả 2 bên là tôn (không ở ngoài tấm, không trong lỗ / vùng kín nhỏ) → đường gấp.
 * Biên dạng hở / không kín → loang tràn vào trong → không nhận gì (an toàn: thà bỏ sót hơn nhận nhầm).
 */

export interface AutoBendOptions {
  /** Đoạn ngắn hơn (mm) không xét — dấu tâm, gờ nhỏ. */
  minLen: number;
  /** Cỡ ô lưới tối đa (mm). */
  maxCell?: number;
  /** Số ô tối đa theo cạnh dài (giới hạn bộ nhớ / thời gian). */
  maxCells?: number;
}

/** Vùng kín lọt giữa tấm, bề rộng trung bình ≤ giá trị này (mm) = rãnh / gân, không phải tôn. */
const ISLAND_MAX_WIDTH = 30;

function inPoly(q: Pt, poly: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; i = i + 1) {
    const a = poly[i],
      b = poly[j];
    if (a.y > q.y !== b.y > q.y && q.x < ((b.x - a.x) * (q.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
    j = i;
  }
  return inside;
}

/** Tách đường gấp khỏi `cuts` của 1 chi tiết. Trả về chi tiết mới (không đổi nếu không nhận được gì). */
export function autoBends(part: ImportedPart, opt: AutoBendOptions): ImportedPart {
  const segLen = (a: Pt, b: Pt): number => Math.hypot(b.x - a.x, b.y - a.y);
  // có đoạn nào đủ dài để xét không — tránh dựng lưới vô ích
  const hasCand = part.cuts.some((c) => c.pts.some((p, i) => i > 0 && segLen(c.pts[i - 1], p) >= opt.minLen) || (c.closed && c.pts.length > 2 && segLen(c.pts[c.pts.length - 1], c.pts[0]) >= opt.minLen));
  if (!hasCand) return part;

  const cell = Math.max(opt.maxCell ?? 1, Math.max(part.w, part.h) / (opt.maxCells ?? 1600));
  const pad = 3;
  const nx = Math.ceil(part.w / cell) + 2 * pad + 1,
    ny = Math.ceil(part.h / cell) + 2 * pad + 1;
  const WALL = 1,
    OUT = 2;
  const g = new Uint8Array(nx * ny);
  const ix = (x: number): number => Math.floor(x / cell) + pad;
  const iy = (y: number): number => Math.floor(y / cell) + pad;
  const mark = (cx: number, cy: number): void => {
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++) {
        const x = cx + dx,
          y = cy + dy;
        if (x >= 0 && y >= 0 && x < nx && y < ny) g[y * nx + x] = WALL;
      }
  };
  const drawSeg = (a: Pt, b: Pt): void => {
    const n = Math.max(1, Math.ceil(segLen(a, b) / (cell * 0.5)));
    for (let k = 0; k <= n; k++) mark(ix(a.x + ((b.x - a.x) * k) / n), iy(a.y + ((b.y - a.y) * k) / n));
  };
  const drawPoly = (pts: Pt[], closed: boolean): void => {
    for (let i = 1; i < pts.length; i++) drawSeg(pts[i - 1], pts[i]);
    if (closed && pts.length > 2) drawSeg(pts[pts.length - 1], pts[0]);
  };
  if (part.outlineExact) drawPoly(part.outline, true);
  for (const h of part.holes) drawPoly(h, true);
  for (const c of part.cuts) drawPoly(c.pts, c.closed);

  // loang ngoài tấm từ viền lưới
  const stack = new Int32Array(nx * ny);
  let sp = 0;
  const seed = (i: number): void => {
    if (g[i] === 0) {
      g[i] = OUT;
      stack[sp++] = i;
    }
  };
  for (let x = 0; x < nx; x++) seed(x), seed((ny - 1) * nx + x);
  for (let y = 0; y < ny; y++) seed(y * nx), seed(y * nx + nx - 1);
  while (sp > 0) {
    const i = stack[--sp];
    const x = i % nx;
    if (x > 0) seed(i - 1);
    if (x < nx - 1) seed(i + 1);
    if (i >= nx) seed(i - nx);
    if (i < nx * (ny - 1)) seed(i + nx);
  }

  // vùng kín nhỏ lọt giữa tấm (không chạm biên ngoài): rãnh / gân vẽ bằng nét chồng chéo chưa thành lỗ —
  // không coi là tôn, để viền của nó vẫn là nét cắt. Vùng lớn (giữa 4 đường gấp của cửa) vẫn là tôn.
  const near = new Uint8Array(nx * ny); // cách ô ngoài tấm ≤ NEAR ô
  const NEAR = 5;
  {
    let cur: number[] = [];
    for (let i = 0; i < g.length; i++) if (g[i] === OUT) (near[i] = 1), cur.push(i);
    for (let d = 0; d < NEAR && cur.length; d++) {
      const nxt: number[] = [];
      for (const i of cur) {
        const x = i % nx;
        for (const j of [x > 0 ? i - 1 : -1, x < nx - 1 ? i + 1 : -1, i - nx, i + nx])
          if (j >= 0 && j < g.length && !near[j]) (near[j] = 1), nxt.push(j);
      }
      cur = nxt;
    }
  }
  const label = new Int32Array(nx * ny).fill(-1);
  const island: boolean[] = [];
  for (let s = 0; s < g.length; s++) {
    if (g[s] !== 0 || label[s] >= 0) continue;
    const id = island.length;
    let n = 0,
      touches = false,
      x0 = nx,
      x1 = 0,
      y0 = ny,
      y1 = 0;
    label[s] = id;
    sp = 0;
    stack[sp++] = s;
    while (sp > 0) {
      const i = stack[--sp];
      n++;
      if (near[i]) touches = true;
      const x = i % nx,
        y = (i - x) / nx;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (const j of [x > 0 ? i - 1 : -1, x < nx - 1 ? i + 1 : -1, i - nx, i + nx])
        if (j >= 0 && j < g.length && g[j] === 0 && label[j] < 0) (label[j] = id), (stack[sp++] = j);
    }
    // bề rộng trung bình ≈ diện tích / chiều dài bao (tính cả 3 ô nét bao quanh)
    const avgWidth = (n / (Math.max(x1 - x0, y1 - y0) + 1) + 3) * cell;
    island.push(!touches && avgWidth <= ISLAND_MAX_WIDTH);
  }

  const holeBoxes = part.holes.map((h) => {
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const p of h) (minX = Math.min(minX, p.x)), (minY = Math.min(minY, p.y)), (maxX = Math.max(maxX, p.x)), (maxY = Math.max(maxY, p.y));
    return { minX, minY, maxX, maxY };
  });
  const inHole = (q: Pt): boolean => part.holes.some((h, k) => q.x >= holeBoxes[k].minX && q.x <= holeBoxes[k].maxX && q.y >= holeBoxes[k].minY && q.y <= holeBoxes[k].maxY && inPoly(q, h));
  /** 1 phía là tôn: đi dọc pháp tuyến, bỏ qua ô nét (của chính nó / nét sát bên), ô trống đầu tiên quyết định. */
  const sideIsSheet = (p: Pt, nxv: number, nyv: number): boolean => {
    for (let k = 2.5; k <= 8; k += 1) {
      const q = { x: p.x + nxv * k * cell, y: p.y + nyv * k * cell };
      const cx = ix(q.x),
        cy = iy(q.y);
      if (cx < 0 || cy < 0 || cx >= nx || cy >= ny) return false;
      const v = g[cy * nx + cx];
      if (v === WALL) continue;
      return v !== OUT && !island[label[cy * nx + cx]] && !inHole(q);
    }
    return false;
  };
  /** Đoạn tôn trống nối tiếp đầu mút theo hướng (dx, dy) tới nét / ngoài tấm đầu tiên (bỏ qua ô nét của chính nó). */
  const freeRun = (p: Pt, dx: number, dy: number): number => {
    const step = cell * 0.5;
    let free = 0;
    for (let k = 0; k < 2 * (nx + ny); k++) {
      const cx = ix(p.x + dx * k * step),
        cy = iy(p.y + dy * k * step);
      if (cx < 0 || cy < 0 || cx >= nx || cy >= ny) return free;
      const v = g[cy * nx + cx];
      if (v === WALL) {
        if (free > 0) return free;
        continue;
      }
      if (v === OUT) return free;
      free += step;
    }
    return free;
  };
  const isBend = (a: Pt, b: Pt): boolean => {
    const L = segLen(a, b);
    if (L < opt.minLen) return false;
    const ux = (b.x - a.x) / L,
      uy = (b.y - a.y) / L;
    // đường gấp chạy gần hết bề ngang tôn theo hướng của nó; vạch dấu ngắn lơ lửng giữa tấm → không phải gấp
    if (freeRun(a, -ux, -uy) + freeRun(b, ux, uy) > L) return false;
    let ok = 0;
    for (const t of [0.25, 0.5, 0.75]) {
      const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
      if (sideIsSheet(p, -uy, ux) && sideIsSheet(p, uy, -ux)) ok++;
    }
    return ok >= 2;
  };

  const cuts: ImportedPart['cuts'] = [];
  const lines: ImportedPart['lines'] = [];
  for (const c of part.cuts) {
    const pts = c.closed && c.pts.length > 2 ? [...c.pts, c.pts[0]] : c.pts;
    const flags = pts.slice(1).map((p, i) => isBend(pts[i], p));
    if (!flags.some(Boolean)) {
      cuts.push(c);
      continue;
    }
    // tách: đoạn gấp → lines; các đoạn cắt liền nhau giữ thành 1 nét hở
    let run: Pt[] = [];
    const flush = (): void => {
      if (run.length >= 2) cuts.push({ pts: run, closed: false, color: c.color });
      run = [];
    };
    flags.forEach((bend, i) => {
      if (bend) {
        flush();
        lines.push({ pts: [pts[i], pts[i + 1]], color: c.color, auto: true });
      } else {
        if (!run.length) run.push(pts[i]);
        run.push(pts[i + 1]);
      }
    });
    flush();
  }
  return lines.length ? { ...part, cuts, lines: [...part.lines, ...lines] } : part;
}
