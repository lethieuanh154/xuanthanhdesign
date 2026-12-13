import { AfterViewInit, Component, computed, effect, ElementRef, inject, OnDestroy, signal, untracked, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import Konva from 'konva';
import { CncStage } from '../components/konva-view';
import { drawNest, drawSource, LayerMode, NEST_BG, NestDrawOpts, NestLayout, nestLayout, REMNANT_MIN, remnantOf, sourceToWorld } from '../components/dxf-nest-render';
import { saveBlob } from '../core/export.service';
import { NestHandoff } from '../core/sketch.store';
import {
  assignQuantities,
  BBox,
  bboxOfPoints,
  detectParts,
  DxfDocLike,
  explodeDxf,
  ExplodedDxf,
  fillGaps,
  holeRegions,
  GapRegion,
  ImportedPart,
  layersTouchingCut,
  nestInHoles,
  packMixed,
  PairNest,
  pairParts,
  partHoleRects,
  pathRole,
  PackSheet,
  parseSlLabel,
  planQty,
  pointInPolygon,
  removeDiacritics,
  sheetsToCombinedDxf,
  sheetToDxf,
  sheetRemnant,
  slug,
} from '../geometry';
import { DwgDatabaseLike, dwgDatabaseToDoc } from '../geometry/dwg-import';

/**
 * Giới hạn ảnh JPG gộp: trình duyệt cấp phát canvas quá lớn sẽ KHÔNG báo lỗi mà ra ảnh đen
 * (Chrome/Edge thường hỏng quanh 100–250 triệu điểm ảnh tuỳ RAM/GPU). Giữ ≤ 32 triệu điểm, ≤ 12 000 px mỗi chiều.
 */
const MAX_PIXELS = 32_000_000;
/** Màu đường gấp theo quy ước bản vẽ phôi của xưởng (trắng = cắt, xanh lá = gấp). */
const BEND_COLOR = '#00ff00';
const MAX_SIDE = 12_000;
/** Lỗ khoét có cạnh ngắn < giá trị này (mm) không dùng để đặt chi tiết. */
const HOLE_MIN = 20;

type SheetPreset = '1250x2500' | '1500x3000' | 'custom';

/**
 * Layer mặc định TẮT (kích thước, hatch, khung tên…) — so khớp tên đã bỏ dấu.
 * Không dùng từ ngắn dễ trùng như "chu", "kt" (layer "E.VK.CHU" là vỏ tủ, không phải chữ);
 * chữ thật (TEXT/MTEXT) vốn đã bị bỏ qua theo loại entity.
 */
const OFF_RE = /(^|[^a-z])(dim|dims|dimension|kich ?thuoc|text|txt|ghi ?chu|hatch|defpoints|title|khung|frame|vport|viewport)([^a-z]|$)/i;
/** Layer mặc định CHỈ HIỆN (đường chấn). */
const SHOW_RE = /(bend|chan|gap|fold)/i;

/** Đọc file DWG (LibreDWG WASM) hoặc DXF ASCII. */
async function readDrawing(f: File): Promise<DxfDocLike> {
  const head = new TextDecoder('latin1').decode(await f.slice(0, 22).arrayBuffer());
  if (head.startsWith('AutoCAD Binary DXF')) throw new Error('DXF dạng nhị phân chưa hỗ trợ. Hãy lưu lại DXF dạng ASCII (mặc định của AutoCAD).');
  const parsed = /^AC10\d\d/.test(head) ? await readDwg(f) : await readDxf(f);
  if (!parsed?.entities) throw new Error('Không đọc được nội dung bản vẽ.');
  return parsed;
}

/** Vai trò layer mặc định: ẩn / kích thước / khung tên → Tắt; chấn → Gấp; còn lại → Cắt. */
function defaultLayerModes(ex: ExplodedDxf): Record<string, LayerMode> {
  const modes: Record<string, LayerMode> = {};
  for (const l of ex.layers) {
    const n = removeDiacritics(l.name);
    modes[l.name] = !l.visible || OFF_RE.test(n) ? 'off' : SHOW_RE.test(n) ? 'show' : 'cut';
  }
  // layer tắt theo tên nhưng nét dính vào biên dạng cắt → là nét cắt (block chi tiết chèn trên layer "…DIMS")
  const cut = new Set(Object.keys(modes).filter((k) => modes[k] === 'cut'));
  const byName = new Set(ex.layers.filter((l) => l.visible && modes[l.name] === 'off').map((l) => l.name));
  for (const l of layersTouchingCut(ex.paths, cut, byName, 0.5)) modes[l] = 'cut';
  return modes;
}

/** Màu mặc định: xanh lá = gấp, còn lại = cắt. */
function defaultColorModes(ex: ExplodedDxf): Record<string, LayerMode> {
  return Object.fromEntries([...new Set(ex.paths.map((p) => p.color))].map((c) => [c, c === BEND_COLOR ? 'show' : 'cut']));
}

/** Vai trò mặc định đầy đủ (dùng cho file chi tiết phụ — không có bảng layer riêng trên giao diện). */
function defaultRoles(ex: ExplodedDxf): { cutLayers: Set<string>; showLayers: Set<string>; colorModes: Record<string, LayerMode> } {
  const m = defaultLayerModes(ex);
  const pick = (mode: LayerMode): Set<string> => new Set(Object.keys(m).filter((k) => m[k] === mode));
  return { cutLayers: pick('cut'), showLayers: pick('show'), colorModes: defaultColorModes(ex) };
}

async function readDxf(f: File): Promise<DxfDocLike | null> {
  const { default: DxfParser } = await import('dxf-parser');
  return new DxfParser().parseSync(await f.text()) as unknown as DxfDocLike | null;
}

/** LibreDWG (WebAssembly ~7,5 MB) chỉ tải khi người dùng chọn file DWG lần đầu, sau đó dùng lại. */
let libredwg: Promise<import('@mlightcad/libredwg-web').LibreDwgEx> | null = null;

async function readDwg(f: File): Promise<DxfDocLike> {
  const mod = await import('@mlightcad/libredwg-web');
  libredwg ??= mod.LibreDwg.create(new URL('assets/libredwg', document.baseURI).href);
  let lib: import('@mlightcad/libredwg-web').LibreDwgEx;
  try {
    lib = await libredwg;
  } catch (e) {
    libredwg = null;
    throw new Error('Không tải được bộ đọc DWG (LibreDWG). Kiểm tra kết nối mạng rồi thử lại.', { cause: e });
  }
  const data = lib.dwg_read_data(await f.arrayBuffer(), mod.Dwg_File_Type.DWG);
  if (data === undefined) throw new Error('Không đọc được file DWG. Thử lưu lại bằng AutoCAD (Save As DWG 2018) hoặc xuất DXF.');
  try {
    return dwgDatabaseToDoc(lib.convert(data) as unknown as DwgDatabaseLike);
  } finally {
    lib.dwg_free(data);
  }
}

/**
 * Hình bao cụm chi tiết chính: chia lưới ô cỡ 5 × (cạnh chi tiết trung vị), nối các ô có chi tiết kề nhau,
 * lấy cụm nhiều chi tiết nhất. Model space hay có vài thứ lạc cách hàng trăm mét làm "vừa khung" vô dụng.
 */
function mainCluster(parts: ImportedPart[]): BBox | null {
  if (!parts.length) return null;
  const sizes = parts.map((p) => Math.max(p.w, p.h)).sort((a, b) => a - b);
  const cell = Math.max(1, sizes[Math.floor(sizes.length / 2)] * 5);
  const cells = new Map<string, ImportedPart[]>();
  for (const p of parts) {
    const k = `${Math.floor((p.world.minX + p.world.maxX) / 2 / cell)},${Math.floor((p.world.minY + p.world.maxY) / 2 / cell)}`;
    cells.set(k, [...(cells.get(k) ?? []), p]);
  }
  const seen = new Set<string>();
  let best: ImportedPart[] = [];
  for (const start of cells.keys()) {
    if (seen.has(start)) continue;
    const group: ImportedPart[] = [];
    const stack = [start];
    seen.add(start);
    while (stack.length) {
      const k = stack.pop()!;
      group.push(...cells.get(k)!);
      const [cx, cy] = k.split(',').map(Number);
      for (let dx = -1; dx <= 1; dx++)
        for (let dy = -1; dy <= 1; dy++) {
          const n = `${cx + dx},${cy + dy}`;
          if (cells.has(n) && !seen.has(n)) {
            seen.add(n);
            stack.push(n);
          }
        }
    }
    if (group.length > best.length) best = group;
  }
  return best.reduce((a, p) => ({ minX: Math.min(a.minX, p.world.minX), minY: Math.min(a.minY, p.world.minY), maxX: Math.max(a.maxX, p.world.maxX), maxY: Math.max(a.maxY, p.world.maxY) }), { ...best[0].world });
}

/** Khoá chi tiết phụ (file thứ 2) — tiền tố F: để không trùng chi tiết chính. */
const fillKey = (p: ImportedPart): string => 'F:' + keyOf(p);

/** Khoá ổn định của chi tiết (không đổi khi chỉnh dung sai / layer khác) = vị trí + kích thước trong bản vẽ. */
const keyOf = (p: ImportedPart): string => `${Math.round(p.world.minX)},${Math.round(p.world.minY)},${Math.round(p.w)},${Math.round(p.h)}`;

/**
 * SẮP TÔN TỪ FILE DXF: đọc bản vẽ chi tiết (DXF) → nhận dạng chi tiết (biên dạng kín + lỗ)
 * → xếp lên khổ tôn (MaxRects) → xuất ảnh JPG các tấm tôn.
 * Không cần dự án / backend: mọi thứ chạy trong trình duyệt.
 */
@Component({
  selector: 'app-dxf-nest-page',
  imports: [RouterLink],
  templateUrl: './dxf-nest-page.html',
  host: { '(window:keydown)': 'onKey($event)' },
  styleUrl: './dxf-nest-page.scss',
})
export class DxfNestPage implements AfterViewInit, OnDestroy {
  private readonly handoff = inject(NestHandoff);
  // ── file ──
  readonly fileName = signal('');
  readonly fileSize = signal(0);
  readonly loading = signal(false);
  readonly error = signal('');
  readonly dragOver = signal(false);
  private readonly doc = signal<DxfDocLike | null>(null);

  // ── nhận dạng ──
  readonly userScale = signal(1);
  /** Đơn vị bản vẽ: 'auto' = theo header + tự đoán; số = hệ số ra mm. */
  readonly unit = signal<'auto' | number>('auto');
  readonly units: { v: 'auto' | number; label: string }[] = [
    { v: 'auto', label: 'Tự động' },
    { v: 1, label: 'mm' },
    { v: 10, label: 'cm' },
    { v: 1000, label: 'm' },
    { v: 25.4, label: 'inch' },
  ];
  readonly tol = signal(0.1);
  readonly minSize = signal(20);
  /** Tự nhận đường gấp vẽ bằng nét trắng (đoạn thẳng nằm giữa tấm, hai bên đều là tôn). */
  readonly autoBend = signal(true);
  readonly modes = signal<Record<string, LayerMode>>({});
  /** Vai trò theo màu nét — mặc định xanh lá (#00ff00) = đường gấp (không cắt), theo quy ước bản vẽ phôi. */
  readonly colorModes = signal<Record<string, LayerMode>>({});

  // ── chọn chi tiết ──
  /** Bật/tắt và số lượng do người dùng sửa — đè lên giá trị tự đọc từ bản vẽ (khung + nhãn SL). */
  readonly inclOverride = signal<Record<string, boolean>>({});
  readonly qty = signal<Record<string, number>>({});
  readonly sets = signal(1);
  readonly hover = signal<string | null>(null);
  readonly selecting = signal(false);

  // ── sắp tôn ──
  readonly preset = signal<SheetPreset>('1250x2500');
  /** Khổ phụ cho các tấm cuối — chỉ chọn nếu xưởng có sẵn khổ đó. */
  readonly altPreset = signal<'none' | '1250x2500' | '1500x3000'>('none');
  readonly customW = signal(1250);
  readonly customH = signal(2500);
  readonly margin = signal(5);
  readonly rotate = signal(true);
  /** Đặt chi tiết nhỏ vào lỗ khoét lớn của chi tiết khác (part-in-part) trước khi xếp tấm. */
  readonly nestHoles = signal(true);
  /** Ghép cặp chi tiết vát góc / hình thang (bản thứ 2 xoay 180°, cạnh vát gài vào nhau) — chỉ dùng nếu tốn ít tôn hơn. */
  readonly pairBevel = signal(true);
  /** DXF: xuất cả đường chấn (layer BEND_UP). */
  readonly includeBends = signal(true);

  // ── xuất ──
  readonly res = signal(1);
  readonly titles = signal(true);
  readonly codes = signal(false);
  /** Khoanh phần tôn dư lớn nhất mỗi tấm (khung xem + JPG). */
  readonly showRemnant = signal(true);
  readonly colorMode = signal<'white' | 'drawing'>('white');
  readonly view = signal<'src' | 'nest'>('src');
  /** Tab Sắp tôn: null = xem tất cả tấm; số = chỉ số tấm đang xem (phóng vừa tấm đó). */
  readonly focusSheet = signal<number | null>(null);
  readonly exporting = signal(false);

  readonly exploded = computed(() => {
    const d = this.doc();
    if (!d) return null;
    const u = this.unit();
    return explodeDxf(d, { unitScale: u === 'auto' ? undefined : u, scale: this.userScale() });
  });

  /** Màu nét có trong bản vẽ (sau khi bung block) + số nét, nhiều trước. */
  readonly colors = computed(() => {
    const ex = this.exploded();
    if (!ex) return [];
    const cnt = new Map<string, number>();
    for (const p of ex.paths) cnt.set(p.color, (cnt.get(p.color) ?? 0) + 1);
    return [...cnt].map(([color, count]) => ({ color, count })).sort((a, b) => b.count - a.count);
  });

  /** Vai trò nét theo layer + màu (màu 'Chấn' / 'Tắt' đè lên layer). */
  readonly roles = computed(() => {
    const ex = this.exploded();
    const m = this.modes();
    const pick = (mode: LayerMode): Set<string> => new Set((ex?.layers ?? []).filter((l) => (m[l.name] ?? 'cut') === mode).map((l) => l.name));
    return { cutLayers: pick('cut'), showLayers: pick('show'), colorModes: this.colorModes() };
  });

  readonly detected = computed(() => {
    const ex = this.exploded();
    if (!ex) return null;
    // nhãn SL giúp nhận ra khung bảng phôi (khung phải chứa ≥ 2 nhãn)
    const frameHints = ex.texts.filter((t) => parseSlLabel(t.text) !== null).map((t) => ({ x: t.x, y: t.y }));
    return detectParts(ex, { ...this.roles(), tol: this.tol(), minSize: this.minSize(), frameHints, autoBend: this.autoBend() });
  });

  /** Số đường gấp tự nhận trên các chi tiết đang đưa vào sắp tôn. */
  readonly autoBendCount = computed(() => this.includedParts().reduce((a, p) => a + p.lines.filter((l) => l.auto).length, 0));

  readonly parts = computed(() => this.detected()?.parts ?? []);
  readonly partsByKey = computed(() => new Map(this.parts().map((p) => [keyOf(p), p])));

  /** Số lượng + chọn mặc định đọc từ bản vẽ: chi tiết trong khung bảng phôi, SL ghi dưới chi tiết. */
  readonly plan = computed(() => {
    const ex = this.exploded(),
      det = this.detected();
    return ex && det ? assignQuantities(det.parts, ex.texts, keyOf, det.frames.map(bboxOfPoints)) : null;
  });

  readonly onKeys = computed(() => {
    const o = this.inclOverride(),
      pl = this.plan();
    return new Set(this.parts().map(keyOf).filter((k) => o[k] ?? pl?.byPart[k]?.include ?? true));
  });
  readonly includedParts = computed(() => this.parts().filter((p) => this.onKeys().has(keyOf(p))));

  readonly sheet = computed(() => {
    const p = this.preset();
    if (p === 'custom') return { w: Math.max(100, this.customW()), h: Math.max(100, this.customH()) };
    const [w, h] = p.split('x').map(Number);
    return { w, h };
  });

  /** Khổ phụ cho các tấm cuối (null = chỉ dùng khổ chính). */
  readonly altSheet = computed(() => {
    const a = this.altPreset();
    if (a === 'none') return null;
    const [w, h] = a.split('x').map(Number);
    return { w, h };
  });

  readonly packed = computed(() => {
    const s = this.sheet();
    const items = this.includedParts().map((p) => ({ id: keyOf(p), w: p.w, h: p.h, qty: this.qtyOf(p) * Math.max(1, this.sets()) }));
    // luôn cắt chung cạnh: xếp sát nhau (khe 0), cạnh chung cắt 1 lần (DXF gộp đường trùng)
    const o = { sheetW: s.w, sheetH: s.h, gap: 0, margin: Math.max(0, this.margin()), allowRotate: this.rotate() };
    const alt = this.altSheet();
    const parts = this.partsByKey();
    const holeOf = (id: string): GapRegion[][] => (parts.has(id) ? partHoleRects(parts.get(id)!, HOLE_MIN) : []);
    /** 1 phương án: (ghép cặp) → đặt vào lỗ khoét → xếp tấm → bung cụm. */
    const run = (pair: PairNest | null) => {
      let list = pair ? pair.items : items;
      const nest = this.nestHoles()
        ? nestInHoles(list, new Map(list.map((it) => [it.id, pair ? pair.holes(it.id, holeOf) : holeOf(it.id)])), { ...o, clearance: Math.max(0, this.holeClear()) })
        : null;
      if (nest) list = nest.items;
      const r = packMixed(list, o, alt);
      let sheets = r.sheets,
        unplaced = r.unplaced;
      if (nest) (sheets = nest.expand(sheets)), (unplaced = nest.unplaced(unplaced));
      if (pair) (sheets = pair.expand(sheets)), (unplaced = pair.unplaced(unplaced));
      return { ...r, sheets, unplaced, nestedCount: nest?.count ?? 0, pairCount: pair?.count ?? 0 };
    };
    const best = [run(null)];
    if (this.pairBevel()) {
      // ghép đôi, và ghép chuỗi (4, 8… chiếc) nếu có — chọn phương án tốn ít tôn nhất
      const outlines = new Map(items.map((it) => [it.id, parts.get(it.id)?.outline ?? []]));
      const p1 = pairParts(items, outlines, { ...o, maxLevel: 1 });
      if (p1.count) best.push(run(p1));
      const pn = pairParts(items, outlines, o);
      if (pn.maxGroup > 2) best.push(run(pn));
    }
    const rem = (r: (typeof best)[number]): number => {
      const last = r.sheets[r.sheets.length - 1];
      const x = last ? sheetRemnant(last, o.margin) : null;
      return x ? x.w * x.h : 0;
    };
    return best.reduce((a, b) =>
      b.unplaced.length < a.unplaced.length ||
      (b.unplaced.length === a.unplaced.length &&
        (b.totalArea < a.totalArea - 1 || (Math.abs(b.totalArea - a.totalArea) <= 1 && (b.sheets.length < a.sheets.length || (b.sheets.length === a.sheets.length && rem(b) > rem(a) + 1)))))
        ? b
        : a,
    );
  });

  // ───────────── chi tiết phụ: lấp phôi vụn (lỗ khoét + phần tôn dư) ─────────────

  readonly fillName = signal('');
  readonly fillError = signal('');
  readonly fillLoading = signal(false);
  private readonly fillDoc = signal<DxfDocLike | null>(null);
  readonly fillIncl = signal<Record<string, boolean>>({});
  readonly fillQty = signal<Record<string, number>>({});
  readonly fillHoles = signal(true);
  readonly fillRemnant = signal(true);
  /** Khoảng cách chi tiết phụ tới mép lỗ khoét (0 = cắt chung cạnh với mép lỗ). */
  readonly holeClear = signal(0);

  private readonly fillExploded = computed(() => {
    const d = this.fillDoc();
    return d ? explodeDxf(d) : null;
  });

  private readonly fillDetected = computed(() => {
    const ex = this.fillExploded();
    if (!ex) return null;
    const frameHints = ex.texts.filter((t) => parseSlLabel(t.text) !== null).map((t) => ({ x: t.x, y: t.y }));
    return detectParts(ex, { ...defaultRoles(ex), tol: this.tol(), minSize: Math.min(this.minSize(), 10), frameHints, autoBend: this.autoBend() });
  });

  /** Chi tiết phụ — mã PH01, PH02… để phân biệt với chi tiết chính. */
  readonly fillParts = computed(() => (this.fillDetected()?.parts ?? []).map((p) => ({ ...p, code: 'PH' + p.code.slice(2) })));

  private readonly fillPlan = computed(() => {
    const ex = this.fillExploded(),
      det = this.fillDetected();
    return ex && det ? assignQuantities(this.fillParts(), ex.texts, fillKey, det.frames.map(bboxOfPoints)) : null;
  });

  fillIsOn(p: ImportedPart): boolean {
    return this.fillIncl()[fillKey(p)] ?? this.fillPlan()?.byPart[fillKey(p)]?.include ?? true;
  }

  toggleFill(p: ImportedPart): void {
    const on = this.fillIsOn(p);
    this.fillIncl.update((o) => ({ ...o, [fillKey(p)]: !on }));
  }

  fillQtyOf(p: ImportedPart): number {
    const k = fillKey(p);
    const pl = this.fillPlan();
    return Math.max(0, Math.floor(this.fillQty()[k] ?? (pl ? planQty(pl.byPart[k], pl.groups, (g) => g.count) : 1)));
  }

  setFillQty(p: ImportedPart, v: string): void {
    const n = Math.max(0, Math.min(9999, Math.floor(Number(v) || 0)));
    this.fillQty.update((q) => ({ ...q, [fillKey(p)]: n }));
  }

  private readonly fillItems = computed(() =>
    this.fillParts()
      .filter((p) => this.fillIsOn(p))
      .map((p) => ({ id: fillKey(p), w: p.w, h: p.h, qty: this.fillQtyOf(p) })),
  );

  /** Mọi chi tiết (chính + phụ) theo khoá — dùng để vẽ, xuất, tính %. */
  readonly allParts = computed(() => {
    const m = new Map(this.partsByKey());
    for (const p of this.fillParts()) m.set(fillKey(p), p);
    return m;
  });

  /** Kết quả cuối: tấm đã xếp + chi tiết phụ lấp vào lỗ khoét / phần tôn dư (không mở tấm mới). */
  readonly final = computed(() => {
    const base = this.packed();
    const items = this.fillItems();
    if (!items.length || (!this.fillHoles() && !this.fillRemnant())) return { ...base, fill: null };
    const parts = this.allParts();
    const holes = base.sheets.map((s) => holeRegions(s, parts, HOLE_MIN));
    const fill = fillGaps(base.sheets, holes, items, {
      margin: Math.max(0, this.margin()),
      gap: 0,
      allowRotate: this.rotate(),
      holeClearance: Math.max(0, this.holeClear()),
      useHoles: this.fillHoles(),
      useRemnant: this.fillRemnant(),
    });
    return { ...base, sheets: fill.sheets, fill };
  });

  /** Chỉ số tấm đang xem (đã kẹp trong phạm vi số tấm hiện có). */
  readonly focusIdx = computed(() => {
    const f = this.focusSheet(),
      n = this.final().sheets.length;
    return f === null || !n ? null : Math.min(Math.max(0, f), n - 1);
  });

  /** Thông tin tấm đang xem: khổ, % sử dụng, chi tiết trên tấm (mã × số lượng; chi tiết phụ riêng). */
  readonly focusInfo = computed(() => {
    const i = this.focusIdx();
    if (i === null) return null;
    const sh = this.final().sheets[i];
    const map = this.allParts();
    const rows = new Map<string, { code: string; n: number; filler: boolean; w: number; h: number }>();
    for (const pl of sh.placements) {
      const part = map.get(pl.id);
      const r = rows.get(pl.id) ?? { code: part?.code ?? pl.id, n: 0, filler: !!pl.filler, w: part?.w ?? pl.w, h: part?.h ?? pl.h };
      r.n++;
      rows.set(pl.id, r);
    }
    const list = [...rows.values()].sort((a, b) => Number(a.filler) - Number(b.filler) || a.code.localeCompare(b.code));
    const rm = remnantOf(sh, Math.max(0, this.margin()));
    const remnant = rm && Math.min(rm.w, rm.h) >= REMNANT_MIN ? rm : null;
    return { index: sh.index, total: this.final().sheets.length, w: sh.sheetW, h: sh.sheetH, util: this.utilOf([sh]), whole: !!sh.whole, rows: list, count: sh.placements.length, remnant };
  });

  showSheet(i: number | null): void {
    this.view.set('nest');
    this.focusSheet.set(i);
  }

  stepSheet(d: number): void {
    const n = this.final().sheets.length;
    if (!n) return;
    const cur = this.focusIdx();
    this.showSheet(cur === null ? (d > 0 ? 0 : n - 1) : (cur + d + n) % n);
  }

  /** Phím tắt tab Sắp tôn: ← → chuyển tấm, Esc về xem tất cả. */
  onKey(ev: KeyboardEvent): void {
    if (this.view() !== 'nest' || (ev.target as HTMLElement)?.tagName === 'INPUT') return;
    if (ev.key === 'ArrowRight') this.stepSheet(1);
    else if (ev.key === 'ArrowLeft') this.stepSheet(-1);
    else if (ev.key === 'Escape') this.focusSheet.set(null);
    else return;
    ev.preventDefault();
  }

  /** % sử dụng của một danh sách tấm (tôn thực / diện tích tấm), bỏ tấm sắp sẵn. */
  private utilOf(sheets: PackSheet[]): number {
    const map = this.allParts();
    const list = sheets.filter((s) => !s.whole);
    const net = list.reduce((a, s) => a + s.placements.reduce((b, pl) => b + (map.get(pl.id)?.area ?? 0), 0), 0);
    const area = list.reduce((a, s) => a + s.sheetW * s.sheetH, 0);
    return area ? net / area : 0;
  }

  readonly fillStats = computed(() => {
    const f = this.final().fill;
    if (!f) return null;
    const total = this.fillItems().reduce((a, it) => a + it.qty, 0);
    const codes = [...new Set(f.unplaced)].map((k) => this.allParts().get(k)?.code ?? k);
    return { total, placed: f.inHoles + f.inRemnant, inHoles: f.inHoles, inRemnant: f.inRemnant, unplaced: f.unplaced.length, codes, before: this.utilOf(this.packed().sheets), after: this.utilOf(f.sheets) };
  });

  clearFill(): void {
    this.fillDoc.set(null);
    this.fillName.set('');
    this.fillError.set('');
    this.fillIncl.set({});
    this.fillQty.set({});
  }

  onPickFill(ev: Event): void {
    const input = ev.target as HTMLInputElement;
    const f = input.files?.[0];
    if (f) void this.loadFill(f);
    input.value = '';
  }

  async loadFill(f: File): Promise<void> {
    this.fillError.set('');
    this.fillLoading.set(true);
    try {
      const doc = await readDrawing(f);
      if (!explodeDxf(doc).paths.length) throw new Error('Bản vẽ chi tiết phụ không có nét nào trong Model.');
      this.fillIncl.set({});
      this.fillQty.set({});
      this.fillName.set(f.name);
      this.fillDoc.set(doc);
    } catch (e) {
      this.fillError.set(e instanceof Error ? e.message : String(e));
    } finally {
      this.fillLoading.set(false);
    }
  }

  readonly stats = computed(() => {
    const r = this.final();
    const map = this.allParts();
    // tấm đã sắp sẵn trong bản vẽ không tính % (chi tiết dính nhau, không tách được diện tích)
    const nested = r.sheets.filter((sh) => !sh.whole);
    const netOf = (sh: (typeof nested)[number]): number => sh.placements.reduce((b, pl) => b + (map.get(pl.id)?.area ?? 0), 0);
    const areaOf = (list: typeof nested): number => list.reduce((a, sh) => a + sh.sheetW * sh.sheetH, 0);
    const net = nested.reduce((a, sh) => a + netOf(sh), 0);
    const count = nested.reduce((a, sh) => a + sh.placements.length, 0);
    const unplaced = [...new Set(r.unplaced)].map((k) => map.get(k)?.code ?? k);
    // % không tính tấm cuối (phần dư tấm cuối là tôn tận dụng lại được)
    const head = nested.slice(0, -1);
    const s = this.sheet(),
      alt = this.altSheet();
    return {
      sheets: r.sheets.length,
      whole: r.sheets.length - nested.length,
      util: nested.length ? net / areaOf(nested) : 0,
      utilNoLast: head.length ? head.reduce((a, sh) => a + netOf(sh), 0) / areaOf(head) : 0,
      /** cận dưới chỉ có nghĩa khi dùng 1 khổ */
      lowerBound: r.secondary ? 0 : r.lowerBound,
      totalM2: r.totalArea / 1e6,
      mix: r.secondary && alt ? `${r.primary} tấm ${s.w}×${s.h} + ${r.secondary} tấm ${alt.w}×${alt.h}` : '',
      count,
      unplaced,
      unplacedCount: r.unplaced.length,
      inHoles: r.nestedCount,
      paired: r.pairCount,
    };
  });

  readonly layout = computed(() => nestLayout(this.final().sheets.map((s) => ({ w: s.sheetW, h: s.sheetH })), this.titles()));

  private readonly el = viewChild.required<ElementRef<HTMLDivElement>>('stage');
  private readonly ready = signal(false);
  private cnc?: CncStage;
  private selRect?: Konva.Rect;
  private down: { x: number; y: number } | null = null;
  private selStart: { x: number; y: number } | null = null;

  constructor() {
    // vẽ lại khi bất kỳ dữ liệu hiển thị nào đổi
    effect(() => {
      this.view();
      this.detected();
      this.onKeys();
      this.hover();
      this.final();
      this.layout();
      this.codes();
      this.colorMode();
      this.showRemnant();
      this.margin();
      if (!this.ready()) return;
      untracked(() => this.cnc?.layer.batchDraw());
    });
    // thu phóng vừa khung khi đổi tab / đổi bản vẽ / đổi số tấm
    effect(() => {
      this.view();
      this.exploded();
      this.layout();
      this.focusIdx();
      if (!this.ready()) return;
      untracked(() => this.refit());
    });
    effect(() => {
      const sel = this.selecting();
      if (this.ready()) untracked(() => this.cnc?.stage.draggable(!sel));
    });
  }

  ngAfterViewInit(): void {
    const cnc = new CncStage(this.el().nativeElement);
    this.cnc = cnc;
    cnc.layer.add(new Konva.Shape({ listening: false, sceneFunc: (ctx) => this.paint(ctx) }));
    this.selRect = new Konva.Rect({ visible: false, listening: false, stroke: '#ffd400', strokeWidth: 1, strokeScaleEnabled: false, dash: [6, 4], fill: 'rgba(255,212,0,0.08)' });
    cnc.layer.add(this.selRect);
    cnc.onResize = () => this.refit();
    cnc.stage.on('dblclick dbltap', () => this.refit());
    cnc.stage.on('mousedown touchstart', () => {
      this.down = cnc.stage.getPointerPosition();
      if (this.selecting()) {
        this.selStart = cnc.layer.getRelativePointerPosition();
        if (this.selStart) this.selRect?.setAttrs({ x: this.selStart.x, y: this.selStart.y, width: 0, height: 0, visible: true });
      }
    });
    cnc.stage.on('mousemove touchmove', () => {
      if (!this.selStart) return;
      const p = cnc.layer.getRelativePointerPosition();
      if (!p) return;
      this.selRect?.setAttrs({ x: Math.min(p.x, this.selStart.x), y: Math.min(p.y, this.selStart.y), width: Math.abs(p.x - this.selStart.x), height: Math.abs(p.y - this.selStart.y) });
      cnc.layer.batchDraw();
    });
    cnc.stage.on('mouseup touchend', (e) => {
      const up = cnc.stage.getPointerPosition();
      if (this.selStart) {
        const p = cnc.layer.getRelativePointerPosition();
        if (p) this.finishRegion(this.selStart, p, (e.evt as MouseEvent).shiftKey);
        this.selStart = null;
        this.selRect?.visible(false);
        this.selecting.set(false);
        cnc.layer.batchDraw();
      } else if (this.down && up && Math.hypot(up.x - this.down.x, up.y - this.down.y) < 4) {
        const p = cnc.layer.getRelativePointerPosition();
        if (p) this.clickAt(p);
      }
      this.down = null;
    });
    this.ready.set(true);
    // bản vẽ chuyển từ trình vẽ chi tiết (/sap-ton-dxf/thiet-ke → "Ghép tự động")
    const h = this.handoff.take();
    if (h) void this.load(new File([h.text], h.name + '.dxf', { type: 'application/dxf' }));
  }

  ngOnDestroy(): void {
    this.cnc?.destroy();
  }

  // ───────────── file ─────────────

  onPick(ev: Event): void {
    const input = ev.target as HTMLInputElement;
    const f = input.files?.[0];
    if (f) void this.load(f);
    input.value = '';
  }

  onDrop(ev: DragEvent): void {
    ev.preventDefault();
    this.dragOver.set(false);
    const f = ev.dataTransfer?.files?.[0];
    if (f) void this.load(f);
  }

  async load(f: File): Promise<void> {
    this.error.set('');
    this.loading.set(true);
    this.fileName.set(f.name);
    this.fileSize.set(f.size);
    try {
      await new Promise((r) => setTimeout(r, 20)); // cho giao diện kịp hiện "Đang đọc…"
      const parsed = await readDrawing(f);
      const ex = explodeDxf(parsed);
      if (!ex.paths.length) throw new Error('Bản vẽ không có nét nào trong Model (chỉ có chữ / kích thước, hoặc nằm ở Layout).');
      // chế độ mặc định từng layer
      this.userScale.set(1);
      this.unit.set('auto');
      this.modes.set(defaultLayerModes(ex));
      this.colorModes.set(defaultColorModes(ex));
      this.inclOverride.set({});
      this.qty.set({});
      this.view.set('src');
      this.doc.set(parsed);
    } catch (e) {
      this.doc.set(null);
      this.error.set(e instanceof Error ? e.message : String(e));
    } finally {
      this.loading.set(false);
    }
  }

  // ───────────── layer / chi tiết ─────────────

  setMode(layer: string, mode: LayerMode): void {
    this.modes.update((m) => ({ ...m, [layer]: mode }));
  }

  colorModeOf(color: string): LayerMode {
    return this.colorModes()[color] ?? 'cut';
  }

  setColorMode(color: string, mode: LayerMode): void {
    this.colorModes.update((m) => ({ ...m, [color]: mode }));
  }

  setAllModes(mode: LayerMode): void {
    this.modes.update((m) => Object.fromEntries(Object.keys(m).map((k) => [k, mode])));
  }

  modeOf(layer: string): LayerMode {
    return this.modes()[layer] ?? 'cut';
  }

  key(p: ImportedPart): string {
    return keyOf(p);
  }

  isOn(p: ImportedPart): boolean {
    return this.onKeys().has(keyOf(p));
  }

  toggle(p: ImportedPart): void {
    const k = keyOf(p);
    const on = this.isOn(p);
    this.inclOverride.update((o) => ({ ...o, [k]: !on }));
  }

  selectAll(on: boolean): void {
    this.inclOverride.set(Object.fromEntries(this.parts().map((p) => [keyOf(p), on])));
  }

  /** Tổng số phôi cần cắt (chi tiết đang chọn × số lượng × nhân). */
  totalPieces(): number {
    return this.includedParts().reduce((a, p) => a + this.qtyOf(p), 0) * Math.max(1, this.sets());
  }

  /** Về lại lựa chọn + số lượng tự đọc từ bản vẽ. */
  resetAuto(): void {
    this.inclOverride.set({});
    this.qty.set({});
  }

  qtyOf(p: ImportedPart): number {
    const k = keyOf(p);
    const pl = this.plan();
    return Math.max(0, Math.floor(this.qty()[k] ?? (pl ? planQty(pl.byPart[k], pl.groups, (g) => g.count) : 1)));
  }

  /** Nguồn số lượng để hiện cạnh ô SL: nhãn trong bản vẽ / tiêu đề nhóm / mặc định. */
  qtySource(p: ImportedPart): string {
    const k = keyOf(p);
    if (this.qty()[k] !== undefined) return 'sửa tay';
    const q = this.plan()?.byPart[k];
    if (q?.label !== null && q?.label !== undefined) return 'nhãn SL';
    if (q?.group) return 'theo nhóm';
    return '';
  }

  setQty(p: ImportedPart, v: string): void {
    const n = Math.max(0, Math.min(999, Math.floor(Number(v) || 0)));
    this.qty.update((q) => ({ ...q, [keyOf(p)]: n }));
  }

  num(v: string, min: number, max: number, fallback: number): number {
    const n = Number(String(v).replace(',', '.'));
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
  }

  // ───────────── khung xem ─────────────

  private refit(): void {
    const cnc = this.cnc;
    if (!cnc) return;
    if (this.view() === 'nest' && this.final().sheets.length) {
      const lay = this.layout();
      const i = this.focusIdx();
      const sh = i !== null ? this.final().sheets[i] : null;
      if (sh && lay.boxes[i!]) {
        const b = lay.boxes[i!];
        // phóng vừa 1 tấm (kể cả dòng tiêu đề phía trên)
        cnc.fit(sh.sheetW, sh.sheetH + lay.titleH, 24, 24, b.x, b.y - lay.titleH);
      } else cnc.fit(lay.W, lay.H, 16);
    } else {
      const ex = this.exploded();
      if (ex) {
        // khoanh cụm chi tiết chính (bỏ đối tượng lạc ở rất xa trong model space); không có chi tiết → cả bản vẽ
        const e = ex.extents;
        const b = mainCluster(this.parts()) ?? e;
        cnc.fit(b.maxX - b.minX, b.maxY - b.minY, 30, 30, b.minX - e.minX, e.maxY - b.maxY);
      }
    }
    cnc.layer.batchDraw();
  }

  private paint(ctx: Konva.Context): void {
    const c = (ctx as unknown as { _context: CanvasRenderingContext2D })._context;
    const k = this.cnc?.stage.scaleX() ?? 1;
    if (this.view() === 'nest') {
      const r = this.final();
      if (r.sheets.length) drawNest(c, k, r.sheets, this.allParts(), this.layout(), { ...this.nestOpts(), highlight: this.hover() });
      return;
    }
    const ex = this.exploded(),
      det = this.detected();
    if (!ex || !det) return;
    const on = this.onKeys();
    const roles = this.roles();
    drawSource(c, k, ex, det, (p) => pathRole(p, roles), (key) => on.has(key), keyOf, this.hover(), (p) => (on.has(keyOf(p)) ? `${p.code} ×${this.qtyOf(p)}` : p.code));
  }

  private partAt(p: { x: number; y: number }): ImportedPart | null {
    const ex = this.exploded();
    if (!ex) return null;
    const w = sourceToWorld(ex.extents, p);
    let best: ImportedPart | null = null;
    for (const part of this.parts()) {
      const b = part.world;
      if (w.x < b.minX || w.x > b.maxX || w.y < b.minY || w.y > b.maxY) continue;
      if (!pointInPolygon({ x: w.x - b.minX, y: w.y - b.minY }, part.outline)) continue;
      if (!best || part.w * part.h < best.w * best.h) best = part;
    }
    return best;
  }

  private clickAt(p: { x: number; y: number }): void {
    if (this.view() === 'nest') {
      if (this.focusIdx() !== null) return;
      const lay = this.layout();
      const sheets = this.final().sheets;
      const i = lay.boxes.findIndex((b, k) => sheets[k] && p.x >= b.x && p.x <= b.x + sheets[k].sheetW && p.y >= b.y - lay.titleH && p.y <= b.y + sheets[k].sheetH);
      if (i >= 0) this.focusSheet.set(i);
      return;
    }
    const part = this.partAt(p);
    if (part) this.toggle(part);
  }

  /** Kéo khung: chỉ giữ chi tiết nằm gọn trong khung (Shift = thêm vào lựa chọn hiện có). */
  private finishRegion(a: { x: number; y: number }, b: { x: number; y: number }, add: boolean): void {
    const ex = this.exploded();
    if (!ex || Math.abs(a.x - b.x) < 1 || Math.abs(a.y - b.y) < 1) return;
    const p1 = sourceToWorld(ex.extents, a),
      p2 = sourceToWorld(ex.extents, b);
    const box = { minX: Math.min(p1.x, p2.x), maxX: Math.max(p1.x, p2.x), minY: Math.min(p1.y, p2.y), maxY: Math.max(p1.y, p2.y) };
    const inside = (q: ImportedPart): boolean => q.world.minX >= box.minX && q.world.maxX <= box.maxX && q.world.minY >= box.minY && q.world.maxY <= box.maxY;
    const on = this.onKeys();
    this.inclOverride.set(Object.fromEntries(this.parts().map((q) => [keyOf(q), inside(q) || (add && on.has(keyOf(q)))])));
  }

  startSelect(): void {
    this.view.set('src');
    this.selecting.set(!this.selecting());
  }

  // ───────────── xuất JPG ─────────────

  // ───────────── xuất DXF (cho 2D CutAhead / CAM laser) ─────────────

  private dxfOpts(): { commonLine: boolean; includeBends: boolean; sheetFrame: boolean } {
    return { commonLine: true, includeBends: this.includeBends(), sheetFrame: false };
  }

  private baseName(): string {
    return slug(this.fileName().replace(/\.(dxf|dwg)$/i, '')) || 'ban-ve';
  }

  /** ZIP: mỗi tấm 1 file DXF, gốc (0,0) ở góc dưới trái tấm — mở từng tấm trong CAM. */
  async exportDxfZip(): Promise<void> {
    const r = this.final();
    if (!r.sheets.length) return;
    this.exporting.set(true);
    try {
      const { zipSync, strToU8 } = await import('fflate');
      const files: Record<string, Uint8Array> = {};
      const pad = String(r.sheets.length).length;
      for (const s of r.sheets) {
        files[`${this.baseName()}_Tam${String(s.index).padStart(pad, '0')}_${s.sheetW}x${s.sheetH}.dxf`] = strToU8(sheetToDxf(s, this.allParts(), this.dxfOpts()));
      }
      saveBlob(zipSync(files, { level: 6 }) as BlobPart, `${this.baseName()}_SapTon_DXF_${r.sheets.length}tam.zip`, 'application/zip');
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : String(e));
    } finally {
      this.exporting.set(false);
    }
  }

  /** 1 file DXF gộp mọi tấm (đặt cạnh nhau, có khung + nhãn tấm) — để xem / kiểm tra trong CAD. */
  exportDxfCombined(): void {
    const r = this.final();
    if (!r.sheets.length) return;
    saveBlob(sheetsToCombinedDxf(r.sheets, this.allParts(), this.dxfOpts()), `${this.baseName()}_SapTon_GOP_${r.sheets.length}tam.dxf`, 'application/dxf');
  }

  /** Số px/mm thực dùng cho ảnh gộp: theo "Độ nét" nhưng không vượt giới hạn an toàn của canvas. */
  readonly jpgScale = computed(() => {
    const lay = this.layout();
    return Math.min(this.res(), MAX_SIDE / lay.W, MAX_SIDE / lay.H, Math.sqrt(MAX_PIXELS / (lay.W * lay.H)));
  });

  /**
   * Vẽ các tấm ra JPG. Canvas quá lớn → trình duyệt KHÔNG báo lỗi mà trả về ảnh ĐEN; nên sau khi vẽ đọc lại
   * 1 điểm nền: sai màu → thử lại nhỏ hơn (÷1,5, tối đa 4 lần).
   */
  private async renderJpg(sheets: PackSheet[], lay: NestLayout, kWanted: number): Promise<Blob> {
    let k = Math.min(kWanted, MAX_SIDE / lay.W, MAX_SIDE / lay.H, Math.sqrt(MAX_PIXELS / (lay.W * lay.H)));
    for (let attempt = 0; attempt < 4; attempt++, k /= 1.5) {
      const cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(lay.W * k));
      cv.height = Math.max(1, Math.round(lay.H * k));
      const c = cv.getContext('2d');
      if (!c) continue;
      c.fillStyle = NEST_BG;
      c.fillRect(0, 0, cv.width, cv.height);
      const [r0, g0, b0] = c.getImageData(0, 0, 1, 1).data;
      if (Math.abs(r0 - 0x1f) > 3 || Math.abs(g0 - 0x25) > 3 || Math.abs(b0 - 0x2d) > 3) continue; // canvas hỏng (hết bộ nhớ)
      c.scale(k, k);
      drawNest(c, k, sheets, this.allParts(), lay, { ...this.nestOpts(), highlight: null, total: this.final().sheets.length });
      const blob = await new Promise<Blob | null>((res) => cv.toBlob(res, 'image/jpeg', 0.92));
      cv.width = cv.height = 0; // giải phóng bộ nhớ ngay
      if (blob) return blob;
    }
    throw new Error('Trình duyệt không tạo được ảnh lớn như vậy — hãy dùng "ZIP ảnh từng tấm" hoặc giảm độ nét.');
  }

  private nestOpts(): NestDrawOpts {
    return {
      titles: this.titles(),
      codes: this.codes(),
      colorMode: this.colorMode(),
      remnantMargin: this.showRemnant() ? Math.max(0, this.margin()) : undefined,
    };
  }

  private sizesTag(): string {
    const r = this.final();
    const s = this.sheet(),
      alt = this.altSheet();
    return r.secondary && alt ? `${r.primary}x${s.w}x${s.h}+${r.secondary}x${alt.w}x${alt.h}` : `${s.w}x${s.h}`;
  }

  /** 1 ảnh gộp mọi tấm (độ nét tự giảm nếu quá lớn). */
  async exportJpg(): Promise<void> {
    const r = this.final();
    if (!r.sheets.length) return;
    this.exporting.set(true);
    try {
      const blob = await this.renderJpg(r.sheets, this.layout(), this.res());
      saveBlob(blob, `${this.baseName()}_SapTon_${this.sizesTag()}_${r.sheets.length}tam.jpg`, 'image/jpeg');
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : String(e));
    } finally {
      this.exporting.set(false);
    }
  }

  /** ZIP: mỗi tấm 1 ảnh JPG ở đúng độ nét đã chọn (ảnh nhỏ → luôn vẽ được, nét hơn ảnh gộp). */
  async exportJpgZip(): Promise<void> {
    const r = this.final();
    if (!r.sheets.length) return;
    this.exporting.set(true);
    try {
      const { zipSync } = await import('fflate');
      const files: Record<string, Uint8Array> = {};
      const pad = String(r.sheets.length).length;
      for (const s of r.sheets) {
        const blob = await this.renderJpg([s], nestLayout([{ w: s.sheetW, h: s.sheetH }], this.titles()), this.res());
        files[`${this.baseName()}_Tam${String(s.index).padStart(pad, '0')}_${s.sheetW}x${s.sheetH}.jpg`] = new Uint8Array(await blob.arrayBuffer());
      }
      // JPG đã nén sẵn → level 0 (chỉ đóng gói)
      saveBlob(zipSync(files, { level: 0 }) as BlobPart, `${this.baseName()}_SapTon_JPG_${this.sizesTag()}_${r.sheets.length}tam.zip`, 'application/zip');
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : String(e));
    } finally {
      this.exporting.set(false);
    }
  }

  // ───────────── hiển thị ─────────────

  fmt(v: number, d = 1): string {
    return new Intl.NumberFormat('vi-VN', { maximumFractionDigits: d }).format(v);
  }

  pct(v: number): string {
    return this.fmt(v * 100, 1) + '%';
  }

  skippedText(): string {
    const s = this.exploded()?.skipped ?? {};
    return Object.entries(s)
      .sort((a, b) => b[1] - a[1])
      .map(([t, n]) => `${t} ${n}`)
      .join(' · ');
  }
}
