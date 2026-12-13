import DxfParser from 'dxf-parser';
import devicesJson from '../../assets/data/devices.json';
import templatesJson from '../../assets/data/templates.json';
import bendJson from '../../assets/data/bend-table.json';
import busbarJson from '../../assets/data/busbar.json';
import accessoriesJson from '../../assets/data/accessories.json';
import pricingJson from '../../assets/data/pricing.json';
import {
  bboxH,
  bboxW,
  CabinetTemplate,
  Catalog,
  createProject,
  detectParts,
  DeviceDef,
  DxfDocLike,
  explodeDxf,
  generateParts,
  packRects,
  partsToCombinedDxf,
} from './index';
import { asCircle, assignQuantities, bboxOfPoints, cleanMText, compactSheet, fillGaps, sheetRemnant, holeRegions, ImportedPart, layersTouchingCut, localToSheet, mergeCollinear, nestInHoles, packMixed, pairParts, partHoleRects, PackSheet, parseGroupCount, parseSlLabel, pathRole, planQty, Pt, sheetToDxf } from './index';
import { DwgDatabaseLike, dwgDatabaseToDoc, DwgEntityLike } from './dwg-import';

const cat: Catalog = {
  devices: devicesJson.devices as DeviceDef[],
  templates: templatesJson.templates as CabinetTemplate[],
  bend: bendJson as Catalog['bend'],
  busbars: busbarJson.busbars,
  accessories: accessoriesJson.accessories,
  pricing: pricingJson as Catalog['pricing'],
};

const parse = (text: string): DxfDocLike => new DxfParser().parseSync(text) as unknown as DxfDocLike;

/** DXF tối thiểu viết tay: HEADER (mm) + BLOCKS + ENTITIES. */
function dxf(blocks: string[][], entities: string[][]): string {
  const out: string[] = [];
  const g = (c: number, v: string | number): void => void out.push(String(c), String(v));
  g(0, 'SECTION'), g(2, 'HEADER'), g(9, '$INSUNITS'), g(70, 4), g(0, 'ENDSEC');
  g(0, 'SECTION'), g(2, 'BLOCKS');
  for (const b of blocks) out.push(...b);
  g(0, 'ENDSEC');
  g(0, 'SECTION'), g(2, 'ENTITIES');
  for (const e of entities) out.push(...e);
  g(0, 'ENDSEC'), g(0, 'EOF');
  return out.join('\n') + '\n';
}
const line = (layer: string, x1: number, y1: number, x2: number, y2: number): string[] =>
  ['0', 'LINE', '8', layer, '10', `${x1}`, '20', `${y1}`, '30', '0', '11', `${x2}`, '21', `${y2}`, '31', '0'];
const arc = (layer: string, cx: number, cy: number, r: number, a0: number, a1: number): string[] =>
  ['0', 'ARC', '8', layer, '10', `${cx}`, '20', `${cy}`, '30', '0', '40', `${r}`, '50', `${a0}`, '51', `${a1}`];
const circle = (layer: string, cx: number, cy: number, r: number): string[] => ['0', 'CIRCLE', '8', layer, '10', `${cx}`, '20', `${cy}`, '30', '0', '40', `${r}`];
const text = (layer: string, s: string): string[] => ['0', 'TEXT', '8', layer, '10', '0', '20', '0', '30', '0', '40', '5', '1', s];

const ALL = (ex: ReturnType<typeof explodeDxf>): Set<string> => new Set(ex.layers.map((l) => l.name));

describe('Nhập DXF (dxf-import.ts)', () => {
  it('DXF gộp do app xuất: nhận lại đủ chi tiết, đúng kích thước và số lỗ', () => {
    const p = createProject(cat, cat.templates.find((t) => t.id === 'ATS')!, { orderCode: 'T-01' });
    const parts = generateParts(p, cat).filter((x) => x.nestable);
    const ex = explodeDxf(parse(partsToCombinedDxf(parts, 'T-01')));
    expect(ex.unitScale).toBe(1);
    expect(ex.skipped['TEXT']).toBeGreaterThan(0);

    const res = detectParts(ex, { cutLayers: new Set(['CUT']), showLayers: new Set(['BEND_UP', 'BEND_DOWN']), tol: 0.05, minSize: 5 });
    expect(res.parts.length).toBe(parts.length);
    // mỗi chi tiết gốc khớp đúng 1 chi tiết nhận dạng (kích thước ±0,05, số lỗ, số đường chấn)
    const pool = [...res.parts];
    for (const src of parts) {
      const k = pool.findIndex(
        (q) => Math.abs(q.w - bboxW(src.bbox)) < 0.05 && Math.abs(q.h - bboxH(src.bbox)) < 0.05 && q.holes.length === src.holes.length && q.lines.length === src.bendLines.length,
      );
      expect(k, `không khớp ${src.code} ${bboxW(src.bbox)}×${bboxH(src.bbox)} lỗ=${src.holes.length}`).toBeGreaterThanOrEqual(0);
      pool.splice(k, 1);
    }
    expect(res.ignored.length).toBe(0);
    expect(res.approxCount).toBe(0);
  });

  it('Mọi layer là layer cắt: đường chấn hở vẫn được gán vào chi tiết, không sinh chi tiết thừa', () => {
    const p = createProject(cat, cat.templates.find((t) => t.id === 'DB')!, { orderCode: 'T-02' });
    const parts = generateParts(p, cat).filter((x) => x.nestable);
    const ex = explodeDxf(parse(partsToCombinedDxf(parts, 'T-02')));
    const all = ALL(ex);
    const res = detectParts(ex, { cutLayers: all, showLayers: all, tol: 0.05, minSize: 5 });
    expect(res.parts.length).toBe(parts.length);
    expect(res.parts.reduce((s, q) => s + q.cuts.filter((c) => !c.closed).length, 0)).toBe(parts.reduce((s, q) => s + q.bendLines.length, 0));
  });

  it('Nối nét rời (LINE ngược chiều, vẽ trùng, ARC) thành vòng kín; lỗ tròn + lỗ oblong', () => {
    const ents = [
      // tấm 300×200 vẽ bằng 4 LINE, 1 cạnh ngược chiều, 1 cạnh vẽ trùng 2 lần, sai lệch đầu mút 0,02 mm
      line('CAT', 0, 0, 300, 0),
      line('CAT', 300, 200, 300.02, 0),
      line('CAT', 300, 200, 0, 200),
      line('CAT', 300, 200, 0, 200),
      line('CAT', 0, 200, 0, 0),
      // lỗ tròn Ø20
      circle('CAT', 50, 100, 10),
      // lỗ oblong 100×20 = 2 LINE + 2 ARC
      line('CAT', 150, 90, 230, 90),
      arc('CAT', 230, 100, 10, 270, 90),
      line('CAT', 230, 110, 150, 110),
      arc('CAT', 150, 100, 10, 90, 270),
      // đường chấn ở layer khác + chữ
      line('CHAN', 0, 20, 300, 20),
      text('CHU', 'CUA'),
      // nét hở lạc ngoài chi tiết
      line('CAT', 500, 0, 600, 50),
    ];
    const ex = explodeDxf(parse(dxf([], ents)));
    const res = detectParts(ex, { cutLayers: new Set(['CAT']), showLayers: new Set(['CHAN']), tol: 0.1, minSize: 10 });
    expect(res.parts.length).toBe(1);
    const q = res.parts[0];
    expect(Math.abs(q.w - 300)).toBeLessThanOrEqual(0.03); // điểm lệch 0,02 được gộp vào điểm nối
    expect(q.h).toBeCloseTo(200, 2);
    expect(q.holes.length).toBe(2);
    expect(q.lines.length).toBe(1);
    // diện tích tôn = 300×200 − π·10² − (80×20 + π·10²); cung rải thành đa giác → sai số < 0,05%
    const exact = 300 * 200 - 2 * Math.PI * 100 - 1600;
    expect(Math.abs(q.area - exact) / exact).toBeLessThan(5e-4);
    expect(res.ignored.length).toBe(1); // nét lẻ ngoài chi tiết bị bỏ
  });

  it('Biên dạng chạm chữ T (tấm trải phẳng có mép gấp) + ký hiệu trong lỗ: 1 chi tiết, không tách ký hiệu', () => {
    const ents = [
      // biên dạng 600×400 vẽ thành 1 polyline hở, 2 đầu dừng giữa thân cạnh dưới (chạm chữ T) — không khép kín
      ['0', 'LWPOLYLINE', '8', 'CAT', '90', '4', '70', '0', '10', '20', '20', '0', '10', '0', '20', '0', '10', '0', '20', '400', '10', '600', '20', '400'],
      ['0', 'LWPOLYLINE', '8', 'CAT', '90', '3', '70', '0', '10', '600', '20', '400', '10', '600', '20', '0', '10', '580', '20', '0'],
      line('CAT', 10, 0, 590, 0), // cạnh dưới phủ qua 2 đầu mút trên
      line('CAT', 20, 0, 20, 400), // đường mép gấp chạm 2 cạnh
      // lỗ tay nắm 40×120 + ký hiệu khoá vẽ bên trong lỗ (không chạm lỗ)
      ...[line('CAT', 500, 140, 540, 140), line('CAT', 540, 140, 540, 260), line('CAT', 540, 260, 500, 260), line('CAT', 500, 260, 500, 140)],
      circle('CAT', 520, 200, 8),
    ];
    const ex = explodeDxf(parse(dxf([], ents)));
    const res = detectParts(ex, { cutLayers: new Set(['CAT']), showLayers: new Set(), tol: 0.1, minSize: 20 });
    expect(res.parts.length).toBe(1);
    const q = res.parts[0];
    expect(q.w).toBeCloseTo(600, 6);
    expect(q.h).toBeCloseTo(400, 6);
    expect(q.outlineExact).toBe(false); // biên dạng hở → dùng bao lồi
    expect(q.holes.length).toBe(1); // lỗ tay nắm; vòng tròn bên trong lỗ chỉ là nét vẽ
    expect(q.area).toBeCloseTo(600 * 400 - 40 * 120, -1);
  });

  it('Nét cắt vẽ trùng 2 lần (ngược chiều, lệch < dung sai) bên trong chi tiết: vẫn giữ, không bị coi là vòng kín rỗng', () => {
    const ents = [
      ...[line('CAT', 0, 0, 400, 0), line('CAT', 400, 0, 400, 300), line('CAT', 400, 300, 0, 300), line('CAT', 0, 300, 0, 0)],
      // đường xẻ rãnh 100→400 tại y=100, vẽ 2 lần: xuôi + ngược lệch 0,03 mm
      line('CAT', 100, 100, 400, 100),
      line('CAT', 400, 100.03, 100, 100.03),
      // đoạn đi ra rồi quay lại (polyline 3 điểm thẳng hàng)
      ['0', 'LWPOLYLINE', '8', 'CAT', '90', '3', '70', '0', '10', '50', '20', '200', '10', '250', '20', '200', '10', '50.05', '20', '200'],
    ];
    const ex = explodeDxf(parse(dxf([], ents)));
    const res = detectParts(ex, { cutLayers: new Set(['CAT']), showLayers: new Set(), tol: 0.1, minSize: 10 });
    expect(res.parts.length).toBe(1);
    const q = res.parts[0];
    expect(q.holes.length).toBe(0);
    const ys = q.cuts.flatMap((c) => c.pts.map((p) => Math.round(p.y)));
    expect(ys).toContain(100);
    expect(ys).toContain(200);
    expect(q.area).toBeCloseTo(400 * 300, 0);
  });

  it('Tự nhận đường gấp vẽ bằng nét cắt: đoạn giữa tấm (2 bên là tôn) → gấp; biên, hốc, lỗ vẫn là cắt', () => {
    const ents = [
      // tấm 400×300 có hốc 100×50 khoét từ mép trên (x 150..250), vẽ bằng LINE rời
      line('CAT', 0, 0, 400, 0),
      line('CAT', 400, 0, 400, 300),
      line('CAT', 400, 300, 250, 300),
      line('CAT', 250, 300, 250, 250),
      line('CAT', 250, 250, 150, 250),
      line('CAT', 150, 250, 150, 300),
      line('CAT', 150, 300, 0, 300),
      line('CAT', 0, 300, 0, 0),
      // đường gấp mép-đến-mép (chạm chữ T 2 cạnh bên) + đường gấp ngắn không chạm biên
      line('CAT', 0, 40, 400, 40),
      line('CAT', 20, 20, 380, 20),
      // lỗ chữ nhật + vạch nhỏ 10 mm (< ngưỡng 15 mm) giữa tấm
      ...[line('CAT', 100, 100, 300, 100), line('CAT', 300, 100, 300, 150), line('CAT', 300, 150, 100, 150), line('CAT', 100, 150, 100, 100)],
      line('CAT', 50, 200, 60, 200),
      // vạch dấu chéo 28 mm lơ lửng giữa tấm (≥ ngưỡng) — không chạy hết bề ngang tôn → vẫn là cắt
      line('CAT', 40, 210, 60, 230),
      // gân / rãnh hẹp 20×220 vẽ bằng 4 LINE vượt góc 5 mm (không thành vòng kín → không phải lỗ) — phải giữ là cắt
      line('CAT', 340, 55, 340, 285),
      line('CAT', 360, 55, 360, 285),
      line('CAT', 335, 60, 365, 60),
      line('CAT', 335, 280, 365, 280),
    ];
    const ex = explodeDxf(parse(dxf([], ents)));
    const opt = { cutLayers: new Set(['CAT']), showLayers: new Set<string>(), tol: 0.1, minSize: 10 };
    const off = detectParts(ex, opt).parts[0];
    const on = detectParts(ex, { ...opt, autoBend: true });
    expect(on.parts.length).toBe(1);
    const q = on.parts[0];
    const auto = q.lines.filter((l) => l.auto);
    expect(auto.map((l) => Math.round(l.pts[0].y)).sort((a, b) => a - b)).toEqual([20, 40]);
    expect(auto.every((l) => l.pts.every((p) => p.x < 335 || p.x > 365 || Math.round(p.y) === 20 || Math.round(p.y) === 40))).toBe(true);
    // còn lại là cắt: biên, hốc, lỗ, vạch ngắn — không đoạn cắt nào nằm ở y = 20 / 40 chạy ngang
    const flat = q.cuts.flatMap((c) => c.pts.slice(1).map((p, i) => [c.pts[i], p] as const));
    expect(flat.some(([a, b]) => Math.abs(a.y - b.y) < 1e-6 && (Math.round(a.y) === 20 || Math.round(a.y) === 40) && Math.abs(a.x - b.x) > 15)).toBe(false);
    const edges = [...flat, ...(q.outlineExact ? q.outline.map((p, i) => [p, q.outline[(i + 1) % q.outline.length]] as const) : [])];
    expect(edges.some(([a, b]) => Math.round(a.y) === 250 && Math.round(b.y) === 250)).toBe(true); // đáy hốc vẫn là cắt
    expect(q.holes.length).toBe(off.holes.length);
    expect(q.area).toBeCloseTo(off.area, 6);
    expect(off.lines.length).toBe(0);
  });

  it('Block INSERT: xoay 90°, tỉ lệ 2, lật (extrusion −Z), mảng 2 cột; layer 0 thừa hưởng layer INSERT', () => {
    const block = ['0', 'BLOCK', '8', '0', '2', 'TAM', '70', '0', '10', '10', '20', '0', '30', '0', '3', 'TAM', ...line('0', 10, 0, 110, 0), ...line('0', 110, 0, 110, 50), ...line('0', 110, 50, 10, 50), ...line('0', 10, 50, 10, 0), '0', 'ENDBLK'];
    const insert = (x: number, extra: string[]): string[] => ['0', 'INSERT', '8', 'CAT', '2', 'TAM', '10', `${x}`, '20', '0', '30', '0', ...extra];
    const ents = [
      insert(1000, ['41', '2', '42', '2', '50', '90']), // 100×50 → xoay 90 → 100 rộng × 200 cao
      insert(2000, ['210', '0', '220', '0', '230', '-1']), // lật: nằm ở x ∈ [-2100, -2000]
      insert(3000, ['70', '2', '44', '500']), // MINSERT 2 cột cách 500
    ];
    const ex = explodeDxf(parse(dxf([block], ents)));
    expect(ex.layers.map((l) => l.name)).toEqual(['CAT']);
    const res = detectParts(ex, { cutLayers: new Set(['CAT']), showLayers: new Set(), tol: 0.01, minSize: 10 });
    expect(res.parts.length).toBe(4);
    const rot = res.parts.find((q) => Math.abs(q.world.minX - 900) < 0.01)!;
    expect(rot.w).toBeCloseTo(100, 4);
    expect(rot.h).toBeCloseTo(200, 4);
    expect(rot.world.minY).toBeCloseTo(0, 4);
    const mir = res.parts.find((q) => q.world.maxX < 0)!;
    expect(mir.world.minX).toBeCloseTo(-2100, 4);
    expect(mir.world.maxX).toBeCloseTo(-2000, 4);
    expect(res.parts.filter((q) => q.world.minX >= 2999).map((q) => Math.round(q.world.minX))).toEqual(expect.arrayContaining([3000, 3500]));
  });

  it('Biên dạng nằm một phần trên layer "…DIMS": layer chạm nét cắt được nhận là cắt; polyline vẽ đè các LINE bị bỏ', () => {
    const poly = (layer: string, pts: number[][]): string[] => ['0', 'LWPOLYLINE', '8', layer, '90', `${pts.length}`, '70', '0', ...pts.flatMap(([x, y]) => ['10', `${x}`, '20', `${y}`])];
    const ents = [
      line('CNC', 0, 0, 300, 0),
      line('CNC', 300, 0, 300, 140),
      line('CNC', 300, 140, 288, 145),
      line('CNC', 288, 145, 300, 150),
      line('CNC', 300, 150, 300, 200),
      line('CNC', 300, 200, 0, 200),
      line('CNC', 0, 200, 0, 105),
      line('CNC', 0, 95, 0, 0),
      line('SF_4_DIMS', 0, 105, 12, 100), // rãnh thoát gấp lấp khe hở mép trái
      line('SF_4_DIMS', 12, 100, 0, 95),
      poly('SF_4_DIMS', [[300, 140], [288, 145], [300, 150]]), // vẽ đè chữ V bên phải
      line('SF_4_DIMS', 100, 300, 150, 300),
      line('DIM2', 0, 220, 300, 220),
    ];
    const ex = explodeDxf(parse(dxf([], ents)));
    const promo = layersTouchingCut(ex.paths, new Set(['CNC']), new Set(['SF_4_DIMS', 'DIM2']), 0.5);
    expect([...promo]).toEqual(['SF_4_DIMS']);
    const only = detectParts(ex, { cutLayers: new Set(['CNC']), showLayers: new Set(), tol: 0.1, minSize: 20 });
    expect(only.parts[0].outlineExact).toBe(false);
    const res = detectParts(ex, { cutLayers: new Set(['CNC', 'SF_4_DIMS']), showLayers: new Set(), tol: 0.1, minSize: 20 });
    expect(res.parts.length).toBe(1);
    expect(res.parts[0].outlineExact).toBe(true);
    expect(res.parts[0].outline.length).toBe(10);
    expect(res.parts[0].cuts.length).toBe(0);
  });

  it('$INSUNITS = inch → nhân 25,4; tỉ lệ người dùng nhân thêm', () => {
    const text = dxf([], [line('A', 0, 0, 10, 0), line('A', 10, 0, 10, 10), line('A', 10, 10, 0, 10), line('A', 0, 10, 0, 0)]).replace('$INSUNITS\n70\n4', '$INSUNITS\n70\n1');
    const ex = explodeDxf(parse(text), { scale: 2 });
    expect(ex.unitScale).toBe(25.4);
    const res = detectParts(ex, { cutLayers: new Set(['A']), showLayers: new Set(), tol: 0.1, minSize: 1 });
    expect(res.parts[0].w).toBeCloseTo(508, 3);
  });

  it('Header ghi inch nhưng bản vẽ cỡ mm (tủ 4920 đơn vị) → tự dùng mm; người dùng chọn thì theo người dùng', () => {
    const text = dxf([], [line('A', 0, 0, 4920, 0), line('A', 4920, 0, 4920, 2496), line('A', 4920, 2496, 0, 2496), line('A', 0, 2496, 0, 0)]).replace(
      '$INSUNITS\n70\n4',
      '$INSUNITS\n70\n1',
    );
    const auto = explodeDxf(parse(text));
    expect(auto.headerUnitScale).toBe(25.4);
    expect(auto.unitScale).toBe(1);
    expect(auto.unitNote).not.toBe('');
    expect(auto.extents.maxX).toBeCloseTo(4920, 6);
    const forced = explodeDxf(parse(text), { unitScale: 25.4 });
    expect(forced.extents.maxX).toBeCloseTo(4920 * 25.4, 3);
    expect(forced.unitNote).toBe('');
  });
});

describe('Bảng phôi: khung bao + nhãn SL (qty-labels.ts)', () => {
  const text = (s: string, x: number, y: number, h = 40): string[] => ['0', 'TEXT', '8', 'CNC', '10', `${x}`, '20', `${y}`, '30', '0', '40', `${h}`, '1', s];
  const rect = (x: number, y: number, w: number, h: number): string[] =>
    ['0', 'LWPOLYLINE', '8', '0', '90', '4', '70', '1', '10', `${x}`, '20', `${y}`, '10', `${x + w}`, '20', `${y}`, '10', `${x + w}`, '20', `${y + h}`, '10', `${x}`, '20', `${y + h}`];
  const keyOf = (p: { code: string }): string => p.code;

  it('Đọc nhãn SL và tiêu đề nhóm', () => {
    expect(parseSlLabel('SL:5P')).toBe(5);
    expect(parseSlLabel('SL 10')).toBe(10);
    expect(parseSlLabel('sl=20c')).toBe(20);
    expect(parseSlLabel('TỦ ĐIỆN 02')).toBeNull();
    expect(parseGroupCount('TỦ ĐIỆN TN KT : 500x400x220 ( 20 TỦ)')).toBe(20);
    expect(parseGroupCount('TỦ ĐIỆN 02 1400x700x250 : 5 CAI')).toBe(5);
    expect(parseGroupCount('TỦ ĐIỆN 03 700x500x250 : 5 CÁI')).toBe(5);
    expect(parseGroupCount('SL:5P')).toBeNull();
    expect(cleanMText('{\\fTahoma|b0|i0|c0|p34;TỦ ĐIỆN 02 : 5 CAI}')).toBe('TỦ ĐIỆN 02 : 5 CAI');
  });

  it('Khung chứa nhãn SL bị bỏ, chi tiết trong khung lấy theo SL ghi dưới; hình chiếu ngoài khung bị bỏ', () => {
    const ents = [
      rect(0, 0, 2000, 1000), // khung bảng phôi
      rect(100, 300, 500, 400),
      circle('0', 350, 500, 20), // tấm A + lỗ
      rect(800, 300, 500, 400),
      circle('0', 1050, 500, 20), // tấm B + lỗ
      text('SL:5P', 300, 250),
      text('SL:10P', 1000, 250),
      rect(3000, 300, 500, 400),
      circle('0', 3250, 500, 20), // hình chiếu tủ ngoài khung, không nhãn
      text('TỦ ĐIỆN 03 700x500x250 : 5 CÁI', 0, 1100, 100),
    ];
    const ex = explodeDxf(parse(dxf([], ents)));
    expect(ex.texts.length).toBe(3);
    const hints = ex.texts.filter((t) => parseSlLabel(t.text) !== null);
    const res = detectParts(ex, { cutLayers: new Set(['0']), showLayers: new Set(), tol: 0.1, minSize: 20, frameHints: hints });
    expect(res.frames.length).toBe(1);
    expect(res.parts.map((p) => `${p.w}x${p.h}`)).toEqual(['500x400', '500x400', '500x400']);
    const plan = assignQuantities(res.parts, ex.texts, keyOf, res.frames.map(bboxOfPoints));
    const byX = [...res.parts].sort((a, b) => a.world.minX - b.world.minX).map((p) => plan.byPart[keyOf(p)]);
    expect(byX.map((q) => [q.inFrame, q.label, q.include])).toEqual([
      [true, 5, true],
      [true, 10, true],
      [false, null, false],
    ]);
    expect(planQty(byX[1], plan.groups, (g) => g.count)).toBe(10);
    // đổi số bộ nhóm 5 → 10: SL nhân theo tỉ lệ
    expect(planQty(byX[1], plan.groups, () => 10)).toBe(20);
  });

  it('Không có nhãn SL trong khung → không coi là khung (hình chiếu mặt tủ có thiết bị bên trong)', () => {
    const ents = [rect(0, 0, 2000, 1000), rect(100, 300, 500, 400), circle('0', 350, 500, 20), rect(800, 300, 500, 400), circle('0', 1050, 500, 20), text('SL:5P', 5000, 0)];
    const ex = explodeDxf(parse(dxf([], ents)));
    const res = detectParts(ex, { cutLayers: new Set(['0']), showLayers: new Set(), tol: 0.1, minSize: 20, frameHints: ex.texts.filter((t) => parseSlLabel(t.text) !== null) });
    expect(res.frames.length).toBe(0);
    expect(res.parts.length).toBe(1);
  });
});

describe('Phân loại theo màu nét: trắng = cắt, xanh lá = gấp', () => {
  // tấm 400×300 viền trắng (BYLAYER, layer 0 trắng) + 2 đường gấp xanh lá (ACI 3) chạm 2 cạnh
  const ents = [
    ['0', 'LWPOLYLINE', '8', '0', '90', '4', '70', '1', '10', '0', '20', '0', '10', '400', '20', '0', '10', '400', '20', '300', '10', '0', '20', '300'],
    ['0', 'LINE', '8', '0', '62', '3', '10', '20', '20', '0', '30', '0', '11', '20', '21', '300', '31', '0'],
    ['0', 'LINE', '8', '0', '62', '3', '10', '380', '20', '0', '30', '0', '11', '380', '21', '300', '31', '0'],
  ];
  const ex = explodeDxf(parse(dxf([], ents)));
  const base = { cutLayers: new Set(['0']), showLayers: new Set<string>(), tol: 0.1, minSize: 20 };

  it('Không đặt màu: nét xanh bị coi là nét cắt', () => {
    const q = detectParts(ex, base).parts[0];
    expect(q.cuts.length).toBe(2);
    expect(q.lines.length).toBe(0);
  });

  it('Xanh lá = Gấp: nét xanh thành đường gấp (không cắt), biên vẫn kín', () => {
    const r = detectParts(ex, { ...base, colorModes: { '#00ff00': 'show' } });
    expect(r.parts.length).toBe(1);
    const q = r.parts[0];
    expect(q.outlineExact).toBe(true);
    expect(q.cuts.length).toBe(0);
    expect(q.lines.length).toBe(2);
    expect(pathRole(ex.paths.find((p) => p.color === '#00ff00')!, { ...base, colorModes: { '#00ff00': 'off' } })).toBe('off');
  });
});

describe('Lấp phôi vụn (gaps.ts + fillGaps)', () => {
  const rectPts = (x: number, y: number, w: number, h: number): Pt[] => [
    { x, y },
    { x: x + w, y },
    { x: x + w, y: y + h },
    { x, y: y + h },
  ];
  // cửa 600×1000, lỗ khoét chữ nhật 300×200 (cục bộ x 100–400, y 700–900) + lỗ tròn
  const door: ImportedPart = {
    id: 'D',
    code: 'D',
    layer: '0',
    w: 600,
    h: 1000,
    outline: rectPts(0, 0, 600, 1000),
    outlineExact: true,
    holes: [rectPts(100, 700, 300, 200), Array.from({ length: 32 }, (_, i) => ({ x: 500 + 10 * Math.cos(i / 5), y: 500 + 10 * Math.sin(i / 5) }))],
    holeColors: ['#fff', '#fff'],
    cuts: [],
    lines: [],
    color: '#fff',
    area: 600 * 1000 - 300 * 200,
    world: { minX: 0, minY: 0, maxX: 600, maxY: 1000 },
  };
  const parts = new Map([['D', door]]);
  const sheetOf = (rotated: boolean): PackSheet => ({
    index: 1,
    sheetW: 1250,
    sheetH: 2500,
    usedArea: 600000,
    placements: [{ id: 'D', x: 5, y: 5, w: rotated ? 1000 : 600, h: rotated ? 600 : 1000, rotated }],
  });

  it('holeRegions: chỉ lỗ gần chữ nhật, đúng toạ độ tấm (Y xuống), cả khi chi tiết xoay 90°', () => {
    expect(holeRegions(sheetOf(false), parts, 20)).toEqual([{ x: 105, y: 105, w: 300, h: 200 }]); // đỉnh lỗ ở y cục bộ 900 → 1000−900
    expect(holeRegions(sheetOf(true), parts, 20)).toEqual([{ x: 105, y: 205, w: 200, h: 300 }]);
  });

  it('fillGaps: chi tiết vừa lỗ → vào lỗ; còn lại → phần dư tấm; quá to → không chỗ; không chồng chi tiết chính', () => {
    const s = sheetOf(false);
    const r = fillGaps([s], [holeRegions(s, parts, 20)], [
      { id: 'a', w: 290, h: 190, qty: 1 },
      { id: 'b', w: 400, h: 300, qty: 2 },
      { id: 'x', w: 3000, h: 100, qty: 1 },
    ], { margin: 5, gap: 0, allowRotate: true, holeClearance: 0, useHoles: true, useRemnant: true });
    expect(r.unplaced).toEqual(['x']);
    expect([r.inHoles, r.inRemnant]).toEqual([1, 2]);
    const pl = r.sheets[0].placements;
    const a = pl.find((p) => p.id === 'a')!;
    expect(a.filler).toBe('hole');
    expect(a.x).toBeGreaterThanOrEqual(105);
    expect(a.x + a.w).toBeLessThanOrEqual(405);
    for (const b of pl.filter((p) => p.id === 'b')) {
      expect(b.filler).toBe('remnant');
      // không đè lên cửa (5..605 × 5..1005)
      expect(b.x >= 605 - 1e-6 || b.y >= 1005 - 1e-6).toBe(true);
    }
    expect(s.placements.length).toBe(1); // không sửa tấm gốc
  });

  it('Tắt lấp lỗ: chi tiết nhỏ đi vào phần dư', () => {
    const s = sheetOf(false);
    const r = fillGaps([s], [holeRegions(s, parts, 20)], [{ id: 'a', w: 290, h: 190, qty: 1 }], { margin: 5, gap: 0, allowRotate: true, holeClearance: 0, useHoles: false, useRemnant: true });
    expect([r.inHoles, r.inRemnant]).toEqual([0, 1]);
  });

  // tấm 600×800 có lỗ bát giác: hình vuông 400 (cục bộ x 100–500, y 100–500, Y lên) vát góc 100
  const oct: Pt[] = [
    { x: 200, y: 100 },
    { x: 400, y: 100 },
    { x: 500, y: 200 },
    { x: 500, y: 400 },
    { x: 400, y: 500 },
    { x: 200, y: 500 },
    { x: 100, y: 400 },
    { x: 100, y: 200 },
  ];
  const host: ImportedPart = { ...door, id: 'H', code: 'H', w: 600, h: 800, outline: rectPts(0, 0, 600, 800), holes: [oct], holeColors: ['#fff'], area: 600 * 800 - 140000 };
  // trong bát giác (toạ độ Y xuống: y' = 800 − y → tâm (300, 500)): |x−300| + |y−500| ≤ 300, 100 ≤ x ≤ 500, 300 ≤ y ≤ 700
  const inOct = (r: { x: number; y: number; w: number; h: number }, ox = 0, oy = 0): boolean =>
    [
      [r.x, r.y],
      [r.x + r.w, r.y],
      [r.x, r.y + r.h],
      [r.x + r.w, r.y + r.h],
    ].every(([x, y]) => x - ox >= 100 - 1e-6 && x - ox <= 500 + 1e-6 && y - oy >= 300 - 1e-6 && y - oy <= 700 + 1e-6 && Math.abs(x - ox - 300) + Math.abs(y - oy - 500) <= 300 + 1e-6);

  it('Lỗ bát giác: các ô chữ nhật nằm gọn trong lỗ — ô lớn nhất ≈ 300×300, có cả ô dẹt ≈ 400×200', () => {
    const [rects] = partHoleRects(host, 20);
    expect(rects.length).toBeGreaterThan(1);
    for (const r of rects) expect(inOct(r)).toBe(true);
    expect(Math.max(...rects.map((r) => r.w * r.h))).toBeGreaterThan(0.9 * 90000);
    expect(rects.some((r) => r.w >= 380 && r.h >= 180)).toBe(true);
    expect(rects.some((r) => r.h >= 380 && r.w >= 180)).toBe(true);
  });

  it('fillGaps: chi tiết phụ 280×280 vào được lỗ bát giác (trước đây chỉ nhận lỗ chữ nhật)', () => {
    const s: PackSheet = { index: 1, sheetW: 1250, sheetH: 2500, usedArea: 480000, placements: [{ id: 'H', x: 5, y: 5, w: 600, h: 800, rotated: false }] };
    const regs = holeRegions(s, new Map([['H', host]]), 20);
    expect(regs.length).toBe(1);
    expect(regs[0].free!.length).toBeGreaterThan(1);
    const r = fillGaps([s], [regs], [{ id: 'a', w: 280, h: 280, qty: 1 }], { margin: 5, gap: 0, allowRotate: true, holeClearance: 0, useHoles: true, useRemnant: false });
    expect(r.inHoles).toBe(1);
    expect(inOct(r.sheets[0].placements[1], 5, 5)).toBe(true);
  });

  it('nestInHoles: chi tiết chính vào lỗ của chi tiết khác, bung đúng chỗ cả khi chi tiết chứa xoay 90°; lấp phụ không đè', () => {
    const items = [
      { id: 'H', w: 600, h: 800, qty: 2 },
      { id: 'G', w: 280, h: 270, qty: 3 },
    ];
    const holes = new Map([
      ['H', partHoleRects(host, 20)],
      ['G', []],
    ]);
    const nest = nestInHoles(items, holes, { sheetW: 1250, sheetH: 2500, gap: 0, allowRotate: true, clearance: 0 });
    expect(nest.count).toBe(2); // mỗi lỗ 1 chi tiết G, chiếc thứ 3 xếp ngoài
    expect(nest.items.reduce((a, it) => a + it.qty, 0)).toBe(3); // 1 cụm × 2 + 1 G
    const cid = nest.items.find((it) => it.id !== 'G' && it.id !== 'H')!.id;
    for (const rotated of [false, true]) {
      const s: PackSheet = { index: 1, sheetW: 1250, sheetH: 2500, usedArea: 0, placements: [{ id: cid, x: 5, y: 5, w: rotated ? 800 : 600, h: rotated ? 600 : 800, rotated }] };
      const [e] = nest.expand([s]);
      expect(e.placements.map((p) => p.id)).toEqual(['H', 'G']);
      const g = e.placements[1];
      expect(g.nested).toBe(true);
      // ô của lỗ trên tấm (holeRegions đã kiểm chứng phép xoay) phải chứa trọn G
      const reg = holeRegions({ ...s, placements: [e.placements[0]] }, new Map([['H', host]]), 20)[0];
      expect(reg.free!.some((f) => g.x >= f.x - 1e-6 && g.y >= f.y - 1e-6 && g.x + g.w <= f.x + f.w + 1e-6 && g.y + g.h <= f.y + f.h + 1e-6)).toBe(true);
      // lấp chi tiết phụ: không đè lên G đã nằm trong lỗ
      const r = fillGaps([e], [holeRegions(e, new Map([['H', host]]), 20)], [{ id: 'f', w: 100, h: 100, qty: 4 }], { margin: 5, gap: 0, allowRotate: true, holeClearance: 0, useHoles: true, useRemnant: false });
      for (const f of r.sheets[0].placements.filter((p) => p.filler)) expect(f.x + f.w <= g.x + 1e-6 || g.x + g.w <= f.x + 1e-6 || f.y + f.h <= g.y + 1e-6 || g.y + g.h <= f.y + 1e-6).toBe(true);
    }
    expect(nest.unplaced([cid, 'G'])).toEqual(['H', 'G', 'G']);
    // xếp thật: đủ 2 H + 3 G
    const pr = packRects(nest.items, { sheetW: 1250, sheetH: 2500, gap: 0, margin: 5, allowRotate: true });
    const all = nest.expand(pr.sheets).flatMap((s) => s.placements);
    expect(all.filter((p) => p.id === 'H').length).toBe(2);
    expect(all.filter((p) => p.id === 'G').length).toBe(3);
  });
});

describe('Xuất DXF tấm đã sắp (nest-dxf.ts)', () => {
  const sq = (x: number, y: number, w: number, h: number): Pt[] => [
    { x, y },
    { x: x + w, y },
    { x: x + w, y: y + h },
    { x, y: y + h },
  ];
  const segs = (pts: Pt[]): [Pt, Pt][] => pts.map((p, i) => [p, pts[(i + 1) % pts.length]] as [Pt, Pt]);
  const part = (id: string, w: number, h: number, holes: Pt[][] = []): ImportedPart => ({
    id,
    code: id,
    layer: '0',
    w,
    h,
    outline: sq(0, 0, w, h),
    outlineExact: true,
    holes,
    holeColors: holes.map(() => '#fff'),
    cuts: [],
    lines: [],
    color: '#fff',
    area: w * h,
    world: { minX: 0, minY: 0, maxX: w, maxY: h },
  });
  const circlePts = (cx: number, cy: number, r: number, n = 48): Pt[] => Array.from({ length: n }, (_, i) => ({ x: cx + r * Math.cos((2 * Math.PI * i) / n), y: cy + r * Math.sin((2 * Math.PI * i) / n) }));

  it('Gộp cạnh chung: 2 tấm sát nhau → cạnh x=100 chỉ còn 1 đường, cạnh trên/dưới nối liền', () => {
    const m = mergeCollinear([...segs(sq(0, 0, 100, 50)), ...segs(sq(100, 0, 100, 50))]);
    expect(m.length).toBe(5);
    const vertical100 = m.filter(([a, b]) => Math.abs(a.x - 100) < 1e-6 && Math.abs(b.x - 100) < 1e-6);
    expect(vertical100.length).toBe(1);
  });

  it('Nhận lỗ tròn rải đa giác → CIRCLE; hình vuông không phải tròn', () => {
    const c = asCircle(circlePts(50, 60, 11))!;
    expect(c.r).toBeCloseTo(11, 1);
    expect(asCircle(sq(0, 0, 10, 10))).toBeNull();
  });

  it('Xuất 1 tấm: toạ độ trên tấm (gốc dưới trái), xoay 90°, lỗ tròn = CIRCLE; cắt chung cạnh bỏ đường trùng', () => {
    const A = part('A', 100, 50, [circlePts(20, 25, 5)]);
    const B = part('B', 100, 50);
    const parts = new Map([
      ['A', A],
      ['B', B],
    ]);
    // A ở góc trên trái tấm 1250×2500 (lề 5), B xoay 90° nằm sát bên phải A
    const sheet: PackSheet = {
      index: 1,
      sheetW: 1250,
      sheetH: 2500,
      usedArea: 0,
      placements: [
        { id: 'A', x: 5, y: 5, w: 100, h: 50, rotated: false },
        { id: 'B', x: 105, y: 5, w: 50, h: 100, rotated: true },
      ],
    };
    const p = (text: string): { type: string; layer: string; vertices?: Pt[]; center?: Pt }[] =>
      (new DxfParser().parseSync(text) as unknown as { entities: { type: string; layer: string; vertices?: Pt[]; center?: Pt }[] }).entities;

    const sep = p(sheetToDxf(sheet, parts, { commonLine: false, includeBends: false, sheetFrame: false }));
    expect(sep.filter((e) => e.type === 'POLYLINE').length).toBe(2);
    const circ = sep.find((e) => e.type === 'CIRCLE')!;
    expect(circ.center!.x).toBeCloseTo(25, 1); // 5 + 20
    expect(circ.center!.y).toBeCloseTo(2500 - 5 - 50 + 25, 1); // Y lên: đáy A ở 2500−55
    const bxs = sep.filter((e) => e.type === 'POLYLINE')[1].vertices!.map((v) => v.x);
    expect(Math.min(...bxs)).toBeCloseTo(105, 6);
    expect(Math.max(...bxs)).toBeCloseTo(155, 6); // B xoay: rộng 50

    const com = p(sheetToDxf(sheet, parts, { commonLine: true, includeBends: false, sheetFrame: false }));
    const lines = com.filter((e) => e.type === 'LINE');
    // cạnh x=105 dùng chung đoạn y ∈ [2445, 2495] → chỉ 1 LINE trên đường x=105
    expect(lines.filter((l) => Math.abs(l.vertices![0].x - 105) < 1e-6 && Math.abs(l.vertices![1].x - 105) < 1e-6).length).toBe(1);
    expect(com.filter((e) => e.type === 'CIRCLE').length).toBe(1);
  });

  it('Bảng layer: CUT trắng (7), BEND xanh lá (3); đường gấp ra layer BEND', () => {
    const P = { ...part('P', 100, 50), lines: [{ pts: [{ x: 10, y: 0 }, { x: 10, y: 50 }], color: '#00ff00' }] };
    const sheet: PackSheet = { index: 1, sheetW: 1250, sheetH: 2500, usedArea: 0, placements: [{ id: 'P', x: 5, y: 5, w: 100, h: 50, rotated: false }] };
    const d = new DxfParser().parseSync(sheetToDxf(sheet, new Map([['P', P]]), { commonLine: true, includeBends: true, sheetFrame: false })) as unknown as {
      tables: { layer: { layers: Record<string, { colorIndex: number }> } };
      entities: { type: string; layer: string }[];
    };
    expect(d.tables.layer.layers['CUT'].colorIndex).toBe(7);
    expect(d.tables.layer.layers['BEND'].colorIndex).toBe(3);
    expect(d.entities.filter((e) => e.layer === 'BEND').length).toBe(1);
    expect(d.entities.filter((e) => e.layer === 'CUT').length).toBe(4); // 4 cạnh biên (LINE)
  });
});

describe('Đọc DWG (dwg-import.ts — dữ liệu dạng libredwg-web)', () => {
  const rect = (flag: number, owner = 'M'): DwgEntityLike => ({
    type: 'LWPOLYLINE',
    layer: 'CAT',
    ownerBlockRecordSoftId: owner,
    flag,
    vertices: [
      { x: 0, y: 0, bulge: 0 },
      { x: 100, y: 0, bulge: 0 },
      { x: 100, y: 50, bulge: 0 },
      { x: 0, y: 50, bulge: 0 },
    ],
  });
  const db = (entities: DwgEntityLike[], blocks: DwgDatabaseLike['tables'] = {}): DwgDatabaseLike => ({
    header: { INSUNITS: 4 },
    entities,
    tables: {
      LAYER: { entries: [{ name: 'CAT', color: 0x00ff00, off: false, frozen: false }] },
      BLOCK_RECORD: { entries: [{ handle: 'M', name: '*Model_Space' }, { handle: 'P', name: '*Paper_Space' }, ...(blocks?.BLOCK_RECORD?.entries ?? [])] },
    },
  });

  it('LWPOLYLINE: bit 512 của cờ DWG = khép kín (bit 8 = có cao độ, không phải khép kín)', () => {
    const ex = explodeDxf(dwgDatabaseToDoc(db([rect(512 + 8), rect(8)])));
    expect(ex.paths.map((p) => p.closed)).toEqual([true, false]);
  });

  it('INSERT: góc xoay radian → độ; entity paper space và entity ẩn bị bỏ', () => {
    const blk = { BLOCK_RECORD: { entries: [{ handle: 'B', name: 'TAM', basePoint: { x: 0, y: 0 }, entities: [rect(512, 'B')] }] } };
    const ins: DwgEntityLike = { type: 'INSERT', layer: 'CAT', ownerBlockRecordSoftId: 'M', name: 'TAM', insertionPoint: { x: 1000, y: 0 }, xScale: 1, yScale: 1, rotation: Math.PI / 2 };
    const ex = explodeDxf(dwgDatabaseToDoc(db([ins, rect(512, 'P'), { ...rect(512), isVisible: false }], blk)));
    expect(ex.paths.length).toBe(1);
    expect(ex.extents.minX).toBeCloseTo(950, 6); // xoay 90°: 100×50 → 50 rộng × 100 cao, nằm bên trái điểm chèn
    expect(ex.extents.maxX).toBeCloseTo(1000, 6);
    expect(ex.extents.maxY).toBeCloseTo(100, 6);
  });
});

describe('Xếp hình chữ nhật (rect-pack.ts)', () => {
  const o = { sheetW: 1250, sheetH: 2500, gap: 10, margin: 10, allowRotate: true };

  const noOverlap = (pl: { x: number; y: number; w: number; h: number }[], gap: number): boolean =>
    pl.every((a, i) => pl.every((b, j) => i === j || a.x + a.w + gap <= b.x + 1e-6 || b.x + b.w + gap <= a.x + 1e-6 || a.y + a.h + gap <= b.y + 1e-6 || b.y + b.h + gap <= a.y + 1e-6));

  it('4 tấm 600×1200 vừa 1 tờ 1250×2500 (khe 10, lề 10); tấm thứ 5 sang tờ 2', () => {
    expect(packRects([{ id: 'a', w: 600, h: 1200, qty: 4 }], o).sheets.length).toBe(1);
    expect(packRects([{ id: 'a', w: 600, h: 1200, qty: 5 }], o).sheets.length).toBe(2);
  });

  it('Không chồng nhau, đủ khe hở, nằm trong lề; chi tiết vượt khổ báo riêng', () => {
    const items = [
      { id: 'a', w: 647.6, h: 847.6, qty: 2 },
      { id: 'b', w: 300, h: 1100, qty: 3 },
      { id: 'c', w: 120, h: 80, qty: 15 },
      { id: 'd', w: 2400, h: 400, qty: 1 }, // phải xoay mới vừa
      { id: 'x', w: 1300, h: 2600, qty: 1 }, // vượt khổ
    ];
    const r = packRects(items, o);
    expect(r.unplaced).toEqual(['x']);
    const placed = r.sheets.flatMap((s) => s.placements);
    expect(placed.length).toBe(2 + 3 + 15 + 1);
    expect(placed.find((p) => p.id === 'd')!.rotated).toBe(true);
    for (const s of r.sheets) {
      expect(noOverlap(s.placements, 10)).toBe(true);
      for (const p of s.placements) {
        expect(p.x).toBeGreaterThanOrEqual(10 - 1e-6);
        expect(p.y).toBeGreaterThanOrEqual(10 - 1e-6);
        expect(p.x + p.w).toBeLessThanOrEqual(1240 + 1e-6);
        expect(p.y + p.h).toBeLessThanOrEqual(2490 + 1e-6);
      }
    }
  });

  it('Cụm cỡ bằng khổ tôn (bản vẽ đã sắp sẵn) → đặt nguyên 1 tấm, căn giữa, không báo vượt khổ', () => {
    const r = packRects(
      [
        { id: 'tam', w: 1248, h: 2495.5, qty: 2 },
        { id: 'nho', w: 300, h: 300, qty: 1 },
      ],
      o,
    );
    expect(r.unplaced).toEqual([]);
    expect(r.sheets.length).toBe(3);
    expect(r.sheets.filter((s) => s.whole).length).toBe(2);
    const p = r.sheets[0].placements[0];
    expect(p.x).toBeCloseTo(1, 6);
    expect(p.y).toBeCloseTo(2.25, 6);
    expect(r.sheets.map((s) => s.index)).toEqual([1, 2, 3]);
  });

  it('Chi tiết chỉ vừa khi bớt lề (1242,4 trên tôn 1250, lề 5): đặt trước, phần còn lại của tấm vẫn được lấp', () => {
    const r = packRects(
      [
        { id: 'U', w: 1242.4, h: 1400, qty: 2 },
        { id: 'nho', w: 500, h: 300, qty: 6 },
      ],
      { ...o, gap: 5, margin: 5 },
    );
    expect(r.unplaced).toEqual([]);
    expect(r.sheets.length).toBe(2);
    for (const s of r.sheets) {
      const u = s.placements.find((p) => p.id === 'U')!;
      expect(u.x).toBeCloseTo(3.8, 6); // căn giữa chiều rộng
      expect(s.whole).toBeUndefined();
    }
    // dải 1240 × ~1085 dưới tấm U chứa được cả 6 tấm 500×300 (2 cột × 3 hàng)
    expect(r.sheets[0].placements.filter((p) => p.id === 'nho').length).toBe(6);
  });

  it('Cận dưới hình học: 3 tấm lớn không ghép chung được 1 tờ → tối thiểu 3 tấm dù diện tích chỉ cần 2', () => {
    const r = packRects(
      [
        { id: 'a', w: 748, h: 1448.5, qty: 1 },
        { id: 'b', w: 671.2, h: 1317.4, qty: 1 },
        { id: 'c', w: 1242.4, h: 1400, qty: 1 },
      ],
      { ...o, gap: 5, margin: 5 },
    );
    expect(r.lowerBound).toBe(3);
    expect(r.sheets.length).toBe(3);
  });

  it('Khổ phụ: 2 cửa 671×1317 không chung được tấm 1250 (2 tấm, 6,25 m²) → 1 tấm 1500×3000 (4,5 m²)', () => {
    const items = [{ id: 'cua', w: 671.2, h: 1317.4, qty: 2 }];
    const oo = { ...o, gap: 5, margin: 5 };
    expect(packMixed(items, oo, null).sheets.length).toBe(2);
    const m = packMixed(items, oo, { w: 1500, h: 3000 });
    expect(m.totalArea).toBe(1500 * 3000);
    expect([m.primary, m.secondary]).toEqual([0, 1]);
    expect(m.sheets.map((s) => [s.sheetW, s.sheetH, s.placements.length])).toEqual([[1500, 3000, 2]]);
  });

  it('Không cho xoay: chi tiết nằm ngang dài hơn khổ rộng bị báo vượt khổ', () => {
    const r = packRects([{ id: 'd', w: 2400, h: 400, qty: 1 }], { ...o, allowRotate: false });
    expect(r.unplaced).toEqual(['d']);
    expect(r.sheets.length).toBe(0);
  });

  it('Dồn phần dư: 4 tấm 600×600 nằm rải 4 góc → xếp lại 1 khối, phần dư thành 1 dải trọn khổ ngang', () => {
    const oo = { sheetW: 1250, sheetH: 2500, gap: 0, margin: 5, allowRotate: true };
    const pl = (x: number, y: number) => ({ id: 'a', x, y, w: 600, h: 600, rotated: false });
    const s: PackSheet = { index: 1, usedArea: 4 * 360000, sheetW: 1250, sheetH: 2500, placements: [pl(5, 5), pl(645, 5), pl(5, 1895), pl(645, 1895)] };
    const before = sheetRemnant(s, 5)!;
    const c = compactSheet(s, oo);
    expect(c.placements.length).toBe(4);
    const after = sheetRemnant(c, 5)!;
    expect(after.w * after.h).toBeGreaterThan(before.w * before.h);
    expect(after.w).toBe(1250); // trọn khổ ngang
    expect(after.h).toBeGreaterThanOrEqual(2500 - 1205 - 5);
    // nằm trong lề, không chồng nhau
    for (const p of c.placements) expect(p.x >= 5 && p.y >= 5 && p.x + p.w <= 1245 + 1e-6 && p.y + p.h <= 2495 + 1e-6).toBe(true);
    for (const [i, a] of c.placements.entries())
      for (const b of c.placements.slice(i + 1)) expect(a.x + a.w <= b.x + 1e-6 || b.x + b.w <= a.x + 1e-6 || a.y + a.h <= b.y + 1e-6 || b.y + b.h <= a.y + 1e-6).toBe(true);
    // tấm đã gọn → giữ nguyên
    expect(compactSheet(c, oo)).toBe(c);
  });
});

describe('Ghép cặp lồng nhau (pair-nest.ts)', () => {
  const o = { sheetW: 1250, sheetH: 2500, margin: 5, gap: 0, allowRotate: true };
  // hình thang 600×200 vát 45° đầu phải, có lỗ chữ nhật 100×60 (cục bộ x 50–150, y 70–130)
  const trap: Pt[] = [
    { x: 0, y: 0 },
    { x: 600, y: 0 },
    { x: 400, y: 200 },
    { x: 0, y: 200 },
  ];
  const hole: Pt[] = [
    { x: 50, y: 70 },
    { x: 150, y: 70 },
    { x: 150, y: 130 },
    { x: 50, y: 130 },
  ];
  const T: ImportedPart = {
    id: 'T',
    code: 'T',
    layer: '0',
    w: 600,
    h: 200,
    outline: trap,
    outlineExact: true,
    holes: [hole],
    holeColors: ['#fff'],
    cuts: [],
    lines: [],
    color: '#fff',
    area: 100000 - 6000,
    world: { minX: 0, minY: 0, maxX: 600, maxY: 200 },
  };
  const parts = new Map([['T', T]]);

  it('Hình thang vát 45°: 2 chiếc (chiếc 2 xoay 180°) gài cạnh vát thành khối 1000×200; chiếc lẻ giữ riêng', () => {
    const r = pairParts([{ id: 'T', w: 600, h: 200, qty: 3 }], new Map([['T', trap]]), o);
    expect(r.count).toBe(2);
    const cid = r.items.find((it) => it.id !== 'T')!.id;
    expect(r.items.map((it) => [it.w, it.h, it.qty])).toEqual([
      [1000, 200, 1],
      [600, 200, 1],
    ]);
    expect(r.members(cid)!.map((m) => [m.x, m.y, m.flip])).toEqual([
      [0, 0, false],
      [400, 0, true],
    ]);
    expect(r.unplaced([cid])).toEqual(['T', 'T']);
  });

  it('Bung cụm (cả khi xoay 90°): DXF cắt chung cạnh chỉ còn 5 đường — 4 cạnh khối + 1 cạnh vát chung; lỗ khoét đúng chỗ', () => {
    const r = pairParts([{ id: 'T', w: 600, h: 200, qty: 2 }], new Map([['T', trap]]), o);
    const cid = r.items[0].id;
    for (const rotated of [false, true]) {
      const s: PackSheet = { index: 1, sheetW: 1250, sheetH: 2500, usedArea: 0, placements: [{ id: cid, x: 5, y: 5, w: rotated ? 200 : 1000, h: rotated ? 1000 : 200, rotated }] };
      const [e] = r.expand([s]);
      expect(e.placements.map((p) => [p.id, !!p.flip, p.rotated])).toEqual([
        ['T', false, rotated],
        ['T', true, rotated],
      ]);
      const d = new DxfParser().parseSync(sheetToDxf(e, new Map([['T', { ...T, holes: [] }]]), { commonLine: true, includeBends: false, sheetFrame: false })) as unknown as {
        entities: { type: string }[];
      };
      expect(d.entities.filter((x) => x.type === 'LINE').length).toBe(5);
      // lỗ khoét: tính từ cụm (holes + localToSheet) = tính từ từng chi tiết đã bung (holeRegions)
      const viaComp = r
        .holes(cid, (id) => partHoleRects(parts.get(id)!, 20))
        .map((rs) => localToSheet(s.placements[0], 1000, 200, rs[0]))
        .map((q) => [q.x, q.y, q.w, q.h].map((v) => Math.round(v * 1e6) / 1e6));
      const viaParts = holeRegions(e, parts, 20).map((q) => [q.x, q.y, q.w, q.h].map((v) => Math.round(v * 1e6) / 1e6));
      expect(viaComp).toEqual(viaParts);
    }
  });

  it('Chữ nhật vát 1 góc nhỏ: ghép không lợi → giữ nguyên; hình bình hành 4 chiếc → chuỗi 4 so le', () => {
    const cut1: Pt[] = [
      { x: 0, y: 0 },
      { x: 500, y: 0 },
      { x: 500, y: 200 },
      { x: 400, y: 300 },
      { x: 0, y: 300 },
    ];
    const a = pairParts([{ id: 'C', w: 500, h: 300, qty: 4 }], new Map([['C', cut1]]), o);
    expect(a.count).toBe(0);
    const para: Pt[] = [
      { x: 0, y: 0 },
      { x: 500, y: 0 },
      { x: 700, y: 200 },
      { x: 200, y: 200 },
    ];
    const b = pairParts([{ id: 'P', w: 700, h: 200, qty: 4 }], new Map([['P', para]]), o);
    expect(b.maxGroup).toBe(4);
    expect(b.items[0].w * b.items[0].h).toBeLessThan(0.96 * 4 * 700 * 200);
    // chỉ ghép đôi
    expect(pairParts([{ id: 'P', w: 700, h: 200, qty: 4 }], new Map([['P', para]]), { ...o, maxLevel: 1 }).maxGroup).toBe(2);
  });
});
