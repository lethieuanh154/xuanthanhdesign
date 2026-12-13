import { computed, effect, Injectable, signal } from '@angular/core';
import { newId, SketchDesign, SketchPart } from '../geometry/sketch';

const KEY = 'xt-sketch-designs-v1';
const CUR_KEY = 'xt-sketch-current';

function loadAll(): SketchDesign[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/**
 * Bản thiết kế chi tiết (trình vẽ `/sap-ton-dxf/thiet-ke`) — lưu localStorage của trình duyệt.
 * Mỗi bản thiết kế = danh sách chi tiết (hình vẽ + số lượng).
 */
@Injectable({ providedIn: 'root' })
export class SketchStore {
  readonly designs = signal<SketchDesign[]>(loadAll());
  readonly currentId = signal<string | null>(localStorage.getItem(CUR_KEY));
  readonly current = computed(() => this.designs().find((d) => d.id === this.currentId()) ?? null);
  /** Lỗi ghi localStorage (đầy bộ nhớ…). */
  readonly saveError = signal('');

  constructor() {
    effect(() => {
      const all = this.designs();
      try {
        localStorage.setItem(KEY, JSON.stringify(all));
        this.saveError.set('');
      } catch (e) {
        this.saveError.set('Không lưu được vào trình duyệt (bộ nhớ đầy?). Hãy tải DXF để giữ bản vẽ.');
        console.error(e);
      }
    });
    effect(() => {
      const id = this.currentId();
      if (id) localStorage.setItem(CUR_KEY, id);
      else localStorage.removeItem(CUR_KEY);
    });
  }

  create(name: string): SketchDesign {
    const now = Date.now();
    const d: SketchDesign = { id: newId(), name: name.trim() || 'Bản thiết kế', parts: [], taoLuc: now, suaLuc: now };
    this.designs.update((a) => [d, ...a]);
    this.currentId.set(d.id);
    return d;
  }

  open(id: string): void {
    this.currentId.set(id);
  }

  rename(id: string, name: string): void {
    this.patchDesign(id, (d) => ({ ...d, name: name.trim() || d.name }));
  }

  remove(id: string): void {
    this.designs.update((a) => a.filter((d) => d.id !== id));
    if (this.currentId() === id) this.currentId.set(this.designs()[0]?.id ?? null);
  }

  /** Thêm hoặc cập nhật chi tiết trong bản thiết kế đang mở. */
  upsertPart(p: SketchPart): void {
    const id = this.currentId();
    if (!id) return;
    this.patchDesign(id, (d) => {
      const i = d.parts.findIndex((x) => x.id === p.id);
      const parts = i < 0 ? [...d.parts, p] : d.parts.map((x) => (x.id === p.id ? p : x));
      return { ...d, parts };
    });
  }

  updatePart(partId: string, patch: Partial<SketchPart>): void {
    const id = this.currentId();
    if (id) this.patchDesign(id, (d) => ({ ...d, parts: d.parts.map((x) => (x.id === partId ? { ...x, ...patch, suaLuc: Date.now() } : x)) }));
  }

  removePart(partId: string): void {
    const id = this.currentId();
    if (id) this.patchDesign(id, (d) => ({ ...d, parts: d.parts.filter((x) => x.id !== partId) }));
  }

  duplicatePart(partId: string): SketchPart | null {
    const src = this.current()?.parts.find((x) => x.id === partId);
    if (!src) return null;
    const now = Date.now();
    const copy: SketchPart = { ...structuredClone(src), id: newId(), name: src.name + ' (bản sao)', taoLuc: now, suaLuc: now };
    const id = this.currentId()!;
    this.patchDesign(id, (d) => {
      const i = d.parts.findIndex((x) => x.id === partId);
      const parts = [...d.parts];
      parts.splice(i + 1, 0, copy);
      return { ...d, parts };
    });
    return copy;
  }

  movePart(partId: string, dir: -1 | 1): void {
    const id = this.currentId();
    if (!id) return;
    this.patchDesign(id, (d) => {
      const i = d.parts.findIndex((x) => x.id === partId),
        j = i + dir;
      if (i < 0 || j < 0 || j >= d.parts.length) return d;
      const parts = [...d.parts];
      [parts[i], parts[j]] = [parts[j], parts[i]];
      return { ...d, parts };
    });
  }

  private patchDesign(id: string, f: (d: SketchDesign) => SketchDesign): void {
    this.designs.update((a) => a.map((d) => (d.id === id ? { ...f(d), suaLuc: Date.now() } : d)));
  }
}

/** Chuyển bản vẽ phôi (DXF) từ trình vẽ sang trang Sắp tôn — giữ trong bộ nhớ, dùng 1 lần. */
@Injectable({ providedIn: 'root' })
export class NestHandoff {
  private pending: { name: string; text: string } | null = null;

  set(name: string, text: string): void {
    this.pending = { name, text };
  }

  take(): { name: string; text: string } | null {
    const p = this.pending;
    this.pending = null;
    return p;
  }
}
