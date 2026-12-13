import DxfParser from 'dxf-parser';
import { describe, expect, it } from 'vitest';
import { assignQuantities, detectParts, DxfDocLike, explodeDxf, ImportedPart, planQty } from './index';
import { arcFrom3, editDim, flatten, positionDims, shapeBox, shapesBox, SkShape, sketchToDxf, transformShape } from './sketch';

const rect = (id: string, x: number, y: number, w: number, h: number, r?: number): SkShape => ({ id, t: 'rect', x, y, w, h, r });
const hole = (id: string, x: number, y: number, d: number): SkShape => ({ id, t: 'circle', c: { x, y }, r: d / 2 });

describe('sketch — hình tham số', () => {
  it('chữ nhật bo góc: hình bao giữ nguyên, có cung', () => {
    const s = rect('a', 0, 0, 500, 300, 20);
    const b = shapesBox([s])!;
    expect(b).toEqual({ minX: 0, minY: 0, maxX: 500, maxY: 300 });
    expect(flatten(s).pts.length).toBeGreaterThan(8 * 4);
  });

  it('rãnh ovan 20×8,5 và đa giác đều', () => {
    const b = shapeBox({ id: 's', t: 'slot', c: { x: 0, y: 0 }, len: 20, wid: 8.5, ang: 0 });
    expect(b.maxX - b.minX).toBeCloseTo(20, 1);
    expect(b.maxY - b.minY).toBeCloseTo(8.5, 1);
    const hex: SkShape = { id: 'h', t: 'ngon', c: { x: 0, y: 0 }, n: 6, side: 920, rot: 90 };
    const hb = shapeBox(hex);
    expect(hb.maxY - hb.minY).toBeCloseTo(1840, 0); // đỉnh trên/dưới: 2R, R = cạnh với lục giác
  });

  it('cung qua 3 điểm', () => {
    const a = arcFrom3({ x: 10, y: 0 }, { x: -10, y: 0 }, { x: 0, y: 10 })!;
    expect(a.r).toBeCloseTo(10);
    expect(a.a0).toBeCloseTo(0);
    expect(a.a1).toBeCloseTo(180);
  });

  it('lật ngang chữ nhật giữ kích thước', () => {
    const t = transformShape(rect('a', 10, 0, 100, 50), 'mirX', { x: 0, y: 0 }) as Extract<SkShape, { t: 'rect' }>;
    expect([t.x, t.w, t.h]).toEqual([-110, 100, 50]);
  });
});

describe('sketch — sửa kích thước', () => {
  it('chữ nhật: đổi rộng kéo theo lỗ gần mép phải và đường gấp (STRETCH)', () => {
    const shapes: SkShape[] = [
      rect('o', 0, 0, 500, 300),
      hole('l', 50, 150, 6),
      hole('r', 450, 150, 6),
      { id: 'b', t: 'line', role: 'bend', a: { x: 0, y: 20 }, b: { x: 500, y: 20 } },
      hole('c', 250, 150, 6),
    ];
    const out = editDim(shapes, 'o', 'w', 600, null);
    expect((out[0] as { w: number }).w).toBe(600);
    expect((out[1] as { c: { x: number } }).c.x).toBe(50); // lỗ trái ở yên
    expect((out[2] as { c: { x: number } }).c.x).toBe(550); // lỗ phải theo mép phải
    expect((out[3] as { b: { x: number } }).b.x).toBe(600); // đường gấp dài ra
    expect((out[4] as { c: { x: number } }).c.x).toBe(300); // lỗ giữa vẫn ở giữa
  });

  it('đa giác kín hình L: đổi cạnh đáy chỉ dời phần bên phải', () => {
    const L: SkShape = { id: 'p', t: 'poly', closed: true, pts: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 50 }, { x: 50, y: 50 }, { x: 50, y: 100 }, { x: 0, y: 100 }] };
    const out = editDim([L], 'p', 'e0', 120, null)[0] as { pts: { x: number; y: number }[] };
    expect(out.pts.map((p) => p.x)).toEqual([0, 120, 120, 50, 50, 0]);
  });

  it('vị trí lỗ so với mép chi tiết', () => {
    const shapes = [rect('o', 0, 0, 500, 300), hole('h', 40, 100, 8)];
    const box = shapesBox([shapes[0]])!;
    expect(positionDims(shapes[1], box).find((d) => d.key === 'pR')!.value).toBe(460);
    const out = editDim(shapes, 'h', 'pR', 25, box);
    expect((out[1] as { c: { x: number } }).c.x).toBe(475);
  });
});

describe('sketch → DXF → nhận dạng của trang Sắp tôn', () => {
  it('đọc lại đủ chi tiết, lỗ, đường gấp và số lượng theo nhãn SL', () => {
    const parts = [
      { name: 'Cánh tủ: 2 cái', qty: 2, thick: 1.2, shapes: [rect('o', 0, 0, 600, 400, 10), hole('h1', 30, 30, 6), { id: 's', t: 'slot', c: { x: 300, y: 200 }, len: 20, wid: 8.5, ang: 90 } as SkShape, { id: 'b', t: 'line', role: 'bend', a: { x: 0, y: 20 }, b: { x: 600, y: 20 } } as SkShape] },
      { name: 'Hông', qty: 5, shapes: [{ id: 'n', t: 'ngon', c: { x: 0, y: 0 }, n: 6, side: 200, rot: 0 } as SkShape] },
      { name: 'Đáy', qty: 7, shapes: [rect('d', 0, 0, 300, 250), rect('dh', 100, 100, 50, 30)] },
    ];
    const doc = new DxfParser().parseSync(sketchToDxf(parts)) as unknown as DxfDocLike;
    const ex = explodeDxf(doc);
    const det = detectParts(ex, { cutLayers: new Set(['CUT']), showLayers: new Set(['BEND']), colorModes: { '#00ff00': 'show' }, tol: 0.1, minSize: 20 });
    expect(det.parts.length).toBe(3);
    const byW = (w: number): ImportedPart => det.parts.find((p) => Math.abs(p.w - w) < 0.5)!;
    expect(byW(600).holes.length).toBe(2);
    expect(byW(600).lines.length).toBe(1);
    expect(byW(300).holes.length).toBe(1);
    const key = (p: ImportedPart): string => p.id;
    const plan = assignQuantities(det.parts, ex.texts, key);
    const q = (w: number): number => planQty(plan.byPart[key(byW(w))], plan.groups, (g) => g.count);
    expect([q(600), q(400), q(300)]).toEqual([2, 5, 7]);
  });
});
