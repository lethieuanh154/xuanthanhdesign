import { AfterViewInit, Component, computed, effect, ElementRef, inject, OnDestroy, signal, untracked, viewChild } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { saveBlob } from '../core/export.service';
import { NestHandoff, SketchStore } from '../core/sketch.store';
import {
  arcFrom3,
  BBox,
  detectParts,
  DxfDocLike,
  editDim,
  explodeDxf,
  flatten,
  fmtMm,
  hitDist,
  newId,
  positionDims,
  Pt,
  roleOf,
  SHAPE_NAMES,
  shapeBox,
  shapeCenter,
  shapeDims,
  shapesBox,
  SkDim,
  SketchPart,
  sketchSvg,
  sketchToDxf,
  SkShape,
  SkTransform,
  slug,
  SnapKind,
  snapPoints,
  transformShape,
  translateShape,
} from '../geometry';

type Tool = 'select' | 'poly' | 'rect' | 'circle' | 'arc' | 'ngon' | 'hole' | 'slot' | 'bend' | 'move' | 'copy';

const TOOLS: { id: Tool; label: string; key: string; icon: string }[] = [
  { id: 'select', label: 'Chọn / sửa', key: 'V', icon: '↖' },
  { id: 'poly', label: 'Đường cắt', key: 'L', icon: '⟋' },
  { id: 'rect', label: 'Chữ nhật', key: 'R', icon: '▭' },
  { id: 'circle', label: 'Đường tròn', key: 'C', icon: '◯' },
  { id: 'arc', label: 'Cung 3 điểm', key: 'A', icon: '◠' },
  { id: 'ngon', label: 'Đa giác đều', key: 'G', icon: '⬡' },
  { id: 'hole', label: 'Lỗ tròn', key: 'H', icon: '◉' },
  { id: 'slot', label: 'Rãnh ovan', key: 'O', icon: '⬭' },
  { id: 'bend', label: 'Đường gấp', key: 'B', icon: '┅' },
  { id: 'move', label: 'Di chuyển', key: 'M', icon: '✥' },
  { id: 'copy', label: 'Sao chép', key: 'P', icon: '⧉' },
];
const KEY_TOOL: Record<string, Tool> = Object.fromEntries(TOOLS.map((t) => [t.key.toLowerCase(), t.id]));

interface LabelHit {
  id: string;
  key: string;
  value: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Prop {
  key: string;
  label: string;
  value: number;
  group: 'dim' | 'param' | 'pos';
  int?: boolean;
}

type Input = { kind: 'num'; v: number } | { kind: 'xy'; x: number; y: number; abs: boolean; size: boolean } | { kind: 'polar'; len: number; ang: number };

const DRAFT_KEY = 'xt-sketch-draft';
const BG = '#1b1f24';
const D2R = Math.PI / 180;
const dist = (a: Pt, b: Pt): number => Math.hypot(a.x - b.x, a.y - b.y);
const angDeg = (a: Pt, b: Pt): number => Math.atan2(b.y - a.y, b.x - a.x) / D2R;
const GRID_STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000];

/** Dòng lệnh: "500" · "500,300" · "500x300" · "#x,y" (toạ độ tuyệt đối) · "100<30" (dài<góc). Dấu thập phân là ".". */
function parseInput(t: string): Input | null {
  let s = t.trim();
  const abs = s.startsWith('#');
  s = s.replace(/^[#@]/, '');
  if (s.includes('<')) {
    const [a, b] = s.split('<').map(Number);
    return Number.isFinite(a) && Number.isFinite(b) ? { kind: 'polar', len: a, ang: b } : null;
  }
  const size = /[x*]/i.test(s);
  const nums = s
    .split(/[,;x*\s]+/i)
    .filter(Boolean)
    .map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return null;
  if (nums.length === 1) return { kind: 'num', v: nums[0] };
  if (nums.length === 2) return { kind: 'xy', x: nums[0], y: nums[1], abs, size };
  return null;
}

const DIM_LABEL: Record<string, string> = { len: 'Dài', w: 'Rộng', h: 'Cao', r: 'Bán kính R', d: 'Đường kính Ø', side: 'Cạnh', wid: 'Rộng' };
const POS_LABEL: Record<string, string> = { pL: 'Cách mép trái', pR: 'Cách mép phải', pB: 'Cách mép dưới', pT: 'Cách mép trên' };

/**
 * TRÌNH VẼ CHI TIẾT 2D (`/sap-ton-dxf/thiet-ke`) — thay AutoCAD cho bản vẽ phôi đơn giản:
 * vẽ từng chi tiết → bấm vào con số để sửa kích thước → lưu chi tiết + số lượng (danh sách bên trái) →
 * Hoàn tất: tải DXF, ghép tự động ở trang Sắp tôn (dùng lại toàn bộ nhận dạng + sắp tôn + xuất DXF hiện có).
 * Hình học thuần ở `geometry/sketch.ts`; vẽ bằng Canvas 2D.
 */
@Component({
  selector: 'app-sketch-page',
  imports: [RouterLink],
  templateUrl: './sketch-page.html',
  styleUrl: './sketch-page.scss',
  host: { '(window:keydown)': 'onKey($event)', '(window:keyup)': 'onKeyUp($event)' },
})
export class SketchPage implements AfterViewInit, OnDestroy {
  readonly store = inject(SketchStore);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly handoff = inject(NestHandoff);
  readonly tools = TOOLS;
  readonly fmt = fmtMm;
  readonly names = SHAPE_NAMES;

  // ── bản vẽ đang sửa ──
  readonly shapes = signal<SkShape[]>([]);
  /** Chi tiết trong danh sách đang mở để sửa (null = chi tiết mới chưa lưu). */
  readonly editingId = signal<string | null>(null);
  readonly dirty = signal(false);
  readonly selection = signal<ReadonlySet<string>>(new Set());
  private undoStack: SkShape[][] = [];
  private redoStack: SkShape[][] = [];
  readonly canUndo = signal(false);
  readonly canRedo = signal(false);

  // ── công cụ ──
  readonly tool = signal<Tool>('select');
  readonly snapOn = signal(true);
  readonly gridOn = signal(true);
  readonly orthoOn = signal(false);
  readonly showDims = signal(true);
  /** Đổi kích thước cạnh biên kéo theo lỗ / đường gấp phía bên kia (STRETCH). */
  readonly stretchAll = signal(true);
  readonly holeD = signal(6);
  readonly slotL = signal(20);
  readonly slotW = signal(8.5);
  readonly slotAng = signal(0);
  readonly ngonN = signal(6);
  readonly rectR = signal(0);

  readonly pts = signal<Pt[]>([]);
  readonly cursor = signal<Pt>({ x: 0, y: 0 });
  readonly typed = signal('');
  readonly msg = signal('');
  private msgTimer = 0;
  private snapHit: { p: Pt; kind: SnapKind } | null = null;

  // ── hộp thoại ──
  readonly dimEdit = signal<{ id: string; key: string; value: string; x: number; y: number } | null>(null);
  readonly saveDlg = signal<{ name: string; qty: number; thick: number | null; note: string; check: string; ok: boolean; thenDone: boolean } | null>(null);
  readonly doneStep = signal<'export' | 'nest' | null>(null);
  readonly nameDlg = signal<{ title: string; value: string; mode: 'new' | 'rename' } | null>(null);
  readonly arrayDlg = signal<{ nx: number; ny: number; dx: number; dy: number } | null>(null);

  // ── dữ liệu dẫn xuất ──
  readonly design = this.store.current;
  readonly parts = computed(() => this.design()?.parts ?? []);
  readonly thumbs = computed(() => new Map(this.parts().map((p) => [p.id, sketchSvg(p.shapes)])));
  readonly sizes = computed(() => new Map(this.parts().map((p) => [p.id, this.sizeText(p.shapes)])));
  readonly totalPieces = computed(() => this.parts().reduce((a, p) => a + p.qty, 0));
  readonly selShapes = computed(() => this.shapes().filter((s) => this.selection().has(s.id)));
  readonly single = computed(() => {
    const a = this.selShapes();
    return a.length === 1 ? a[0] : null;
  });
  readonly partBox = computed(() => shapesBox(this.shapes()));
  readonly sizeNow = computed(() => this.sizeText(this.shapes()));
  readonly isDraw = computed(() => this.tool() !== 'select');
  private readonly snapList = computed(() => this.shapes().flatMap((s) => snapPoints(s).map((x) => ({ ...x, id: s.id }))));

  /** Ô thuộc tính của hình đang chọn: kích thước, tham số, vị trí so với mép chi tiết. */
  readonly props = computed<Prop[]>(() => {
    const s = this.single();
    if (!s) return [];
    const out: Prop[] = [];
    const seen = new Set<string>();
    for (const d of shapeDims(s)) {
      if (seen.has(d.key)) continue;
      seen.add(d.key);
      out.push({ key: d.key, label: d.key[0] === 'e' && s.t === 'poly' ? `Cạnh ${Number(d.key.slice(1)) + 1}` : (DIM_LABEL[d.key] ?? d.key), value: d.value, group: 'dim' });
    }
    const p = (key: string, label: string, value: number, int = false): void => void out.push({ key, label, value, group: 'param', int });
    switch (s.t) {
      case 'rect':
        if (!((s.r ?? 0) > 0)) p('r', 'Bo góc R', 0);
        p('x', 'X góc trái dưới', s.x);
        p('y', 'Y góc trái dưới', s.y);
        break;
      case 'line':
        p('ang', 'Góc (°)', angDeg(s.a, s.b));
        break;
      case 'ngon':
        p('n', 'Số cạnh', s.n, true);
        p('rot', 'Xoay (°)', s.rot);
        break;
      case 'slot':
        p('ang', 'Góc (°)', s.ang);
        break;
      case 'arc':
        p('a0', 'Góc đầu (°)', s.a0);
        p('a1', 'Góc cuối (°)', s.a1);
        break;
    }
    if (s.t === 'circle' || s.t === 'arc' || s.t === 'ngon' || s.t === 'slot') {
      p('cx', 'Tâm X', s.c.x);
      p('cy', 'Tâm Y', s.c.y);
    }
    const box = this.refBoxFor(s.id);
    if (box) for (const d of positionDims(s, box)) out.push({ key: d.key, label: POS_LABEL[d.key], value: d.value, group: 'pos' });
    return out;
  });

  readonly prompt = computed(() => {
    const n = this.pts().length;
    switch (this.tool()) {
      case 'select':
        return 'Bấm chọn hình (Shift = thêm) · kéo khung để chọn nhiều · kéo hình để dời · BẤM VÀO CON SỐ để sửa kích thước · Del xoá';
      case 'poly':
        return n === 0
          ? 'Đường cắt: bấm điểm đầu (hoặc gõ x,y ↵)'
          : `Điểm tiếp: bấm, hoặc gõ chiều dài ↵ (theo hướng chuột) · dx,dy ↵ · dài<góc ↵${n >= 3 ? ' · C = khép kín' : ''} · ↵ / chuột phải = kết thúc`;
      case 'bend':
        return n === 0 ? 'Đường gấp (xanh lá, không cắt): bấm điểm đầu' : 'Điểm cuối — hoặc gõ chiều dài ↵';
      case 'rect':
        return n === 0 ? 'Chữ nhật: bấm góc thứ nhất (hoặc gõ x,y ↵)' : 'Góc đối diện — hoặc gõ Rộng,Cao ↵ (vd 500,300; số âm = sang trái / xuống)';
      case 'circle':
        return n === 0 ? 'Đường tròn: bấm tâm' : 'Bấm điểm trên đường tròn — hoặc gõ ĐƯỜNG KÍNH ↵';
      case 'arc':
        return ['Cung: bấm điểm đầu', 'Bấm điểm cuối', 'Bấm 1 điểm nằm trên cung'][n] ?? '';
      case 'ngon':
        return n === 0 ? `Đa giác ${this.ngonN()} cạnh: bấm tâm` : 'Bấm vị trí 1 đỉnh — hoặc gõ chiều dài CẠNH ↵';
      case 'hole':
        return `Lỗ Ø${fmtMm(this.holeD())}: bấm để đặt · gõ x,y ↵ đặt theo toạ độ · gõ số ↵ đổi đường kính`;
      case 'slot':
        return `Rãnh ${fmtMm(this.slotL())}×${fmtMm(this.slotW())}: bấm để đặt · gõ DàixRộng ↵ đổi cỡ (vd 20x8.5)`;
      case 'move':
      case 'copy':
        if (!this.selection().size) return 'Chọn hình trước (công cụ Chọn), rồi bấm lại Di chuyển / Sao chép';
        return n === 0 ? 'Bấm điểm gốc' : 'Bấm điểm đến — hoặc gõ dx,dy ↵ / khoảng cách ↵' + (this.tool() === 'copy' ? ' · Esc = xong' : '');
    }
  });

  // ── khung xem ──
  private readonly cv = viewChild.required<ElementRef<HTMLCanvasElement>>('cv');
  private readonly wrap = viewChild.required<ElementRef<HTMLDivElement>>('wrap');
  private ctx?: CanvasRenderingContext2D;
  private ro?: ResizeObserver;
  private raf = 0;
  private k = 0.5;
  private ox = 0;
  private oy = 0;
  private W = 0;
  private H = 0;
  private dpr = 1;
  private fitted = false;
  private gridStep = 10;
  private labelHits: LabelHit[] = [];
  private hoverId: string | null = null;
  private spaceDown = false;
  private pan: { x: number; y: number; ox: number; oy: number } | null = null;
  private drag: { start: Pt; orig: SkShape[]; moved: boolean; sx: number; sy: number } | null = null;
  private win: { a: Pt; b: Pt; sx: number; sy: number; add: boolean } | null = null;

  constructor() {
    // phục hồi bản đang vẽ dở (F5 không mất)
    try {
      const d = JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null');
      if (d && d.design === this.store.currentId() && Array.isArray(d.shapes)) {
        this.shapes.set(d.shapes);
        this.editingId.set(d.id ?? null);
        this.dirty.set(!!d.dirty);
      }
    } catch {
      /* bỏ qua bản nháp hỏng */
    }
    effect(() => {
      const draft = { design: this.store.currentId(), id: this.editingId(), shapes: this.shapes(), dirty: this.dirty() };
      try {
        localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
      } catch {
        /* đầy bộ nhớ — đã báo ở store */
      }
    });
    effect(() => {
      this.shapes();
      this.selection();
      this.pts();
      this.cursor();
      this.tool();
      this.gridOn();
      this.showDims();
      this.snapOn();
      this.holeD();
      this.slotL();
      this.slotW();
      this.slotAng();
      this.ngonN();
      untracked(() => this.queueDraw());
    });
    if (this.route.snapshot.queryParamMap.get('moi')) {
      void this.router.navigate([], { queryParams: {}, replaceUrl: true });
      this.newDesign();
    }
  }

  ngAfterViewInit(): void {
    this.ctx = this.cv().nativeElement.getContext('2d') ?? undefined;
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(this.wrap().nativeElement);
    this.resize();
  }

  ngOnDestroy(): void {
    this.ro?.disconnect();
    cancelAnimationFrame(this.raf);
    clearTimeout(this.msgTimer);
  }

  // ───────────── bản thiết kế / chi tiết ─────────────

  private defaultName(): string {
    return 'Bản thiết kế ' + new Date().toLocaleDateString('vi-VN');
  }

  private confirmDiscard(): boolean {
    return !this.dirty() || !this.shapes().length || confirm('Chi tiết đang vẽ chưa lưu. Bỏ các thay đổi?');
  }

  private resetCanvas(shapes: SkShape[] = [], id: string | null = null): void {
    this.shapes.set(shapes);
    this.editingId.set(id);
    this.dirty.set(false);
    this.selection.set(new Set());
    this.pts.set([]);
    this.typed.set('');
    this.undoStack = [];
    this.redoStack = [];
    this.syncUndo();
    this.fit();
  }

  newDesign(): void {
    if (!this.confirmDiscard()) return;
    this.nameDlg.set({ title: 'Tạo mới bản thiết kế', value: this.defaultName(), mode: 'new' });
  }

  renameDesign(): void {
    const d = this.design();
    if (d) this.nameDlg.set({ title: 'Đổi tên bản thiết kế', value: d.name, mode: 'rename' });
  }

  confirmName(): void {
    const n = this.nameDlg();
    if (!n) return;
    if (n.mode === 'new') {
      this.store.create(n.value);
      this.resetCanvas();
      this.tool.set('poly');
    } else if (this.design()) this.store.rename(this.design()!.id, n.value);
    this.nameDlg.set(null);
  }

  openDesign(id: string): void {
    if (id === this.store.currentId()) return;
    if (!this.confirmDiscard()) {
      this.queueDraw();
      return;
    }
    this.store.open(id);
    this.resetCanvas();
  }

  deleteDesign(): void {
    const d = this.design();
    if (!d || !confirm(`Xoá bản thiết kế "${d.name}" (${d.parts.length} chi tiết)?`)) return;
    this.store.remove(d.id);
    this.resetCanvas();
  }

  newPart(): void {
    if (!this.confirmDiscard()) return;
    this.resetCanvas();
    this.tool.set('poly');
  }

  openPart(p: SketchPart): void {
    if (p.id === this.editingId() && !this.dirty()) return;
    if (!this.confirmDiscard()) return;
    this.resetCanvas(structuredClone(p.shapes), p.id);
    this.tool.set('select');
  }

  duplicatePart(p: SketchPart): void {
    this.store.duplicatePart(p.id);
  }

  deletePart(p: SketchPart): void {
    if (!confirm(`Xoá chi tiết "${p.name}"?`)) return;
    this.store.removePart(p.id);
    if (this.editingId() === p.id) {
      this.editingId.set(null);
      this.dirty.set(this.shapes().length > 0);
    }
  }

  movePart(p: SketchPart, dir: -1 | 1): void {
    this.store.movePart(p.id, dir);
  }

  setPartQty(p: SketchPart, v: string): void {
    this.store.updatePart(p.id, { qty: Math.max(0, Math.min(9999, Math.floor(Number(v) || 0))) });
  }

  private sizeText(shapes: readonly SkShape[]): string {
    const b = shapesBox(shapes);
    return b ? `${fmtMm(b.maxX - b.minX)} × ${fmtMm(b.maxY - b.minY)}` : '—';
  }

  // ───────────── lưu chi tiết / hoàn tất ─────────────

  openSave(thenDone = false): void {
    if (!this.shapes().length) {
      this.flash('Chưa vẽ gì để lưu.');
      return;
    }
    const old = this.parts().find((p) => p.id === this.editingId());
    this.saveDlg.set({
      name: old?.name ?? `Chi tiết ${this.parts().length + 1}`,
      qty: old?.qty ?? 1,
      thick: old?.thick ?? null,
      note: old?.note ?? '',
      check: 'Đang kiểm tra biên dạng…',
      ok: true,
      thenDone,
    });
    void this.checkPart(this.shapes()).then((r) => this.saveDlg.update((d) => (d ? { ...d, check: r.text, ok: r.ok } : d)));
  }

  /** Kiểm tra bằng đúng bộ nhận dạng của trang Sắp tôn: 1 biên dạng kín, đếm lỗ / đường gấp. */
  private async checkPart(shapes: SkShape[]): Promise<{ ok: boolean; text: string }> {
    try {
      const { default: DxfParser } = await import('dxf-parser');
      const doc = new DxfParser().parseSync(sketchToDxf([{ name: '', qty: 1, shapes }], { labels: false })) as unknown as DxfDocLike;
      const det = detectParts(explodeDxf(doc), { cutLayers: new Set(['CUT']), showLayers: new Set(['BEND']), colorModes: { '#00ff00': 'show' }, tol: 0.1, minSize: 1 });
      const n = det.parts.length;
      if (!n) return { ok: false, text: '⚠ Chưa có biên dạng kín — trang Sắp tôn sẽ không nhận ra chi tiết này.' };
      if (n > 1) return { ok: false, text: `⚠ Bản vẽ tách thành ${n} chi tiết rời (các nét không chạm nhau). Mỗi chi tiết nên lưu riêng.` };
      const p = det.parts[0];
      return {
        ok: p.outlineExact,
        text:
          `✓ ${fmtMm(p.w)} × ${fmtMm(p.h)} mm · ${p.holes.length} lỗ · ${p.lines.length} đường gấp · ${(p.area / 1e6).toFixed(3)} m²` +
          (p.outlineExact ? '' : ' · ⚠ biên dạng hở / chạm chữ T (sắp tôn theo bao lồi)'),
      };
    } catch (e) {
      return { ok: false, text: 'Không kiểm tra được: ' + (e instanceof Error ? e.message : String(e)) };
    }
  }

  confirmSave(next: 'stay' | 'new' = 'stay'): void {
    const d = this.saveDlg();
    if (!d) return;
    if (!this.design()) this.store.create(this.defaultName());
    const now = Date.now();
    const id = this.editingId() ?? newId();
    const old = this.parts().find((p) => p.id === id);
    this.store.upsertPart({
      id,
      name: d.name.trim() || `Chi tiết ${this.parts().length + 1}`,
      qty: Math.max(0, Math.floor(Number(d.qty) || 0)),
      thick: d.thick && d.thick > 0 ? d.thick : undefined,
      note: d.note.trim() || undefined,
      shapes: structuredClone(this.shapes()),
      taoLuc: old?.taoLuc ?? now,
      suaLuc: now,
    });
    this.editingId.set(id);
    this.dirty.set(false);
    this.saveDlg.set(null);
    this.flash('Đã lưu chi tiết.');
    if (d.thenDone) this.doneStep.set('export');
    else if (next === 'new') {
      this.resetCanvas();
      this.tool.set('poly');
    }
  }

  patchSave(patch: Partial<{ name: string; qty: number; thick: number | null; note: string }>): void {
    this.saveDlg.update((d) => (d ? { ...d, ...patch } : d));
  }

  finish(): void {
    if (this.dirty() && this.shapes().length) {
      this.openSave(true);
      return;
    }
    if (!this.parts().length) {
      this.flash('Chưa có chi tiết nào trong bản thiết kế.');
      return;
    }
    this.doneStep.set('export');
  }

  private dxfText(): string {
    return sketchToDxf(this.parts());
  }

  private fileBase(): string {
    return slug(this.design()?.name ?? '') || 'ban-thiet-ke';
  }

  exportDxf(): void {
    if (!this.parts().length) {
      this.flash('Chưa có chi tiết nào đã lưu.');
      return;
    }
    saveBlob(this.dxfText(), `${this.fileBase()}_${this.parts().length}chitiet.dxf`, 'application/dxf');
  }

  goNest(): void {
    this.handoff.set(this.fileBase(), this.dxfText());
    this.doneStep.set(null);
    void this.router.navigate(['/sap-ton-dxf']);
  }

  // ───────────── sửa hình ─────────────

  private syncUndo(): void {
    this.canUndo.set(this.undoStack.length > 0);
    this.canRedo.set(this.redoStack.length > 0);
  }

  private commit(next: SkShape[], prev: SkShape[] = this.shapes()): void {
    this.undoStack.push(prev);
    if (this.undoStack.length > 300) this.undoStack.shift();
    this.redoStack = [];
    this.shapes.set(next);
    this.dirty.set(true);
    const ids = new Set(next.map((s) => s.id));
    if ([...this.selection()].some((id) => !ids.has(id))) this.selection.set(new Set([...this.selection()].filter((id) => ids.has(id))));
    this.syncUndo();
  }

  private add(...s: SkShape[]): void {
    this.commit([...this.shapes(), ...s]);
  }

  undo(): void {
    const prev = this.undoStack.pop();
    if (!prev) return;
    this.redoStack.push(this.shapes());
    this.shapes.set(prev);
    this.dirty.set(true);
    this.selection.set(new Set());
    this.syncUndo();
  }

  redo(): void {
    const next = this.redoStack.pop();
    if (!next) return;
    this.undoStack.push(this.shapes());
    this.shapes.set(next);
    this.dirty.set(true);
    this.syncUndo();
  }

  deleteSel(): void {
    const sel = this.selection();
    if (!sel.size) return;
    this.commit(this.shapes().filter((s) => !sel.has(s.id)));
    this.selection.set(new Set());
  }

  transformSel(m: SkTransform): void {
    const sel = this.selShapes();
    const b = shapesBox(sel);
    if (!b) return;
    const o = { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
    const ids = this.selection();
    this.commit(this.shapes().map((s) => (ids.has(s.id) ? transformShape(s, m, o) : s)));
  }

  setRole(role: 'cut' | 'bend'): void {
    const ids = this.selection();
    this.commit(this.shapes().map((s) => (ids.has(s.id) && (s.t === 'line' || s.t === 'poly' || s.t === 'arc') ? { ...s, role } : s)));
  }

  togglePolyClosed(): void {
    const s = this.single();
    if (s?.t === 'poly') this.commit(this.shapes().map((x) => (x.id === s.id ? { ...s, closed: !s.closed } : x)));
  }

  readonly canBend = computed(() => this.selShapes().some((s) => s.t === 'line' || s.t === 'poly' || s.t === 'arc'));

  openArray(): void {
    const b = shapesBox(this.selShapes());
    if (!b) return;
    this.arrayDlg.set({ nx: 3, ny: 1, dx: Math.round((b.maxX - b.minX) * 2 * 10) / 10 || 20, dy: Math.round((b.maxY - b.minY) * 2 * 10) / 10 || 20 });
  }

  patchArray(k: 'nx' | 'ny' | 'dx' | 'dy', v: string): void {
    const n = Number(v.replace(',', '.'));
    this.arrayDlg.update((a) => (a && Number.isFinite(n) ? { ...a, [k]: k === 'nx' || k === 'ny' ? Math.max(1, Math.min(200, Math.floor(n))) : n } : a));
  }

  confirmArray(): void {
    const a = this.arrayDlg();
    if (!a) return;
    const copies: SkShape[] = [];
    for (let i = 0; i < a.nx; i++)
      for (let j = 0; j < a.ny; j++) if (i || j) for (const s of this.selShapes()) copies.push({ ...translateShape(s, i * a.dx, j * a.dy), id: newId() });
    this.add(...copies);
    this.arrayDlg.set(null);
  }

  /**
   * Mép chi tiết để đo vị trí hình `id` (lỗ, rãnh, đường gấp…): hình bao của biên dạng kín LỚN NHẤT chứa nó;
   * không có (bản vẽ chưa khép kín) → hình bao các nét cắt còn lại nếu hình nằm gọn bên trong.
   */
  private refBoxFor(id: string): BBox | null {
    const s = this.shapes().find((x) => x.id === id);
    if (!s) return null;
    const sb = shapeBox(s),
      e = 1e-6;
    const contains = (b: BBox): boolean => sb.minX >= b.minX - e && sb.maxX <= b.maxX + e && sb.minY >= b.minY - e && sb.maxY <= b.maxY + e;
    const area = (b: BBox): number => (b.maxX - b.minX) * (b.maxY - b.minY);
    let best: BBox | null = null;
    for (const x of this.shapes()) {
      if (x.id === id || roleOf(x) !== 'cut' || !flatten(x).closed) continue;
      const b = shapeBox(x);
      if (area(b) > area(sb) + e && contains(b) && (!best || area(b) > area(best))) best = b;
    }
    if (best) return best;
    const box = shapesBox(this.shapes().filter((x) => x.id !== id && roleOf(x) === 'cut'));
    return box && contains(box) ? box : null;
  }

  /** Sửa 1 ô thuộc tính / 1 con số trên bản vẽ. */
  setProp(key: string, raw: string): void {
    const v = Number(String(raw).trim().replace(',', '.'));
    const s = this.single() ?? this.shapes().find((x) => x.id === this.dimEdit()?.id);
    if (!s || !Number.isFinite(v)) return;
    this.applyValue(s, key, v);
  }

  private applyValue(s: SkShape, key: string, v: number): void {
    const dimKeys = new Set([...shapeDims(s).map((d) => d.key), 'pL', 'pR', 'pB', 'pT']);
    if (dimKeys.has(key)) {
      this.commit(editDim(this.shapes(), s.id, key, v, this.refBoxFor(s.id), this.stretchAll()));
      return;
    }
    let n: SkShape = s;
    if (s.t === 'rect' && (key === 'x' || key === 'y')) n = { ...s, [key]: v };
    else if (s.t === 'rect' && key === 'r') n = { ...s, r: Math.max(0, Math.min(v, s.w / 2, s.h / 2)) };
    else if (s.t === 'line' && key === 'ang') {
      const l = dist(s.a, s.b);
      n = { ...s, b: { x: s.a.x + l * Math.cos(v * D2R), y: s.a.y + l * Math.sin(v * D2R) } };
    } else if (s.t === 'ngon' && key === 'n') n = { ...s, n: Math.max(3, Math.min(64, Math.round(v))) };
    else if (s.t === 'ngon' && key === 'rot') n = { ...s, rot: v };
    else if (s.t === 'slot' && key === 'ang') n = { ...s, ang: v };
    else if (s.t === 'arc' && (key === 'a0' || key === 'a1')) n = { ...s, [key]: v };
    else if ((key === 'cx' || key === 'cy') && 'c' in s) n = { ...s, c: key === 'cx' ? { x: v, y: s.c.y } : { x: s.c.x, y: v } } as SkShape;
    else return;
    this.commit(this.shapes().map((x) => (x.id === s.id ? n : x)));
  }

  // ───────────── sửa con số trên bản vẽ ─────────────

  private openDimEdit(id: string, key: string, value: number, x: number, y: number): void {
    this.dimEdit.set({ id, key, value: fmtMm(value), x, y });
    setTimeout(() => {
      const el = document.getElementById('sk-dim-input') as HTMLInputElement | null;
      el?.focus();
      el?.select();
    });
  }

  applyDimEdit(raw: string): void {
    const d = this.dimEdit();
    this.dimEdit.set(null);
    if (!d) return;
    const s = this.shapes().find((x) => x.id === d.id);
    const v = Number(raw.trim().replace(',', '.'));
    if (s && Number.isFinite(v)) this.applyValue(s, d.key, v);
  }

  dimKey(ev: KeyboardEvent, raw: string): void {
    if (ev.key === 'Enter') this.applyDimEdit(raw);
    else if (ev.key === 'Escape') this.dimEdit.set(null);
    ev.stopPropagation();
  }

  // ───────────── công cụ & dòng lệnh ─────────────

  setTool(t: Tool): void {
    this.tool.set(t);
    this.pts.set([]);
    this.typed.set('');
    if ((t === 'move' || t === 'copy') && !this.selection().size) this.flash('Chọn hình trước rồi mới Di chuyển / Sao chép.');
  }

  flash(m: string): void {
    this.msg.set(m);
    clearTimeout(this.msgTimer);
    this.msgTimer = setTimeout(() => this.msg.set(''), 3500) as unknown as number;
  }

  private finishPoly(close: boolean): void {
    const pts = this.pts();
    this.pts.set([]);
    if (close && pts.length >= 3) this.add({ id: newId(), t: 'poly', pts, closed: true });
    else if (pts.length === 2) this.add({ id: newId(), t: 'line', a: pts[0], b: pts[1] });
    else if (pts.length > 2) this.add({ id: newId(), t: 'poly', pts, closed: false });
  }

  /** Bấm 1 điểm (chuột hoặc dòng lệnh) với công cụ đang chọn. */
  private clickPoint(p: Pt): void {
    const pts = this.pts();
    const last = pts[pts.length - 1];
    switch (this.tool()) {
      case 'poly':
        if (pts.length >= 3 && dist(p, pts[0]) < 1e-6) return this.finishPoly(true);
        if (last && dist(p, last) < 1e-6) return;
        this.pts.set([...pts, p]);
        return;
      case 'bend':
        if (!last) return this.pts.set([p]);
        if (dist(p, last) < 1e-6) return;
        this.add({ id: newId(), t: 'line', role: 'bend', a: last, b: p });
        this.pts.set([]);
        return;
      case 'rect': {
        if (!last) return this.pts.set([p]);
        const w = Math.abs(p.x - last.x),
          h = Math.abs(p.y - last.y);
        if (w < 1e-6 || h < 1e-6) return;
        this.add({ id: newId(), t: 'rect', x: Math.min(p.x, last.x), y: Math.min(p.y, last.y), w, h, ...(this.rectR() > 0 ? { r: this.rectR() } : {}) });
        this.pts.set([]);
        return;
      }
      case 'circle': {
        if (!last) return this.pts.set([p]);
        const r = dist(p, last);
        if (r < 1e-6) return;
        this.add({ id: newId(), t: 'circle', c: last, r });
        this.pts.set([]);
        return;
      }
      case 'arc': {
        if (pts.length < 2) return this.pts.set([...pts, p]);
        const a = arcFrom3(pts[0], pts[1], p);
        if (!a) return this.flash('3 điểm thẳng hàng — chọn điểm khác.');
        this.add({ id: newId(), t: 'arc', ...a });
        this.pts.set([]);
        return;
      }
      case 'ngon': {
        if (!last) return this.pts.set([p]);
        const R = dist(p, last);
        if (R < 1e-6) return;
        const n = this.ngonN();
        this.add({ id: newId(), t: 'ngon', c: last, n, side: 2 * R * Math.sin(Math.PI / n), rot: angDeg(last, p) });
        this.pts.set([]);
        return;
      }
      case 'hole':
        this.add({ id: newId(), t: 'circle', c: p, r: this.holeD() / 2 });
        return;
      case 'slot':
        this.add({ id: newId(), t: 'slot', c: p, len: this.slotL(), wid: this.slotW(), ang: this.slotAng() });
        return;
      case 'move':
      case 'copy': {
        if (!this.selection().size) return this.flash('Chọn hình trước.');
        if (!last) return this.pts.set([p]);
        const dx = p.x - last.x,
          dy = p.y - last.y;
        const ids = this.selection();
        if (this.tool() === 'move') {
          this.commit(this.shapes().map((s) => (ids.has(s.id) ? translateShape(s, dx, dy) : s)));
          this.pts.set([]);
          this.tool.set('select');
        } else this.add(...this.selShapes().map((s) => ({ ...translateShape(s, dx, dy), id: newId() })));
        return;
      }
    }
  }

  private applyTyped(): void {
    const t = this.typed().trim();
    this.typed.set('');
    if (!t) return;
    const inp = parseInput(t);
    if (!inp) return this.flash('Không hiểu: ' + t);
    const tool = this.tool();
    const pts = this.pts();
    const base = pts[pts.length - 1];
    const c = this.cursor();
    const dir = (b: Pt): Pt => {
      const l = dist(c, b);
      return l < 1e-9 ? { x: 1, y: 0 } : { x: (c.x - b.x) / l, y: (c.y - b.y) / l };
    };
    const pointFrom = (b: Pt | undefined): Pt | null => {
      if (inp.kind === 'xy') return inp.abs || !b ? { x: inp.x, y: inp.y } : { x: b.x + inp.x, y: b.y + inp.y };
      if (!b) return null;
      if (inp.kind === 'polar') return { x: b.x + inp.len * Math.cos(inp.ang * D2R), y: b.y + inp.len * Math.sin(inp.ang * D2R) };
      const u = dir(b);
      return { x: b.x + u.x * inp.v, y: b.y + u.y * inp.v };
    };
    const go = (p: Pt | null): void => (p ? this.clickPoint(p) : this.flash('Bấm điểm đầu trước, hoặc gõ toạ độ x,y.'));
    switch (tool) {
      case 'rect':
        if (base && inp.kind !== 'polar') {
          // Rộng,Cao tính từ góc thứ nhất sang phải / lên trên; số âm = sang trái / xuống dưới
          const w = inp.kind === 'num' ? inp.v : inp.x,
            h = inp.kind === 'num' ? inp.v : inp.y;
          return go({ x: base.x + w, y: base.y + h });
        }
        return go(pointFrom(base));
      case 'circle':
        if (base && inp.kind === 'num') return go({ x: base.x + inp.v / 2, y: base.y });
        return go(pointFrom(base));
      case 'ngon':
        if (base && inp.kind === 'num') {
          const n = this.ngonN();
          this.add({ id: newId(), t: 'ngon', c: base, n, side: inp.v, rot: angDeg(base, c) });
          this.pts.set([]);
          return;
        }
        return go(pointFrom(base));
      case 'hole':
        if (inp.kind === 'num') {
          if (inp.v > 0) this.holeD.set(inp.v);
          return;
        }
        return go(pointFrom(undefined));
      case 'slot':
        if (inp.kind === 'xy' && inp.size) {
          this.slotL.set(Math.max(inp.x, inp.y));
          this.slotW.set(Math.min(inp.x, inp.y));
          return;
        }
        return go(pointFrom(undefined));
      case 'select':
        return;
      default:
        return go(pointFrom(base));
    }
  }

  onKey(e: KeyboardEvent): void {
    const tag = (e.target as HTMLElement)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (this.saveDlg() || this.nameDlg() || this.doneStep() || this.arrayDlg()) {
      if (e.key === 'Escape') {
        this.saveDlg.set(null);
        this.nameDlg.set(null);
        this.doneStep.set(null);
        this.arrayDlg.set(null);
      }
      return;
    }
    // nút vừa bấm còn giữ focus: Enter / Space sẽ "bấm lại" nút đó
    if (tag === 'BUTTON' && (e.key === 'Enter' || e.key === ' ')) (e.target as HTMLElement).blur();
    const k = e.key;
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl) {
      const lk = k.toLowerCase();
      if (lk === 'z' && !e.shiftKey) this.undo();
      else if (lk === 'y' || (lk === 'z' && e.shiftKey)) this.redo();
      else if (lk === 'a') this.selection.set(new Set(this.shapes().map((s) => s.id)));
      else if (lk === 's') this.openSave();
      else return;
      e.preventDefault();
      return;
    }
    if (k === 'F3' || k === 'F7' || k === 'F8') {
      (k === 'F3' ? this.snapOn : k === 'F7' ? this.gridOn : this.orthoOn).update((v) => !v);
      e.preventDefault();
      return;
    }
    if (k === ' ') {
      this.spaceDown = true;
      e.preventDefault();
      return;
    }
    if (k === 'Enter') {
      if (this.typed()) this.applyTyped();
      else if (this.tool() === 'poly') this.finishPoly(false);
      else if (this.tool() === 'copy' || this.tool() === 'move') this.setTool('select');
      e.preventDefault();
      return;
    }
    if (k === 'Escape') {
      if (this.typed()) this.typed.set('');
      else if (this.tool() === 'poly' && this.pts().length) this.finishPoly(false);
      else if (this.pts().length) this.pts.set([]);
      else if (this.tool() !== 'select') this.setTool('select');
      else this.selection.set(new Set());
      return;
    }
    if (k === 'Backspace') {
      if (this.typed()) this.typed.update((t) => t.slice(0, -1));
      else if (this.tool() === 'poly' && this.pts().length) this.pts.update((p) => p.slice(0, -1));
      e.preventDefault();
      return;
    }
    if (k === 'Delete') {
      this.deleteSel();
      return;
    }
    // gõ số vào dòng lệnh khi đang vẽ
    if (this.tool() !== 'select' && (/^[0-9.\-#@<]$/.test(k) || (this.typed() && /^[,;x* ]$/i.test(k)))) {
      this.typed.update((t) => t + k);
      e.preventDefault();
      return;
    }
    if (this.typed()) return;
    const lk = k.toLowerCase();
    if (lk === 'c' && this.tool() === 'poly' && this.pts().length >= 3) return this.finishPoly(true);
    if (lk === 'z') return this.fit();
    const t = KEY_TOOL[lk];
    if (t) this.setTool(t);
  }

  onKeyUp(e: KeyboardEvent): void {
    if (e.key === ' ') this.spaceDown = false;
  }

  // ───────────── chuột ─────────────

  private toWorld(sx: number, sy: number): Pt {
    return { x: (sx - this.ox) / this.k, y: (this.oy - sy) / this.k };
  }

  private toScreen(p: Pt): { x: number; y: number } {
    return { x: this.ox + p.x * this.k, y: this.oy - p.y * this.k };
  }

  /** Bắt điểm: điểm đặc biệt của hình (≤ 10 px) → lưới → vuông góc (F8 / giữ Shift). */
  private snap(raw: Pt, shift: boolean): Pt {
    this.snapHit = null;
    const moving = this.drag || this.tool() === 'move' || this.tool() === 'copy';
    const sel = this.selection();
    if (this.snapOn()) {
      let best: { p: Pt; kind: SnapKind } | null = null,
        bd = 10 / this.k;
      for (const c of this.snapList()) {
        if (moving && this.pts().length + (this.drag ? 1 : 0) > 0 && sel.has(c.id)) continue;
        const d = dist(c.p, raw);
        if (d < bd) {
          bd = d;
          best = c;
        }
      }
      for (const p of this.pts()) {
        const d = dist(p, raw);
        if (d < bd) {
          bd = d;
          best = { p, kind: 'end' };
        }
      }
      if (best) {
        this.snapHit = best;
        return best.p;
      }
    }
    let p = raw;
    if (this.gridOn()) {
      const g = this.gridStep;
      p = { x: Math.round(p.x / g) * g, y: Math.round(p.y / g) * g };
    }
    const base = this.drag?.start ?? this.pts()[this.pts().length - 1];
    if (base && (this.orthoOn() || shift)) p = Math.abs(p.x - base.x) >= Math.abs(p.y - base.y) ? { x: p.x, y: base.y } : { x: base.x, y: p.y };
    return p;
  }

  private shapeAt(raw: Pt): SkShape | null {
    const tol = 6 / this.k;
    let best: SkShape | null = null,
      bd = tol;
    for (const s of this.shapes()) {
      const d = hitDist(s, raw);
      if (d <= bd) {
        bd = d;
        best = s;
      }
    }
    return best;
  }

  onDown(e: PointerEvent): void {
    const sx = e.offsetX,
      sy = e.offsetY;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    if (this.dimEdit()) this.dimEdit.set(null);
    if (e.button === 1 || (e.button === 0 && this.spaceDown)) {
      this.pan = { x: sx, y: sy, ox: this.ox, oy: this.oy };
      e.preventDefault();
      return;
    }
    if (e.button === 2) {
      if (this.tool() === 'poly' && this.pts().length) this.finishPoly(false);
      else if (this.pts().length) this.pts.set([]);
      else if (this.tool() !== 'select') this.setTool('select');
      return;
    }
    if (e.button !== 0) return;
    const raw = this.toWorld(sx, sy);
    if (this.tool() === 'select') {
      const lh = this.labelHits.find((h) => sx >= h.x && sx <= h.x + h.w && sy >= h.y && sy <= h.y + h.h);
      if (lh) {
        this.selection.set(new Set([lh.id]));
        this.openDimEdit(lh.id, lh.key, lh.value, lh.x, lh.y);
        return;
      }
      const hit = this.shapeAt(raw);
      if (hit) {
        const sel = new Set(this.selection());
        if (e.shiftKey || e.ctrlKey) {
          if (sel.has(hit.id)) sel.delete(hit.id);
          else sel.add(hit.id);
          this.selection.set(sel);
          return;
        }
        if (!sel.has(hit.id)) this.selection.set(new Set([hit.id]));
        this.drag = { start: this.snap(raw, false), orig: this.shapes(), moved: false, sx, sy };
      } else this.win = { a: raw, b: raw, sx, sy, add: e.shiftKey || e.ctrlKey };
      this.queueDraw();
      return;
    }
    this.clickPoint(this.snap(raw, e.shiftKey));
  }

  onMove(e: PointerEvent): void {
    const sx = e.offsetX,
      sy = e.offsetY;
    if (this.pan) {
      this.ox = this.pan.ox + sx - this.pan.x;
      this.oy = this.pan.oy + sy - this.pan.y;
      this.queueDraw();
      return;
    }
    const raw = this.toWorld(sx, sy);
    if (this.win) {
      this.win.b = raw;
      this.queueDraw();
      return;
    }
    const p = this.snap(raw, e.shiftKey);
    this.cursor.set(p);
    if (this.drag) {
      if (!this.drag.moved && Math.hypot(sx - this.drag.sx, sy - this.drag.sy) > 3) this.drag.moved = true;
      if (this.drag.moved) {
        const dx = p.x - this.drag.start.x,
          dy = p.y - this.drag.start.y;
        const ids = this.selection();
        this.shapes.set(this.drag.orig.map((s) => (ids.has(s.id) ? translateShape(s, dx, dy) : s)));
      }
      return;
    }
    if (this.tool() === 'select') {
      const h = this.shapeAt(raw)?.id ?? null;
      if (h !== this.hoverId) {
        this.hoverId = h;
        this.queueDraw();
      }
    }
  }

  onUp(): void {
    if (this.pan) this.pan = null;
    if (this.drag) {
      if (this.drag.moved) this.commit(this.shapes(), this.drag.orig);
      this.drag = null;
    }
    if (this.win) {
      const w = this.win;
      this.win = null;
      const a = this.toScreen(w.b);
      if (Math.hypot(a.x - w.sx, a.y - w.sy) < 4) {
        if (!w.add) this.selection.set(new Set());
      } else {
        const box = { minX: Math.min(w.a.x, w.b.x), maxX: Math.max(w.a.x, w.b.x), minY: Math.min(w.a.y, w.b.y), maxY: Math.max(w.a.y, w.b.y) };
        const inside = w.b.x >= w.a.x; // trái → phải: nằm gọn; phải → trái: chạm khung
        const ids = this.shapes()
          .filter((s) => {
            const b = shapeBox(s);
            return inside
              ? b.minX >= box.minX && b.maxX <= box.maxX && b.minY >= box.minY && b.maxY <= box.maxY
              : b.maxX >= box.minX && b.minX <= box.maxX && b.maxY >= box.minY && b.minY <= box.maxY;
          })
          .map((s) => s.id);
        this.selection.set(new Set([...(w.add ? this.selection() : []), ...ids]));
      }
      this.queueDraw();
    }
  }

  onWheel(e: WheelEvent): void {
    e.preventDefault();
    const f = e.deltaY < 0 ? 1.2 : 1 / 1.2;
    const w = this.toWorld(e.offsetX, e.offsetY);
    this.k = Math.max(0.002, Math.min(400, this.k * f));
    this.ox = e.offsetX - w.x * this.k;
    this.oy = e.offsetY + w.y * this.k;
    this.queueDraw();
  }

  onDbl(e: MouseEvent): void {
    if (this.tool() !== 'select') {
      if (this.tool() === 'poly' && this.pts().length >= 2) this.finishPoly(false);
      return;
    }
    const raw = this.toWorld(e.offsetX, e.offsetY);
    const s = this.shapeAt(raw);
    if (!s) return this.fit();
    // kích thước có đoạn đo gần điểm bấm nhất
    let best: SkDim | null = null,
      bd = Infinity;
    for (const d of shapeDims(s)) {
      const m = { x: (d.a.x + d.b.x) / 2, y: (d.a.y + d.b.y) / 2 };
      const dd = hitDist({ id: '', t: 'line', a: d.a, b: d.b }, raw) + dist(m, raw) * 0.01;
      if (dd < bd) {
        bd = dd;
        best = d;
      }
    }
    if (best) {
      this.selection.set(new Set([s.id]));
      this.openDimEdit(s.id, best.key, best.value, e.offsetX + 8, e.offsetY - 12);
    }
  }

  fit(): void {
    if (!this.W) return;
    const b = this.partBox() ?? { minX: 0, minY: 0, maxX: 1000, maxY: 600 };
    const w = Math.max(b.maxX - b.minX, 10),
      h = Math.max(b.maxY - b.minY, 10);
    const pad = 60;
    this.k = Math.max(0.002, Math.min((this.W - 2 * pad) / w, (this.H - 2 * pad) / h));
    this.ox = this.W / 2 - ((b.minX + b.maxX) / 2) * this.k;
    this.oy = this.H / 2 + ((b.minY + b.maxY) / 2) * this.k;
    this.queueDraw();
  }

  private resize(): void {
    const el = this.wrap().nativeElement;
    const cv = this.cv().nativeElement;
    this.dpr = window.devicePixelRatio || 1;
    this.W = el.clientWidth;
    this.H = el.clientHeight;
    cv.width = Math.round(this.W * this.dpr);
    cv.height = Math.round(this.H * this.dpr);
    cv.style.width = this.W + 'px';
    cv.style.height = this.H + 'px';
    if (!this.fitted && this.W > 0) {
      this.fitted = true;
      this.fit();
    }
    this.queueDraw();
  }

  // ───────────── vẽ ─────────────

  private queueDraw(): void {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.draw();
    });
  }

  /** Hình xem trước của công cụ đang vẽ (theo con trỏ). */
  private preview(): SkShape[] {
    const pts = this.pts(),
      c = this.cursor();
    const last = pts[pts.length - 1];
    switch (this.tool()) {
      case 'poly':
        return pts.length ? [{ id: '~', t: 'poly', pts: [...pts, c], closed: false }] : [];
      case 'bend':
        return last ? [{ id: '~', t: 'line', role: 'bend', a: last, b: c }] : [];
      case 'rect':
        return last ? [{ id: '~', t: 'rect', x: Math.min(c.x, last.x), y: Math.min(c.y, last.y), w: Math.abs(c.x - last.x), h: Math.abs(c.y - last.y), r: this.rectR() }] : [];
      case 'circle':
        return last ? [{ id: '~', t: 'circle', c: last, r: dist(c, last) }] : [];
      case 'arc': {
        if (pts.length === 1) return [{ id: '~', t: 'line', a: pts[0], b: c }];
        const a = pts.length === 2 ? arcFrom3(pts[0], pts[1], c) : null;
        return a ? [{ id: '~', t: 'arc', ...a }] : [];
      }
      case 'ngon': {
        if (!last) return [];
        const R = dist(c, last),
          n = this.ngonN();
        return [{ id: '~', t: 'ngon', c: last, n, side: 2 * R * Math.sin(Math.PI / n), rot: angDeg(last, c) }];
      }
      case 'hole':
        return [{ id: '~', t: 'circle', c, r: this.holeD() / 2 }];
      case 'slot':
        return [{ id: '~', t: 'slot', c, len: this.slotL(), wid: this.slotW(), ang: this.slotAng() }];
      case 'move':
      case 'copy':
        return last ? this.selShapes().map((s) => ({ ...translateShape(s, c.x - last.x, c.y - last.y), id: '~' })) : [];
      default:
        return [];
    }
  }

  private draw(): void {
    const ctx = this.ctx;
    if (!ctx || !this.W) return;
    const { W, H, k } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, W, H);

    // lưới: bước nhỏ ≥ 12 px; nét đậm mỗi 10 (hoặc 5) bước
    const g = GRID_STEPS.find((s) => s * k >= 12) ?? GRID_STEPS[GRID_STEPS.length - 1];
    this.gridStep = g;
    const tl = this.toWorld(0, 0),
      br = this.toWorld(W, H);
    if (this.gridOn()) {
      const major = String(g)[0] === '2' ? g * 5 : g * 10;
      const lines = (step: number, color: string): void => {
        ctx.beginPath();
        for (let x = Math.ceil(tl.x / step) * step; x <= br.x; x += step) {
          const sx = Math.round(this.ox + x * k) + 0.5;
          ctx.moveTo(sx, 0);
          ctx.lineTo(sx, H);
        }
        for (let y = Math.ceil(br.y / step) * step; y <= tl.y; y += step) {
          const sy = Math.round(this.oy - y * k) + 0.5;
          ctx.moveTo(0, sy);
          ctx.lineTo(W, sy);
        }
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.stroke();
      };
      lines(g, '#232830');
      lines(major, '#2e353e');
    }
    // trục gốc toạ độ
    ctx.beginPath();
    ctx.moveTo(Math.round(this.ox) + 0.5, 0);
    ctx.lineTo(Math.round(this.ox) + 0.5, H);
    ctx.moveTo(0, Math.round(this.oy) + 0.5);
    ctx.lineTo(W, Math.round(this.oy) + 0.5);
    ctx.strokeStyle = '#3d4855';
    ctx.stroke();

    const sel = this.selection();
    const stroke = (s: SkShape, color: string, width: number, dash: number[] = []): void => {
      const { pts, closed } = flatten(s);
      if (!pts.length) return;
      ctx.beginPath();
      pts.forEach((p, i) => {
        const q = this.toScreen(p);
        if (i) ctx.lineTo(q.x, q.y);
        else ctx.moveTo(q.x, q.y);
      });
      if (closed) ctx.closePath();
      ctx.setLineDash(dash);
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke();
      ctx.setLineDash([]);
    };

    for (const s of this.shapes()) {
      const bend = roleOf(s) === 'bend';
      const on = sel.has(s.id);
      stroke(s, on ? '#4da3ff' : this.hoverId === s.id ? '#ffd400' : bend ? '#00ff00' : '#e8e8e8', on ? 2 : 1.3, bend ? [10, 5] : []);
    }

    // con số kích thước (bấm để sửa)
    this.labelHits = [];
    ctx.font = '12px Inter, "Segoe UI", sans-serif';
    ctx.textBaseline = 'middle';
    const many = this.shapes().length > 150;
    if (this.showDims())
      for (const s of this.shapes()) {
        if (many && !sel.has(s.id)) continue;
        const c = this.toScreen(shapeCenter(s));
        for (const d of shapeDims(s)) if (d.label) this.dimLabel(ctx, s.id, d, c, '#7fd3ff', true, sel.has(s.id));
      }
    // vị trí hình đang chọn so với mép chi tiết
    const one = this.single();
    const box = one && !this.drag ? this.refBoxFor(one.id) : null;
    if (one && box)
      for (const d of positionDims(one, box)) {
        if (d.value < 1e-6) continue;
        const a = this.toScreen(d.a),
          b = this.toScreen(d.b);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = '#c9a227';
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.setLineDash([]);
        const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const horiz = Math.abs(b.x - a.x) > Math.abs(b.y - a.y);
        this.drawTag(ctx, fmtMm(d.value), m.x + (horiz ? 0 : 0), m.y + (horiz ? -11 : 0), '#ffd27f', { id: one.id, key: d.key, value: d.value });
      }

    // xem trước công cụ đang vẽ
    for (const s of this.preview()) {
      stroke(s, '#ffd400', 1.2, [6, 4]);
      const c = this.toScreen(shapeCenter(s));
      for (const d of shapeDims(s)) if (d.label && d.value > 1e-6) this.dimLabel(ctx, null, d, c, '#ffd400', false, true);
    }
    const pts = this.pts();
    for (const p of pts) {
      const q = this.toScreen(p);
      ctx.fillStyle = '#ffd400';
      ctx.fillRect(q.x - 2.5, q.y - 2.5, 5, 5);
    }
    // độ dài + góc cạnh đang vẽ
    const last = pts[pts.length - 1];
    if (last && (this.tool() === 'poly' || this.tool() === 'bend' || this.tool() === 'move' || this.tool() === 'copy')) {
      const c = this.cursor();
      const q = this.toScreen(c);
      this.drawTag(ctx, `${fmtMm(dist(last, c))}  ∠${fmtMm(((angDeg(last, c) % 360) + 360) % 360)}°`, q.x + 18, q.y + 18, '#ffd400', null, 'left');
    }

    // khung chọn
    if (this.win) {
      const a = this.toScreen(this.win.a),
        b = this.toScreen(this.win.b);
      const inside = this.win.b.x >= this.win.a.x;
      ctx.fillStyle = inside ? 'rgba(77,163,255,0.10)' : 'rgba(46,158,72,0.10)';
      ctx.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
      ctx.setLineDash(inside ? [] : [6, 4]);
      ctx.strokeStyle = inside ? '#4da3ff' : '#2e9e48';
      ctx.strokeRect(Math.min(a.x, b.x) + 0.5, Math.min(a.y, b.y) + 0.5, Math.abs(b.x - a.x), Math.abs(b.y - a.y));
      ctx.setLineDash([]);
    }

    // dấu bắt điểm + con trỏ
    if (this.isDraw() || this.drag) {
      const q = this.toScreen(this.cursor());
      ctx.strokeStyle = 'rgba(255,255,255,0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(q.x - 14, q.y);
      ctx.lineTo(q.x + 14, q.y);
      ctx.moveTo(q.x, q.y - 14);
      ctx.lineTo(q.x, q.y + 14);
      ctx.stroke();
      if (this.snapHit) {
        const s = this.toScreen(this.snapHit.p);
        ctx.strokeStyle = '#ffb000';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        const r = 6;
        switch (this.snapHit.kind) {
          case 'end':
            ctx.rect(s.x - r, s.y - r, 2 * r, 2 * r);
            break;
          case 'mid':
            ctx.moveTo(s.x, s.y - r);
            ctx.lineTo(s.x + r, s.y + r);
            ctx.lineTo(s.x - r, s.y + r);
            ctx.closePath();
            break;
          case 'center':
            ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
            break;
          case 'quad':
            ctx.moveTo(s.x, s.y - r);
            ctx.lineTo(s.x + r, s.y);
            ctx.lineTo(s.x, s.y + r);
            ctx.lineTo(s.x - r, s.y);
            ctx.closePath();
            break;
        }
        ctx.stroke();
      }
    }
  }

  /** Nhãn kích thước cạnh: giữa đoạn đo, đẩy ra phía ngoài hình 14 px. */
  private dimLabel(ctx: CanvasRenderingContext2D, id: string | null, d: SkDim, center: { x: number; y: number }, color: string, hit: boolean, force: boolean): void {
    const a = this.toScreen(d.a),
      b = this.toScreen(d.b);
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (!force && len > 0.5 && len < 24) return; // cạnh quá ngắn trên màn hình — bấm đúp vào cạnh để sửa
    let anchor = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    let dir = { x: anchor.x - center.x, y: anchor.y - center.y };
    if (Math.hypot(dir.x, dir.y) < 1) {
      anchor = b;
      dir = { x: b.x - center.x, y: b.y - center.y };
      if (Math.hypot(dir.x, dir.y) < 1) dir = { x: 1, y: -1 };
    }
    const l = Math.hypot(dir.x, dir.y);
    const text = (d.prefix ?? '') + fmtMm(d.value);
    this.drawTag(ctx, text, anchor.x + (dir.x / l) * 14, anchor.y + (dir.y / l) * 14, color, hit && id ? { id, key: d.key, value: d.value } : null);
  }

  private drawTag(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, color: string, hit: { id: string; key: string; value: number } | null, align: 'center' | 'left' = 'center'): void {
    const w = ctx.measureText(text).width + 8,
      h = 17;
    const left = align === 'center' ? x - w / 2 : x;
    ctx.fillStyle = 'rgba(16,19,23,0.88)';
    ctx.fillRect(left, y - h / 2, w, h);
    if (hit) {
      ctx.strokeStyle = color + '66';
      ctx.lineWidth = 1;
      ctx.strokeRect(left + 0.5, y - h / 2 + 0.5, w - 1, h - 1);
      this.labelHits.push({ ...hit, x: left, y: y - h / 2, w, h });
    }
    ctx.fillStyle = color;
    ctx.textAlign = 'left';
    ctx.fillText(text, left + 4, y + 0.5);
  }

  num(v: string, min: number, max: number, fallback: number): number {
    const n = Number(String(v).replace(',', '.'));
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
  }
}
