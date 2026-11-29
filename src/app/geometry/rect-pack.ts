/**
 * XẾP HÌNH CHỮ NHẬT LÊN KHỔ TÔN — MaxRects (Jukka Jylänki, 2010), chọn phương án tốt nhất từng tấm.
 * Mỗi chi tiết được thay bằng hình chữ nhật bao. Toạ độ: gốc ở góc TRÊN TRÁI tấm, trục Y hướng XUỐNG.
 *
 * Cách dùng khe hở: phình mỗi chi tiết thêm `gap` rồi xếp vào vùng (khổ − 2·lề + gap) —
 * hai chi tiết kề nhau luôn cách đúng `gap`, chi tiết sát lề cách mép tôn đúng `margin`.
 *
 * Tối ưu số tấm:
 *  - Mỗi tấm thử ~20 chiến lược = 5 tiêu chí đặt (BSSF vừa cạnh ngắn, BLSF vừa cạnh dài, BAF vừa diện tích,
 *    BL dưới–trái, CP bám sát — tối đa chiều dài cạnh tiếp xúc) × (xếp theo thứ tự diện tích / cạnh dài / cao /
 *    rộng / chu vi, hoặc mỗi bước chọn chi tiết + chỗ tốt nhất). Giữ chiến lược LẤP ĐẦY TẤM NHIỀU NHẤT
 *    (hoà → khối đã xếp gọn hơn, chừa phần tôn dư liền một mảng), rồi sang tấm sau.
 *  - So thêm với vài chiến lược chạy suốt mọi tấm; lấy phương án ít tấm nhất, hoà → tấm cuối dùng ít nhất
 *    (phần dư dồn về 1 tấm để dùng lại).
 */

import type { GapRegion } from './gaps';

export interface PackItem {
  id: string;
  w: number;
  h: number;
  qty: number;
}

export interface PackPlacement {
  id: string;
  /** Góc trên trái chi tiết trên tấm (mm). */
  x: number;
  y: number;
  /** Kích thước chiếm chỗ sau khi xoay. */
  w: number;
  h: number;
  /** Đã xoay 90° ngược chiều kim đồng hồ. */
  rotated: boolean;
  /** Chi tiết phụ lấp vào phôi vụn (`fillGaps`): 'hole' = trong lỗ khoét, 'remnant' = phần tôn dư. */
  filler?: 'hole' | 'remnant';
}

export interface PackSheet {
  index: number;
  placements: PackPlacement[];
  /** Tổng diện tích hình bao đã xếp (mm²). */
  usedArea: number;
  /** Tấm chỉ chứa 1 cụm cỡ bằng khổ tôn (bản vẽ đã sắp sẵn) — đặt nguyên, bỏ qua lề / khe. */
  whole?: boolean;
  /** Khổ tôn của tấm này (mm) — khác nhau khi dùng khổ phụ (`packMixed`). */
  sheetW: number;
  sheetH: number;
}

export interface PackOptions {
  sheetW: number;
  sheetH: number;
  gap: number;
  margin: number;
  allowRotate: boolean;
}

export interface PackResult {
  sheets: PackSheet[];
  /** id các chi tiết lớn hơn khổ tôn (mỗi bản sao 1 lần). */
  unplaced: string[];
  /** Số tấm tối thiểu theo lý thuyết = ⌈Σ diện tích hình bao (kể cả khe) / vùng xếp được của 1 tấm⌉. */
  lowerBound: number;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

type Heuristic = 'bssf' | 'blsf' | 'baf' | 'bl' | 'cp';
type Order = 'area' | 'long' | 'height' | 'width' | 'perim';

interface Fit {
  x: number;
  y: number;
  rot: boolean;
  s1: number;
  s2: number;
}

const EPS = 1e-6;

/** Đoạn chồng nhau của [a1,a2] và [b1,b2]. */
const overlap = (a1: number, a2: number, b1: number, b2: number): number => Math.max(0, Math.min(a2, b2) - Math.max(a1, b1));

class MaxRectsBin {
  free: Rect[];
  used: Rect[] = [];
  constructor(
    readonly W: number,
    readonly H: number,
  ) {
    this.free = [{ x: 0, y: 0, w: W, h: H }];
  }

  /** Chiều dài cạnh tiếp xúc với mép tấm và chi tiết đã đặt (CP — càng lớn càng sát). */
  private contact(x: number, y: number, w: number, h: number): number {
    let c = 0;
    if (Math.abs(x) < EPS || Math.abs(x + w - this.W) < EPS) c += h;
    if (Math.abs(y) < EPS || Math.abs(y + h - this.H) < EPS) c += w;
    for (const u of this.used) {
      if (Math.abs(u.x - (x + w)) < EPS || Math.abs(u.x + u.w - x) < EPS) c += overlap(u.y, u.y + u.h, y, y + h);
      if (Math.abs(u.y - (y + h)) < EPS || Math.abs(u.y + u.h - y) < EPS) c += overlap(u.x, u.x + u.w, x, x + w);
    }
    return c;
  }

  /** Chỗ tốt nhất cho w×h theo tiêu chí; điểm (s1, s2) nhỏ hơn = tốt hơn. */
  find(w: number, h: number, rotate: boolean, heu: Heuristic): Fit | null {
    let best: Fit | null = null;
    const tryFit = (fr: Rect, ww: number, hh: number, rot: boolean): void => {
      if (ww > fr.w + EPS || hh > fr.h + EPS) return;
      const lw = fr.w - ww,
        lh = fr.h - hh;
      let s1: number, s2: number;
      switch (heu) {
        case 'bssf':
          s1 = Math.min(lw, lh);
          s2 = Math.max(lw, lh);
          break;
        case 'blsf':
          s1 = Math.max(lw, lh);
          s2 = Math.min(lw, lh);
          break;
        case 'baf':
          s1 = fr.w * fr.h - ww * hh;
          s2 = Math.min(lw, lh);
          break;
        case 'bl':
          s1 = fr.y + hh;
          s2 = fr.x;
          break;
        case 'cp':
          s1 = -this.contact(fr.x, fr.y, ww, hh);
          s2 = fr.y + hh;
          break;
      }
      if (!best || s1 < best.s1 - EPS || (Math.abs(s1 - best.s1) <= EPS && s2 < best.s2)) best = { x: fr.x, y: fr.y, rot, s1, s2 };
    };
    for (const fr of this.free) {
      tryFit(fr, w, h, false);
      if (rotate && Math.abs(w - h) > EPS) tryFit(fr, h, w, true);
    }
    return best;
  }

  place(r: Rect): void {
    this.used.push(r);
    const next: Rect[] = [];
    for (const fr of this.free) {
      // không giao → giữ nguyên
      if (r.x >= fr.x + fr.w - EPS || r.x + r.w <= fr.x + EPS || r.y >= fr.y + fr.h - EPS || r.y + r.h <= fr.y + EPS) {
        next.push(fr);
        continue;
      }
      // tách phần còn lại của ô trống thành tối đa 4 ô (có thể chồng nhau)
      if (r.x > fr.x + EPS) next.push({ x: fr.x, y: fr.y, w: r.x - fr.x, h: fr.h });
      if (r.x + r.w < fr.x + fr.w - EPS) next.push({ x: r.x + r.w, y: fr.y, w: fr.x + fr.w - (r.x + r.w), h: fr.h });
      if (r.y > fr.y + EPS) next.push({ x: fr.x, y: fr.y, w: fr.w, h: r.y - fr.y });
      if (r.y + r.h < fr.y + fr.h - EPS) next.push({ x: fr.x, y: r.y + r.h, w: fr.w, h: fr.y + fr.h - (r.y + r.h) });
    }
    // bỏ ô nằm gọn trong ô khác
    this.free = next.filter(
      (a, i) => !next.some((b, j) => j !== i && a.x >= b.x - EPS && a.y >= b.y - EPS && a.x + a.w <= b.x + b.w + EPS && a.y + a.h <= b.y + b.h + EPS && (j < i || a.w * a.h < b.w * b.h - EPS)),
    );
  }
}

interface Item {
  id: string;
  w: number;
  h: number;
}

interface SheetFill {
  placements: PackPlacement[];
  /** chỉ số các item đã dùng (trong danh sách còn lại). */
  used: number[];
  usedArea: number;
  /** Σ (diện tích)^p — p > 1 ưu tiên dùng hết chi tiết lớn khó xếp trước, tránh dồn chúng về các tấm cuối. */
  score: number;
  /** Khối đã xếp: max(y+h) — nhỏ hơn = gọn hơn, chừa phần dư liền mảng. */
  extent: number;
}

const ORDER_KEY: Record<Order, (it: Item) => number> = {
  area: (it) => it.w * it.h,
  long: (it) => Math.max(it.w, it.h),
  height: (it) => it.h,
  width: (it) => it.w,
  perim: (it) => it.w + it.h,
};

/**
 * Xếp 1 tấm: lần lượt theo thứ tự (`order`), hoặc mỗi bước chọn chi tiết + chỗ tốt nhất (`order` = null).
 * `blocked` = vùng đã chiếm sẵn (toạ độ vùng xếp) — chi tiết quá khổ đặt trước, xem `seedPlacement`.
 */
function fillSheet(items: Item[], o: PackOptions, heu: Heuristic, order: Order | null, blocked: Rect[] = [], power = 1): SheetFill {
  const binW = o.sheetW - 2 * o.margin + o.gap;
  const binH = o.sheetH - 2 * o.margin + o.gap;
  const bin = new MaxRectsBin(binW, binH);
  for (const b of blocked) bin.place(b);
  const res: SheetFill = { placements: [], used: [], usedArea: 0, score: 0, extent: blocked.reduce((a, b) => Math.max(a, b.y + b.h), 0) };
  const commit = (k: number, f: Fit): void => {
    const it = items[k];
    const w = f.rot ? it.h : it.w,
      h = f.rot ? it.w : it.h;
    bin.place({ x: f.x, y: f.y, w: w + o.gap, h: h + o.gap });
    res.placements.push({ id: it.id, x: o.margin + f.x, y: o.margin + f.y, w, h, rotated: f.rot });
    res.used.push(k);
    res.usedArea += w * h;
    res.score += Math.pow(w * h, power);
    res.extent = Math.max(res.extent, f.y + h);
  };

  if (order) {
    const key = ORDER_KEY[order];
    const idx = items.map((_, k) => k).sort((a, b) => key(items[b]) - key(items[a]) || items[b].w * items[b].h - items[a].w * items[a].h);
    for (const k of idx) {
      const f = bin.find(items[k].w + o.gap, items[k].h + o.gap, o.allowRotate, heu);
      if (f) commit(k, f);
    }
    return res;
  }

  // chọn tốt nhất mỗi bước — chỉ thử mỗi KÍCH THƯỚC 1 lần (20 tấm giống nhau = 1 phép thử)
  const left = new Set(items.map((_, k) => k));
  for (;;) {
    const seen = new Set<string>();
    let pick: { k: number; f: Fit } | null = null;
    for (const k of left) {
      const it = items[k];
      const sz = `${it.w}x${it.h}`;
      if (seen.has(sz)) continue;
      seen.add(sz);
      const f = bin.find(it.w + o.gap, it.h + o.gap, o.allowRotate, heu);
      if (f && (!pick || f.s1 < pick.f.s1 - EPS || (Math.abs(f.s1 - pick.f.s1) <= EPS && f.s2 < pick.f.s2))) pick = { k, f };
    }
    if (!pick) break;
    left.delete(pick.k);
    commit(pick.k, pick.f);
  }
  return res;
}

const HEURISTICS: Heuristic[] = ['bssf', 'blsf', 'baf', 'bl', 'cp'];
const ORDERS: Order[] = ['area', 'long', 'height', 'width', 'perim'];
const STRATEGIES: { heu: Heuristic; order: Order | null }[] = [
  ...HEURISTICS.map((heu) => ({ heu, order: null })),
  ...(['bssf', 'cp', 'bl'] as Heuristic[]).flatMap((heu) => ORDERS.map((order) => ({ heu, order }))),
];

const better = (a: SheetFill, b: SheetFill | null): boolean =>
  !b || a.score > b.score * (1 + 1e-9) || (Math.abs(a.score - b.score) <= b.score * 1e-9 && a.extent < b.extent - EPS);

/**
 * Chi tiết chỉ vừa khổ khi bớt lề (ví dụ rộng 1242,4 trên tôn 1250, lề 5): đặt trước, căn giữa theo chiều
 * thiếu chỗ, sát lề ở chiều còn lại; trả về vị trí trên tấm + vùng chặn trong toạ độ vùng xếp.
 */
function seedPlacement(it: Item, o: PackOptions): { pl: PackPlacement; block: Rect } {
  const straight = it.w <= o.sheetW + EPS && it.h <= o.sheetH + EPS;
  const w = straight ? it.w : it.h,
    h = straight ? it.h : it.w;
  const x = w > o.sheetW - 2 * o.margin ? (o.sheetW - w) / 2 : o.margin;
  const y = h > o.sheetH - 2 * o.margin ? (o.sheetH - h) / 2 : o.margin;
  const binW = o.sheetW - 2 * o.margin + o.gap;
  const binH = o.sheetH - 2 * o.margin + o.gap;
  const bx = Math.max(0, x - o.margin),
    by = Math.max(0, y - o.margin);
  const block = { x: bx, y: by, w: Math.min(binW, x - o.margin + w + o.gap) - bx, h: Math.min(binH, y - o.margin + h + o.gap) - by };
  return { pl: { id: it.id, x, y, w, h, rotated: !straight }, block };
}

/**
 * Chạy hết các tấm: tấm có chi tiết quá khổ (`seeds`) trước, mỗi tấm chọn chiến lược lấp đầy nhất
 * trong `strategies`.
 */
function packAll(items: Item[], seeds: Item[], o: PackOptions, strategies: { heu: Heuristic; order: Order | null }[], power = 1): PackSheet[] {
  let left = items;
  const sheets: PackSheet[] = [];
  let si = 0;
  while (left.length || si < seeds.length) {
    const seed = si < seeds.length ? seedPlacement(seeds[si++], o) : null;
    let best: SheetFill | null = null;
    if (left.length)
      for (const s of strategies) {
        const f = fillSheet(left, o, s.heu, s.order, seed ? [seed.block] : [], power);
        if (better(f, best)) best = f;
      }
    const placements = [...(seed ? [seed.pl] : []), ...(best?.placements ?? [])];
    if (!placements.length) break; // an toàn: đã lọc vượt khổ nên không xảy ra
    const usedArea = (seed ? seed.pl.w * seed.pl.h : 0) + (best?.usedArea ?? 0);
    // chỉ có 1 cụm chiếm gần hết tấm → bản vẽ đã sắp sẵn
    const whole = !!seed && placements.length === 1 && usedArea >= 0.85 * o.sheetW * o.sheetH;
    sheets.push({ index: sheets.length + 1, placements, usedArea, sheetW: o.sheetW, sheetH: o.sheetH, ...(whole ? { whole } : {}) });
    const used = new Set(best?.used ?? []);
    left = left.filter((_, k) => !used.has(k));
  }
  return sheets;
}

/** Xếp các chi tiết (bung theo số lượng) lên ít tấm nhất. */
export function packRects(items: PackItem[], o: PackOptions): PackResult {
  const EPS_FIT = EPS;
  const binW = o.sheetW - 2 * o.margin + o.gap;
  const binH = o.sheetH - 2 * o.margin + o.gap;
  const fitsEmpty = (w: number, h: number): boolean => (w <= binW + EPS_FIT && h <= binH + EPS_FIT) || (o.allowRotate && h <= binW + EPS_FIT && w <= binH + EPS_FIT);

  const flat: Item[] = items.flatMap((it) => Array.from({ length: Math.max(0, Math.floor(it.qty)) }, () => ({ id: it.id, w: it.w, h: it.h })));
  const unplaced: string[] = [];
  // không vừa khi tính lề/khe nhưng vừa khổ tôn → đặt trước trên tấm riêng (bớt lề), lấp phần còn lại.
  // Cụm cỡ bằng cả khổ (bản vẽ đã sắp sẵn) cũng đi đường này và thành tấm "sắp sẵn".
  const seeds: Item[] = [];
  const normal = flat.filter((it) => {
    if (fitsEmpty(it.w + o.gap, it.h + o.gap)) return true;
    const straight = it.w <= o.sheetW + EPS && it.h <= o.sheetH + EPS;
    const rot = o.allowRotate && it.h <= o.sheetW + EPS && it.w <= o.sheetH + EPS;
    if (straight || rot) seeds.push(it);
    else unplaced.push(it.id);
    return false;
  });
  seeds.sort((a, b) => b.w * b.h - a.w * a.h);

  // phương án: (1) mỗi tấm chọn chiến lược lấp đầy nhất — chấm theo diện tích, và theo diện tích^1,3 (ưu tiên
  // chi tiết lớn); (2) vài chiến lược cố định chạy suốt
  const candidates: PackSheet[][] = [packAll(normal, seeds, o, STRATEGIES, 1), packAll(normal, seeds, o, STRATEGIES, 1.3)];
  for (const s of [
    { heu: 'bssf' as Heuristic, order: null },
    { heu: 'cp' as Heuristic, order: null },
    { heu: 'cp' as Heuristic, order: 'area' as Order },
  ])
    candidates.push(packAll(normal, seeds, o, [s]));
  const lastUse = (x: PackSheet[]): number => x[x.length - 1]?.usedArea ?? 0;
  const sheets = candidates.reduce((a, b) => (b.length < a.length || (b.length === a.length && lastUse(b) < lastUse(a)) ? b : a));
  sheets.forEach((s, i) => (s.index = i + 1));

  const inflated = [...normal, ...seeds].reduce((a, it) => a + (it.w + o.gap) * (it.h + o.gap), 0);
  return { sheets, unplaced, lowerBound: Math.max(Math.ceil(inflated / (binW * binH) - 1e-9), incompatibleCount(normal, seeds, o)) };
}

export interface FillOptions {
  margin: number;
  gap: number;
  allowRotate: boolean;
  /** Khoảng cách tối thiểu từ chi tiết phụ tới mép lỗ khoét (0 = cắt chung cạnh với mép lỗ). */
  holeClearance: number;
  useHoles: boolean;
  useRemnant: boolean;
}

export interface FillResult {
  sheets: PackSheet[];
  /** id chi tiết phụ không còn chỗ (mỗi bản sao 1 lần). */
  unplaced: string[];
  inHoles: number;
  inRemnant: number;
}

/**
 * LẤP PHÔI VỤN: đặt chi tiết phụ vào (1) lỗ khoét gần chữ nhật của chi tiết đã xếp (`holes[i]` = vùng của tấm i,
 * toạ độ tấm, Y xuống) và (2) phần tôn dư còn trống của mỗi tấm. Chi tiết lớn trước; mỗi chi tiết chọn chỗ VỪA KHÍT
 * NHẤT trên mọi vùng của mọi tấm (BAF — ít diện tích thừa nhất). Không mở tấm mới.
 */
export function fillGaps(sheets: PackSheet[], holes: GapRegion[][], items: PackItem[], o: FillOptions): FillResult {
  const g = o.gap;
  type Bin = { sheet: number; kind: 'hole' | 'remnant'; bin: MaxRectsBin; ox: number; oy: number };
  const bins: Bin[] = [];
  sheets.forEach((s, si) => {
    if (o.useHoles)
      for (const h of holes[si] ?? []) {
        const w = h.w - 2 * o.holeClearance,
          hh = h.h - 2 * o.holeClearance;
        if (w > 1 && hh > 1) bins.push({ sheet: si, kind: 'hole', bin: new MaxRectsBin(w + g, hh + g), ox: h.x + o.holeClearance, oy: h.y + o.holeClearance });
      }
    if (o.useRemnant && !s.whole) {
      const W = s.sheetW - 2 * o.margin + g,
        H = s.sheetH - 2 * o.margin + g;
      const bin = new MaxRectsBin(W, H);
      for (const pl of s.placements) {
        // chi tiết đã xếp (kể cả chi tiết quá khổ đặt bớt lề) → chặn vùng tương ứng
        const x = Math.max(0, pl.x - o.margin),
          y = Math.max(0, pl.y - o.margin);
        const w = Math.min(W, pl.x - o.margin + pl.w + g) - x,
          hh = Math.min(H, pl.y - o.margin + pl.h + g) - y;
        if (w > 0 && hh > 0) bin.place({ x, y, w, h: hh });
      }
      bins.push({ sheet: si, kind: 'remnant', bin, ox: o.margin, oy: o.margin });
    }
  });

  const out = sheets.map((s) => ({ ...s, placements: [...s.placements] }));
  const flat = items
    .flatMap((it) => Array.from({ length: Math.max(0, Math.floor(it.qty)) }, () => it))
    .sort((a, b) => b.w * b.h - a.w * a.h || Math.max(b.w, b.h) - Math.max(a.w, a.h));
  const unplaced: string[] = [];
  let inHoles = 0,
    inRemnant = 0;
  for (const it of flat) {
    let best: { b: Bin; f: Fit } | null = null;
    for (const b of bins) {
      const f = b.bin.find(it.w + g, it.h + g, o.allowRotate, 'baf');
      // vừa khít nhất; hoà → ưu tiên lỗ khoét (phôi vụn) trước phần dư
      if (f && (!best || f.s1 < best.f.s1 - EPS || (Math.abs(f.s1 - best.f.s1) <= EPS && b.kind === 'hole' && best.b.kind !== 'hole'))) best = { b, f };
    }
    if (!best) {
      unplaced.push(it.id);
      continue;
    }
    const { b, f } = best;
    const w = f.rot ? it.h : it.w,
      h = f.rot ? it.w : it.h;
    b.bin.place({ x: f.x, y: f.y, w: w + g, h: h + g });
    const sh = out[b.sheet];
    sh.placements.push({ id: it.id, x: b.ox + f.x, y: b.oy + f.y, w, h, rotated: f.rot, filler: b.kind });
    sh.usedArea += w * h;
    if (b.kind === 'hole') inHoles++;
    else inRemnant++;
  }
  return { sheets: out, unplaced, inHoles, inRemnant };
}

export interface MixedResult extends PackResult {
  /** Tổng diện tích tôn dùng (mm²) — thước đo so sánh khi trộn khổ. */
  totalArea: number;
  /** Số tấm khổ chính / khổ phụ. */
  primary: number;
  secondary: number;
}

/**
 * Trộn 2 khổ tôn: xếp toàn bộ lên khổ chính, rồi thử giữ k tấm đầu (tấm đầy nhất) và chuyển phần còn lại
 * sang khổ phụ, với nhiều k; chọn phương án TỐN ÍT m² TÔN NHẤT (hoà → ít tấm hơn). Hữu ích khi vài chi tiết lớn
 * không ghép chung được trên khổ chính nhưng ghép được trên khổ phụ (ví dụ 2 cửa 671 rộng: 1250 ✗, 1500 ✓).
 * `alt` = null → chỉ khổ chính.
 */
export function packMixed(items: PackItem[], o: PackOptions, alt: { w: number; h: number } | null, maxTries = 10): MixedResult {
  const base = packRects(items, o);
  const area1 = o.sheetW * o.sheetH;
  let best: MixedResult = { ...base, totalArea: base.sheets.length * area1, primary: base.sheets.length, secondary: 0 };
  if (!alt || (alt.w === o.sheetW && alt.h === o.sheetH)) return best;
  const dims = new Map(items.map((it) => [it.id, it]));
  const n = base.sheets.filter((s) => !s.whole).length;
  const fixed = base.sheets.filter((s) => s.whole); // tấm sắp sẵn giữ nguyên khổ chính
  const normal = base.sheets.filter((s) => !s.whole);
  for (let k = n - 1; k >= Math.max(0, n - maxTries); k--) {
    const rest = new Map<string, number>();
    for (const s of normal.slice(k)) for (const pl of s.placements) rest.set(pl.id, (rest.get(pl.id) ?? 0) + 1);
    const r = packRects(
      [...rest].map(([id, qty]) => ({ id, w: dims.get(id)!.w, h: dims.get(id)!.h, qty })),
      { ...o, sheetW: alt.w, sheetH: alt.h },
    );
    if (r.unplaced.length) continue; // có chi tiết không vừa khổ phụ
    const total = (fixed.length + k) * area1 + r.sheets.length * alt.w * alt.h;
    const count = fixed.length + k + r.sheets.length;
    if (total < best.totalArea - 1 || (Math.abs(total - best.totalArea) <= 1 && count < best.sheets.length)) {
      const sheets = [...fixed, ...normal.slice(0, k), ...r.sheets].map((s, i) => ({ ...s, index: i + 1 }));
      best = { sheets, unplaced: base.unplaced, lowerBound: base.lowerBound, totalArea: total, primary: fixed.length + k, secondary: r.sheets.length };
    }
  }
  return best;
}

/**
 * Cận dưới theo hình học: số chi tiết lớn mà KHÔNG 2 cái nào nằm chung được 1 tấm (cạnh nhau hay chồng nhau,
 * có xoay) — mỗi cái cần 1 tấm riêng. Tham lam từ chi tiết lớn nhất (đủ tốt để báo "đã tối ưu").
 */
function incompatibleCount(normal: Item[], seeds: Item[], o: PackOptions): number {
  const W = o.sheetW - 2 * o.margin + o.gap,
    H = o.sheetH - 2 * o.margin + o.gap;
  const dims = (it: Item, seed: boolean): [number, number][] => {
    // chi tiết quá khổ đặt bớt lề: coi như chiếm trọn chiều thiếu chỗ
    const w = seed ? Math.min(it.w + o.gap, W) : it.w + o.gap,
      h = seed ? Math.min(it.h + o.gap, H) : it.h + o.gap;
    return o.allowRotate && !seed ? [[w, h], [h, w]] : [[w, h]];
  };
  const canShare = (a: [number, number][], b: [number, number][]): boolean =>
    a.some(([wa, ha]) => b.some(([wb, hb]) => (wa + wb <= W + EPS && Math.max(ha, hb) <= H + EPS) || (ha + hb <= H + EPS && Math.max(wa, wb) <= W + EPS)));
  const all = [...seeds.map((it) => dims(it, true)), ...normal.map((it) => dims(it, false))]
    .filter((d) => d[0][0] * d[0][1] > (W * H) / 4) // chỉ chi tiết > 1/4 tấm mới có thể "kỵ" nhau
    .sort((a, b) => b[0][0] * b[0][1] - a[0][0] * a[0][1]);
  const clique: [number, number][][] = [];
  for (const d of all) if (clique.every((c) => !canShare(c, d))) clique.push(d);
  return clique.length;
}
