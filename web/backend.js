import { parseOBJ, panelEdges, edgeKey, scaleGeo } from './geometry.js';
import { resolve, describe, facesOf, bbox, diagOf } from './select.js';
import * as rules from './rules.js';
import * as llm from './llm.js';
import { t as tl, getLang } from './i18n.js';

const G0 = 9806.65;

export function defaultSpec() {
  return {
    solver: 'bh',
    materials: { default: { E: 1000.0, nu: 0.3, rho: 1e-9, yield: null, hardening: 0.0 } },
    sections: { '*': { thickness: 0.25 } },
    creases: {},
    bh: { model: 'N5B8', calib: 'auto', Lstar: null, Lstar_ratio: 3, contact: false, plastic_hinge: false, cycles: 0, cycle_back: 0 },
    bcs: [],
    loads: [],
    symmetry: [],
    step: { type: 'static', increments: 100, modes: 6, imperfection: 0, lam_max: 1 },
    steps: [],
    edit_step: 1,
    plots: [],
    axes: {},
  };
}

const S = {
  geo: null,
  spec: null,
  undo: [],
  result: null,
  stale: false,
  chat: [],
  solveTime: null,
  llm: llm.loadConfig(),
  worker: null,
  progress: { running: false },
  gen: 0,
  prestress: null,
};

function stopWorker(msg) {
  if (!S.worker) return;
  S.worker.terminate();
  S.worker = null;
  S.progress = { running: false };
  const rj = S.workerReject;
  S.workerReject = null;
  if (rj) rj(new Error(msg));
}

const clone = (x) => JSON.parse(JSON.stringify(x));
const nextId = (arr, p) => {
  let k = 1;
  const ids = new Set(arr.map((x) => x.id));
  while (ids.has(`${p}${k}`)) k++;
  return `${p}${k}`;
};
const num = (v, f) => {
  const x = +v;
  if (!Number.isFinite(x)) throw new Error(tl('{f} 값이 숫자가 아닙니다: {v}', { f, v }));
  return x;
};
const vec = (v, f) => {
  if (!Array.isArray(v) || v.length !== 3) throw new Error(tl('{f} 는 3개 성분이어야 합니다', { f }));
  return v.map((x) => num(x, f));
};

const STEP_TYPES = ['auto', 'load', 'arclength'];
const tagged = (spec, key) => spec[key].map((x) => [x, 1]).concat(...(spec.steps || []).map((q, k) => q[key].map((x) => [x, k + 2])));
const allBcs = (spec) => spec.bcs.concat(...(spec.steps || []).map((q) => q.bcs));
const allLoads = (spec) => spec.loads.concat(...(spec.steps || []).map((q) => q.loads));
function stepTarget(spec, op) {
  spec.steps = spec.steps || [];
  const n = op.step !== undefined && op.step !== null ? Math.round(num(op.step, 'step')) : spec.edit_step || 1;
  if (n <= 1) return null;
  if (n > spec.steps.length + 2) throw new Error(tl('스텝 {n} 이 없습니다 (지금 스텝 {m}개)', { n, m: spec.steps.length + 1 }));
  if (n === spec.steps.length + 2) spec.steps.push(newStep());
  return spec.steps[n - 2];
}
function newStep() {
  return { type: 'auto', increments: 50, lam_max: 1, bcs: [], loads: [], release: [] };
}

const BC_TYPES = { fixed: [1, 2, 3], pinned: [1, 2, 3], encastre: [1, 2, 3] };
const SYM = { xsymm: 'x', ysymm: 'y', zsymm: 'z' };
const AXN = { x: 0, y: 1, z: 2 };

function planeCoord(geo, sel, axis) {
  const ids = resolve(geo, sel);
  if (!ids.length) throw new Error(tl('대칭면 위치를 정할 절점이 없습니다'));
  const a = AXN[axis];
  return ids.reduce((s, i) => s + geo.nodes[i][a], 0) / ids.length;
}

function scaleSel(sel, s) {
  if (!sel || typeof sel !== 'object') return sel;
  const o = clone(sel);
  if (o.and) o.and = o.and.map((q) => scaleSel(q, s));
  if (o.or) o.or = o.or.map((q) => scaleSel(q, s));
  if (o.nearest) o.nearest = o.nearest.map((v) => v * s);
  if (o.points) o.points = o.points.map((p) => p.map((v) => v * s));
  if (o.segments) o.segments = o.segments.map((g) => g.map((p) => p.map((v) => v * s)));
  if (o.box) o.box = { min: o.box.min.map((v) => v * s), max: o.box.max.map((v) => v * s) };
  if (o.plane && typeof o.plane.at === 'number') o.plane = { ...o.plane, at: o.plane.at * s };
  if (o.tol) o.tol *= s;
  return o;
}

export function applyOps(spec0, ops, geo) {
  const spec = clone(spec0);
  const log = [];
  let newGeo = null;
  for (const op of ops) {
    if (!op || typeof op !== 'object' || !op.op) throw new Error(tl('잘못된 수정 지시: {v}', { v: JSON.stringify(op) }));
    const k = op.op;
    const g = newGeo || geo;
    if (k === 'add_bc') {
      const t = String(op.type || '').toLowerCase();
      if (SYM[t]) {
        if ((op.step || spec.edit_step || 1) > 1) throw new Error(tl('대칭면은 첫 스텝에서만 줄 수 있습니다'));
        const sel = op.select || { plane: { axis: SYM[t], at: 'min' } };
        const at = op.at ?? planeCoord(g, sel, SYM[t]);
        spec.symmetry.push({ id: nextId(spec.symmetry, 'sy'), axis: SYM[t], at });
        log.push(tl('대칭 추가 {a} = {v}', { a: SYM[t], v: at }));
        continue;
      }
      let dofs = op.dofs;
      if (!dofs || !dofs.length) {
        const tt = t || 'fixed';
        if (!BC_TYPES[tt]) throw new Error(tl('알 수 없는 구속 종류: {v}', { v: tt }));
        dofs = BC_TYPES[tt];
      }
      dofs = [...new Set(dofs.map(Number))].sort();
      const rot = dofs.filter((d) => d > 3);
      dofs = dofs.filter((d) => d >= 1 && d <= 3);
      if (!dofs.length) throw new Error(rot.length ? tl('바-힌지 모델에는 회전 자유도가 없습니다 (병진 x, y, z 만 구속할 수 있습니다)') : tl('자유도는 1~3 이어야 합니다'));
      const sel = op.select || { all: true };
      if (g && !resolve(g, sel).length) throw new Error(tl('구속 대상 절점이 0개입니다: {v}', { v: describe(sel) }));
      const value = num(op.value ?? 0, 'value');
      if (value !== 0 && dofs.length !== 1) throw new Error(tl('강제 변위는 한 방향(x, y, z 중 하나)씩 지정하세요'));
      const tgt = stepTarget(spec, op);
      const item = { id: nextId(allBcs(spec), 'bc'), name: op.name || (value ? '강제 변위' : t === 'pinned' ? '핀' : '구속'), select: sel, dofs, value };
      (tgt ? tgt.bcs : spec.bcs).push(item);
      log.push(tgt ? tl('스텝 {s} 구속 추가 {v}', { s: spec.steps.indexOf(tgt) + 2, v: item.id }) : tl('구속 추가 {v}', { v: item.id }));
    } else if (k === 'add_load') {
      const t = String(op.type || 'force').toLowerCase();
      if (!['force', 'pressure', 'gravity'].includes(t)) throw new Error(t === 'moment' ? tl('바-힌지 모델에는 회전 자유도가 없어 모멘트 하중을 줄 수 없습니다') : tl('알 수 없는 하중 종류: {v}', { v: t }));
      const tgt = stepTarget(spec, op);
      const item = { id: nextId(allLoads(spec), 'ld'), type: t, name: op.name || t };
      if (t === 'force') {
        item.vector = vec(op.vector, 'vector');
        item.select = op.select || { all: true };
        if (op.per_node) item.per_node = true;
      } else if (t === 'pressure') {
        item.value = num(op.value, 'value');
        item.select = op.select || { all: true };
        item.mode = op.mode === 'local' ? 'local' : 'global';
        if (op.direction) item.direction = vec(op.direction, 'direction');
        if (item.mode === 'global' && !item.direction) item.direction = [0, 0, -1];
        if (op.flip) item.flip = op.flip.map(Number);
        if (g && !facesOf(g, resolve(g, item.select)).length) throw new Error(tl('압력을 줄 면이 없습니다. 면의 모든 꼭짓점이 선택 영역에 들어가야 합니다'));
      } else {
        item.vector = vec(op.vector || [0, 0, -G0], 'vector');
      }
      if (g && item.select && !resolve(g, item.select).length) throw new Error(tl('하중 대상 절점이 0개입니다: {v}', { v: describe(item.select) }));
      (tgt ? tgt.loads : spec.loads).push(item);
      log.push(tgt ? tl('스텝 {s} 하중 추가 {v}', { s: spec.steps.indexOf(tgt) + 2, v: item.id }) : tl('하중 추가 {v}', { v: item.id }));
    } else if (k === 'add_step') {
      spec.steps = spec.steps || [];
      const it = newStep();
      if (op.type !== undefined) {
        if (!STEP_TYPES.includes(op.type)) throw new Error(tl('스텝 종류는 auto, load, arclength 중 하나입니다'));
        it.type = op.type;
      }
      if (op.increments !== undefined) it.increments = Math.max(1, Math.round(num(op.increments, 'increments')));
      if (op.lam_max !== undefined) it.lam_max = num(op.lam_max, 'lam_max');
      if (op.name) it.name = String(op.name);
      spec.steps.push(it);
      spec.edit_step = spec.steps.length + 1;
      log.push(tl('스텝 {n} 추가', { n: spec.steps.length + 1 }));
    } else if (k === 'remove_step') {
      const n = Math.round(num(op.step, 'step'));
      if (n < 2 || n > (spec.steps || []).length + 1) throw new Error(tl('지울 수 있는 스텝은 2 ~ {m} 입니다', { m: (spec.steps || []).length + 1 }));
      const gone = new Set(spec.steps[n - 2].bcs.map((b) => b.id));
      spec.steps.splice(n - 2, 1);
      for (const q of spec.steps) q.release = q.release.filter((id) => !gone.has(id));
      spec.edit_step = Math.min(spec.edit_step || 1, spec.steps.length + 1);
      log.push(tl('스텝 {n} 삭제', { n }));
    } else if (k === 'set_edit_step') {
      const n = Math.round(num(op.step, 'step'));
      if (n < 1 || n > (spec.steps || []).length + 1) throw new Error(tl('스텝 {n} 이 없습니다 (지금 스텝 {m}개)', { n, m: (spec.steps || []).length + 1 }));
      spec.edit_step = n;
      log.push(tl('편집 스텝 {n}', { n }));
    } else if (k === 'release' || k === 'unrelease') {
      const tgt = stepTarget(spec, op);
      if (!tgt) throw new Error(tl('구속 풀기는 스텝 2 부터 줄 수 있습니다'));
      const n = spec.steps.indexOf(tgt) + 2;
      const ids = op.ids || (op.id ? [op.id] : []);
      if (!ids.length) throw new Error(tl('풀 구속 id 가 없습니다'));
      const before = spec.bcs.concat(...spec.steps.slice(0, n - 2).map((q) => q.bcs));
      for (const id of ids) {
        if (k === 'unrelease') {
          tgt.release = tgt.release.filter((q) => q !== id);
          continue;
        }
        if (!before.some((b) => b.id === id)) throw new Error(tl('스텝 {n} 앞에 구속 {v} 가 없습니다', { n, v: id }));
        if (spec.steps.slice(0, n - 2).some((q) => q.release.includes(id))) throw new Error(tl('구속 {v} 는 이미 앞 스텝에서 풀렸습니다', { v: id }));
        if (!tgt.release.includes(id)) tgt.release.push(id);
      }
      log.push(k === 'release' ? tl('스텝 {n} 구속 풀기 {v}', { n, v: ids.join(', ') }) : tl('스텝 {n} 풀기 취소 {v}', { n, v: ids.join(', ') }));
    } else if (k === 'add_symmetry') {
      const axis = String(op.axis || 'x').toLowerCase();
      if (!(axis in AXN)) throw new Error(tl('대칭면 축은 x, y, z 중 하나여야 합니다'));
      const at = op.at !== undefined && op.at !== null ? num(op.at, 'at') : planeCoord(g, op.select || { plane: { axis, at: 'min' } }, axis);
      spec.symmetry.push({ id: nextId(spec.symmetry, 'sy'), axis, at });
      log.push(tl('대칭 추가 {a} = {v}', { a: axis, v: at }));
    } else if (k === 'remove') {
      const keys = ['bcs', 'loads', 'plots', 'symmetry'];
      const cnt = () => keys.reduce((s, q) => s + spec[q].length, 0) + (spec.steps || []).reduce((s, q) => s + q.bcs.length + q.loads.length, 0);
      const n = cnt();
      for (const q of keys) spec[q] = spec[q].filter((x) => x.id !== op.id);
      for (const q of spec.steps || []) {
        q.bcs = q.bcs.filter((x) => x.id !== op.id);
        q.loads = q.loads.filter((x) => x.id !== op.id);
        q.release = q.release.filter((x) => x !== op.id);
      }
      if (spec.axes) delete spec.axes[op.id];
      if (n === cnt()) throw new Error(tl("id '{v}' 를 찾을 수 없습니다", { v: op.id }));
      log.push(tl('삭제 {v}', { v: op.id }));
    } else if (k === 'clear') {
      const what = op.what || 'all';
      for (const q of ['bcs', 'loads', 'plots', 'symmetry']) if (what === q || what === 'all') spec[q] = [];
      if (what === 'steps' || what === 'all') {
        spec.steps = [];
        spec.edit_step = 1;
      }
      if (what === 'creases' || what === 'all') spec.creases = {};
      log.push(tl('초기화 {v}', { v: what }));
    } else if (k === 'update') {
      let hit = null;
      for (const q of ['bcs', 'loads', 'plots', 'symmetry']) for (const x of spec[q]) if (x.id === op.id) hit = x;
      for (const x of allBcs(spec).concat(allLoads(spec))) if (x.id === op.id) hit = x;
      if (!hit) throw new Error(tl("id '{v}' 를 찾을 수 없습니다", { v: op.id }));
      for (const [f, v0] of Object.entries(op)) {
        if (f === 'op' || f === 'id') continue;
        let v = v0;
        if (['vector', 'direction'].includes(f)) v = vec(v, f);
        else if (['value', 'at'].includes(f)) v = num(v, f);
        else if (f === 'scale') {
          if (hit.vector) hit.vector = hit.vector.map((q) => q * num(v, f));
          if (hit.value !== undefined) hit.value *= num(v, f);
          continue;
        }
        hit[f] = v;
      }
      log.push(tl('수정 {v}', { v: op.id }));
    } else if (k === 'set_material') {
      const m = spec.materials.default;
      for (const f of ['E', 'nu', 'rho', 'yield', 'hardening']) if (f in op) m[f] = op[f] === null ? null : num(op[f], f);
      if (op.thickness !== undefined) spec.sections['*'].thickness = num(op.thickness, 'thickness');
      log.push(tl('재료'));
    } else if (k === 'set_section') {
      if (op.thickness !== undefined) spec.sections['*'].thickness = num(op.thickness, 'thickness');
      log.push(tl('두께'));
    } else if (k === 'set_crease') {
      const ty = String(op.type || 'auto');
      if (!['fold', 'bend', 'cut', 'auto'].includes(ty)) throw new Error(tl('주름 종류는 fold, bend, cut, auto 중 하나여야 합니다'));
      const known = g ? panelEdges(g) : null;
      const es = op.edges === 'all' ? [...known.entries()].filter(([, f]) => f.length === 2).map(([k]) => k) : op.edges || [];
      if (!es.length) throw new Error(tl('바꿀 엣지가 없습니다'));
      for (const e of es) {
        const key = typeof e === 'string' ? e : edgeKey(+e[0], +e[1]);
        if (known && !known.has(key)) throw new Error(tl('모델에 없는 엣지입니다: {v}', { v: edgeLabel(key) }));
        if (known && known.get(key).length < 2) continue;
        if (ty === 'auto') delete spec.creases[key];
        else spec.creases[key] = ty;
      }
      log.push(tl('주름 {n}개 → {v}', { n: es.length, v: ty }));
    } else if (k === 'set_bh') {
      for (const [f, v] of Object.entries(op)) {
        if (f === 'op') continue;
        if (['drivers', 'plot3', 'watch'].includes(f)) spec.bh[f] = (v || []).map((e) => (typeof e === 'string' ? e : edgeKey(+e[0], +e[1])));
        else if (f === 'targets') spec.bh[f] = (v || []).map(Number);
        else if (['contact', 'plastic_hinge', 'compat', 'use_mass', 'cell'].includes(f)) spec.bh[f] = !!v;
        else if (f === 'cell_vectors') {
          if (v === null || (Array.isArray(v) && !v.length)) spec.bh[f] = null;
          else {
            if (!Array.isArray(v) || v.length < 1 || v.length > 2 || v.some((q) => !Array.isArray(q) || q.length < 2 || q.length > 3)) throw new Error(tl('반복 벡터는 [[x, y], [x, y]] 처럼 한두 개입니다'));
            spec.bh[f] = v.map((q) => [num(q[0], f), num(q[1], f), q.length > 2 ? num(q[2], f) : 0]);
            spec.bh.cell = true;
          }
        }
        else if (['model', 'calib', 'tri_bars', 'edge_bend', 'bar_cm', 'bend_cm', 'fold_cm'].includes(f)) spec.bh[f] = v;
        else spec.bh[f] = v === null ? null : num(v, f);
      }
      if (spec.bh.model && !['N5B8', 'N4B5'].includes(spec.bh.model)) throw new Error(tl('model 은 N5B8 또는 N4B5 입니다'));
      log.push(tl('BH 설정'));
    } else if (k === 'set_step' && op.step !== undefined && Math.round(+op.step) > 1) {
      const n = Math.round(num(op.step, 'step'));
      const q = (spec.steps || [])[n - 2];
      if (!q) throw new Error(tl('스텝 {n} 이 없습니다 (지금 스텝 {m}개)', { n, m: (spec.steps || []).length + 1 }));
      if ('type' in op) {
        if (!STEP_TYPES.includes(op.type)) throw new Error(tl('스텝 종류는 auto, load, arclength 중 하나입니다'));
        q.type = op.type;
      }
      if ('increments' in op) q.increments = Math.max(1, Math.round(num(op.increments, 'increments')));
      if ('lam_max' in op) q.lam_max = num(op.lam_max, 'lam_max');
      if ('name' in op) q.name = op.name ? String(op.name) : undefined;
      log.push(tl('스텝 {n} 설정', { n }));
    } else if (k === 'set_step') {
      const st = spec.step;
      if ('type' in op) {
        if (!['static', 'arclength', 'modal', 'kinematic'].includes(op.type)) throw new Error(tl('해석 종류는 static, arclength, modal, kinematic 중 하나입니다'));
        st.type = op.type;
      }
      for (const f of ['increments', 'modes']) if (f in op) st[f] = Math.max(1, Math.round(num(op[f], f)));
      for (const f of ['imperfection', 'lambda0', 'lam_max']) if (f in op) st[f] = op[f] === null ? null : num(op[f], f);
      if ('stop' in op) st.stop = op.stop;
      log.push(tl('해석 설정'));
    } else if (k === 'add_plot' && (op.type === 'space3' || op.type === '3d')) {
      const keys = (op.edges || []).map((e) => (typeof e === 'string' ? e : edgeKey(+e[0], +e[1])));
      const known = new Set(panelEdges(g).keys());
      const bad = keys.filter((q) => !known.has(q));
      if (keys.length !== 3) throw new Error(tl('해공간 그래프에는 주름 3개가 필요합니다'));
      if (bad.length) throw new Error(tl('없는 엣지: {v}', { v: bad.map(edgeLabel).join(', ') }));
      const item = { id: nextId(spec.plots, 'pl'), type: 'space3', title: op.title || tl('해공간 {v}', { v: keys.map(edgeLabel).join(' · ') }), edges: keys };
      spec.plots.push(item);
      log.push(tl('그래프 추가 {v}', { v: item.id }));
    } else if (k === 'add_plot') {
      const item = { id: nextId(spec.plots, 'pl'), title: op.title || tl('그래프'), x: op.x || { quantity: 'step' }, series: op.series || [] };
      if (!item.series.length) throw new Error(tl('그래프에 series 가 없습니다'));
      spec.plots.push(item);
      log.push(tl('그래프 추가 {v}', { v: item.id }));
    } else if (k === 'set_axes') {
      spec.axes = spec.axes || {};
      const custom = spec.plots.filter((q) => q.type !== 'space3');
      const id = op.id || (custom.length ? custom[custom.length - 1].id : 'auto_f');
      if (id !== 'all' && !/^auto_/.test(id) && !spec.plots.some((q) => q.id === id)) throw new Error(tl("id '{v}' 를 찾을 수 없습니다", { v: id }));
      const rg = (v, f) => {
        if (v === null) return null;
        if (!Array.isArray(v) || v.length !== 2) throw new Error(tl('{f} 범위는 [최소, 최대] 입니다', { f }));
        const a = num(v[0], f), b = num(v[1], f);
        if (!(b > a)) throw new Error(tl('{f} 범위는 최소 < 최대 여야 합니다', { f }));
        return [a, b];
      };
      const cur = { ...(spec.axes[id] || {}) };
      if ('x' in op) cur.x = rg(op.x, 'x');
      if ('y' in op) cur.y = rg(op.y, 'y');
      if (id === 'all') for (const q of Object.keys(spec.axes)) {
        if ('x' in op) spec.axes[q].x = cur.x;
        if ('y' in op) spec.axes[q].y = cur.y;
      }
      spec.axes[id] = cur;
      log.push(tl('그래프 축 {v}', { v: id }));
    } else if (k === 'scale_geometry') {
      const s = num(op.factor, 'factor');
      if (!(s > 0)) throw new Error(tl('배율은 0보다 커야 합니다'));
      newGeo = scaleGeo(g, s);
      for (const it of allBcs(spec).concat(allLoads(spec))) if (it.select) it.select = scaleSel(it.select, s);
      for (const it of allBcs(spec)) if (it.value) it.value *= s;
      for (const it of spec.symmetry) it.at *= s;
      if (op.thickness) spec.sections['*'].thickness *= s;
      log.push(tl('형상 {v}배', { v: s }));
    } else if (k === 'clear_prestress') {
      spec.prestress = null;
      log.push(tl('프리스트레스 상태 해제'));
    } else if (k === 'set_view') {
      spec.view = { ...(spec.view || {}), ...op };
      delete spec.view.op;
      log.push(tl('표시'));
    } else throw new Error(tl('알 수 없는 op: {v}', { v: k }));
  }
  return { spec, log, geo: newGeo };
}

function triArea(a, b, c) {
  const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  return [(u[1] * v[2] - u[2] * v[1]) / 2, (u[2] * v[0] - u[0] * v[2]) / 2, (u[0] * v[1] - u[1] * v[0]) / 2];
}

export function faceGeom(nodes, f) {
  const c = [0, 1, 2].map((k) => f.reduce((s, i) => s + nodes[i][k], 0) / f.length);
  const n = [0, 0, 0];
  for (let i = 0; i < f.length; i++) {
    const a = triArea(c, nodes[f[i]], nodes[f[(i + 1) % f.length]]);
    for (let k = 0; k < 3; k++) n[k] += a[k];
  }
  const A = Math.hypot(...n);
  return { c, n: n.map((x) => x / (A || 1)), A };
}

function symEdges(geo, s) {
  const a = AXN[s.axis];
  const tol = diagOf(geo.nodes) * 1e-6;
  const out = [];
  for (const [k, fl] of panelEdges(geo)) {
    if (fl.length !== 1) continue;
    const [p, q] = k.split('-').map(Number);
    if (Math.abs(geo.nodes[p][a] - s.at) <= tol && Math.abs(geo.nodes[q][a] - s.at) <= tol) out.push([p, q]);
  }
  return out;
}

export function preview(spec, geo) {
  const out = { bcs: [], loads: [], symmetry: [], errors: [] };
  if (!geo) return out;
  for (const [b, sn] of tagged(spec, 'bcs')) {
    try {
      out.bcs.push({ id: b.id, step: sn, nodes: resolve(geo, b.select), dofs: b.dofs, value: b.value, desc: describe(b.select) });
    } catch (e) {
      out.bcs.push({ id: b.id, step: sn, nodes: [], dofs: b.dofs, value: b.value, desc: '?' });
      out.errors.push(`${b.id}: ${e.message}`);
    }
  }
  const t = spec.sections['*'].thickness;
  for (const [l, sn] of tagged(spec, 'loads')) {
    const n0 = out.loads.length;
    try {
      if (l.type === 'force') {
        const ids = resolve(geo, l.select);
        const v = l.per_node ? l.vector : l.vector.map((x) => x / Math.max(ids.length, 1));
        out.loads.push({ id: l.id, type: 'force', nodes: ids, vectors: ids.map(() => v), total: l.per_node ? l.vector.map((x) => x * ids.length) : l.vector, desc: describe(l.select) + (l.per_node ? tl(' · 절점마다') : '') });
      } else if (l.type === 'pressure') {
        const fs = facesOf(geo, resolve(geo, l.select));
        const centers = [], dirs = [], areas = [];
        const total = [0, 0, 0];
        for (const f of fs) {
          const fg = faceGeom(geo.nodes, geo.panels[f]);
          const flip = (l.flip || []).includes(f) ? -1 : 1;
          const d = l.mode === 'local' ? fg.n.map((x) => x * flip) : l.direction.map((x) => x / Math.hypot(...l.direction));
          centers.push(fg.c);
          dirs.push(d);
          areas.push(fg.A);
          for (let k = 0; k < 3; k++) total[k] += l.value * fg.A * d[k];
        }
        out.loads.push({ id: l.id, type: 'pressure', mode: l.mode, faces: fs, centers, dirs, areas, nodes: [], vectors: [], total, desc: `${describe(l.select)} · ${tl('면 {n}개', { n: fs.length })} · ${l.mode === 'local' ? tl('면 법선 (Local)') : tl('고정 방향 (Global)')}` });
      } else {
        const rho = spec.materials.default.rho || 0;
        let A = 0;
        for (const f of geo.panels) A += faceGeom(geo.nodes, f).A;
        out.loads.push({ id: l.id, type: 'gravity', nodes: [], vectors: [], total: l.vector.map((g) => (rho * t * A * g)), desc: tl('자중 ρ={v}', { v: rho }) });
      }
    } catch (e) {
      out.loads.push({ id: l.id, type: l.type, nodes: [], vectors: [], desc: '?' });
      out.errors.push(`${l.id}: ${e.message}`);
    }
    for (let q = n0; q < out.loads.length; q++) out.loads[q].step = sn;
  }
  for (const s of spec.symmetry) out.symmetry.push({ id: s.id, axis: s.axis, at: s.at, edges: symEdges(geo, s), desc: tl('{a} = {v} 평면', { a: s.axis, v: +s.at.toPrecision(6) }) });
  return out;
}

export function warnings(spec, geo) {
  const out = [];
  if (!geo) return out;
  const pv = preview(spec, geo);
  const fixed = new Set();
  for (const b of spec.bcs) for (const d of b.dofs) fixed.add(d);
  for (const s of spec.symmetry) fixed.add(AXN[s.axis] + 1);
  const st = spec.step.type;
  if (st === 'kinematic') {
    if (!(spec.bh.drivers || []).length) out.push(tl('기구 해석: 구동 주름이 없어 자유도와 기구 모드만 계산합니다 (경로를 보려면 "2-7 주름을 120도까지 구동"처럼 지정)'));
    return out;
  }
  if (!spec.bcs.length && !spec.symmetry.length && st !== 'modal') out.push(tl('구속이 없습니다 (강체 운동 가능)'));
  else if (st !== 'modal' && [1, 2, 3].some((d) => !fixed.has(d))) out.push(tl('병진 자유도 중 구속되지 않은 방향이 있습니다: ') + [1, 2, 3].filter((d) => !fixed.has(d)).map((d) => 'xyz'[d - 1]).join(', '));
  const moving = spec.bcs.some((b) => b.value);
  const later = (spec.steps || []).some((q) => q.bcs.length || q.loads.length || q.release.length);
  if (!moving && !spec.loads.length && !later && ['static', 'arclength'].includes(st)) out.push(tl('하중이나 강제 변위가 없습니다'));
  if (spec.prestress) out.push(tl('프리스트레스 상태에서 시작합니다 (출처 {s}, 스텝 {n} 끝, 최대 변위 {u} mm). 구속은 그 위치에 붙잡힌 채로, 그때의 하중은 고정 하중으로 유지됩니다', { s: spec.prestress.source, n: spec.prestress.stage || 1, u: spec.prestress.umax != null ? (+spec.prestress.umax).toPrecision(4) : '?' }));
  if ((spec.steps || []).length && !['static', 'arclength'].includes(st)) out.push(tl('스텝 2 이후는 정적·호장법 해석에서만 계산합니다'));
  if ((spec.steps || []).length && spec.bh.cycles > 0) out.push(tl('반복 하중은 스텝 1 에만 적용됩니다'));
  (spec.steps || []).forEach((q, k) => {
    if (!q.bcs.length && !q.loads.length && !q.release.length) out.push(tl('스텝 {n}: 구속·하중·풀기가 없습니다', { n: k + 2 }));
  });
  if (spec.bh.plastic_hinge && !spec.materials.default.yield && spec.bh.fold_yield == null) out.push(tl('소성 힌지를 켰지만 재료 항복 응력이 없어 힌지는 탄성으로 계산합니다'));
  if (st === 'modal' && !(spec.materials.default.rho > 0) && spec.bh.use_mass !== false) out.push(tl('모달 해석에는 밀도가 필요합니다'));
  if (spec.bh.contact && !['static', 'arclength'].includes(st)) out.push(tl('기하 접촉은 정적·호장법 해석에서만 적용됩니다'));
  for (const s of pv.symmetry) if (!s.edges.length) out.push(`${s.id}: ` + tl('{a} = {v} 평면 위에 놓인 테두리 엣지가 없습니다', { a: s.axis, v: s.at }));
  if (spec.symmetry.length) {
    for (const p of pv.bcs) for (const s of spec.symmetry) {
      const a = AXN[s.axis];
      if (p.value && p.dofs[0] !== a + 1 && p.nodes.some((i) => Math.abs(geo.nodes[i][a] - s.at) < 1e-9 * diagOf(geo.nodes))) out.push(`${p.id}: ` + tl('대칭면 위 절점의 강제 변위는 대칭 모델에서 그대로 쓰입니다 (값 확인)'));
    }
    for (const l of pv.loads) for (const s of spec.symmetry) {
      const a = AXN[s.axis];
      const on = l.nodes.filter((i) => Math.abs(geo.nodes[i][a] - s.at) < 1e-9 * diagOf(geo.nodes));
      if (on.length) out.push(`${l.id}: ` + tl('대칭면 위 절점 {n}개에 하중이 있습니다. 대칭 모델에서는 전체 하중의 절반을 넣어야 합니다', { n: on.length }));
    }
  }
  return [...new Set(out)];
}

export function coreInput(spec, geo) {
  const m = spec.materials.default;
  const bh = spec.bh;
  const t = spec.sections['*'].thickness;
  const st = spec.step;
  const opt = { model: bh.model || 'N5B8', calib: bh.calib || 'auto', E: m.E, nu: m.nu, t, rho: m.rho || 0 };
  if (bh.Lstar) opt.Lstar = bh.Lstar;
  else opt.Lratio = bh.Lstar_ratio || 3;
  if (m.yield) {
    opt.barCM = 'plastic';
    opt.barYield = m.yield;
    opt.barH = m.hardening || 0;
  } else if (bh.bar_cm) opt.barCM = bh.bar_cm;
  if (bh.plastic_hinge) {
    const mp = bh.fold_yield != null ? bh.fold_yield : m.yield ? (m.yield * t * t) / 4 * (bh.hinge_mp_factor || 1) : null;
    if (mp != null) {
      opt.foldCM = 'plastic';
      opt.foldYield = mp;
      opt.foldH = bh.fold_H || 0;
    }
  } else if (bh.fold_cm) opt.foldCM = bh.fold_cm;
  if (bh.bend_yield != null) {
    opt.bendCM = 'plastic';
    opt.bendYield = bh.bend_yield;
    opt.bendH = bh.bend_H || 0;
    opt.edgeBendCM = 'plastic';
  } else if (bh.bend_cm) opt.bendCM = bh.bend_cm;
  for (const [a, b] of [['tri_bars', 'triBars'], ['edge_bend', 'edgeBend'], ['FB', 'FB'], ['Fs', 'Fs'], ['compat', 'compat'], ['fold_th1', 'foldTh1'], ['fold_th2', 'foldTh2'], ['bend_th1', 'bendTh1'], ['bend_th2', 'bendTh2'], ['fold_scale', 'foldScale'], ['bend_scale', 'bendScale']]) if (bh[a] !== undefined && bh[a] !== null) opt[b] = bh[a];
  if (bh.bar_area) opt.Abar = bh.bar_area;
  if (bh.fold_k) opt.Kf = bh.fold_k;
  if (bh.bend_k) opt.Kb = bh.bend_k;
  if (st.imperfection) opt.imperfection = st.imperfection;
  const supp = new Map();
  const disp = new Map();
  for (const b of spec.bcs) {
    const ids = resolve(geo, b.select);
    for (const i of ids) {
      if (!b.value) {
        const s = supp.get(i) || [0, 0, 0];
        for (const d of b.dofs) s[d - 1] = 1;
        supp.set(i, s);
      } else {
        const v = disp.get(i) || [null, null, null];
        v[b.dofs[0] - 1] = b.value;
        disp.set(i, v);
      }
    }
  }
  for (const [i, v] of disp) {
    const s = supp.get(i);
    if (s) for (let k = 0; k < 3; k++) if (v[k] !== null) s[k] = 0;
  }
  const forces = new Map();
  const pressures = [];
  for (const l of spec.loads) {
    if (l.type === 'force') {
      const ids = resolve(geo, l.select);
      const v = l.per_node ? l.vector : l.vector.map((x) => x / Math.max(ids.length, 1));
      for (const i of ids) {
        const f = forces.get(i) || [0, 0, 0];
        for (let k = 0; k < 3; k++) f[k] += v[k];
        forces.set(i, f);
      }
    } else if (l.type === 'pressure') {
      pressures.push({ faces: facesOf(geo, resolve(geo, l.select)), p: l.value, mode: l.mode, dir: l.direction || [0, 0, -1], flip: l.flip || [] });
    } else {
      const gm = Math.hypot(...l.vector);
      if (gm > 0 && m.rho > 0) pressures.push({ faces: geo.panels.map((_, i) => i), p: m.rho * t * gm, mode: 'global', dir: l.vector.map((x) => x / gm) });
    }
  }
  const symmetry = spec.symmetry.map((s) => ({ axis: s.axis, c: s.at, bars: symEdges(geo, s) }));
  const moving = disp.size > 0;
  const type = st.type === 'modal' ? 'modal' : st.type === 'kinematic' ? 'kinematic' : st.type === 'arclength' || !moving ? 'force' : 'displacement';
  const inc = st.increments || 100;
  const analysis = { type, dispStep: inc, maxIcr: Math.max(inc, 1), lambda0: st.lambda0 || 1 / inc, lamMax: st.lam_max === null ? -1 : st.lam_max ?? 1, contact: !!bh.contact && (type === 'displacement' || type === 'force'), modes: st.modes || 6, useMass: bh.use_mass !== false, kinSteps: inc };
  if (analysis.contact) analysis.gap = bh.gap || t;
  if (bh.cycles > 0 && type === 'displacement') {
    analysis.cycles = bh.cycles;
    analysis.cycleBack = bh.cycle_back || 0;
  }
  if (st.stop) analysis.stop = st.stop;
  if (bh.compat) analysis.exact = false;
  if ((spec.steps || []).length && (type === 'displacement' || type === 'force')) analysis.stages = stagesOf(spec, geo);
  if (type === 'kinematic' && (bh.drivers || []).length) {
    analysis.driverEdges = bh.drivers.map((k) => k.split('-').map(Number));
    analysis.targets = (bh.targets || []).map((d) => (d * Math.PI) / 180);
  }
  return {
    nodes: geo.nodes,
    panels: geo.panels,
    creases: spec.creases,
    lines: geo.lines || [],
    tolDeg: bh.tol || 3,
    options: opt,
    supports: [...supp].map(([i, s]) => [i, ...s]),
    forces: [...forces].map(([i, f]) => [i, ...f]),
    displacements: [...disp].map(([i, v]) => [i, ...v]),
    pressures,
    symmetry,
    analysis,
  };
}

function stagesOf(spec, geo) {
  const m = spec.materials.default;
  const t = spec.sections['*'].thickness;
  return spec.steps.map((q, k) => {
    const supp = new Map(), disp = new Map(), forces = new Map(), rel = new Map();
    const pressures = [];
    for (const b of q.bcs) {
      for (const i of resolve(geo, b.select)) {
        if (!b.value) {
          const s = supp.get(i) || [0, 0, 0];
          for (const d of b.dofs) s[d - 1] = 1;
          supp.set(i, s);
        } else {
          const v = disp.get(i) || [null, null, null];
          v[b.dofs[0] - 1] = b.value;
          disp.set(i, v);
        }
      }
    }
    for (const l of q.loads) {
      if (l.type === 'force') {
        const ids = resolve(geo, l.select);
        const v = l.per_node ? l.vector : l.vector.map((x) => x / Math.max(ids.length, 1));
        for (const i of ids) {
          const f = forces.get(i) || [0, 0, 0];
          for (let c = 0; c < 3; c++) f[c] += v[c];
          forces.set(i, f);
        }
      } else if (l.type === 'pressure') {
        pressures.push({ faces: facesOf(geo, resolve(geo, l.select)), p: l.value, mode: l.mode, dir: l.direction || [0, 0, -1], flip: l.flip || [] });
      } else {
        const gm = Math.hypot(...l.vector);
        if (gm > 0 && m.rho > 0) pressures.push({ faces: geo.panels.map((_, i) => i), p: m.rho * t * gm, mode: 'global', dir: l.vector.map((x) => x / gm) });
      }
    }
    const before = spec.bcs.concat(...spec.steps.slice(0, k).map((z) => z.bcs));
    for (const id of q.release) {
      const b = before.find((z) => z.id === id);
      if (!b) continue;
      for (const i of resolve(geo, b.select)) {
        const r = rel.get(i) || [0, 0, 0];
        for (const d of b.dofs) r[d - 1] = 1;
        rel.set(i, r);
      }
    }
    return {
      type: q.type || 'auto',
      increments: q.increments || 50,
      lamMax: q.lam_max ?? 1,
      supports: [...supp].map(([i, s]) => [i, ...s]),
      displacements: [...disp].map(([i, v]) => [i, ...v]),
      forces: [...forces].map(([i, f]) => [i, ...f]),
      pressures,
      release: [...rel].map(([i, r]) => [i, ...r]),
    };
  });
}

function modelSummary() {
  const g = S.geo;
  const [lo, hi] = bbox(g.nodes);
  const counts = { nodes: g.nodes.length, beams: 0, shells: g.panels.length, solids: 0 };
  const tri = g.panels.filter((f) => f.length === 3).length;
  const quad = g.panels.filter((f) => f.length === 4).length;
  return { source: g.name, kind: 'obj', counts, tri, quad, poly: g.panels.length - tri - quad, bbox: { min: lo, max: hi }, groups: {} };
}

function view() {
  return { nodes: S.geo.nodes, shells: S.geo.panels, boundary: [], beams: [], hinges: {}, shell_group: [] };
}

export function state(withView = true) {
  if (!S.geo) return { model: null, llm: llm.publicConfig(S.llm) };
  const out = {
    model: modelSummary(),
    spec: S.spec,
    preview: preview(S.spec, S.geo),
    warnings: warnings(S.spec, S.geo),
    can_undo: S.undo.length > 0,
    can_save_state: !!(S.result && S.result.kind === 'static' && S.result.result.state),
    result: S.result ? S.result.meta : null,
    stale: S.stale,
    solve_time: S.solveTime,
    llm: llm.publicConfig(S.llm),
  };
  if (withView) out.view = view();
  return out;
}

function setModel(geo, spec) {
  stopWorker(tl('다른 모델을 불러와 해석을 중단했습니다'));
  S.gen += 1;
  S.geo = geo;
  S.spec = spec || defaultSpec();
  S.spec.steps = S.spec.steps || [];
  S.spec.edit_step = Math.min(S.spec.edit_step || 1, S.spec.steps.length + 1);
  S.prestress = null;
  S.undo = [];
  S.result = null;
  S.stale = false;
  S.chat = [];
  S.solveTime = null;
}

function apply(ops) {
  const saved = S.spec;
  const savedGeo = S.geo;
  const r = applyOps(S.spec, ops, S.geo);
  S.spec = r.spec;
  if (r.geo) {
    S.geo = r.geo;
    S.result = null;
  }
  S.undo.push({ spec: saved, geo: savedGeo });
  S.undo.splice(0, Math.max(0, S.undo.length - 30));
  if (ops.some((o) => o.op !== 'add_plot' && o.op !== 'set_view' && o.op !== 'set_edit_step' && !(o.op === 'remove' && String(o.id).startsWith('pl')))) S.stale = S.result !== null;
  return r.log;
}

let EXAMPLES = null;
async function examples() {
  if (!EXAMPLES) EXAMPLES = await (await fetch('examples/presets.json')).json();
  return EXAMPLES;
}

function fieldValues(res, i, field) {
  const { model, raw, stride, nd, nn } = res;
  const n = model.nodes.length;
  const base = i * stride;
  const U = [];
  const vals = new Float64Array(n);
  const f = raw.subarray(base, base + stride);
  for (let k = 0; k < n; k++) U.push([f[3 * k], f[3 * k + 1], f[3 * k + 2]]);
  if (field === 'U') for (let k = 0; k < n; k++) vals[k] = Math.hypot(...U[k]);
  else if (field === 'ux' || field === 'uy' || field === 'uz') for (let k = 0; k < n; k++) vals[k] = U[k]['xyz'.indexOf(field[1])];
  else if (res.kind === 'static' && field.startsWith('peeq')) {
    const nb = model.bars.length;
    const off = 2 * nd + 3 * nn + nb;
    let edge;
    if (field === 'peeqBar') {
      edge = Array.from(f.subarray(off, off + nb));
      for (let e = 0; e < nb; e++) for (const k of model.bars[e]) vals[k] = Math.max(vals[k], edge[e]);
    } else {
      const want = field === 'peeqFold' ? (h) => h.kind === 'fold' : (h) => h.kind !== 'fold';
      edge = model.hinges.map((h, i) => (want(h) ? (f[off + nb + i] * 180) / Math.PI : null));
      model.hinges.forEach((h, i) => {
        if (edge[i] === null) return;
        for (const k of [h.n[0], h.n[1]]) vals[k] = Math.max(vals[k], edge[i]);
      });
    }
    return { U, vals, edge, edgeSet: field === 'peeqBar' ? 'bars' : 'hinges' };
  } else if (res.kind === 'static' && (field === 'barForce' || field === 'barStress')) {
    const off = 2 * nd + 3 * nn;
    const bars = model.bars;
    const A = model.A;
    const cnt = new Float64Array(n);
    const edge = new Float64Array(bars.length);
    for (let e = 0; e < bars.length; e++) {
      const sx = f[off + e];
      edge[e] = sx;
      const v = field === 'barForce' ? Math.abs(sx * A[e]) : sx;
      for (const k of bars[e]) {
        vals[k] += v;
        cnt[k]++;
      }
    }
    if (field === 'barStress') for (let k = 0; k < n; k++) vals[k] /= cnt[k] || 1;
    return { U, vals, edge: field === 'barStress' ? edge : null, edgeSet: 'bars' };
  } else if (res.kind === 'static') {
    const off = 2 * nd;
    for (let k = 0; k < n; k++) {
      const eb = f[off + k], ef = f[off + nn + k], ebd = f[off + 2 * nn + k];
      const e = field === 'stretchDensity' ? eb : field === 'foldDensity' ? ef : field === 'bendDensity' ? ebd : eb + ef + ebd;
      vals[k] = e / (res.nodeArea[k] || 1);
    }
  }
  return { U, vals };
}

function nodeAreas(model) {
  const a = new Float64Array(model.nodes.length);
  for (const t of model.tris) {
    const ar = Math.hypot(...triArea(model.nodes[t[0]], model.nodes[t[1]], model.nodes[t[2]]));
    for (const v of t) a[v] += ar / 3;
  }
  return a;
}

function staticSeries(res) {
  const r = res.result;
  const n = r.lam.length;
  const step = [...Array(n).keys()];
  return { step, r };
}

function forceSeries(res) {
  const r = res.result;
  const { raw, stride, nd } = res;
  const n = r.lam.length;
  if (r.stageEnd) return { name: tl('스텝 진행 (스텝 번호 − 1 + 스텝 안 λ)'), y: r.stage.map((q, i) => q + r.lam[i]) };
  if (res.mode === 'force') {
    const Fm = Math.hypot(...[0, 1, 2].map((k) => r.F.reduce((s, v, i) => s + (i % 3 === k ? v : 0), 0)));
    return { name: Fm > 0 ? tl('작용 하중 합 λ·|ΣF| (N)') : tl('하중 계수 λ'), y: r.lam.map((l) => l * (Fm || 1)), lam: r.lam };
  }
  const imp = [];
  r.Ubar.forEach((v, i) => v !== 0 && imp.push(i));
  const y = [];
  for (let k = 0; k < n; k++) {
    let s = 0;
    for (const i of imp) s += raw[k * stride + nd + i] * Math.sign(r.Ubar[i]);
    y.push(s);
  }
  return { name: tl('하중점 반력 (강제 변위 방향, N)'), y };
}

function quantity(res, q, sel) {
  const r = res.result;
  const { raw, stride, nd } = res;
  const n = r.lam ? r.lam.length : res.count;
  const E = (k) => r[k];
  const tot = () => r.US.map((_, i) => r.US[i] + r.UF[i] + r.UB[i] + r.UE[i]);
  if (q === 'angle') {
    const key = sel && sel.edge;
    const j = key ? hingeIndex(res, key) : -1;
    if (j < 0) throw new Error(tl('angle: 힌지를 찾지 못했습니다 ({v})', { v: key ? edgeLabel(key) : tl('엣지 없음') }));
    return { name: tl('{e} 이면각 (도)', { e: edgeLabel(key) }), y: hingeAngleSeries(res, j) };
  }
  if (q === 'peeq') {
    const key = sel && sel.edge;
    const j = sel && sel.hinge !== undefined ? sel.hinge : key ? hingeIndex(res, key) : -1;
    if (j < 0 || res.kind !== 'static') throw new Error(tl('peeq: 힌지를 찾지 못했습니다 ({v})', { v: key ? edgeLabel(key) : tl('엣지 없음') }));
    return { name: tl('{e} 누적 소성 회전 (도)', { e: hingeName(res, j) }), y: [...Array(res.count).keys()].map((k) => plasticRot(res, k, j)) };
  }
  if (q === 'step' && res.kind !== 'static') return { name: tl('스텝'), y: [...Array(res.count).keys()] };
  if (res.kind !== 'static') throw new Error(`${q}: ` + tl('이 해석 종류에서는 쓸 수 없는 양입니다'));
  switch (q) {
    case 'step': return { name: tl('스텝'), y: [...Array(n).keys()] };
    case 'lam': return { name: tl('하중 계수 λ'), y: r.lam };
    case 'energy.total': return { name: tl('총 저장 에너지'), y: tot() };
    case 'energy.bar': return { name: tl('바 에너지 US'), y: E('US') };
    case 'energy.fold': return { name: tl('접힘 에너지 UF'), y: E('UF') };
    case 'energy.bend': return { name: tl('휨 에너지 UB'), y: r.UB.map((v, i) => v + r.UE[i]) };
    case 'energy.plastic': return { name: tl('소성 소산'), y: E('Wp') };
    case 'energy.contact': return { name: tl('접촉 장벽 에너지'), y: E('Uc') };
    case 'energy.external': return { name: tl('외부 일'), y: E('Wext') };
    case 'force': return forceSeries(res);
  }
  const m = q.match(/^(u|force|reaction)\.?([xyz])?$/);
  if (m) {
    const ids = sel ? resolve(S.geo, sel) : [];
    if (!ids.length) throw new Error(`${q}: ` + tl('대상 절점이 없습니다'));
    const comp = m[2] ? ['xyz'.indexOf(m[2])] : [0, 1, 2];
    const off = m[1] === 'u' ? 0 : nd;
    const y = [];
    for (let k = 0; k < n; k++) {
      let s = 0;
      if (m[2]) {
        for (const i of ids) s += raw[k * stride + off + 3 * i + comp[0]];
        if (m[1] === 'u') s /= ids.length;
      } else {
        for (const i of ids) {
          const v = [0, 1, 2].map((c) => raw[k * stride + off + 3 * i + c]);
          s += m[1] === 'u' ? Math.hypot(...v) / ids.length : 0;
        }
        if (m[1] !== 'u') {
          const v = [0, 1, 2].map((c) => ids.reduce((a, i) => a + raw[k * stride + off + 3 * i + c], 0));
          s = Math.hypot(...v);
        }
      }
      y.push(s);
    }
    const who = describe(sel);
    const nm = m[1] === 'u' ? tl('변위 {c} ({w}, mm)', { c: m[2] ? 'u' + m[2] : '|u|', w: who }) : tl('절점 힘 {c} ({w}, N)', { c: m[2] ? 'F' + m[2] : '|F|', w: who });
    return { name: nm, y };
  }
  throw new Error(tl('알 수 없는 양: {v}', { v: q }));
}

export function edgeLabel(k) {
  const [a, b] = String(k).split('-').map(Number);
  return `${a + 1}-${b + 1}`;
}

function dihedralJS(xj, xk, xi, xl) {
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const crs = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const rkj = sub(xk, xj), rij = sub(xi, xj), rkl = sub(xk, xl);
  const m = crs(rij, rkj), n = crs(rkj, rkl);
  const trip = dot(n, rij);
  const sg = Math.abs(trip) > 1e-8 ? Math.sign(trip) : 1;
  let th = sg * Math.atan2(Math.hypot(...rkj) * Math.abs(trip), dot(m, n));
  if (th < 0) th += 2 * Math.PI;
  return th;
}

function hingeName(res, j) {
  const h = res.model.hinges[j];
  const nIn = res.model.nInput;
  if (h.kind !== 'panel' && h.edge && h.edge[0] >= 0) return edgeLabel(edgeKey(h.edge[0], h.edge[1]));
  const nm = (v) => (v < nIn ? `${v + 1}` : `c${v - nIn + 1}`);
  return tl('패널 {v}', { v: `${nm(h.n[0])}-${nm(h.n[1])}` });
}

function barName(res, e) {
  const nIn = res.model.nInput;
  const nm = (v) => (v < nIn ? `${v + 1}` : `c${v - nIn + 1}`);
  const [a, b] = res.model.bars[e];
  return tl('바 {v}', { v: `${nm(a)}-${nm(b)}` });
}

function plasticRot(res, k, j) {
  const nb = res.model.bars.length;
  return (res.raw[k * res.stride + 2 * res.nd + 3 * res.nn + 2 * nb + j] * 180) / Math.PI;
}

function plasticTop(res, k, n, want) {
  const nh = res.model.hinges.length;
  const out = [];
  for (let j = 0; j < nh; j++) {
    if (want && !want(res.model.hinges[j])) continue;
    const v = plasticRot(res, k, j);
    if (v > 0) out.push({ j, v });
  }
  out.sort((a, b) => b.v - a.v);
  const hi = out.length ? out[0].v : 0;
  return out.filter((q) => q.v >= 0.01 * hi).slice(0, n);
}

function hingeKindName(h) {
  return h.kind === 'fold' ? tl('접힘') : h.kind === 'panel' ? tl('패널 휨') : tl('휨');
}

function hingeIndex(res, key) {
  return res.model.hinges.findIndex((h) => edgeKey(h.edge[0], h.edge[1]) === key);
}

function hingeAngleSeries(res, j) {
  if (res.kind === 'kinematic' && !res.result.mechModes) return res.result.angles.map((a) => (a[j] * 180) / Math.PI);
  if (res.kind !== 'static') return [];
  const h = res.model.hinges[j];
  const X = res.model.nodes;
  const out = [];
  for (let k = 0; k < res.count; k++) {
    const P = (i) => [0, 1, 2].map((c) => X[i][c] + res.raw[k * res.stride + 3 * i + c]);
    let xl = P(h.n[3]);
    if (h.ghost >= 0) {
      xl = P(h.n[2]);
      const c = S.spec.symmetry.find((q) => 'xyz'.indexOf(q.axis) === h.ghost);
      if (c) xl[h.ghost] = 2 * c.at - xl[h.ghost];
    }
    out.push((dihedralJS(P(h.n[0]), P(h.n[1]), P(h.n[2]), xl) * 180) / Math.PI);
  }
  return out;
}

function spaceInputs(spec) {
  return spec.plots.filter((p) => p.type === 'space3').map((p) => ({ key: p.edges.join(','), edges: p.edges.map((k) => k.split('-').map(Number)), ndir: 24, steps: 60 }));
}

async function ensureSpaces(res) {
  res.spaces = res.spaces || {};
  const miss = spaceInputs(S.spec).filter((q) => !res.spaces[q.key]);
  if (!miss.length) return;
  const input = coreInput(S.spec, S.geo);
  input.spaces = miss;
  const d = await runWorker('space', input);
  miss.forEach((q, i) => (res.spaces[q.key] = d.result.spaces[i]));
}

function space3(res, p) {
  const sp = (res.spaces || {})[p.edges.join(',')];
  const labels = p.edges.map(edgeLabel);
  if (!sp) return { id: p.id, title: p.title, type: '3d', error: tl('해공간을 계산하지 못했습니다'), series: [] };
  const deg = (v) => (v * 180) / Math.PI;
  const paths = sp.paths.map((path) => path.map((q) => q.map(deg)));
  const idx = p.edges.map((k) => hingeIndex(res, k));
  let main = [];
  if (idx.every((j) => j >= 0)) {
    const ser = idx.map((j) => hingeAngleSeries(res, j));
    if (ser[0].length > 1) main = ser[0].map((_, k) => ser.map((q) => q[k]));
  }
  const notes = [];
  if (sp.missing.length) notes.push(tl('힌지가 아닌 엣지: {v}', { v: sp.missing.map((e) => edgeLabel(edgeKey(e[0], e[1]))).join(', ') }));
  return { id: p.id, title: p.title, type: '3d', edges: labels, dof: sp.dof, paths, main, mainName: res.kind === 'kinematic' ? tl('기구 해석 경로') : tl('해석 경로'), notes, series: [] };
}

function customPlots(res, out) {
  for (const p of S.spec.plots) {
    if (p.type === 'space3') {
      out.push(space3(res, p));
      continue;
    }
    try {
      const xs = quantity(res, p.x.quantity, p.x.select);
      const series = p.series.map((s) => {
        const q = quantity(res, s.quantity, s.select);
        return { name: s.name || q.name, x: xs.y, y: q.y };
      });
      out.push({ id: p.id, title: p.title, xlabel: xs.name, series });
    } catch (e) {
      out.push({ id: p.id, title: p.title, error: e.message, series: [] });
    }
  }
}

async function plotList() {
  const res = S.result;
  if (!res) return [];
  if (S.spec.plots.some((p) => p.type === 'space3')) {
    try {
      await ensureSpaces(res);
    } catch (e) {}
  }
  const out = [];
  if (res.kind === 'static') {
    const { step } = staticSeries(res);
    const ser = ['energy.total', 'energy.bar', 'energy.fold', 'energy.bend'].map((q) => quantity(res, q));
    if (res.result.UE.some((v) => v !== 0)) ser[3].name = tl('휨 에너지 UB (패널 + 휨 엣지)');
    if (res.result.Wp.some((v) => v !== 0)) ser.push(quantity(res, 'energy.plastic'));
    if (res.result.Uc.some((v) => v !== 0)) ser.push(quantity(res, 'energy.contact'));
    out.push({ id: 'auto_e', auto: true, title: tl('스텝-에너지'), xlabel: tl('스텝'), series: ser.map((s) => ({ name: s.name, x: step, y: s.y })) });
    const f = forceSeries(res);
    out.push({ id: 'auto_f', auto: true, title: tl('스텝-힘'), xlabel: tl('스텝'), series: [{ name: f.name, x: step, y: f.y }] });
    const top = plasticTop(res, res.count - 1, 5);
    if (top.length) out.push({ id: 'auto_p', auto: true, title: tl('누적 소성 회전 상위 주름 (도)'), xlabel: tl('스텝'), series: top.map((q) => ({ name: `${hingeName(res, q.j)} · ${hingeKindName(res.model.hinges[q.j])}`, x: step, y: quantity(res, 'peeq', { hinge: q.j }).y })) });
    customPlots(res, out);
  } else if (res.kind === 'modal') {
    const fr = res.result.freq;
    out.push({ id: 'auto_m', auto: true, title: res.result.useMass ? tl('고유진동수 (Hz)') : tl('강성 고유값'), xlabel: tl('모드'), series: [{ name: res.result.useMass ? tl('진동수 (Hz)') : tl('고유값'), x: fr.map((_, i) => i + 1), y: res.result.useMass ? fr : res.result.eig }] });
  } else if (res.kind === 'kinematic') {
    const A = res.result.angles;
    const drv = (S.spec.bh.drivers || []);
    const idx = drv.map((k) => res.model.hinges.findIndex((h) => edgeKey(h.edge[0], h.edge[1]) === k));
    if (A && A.length > 1 && idx.length && !res.result.mechModes) out.push({ id: 'auto_k', auto: true, title: tl('구동 주름 이면각 (도)'), xlabel: tl('스텝'), series: idx.map((j, q) => ({ name: edgeLabel(drv[q]), x: A.map((_, i) => i), y: A.map((a) => (a[j] * 180) / Math.PI) })) });
    customPlots(res, out);
  }
  if (res.kind === 'modal') customPlots(res, out);
  const ax = S.spec.axes || {};
  const se = res.result.stageEnd;
  for (const p of out) {
    if (se && se.length > 1 && p.xlabel === tl('스텝')) p.vlines = se.slice(0, -1);
    const a = { ...(ax.all || {}), ...(ax[p.id] || {}) };
    if (a.x) p.xr = a.x;
    if (a.y) p.yr = a.y;
  }
  return out;
}

function buildMeta(res) {
  const { kind, mode, result, raw: frames, stride, nn, count } = res;
  const labels = [];
  for (let i = 0; i < count; i++) {
    if (kind === 'static' && result.stageEnd) {
      labels.push(tl('스텝 {s} · 프레임 {i} · λ={v}', { s: result.stage[i] + 1, i, v: (+result.lam[i]).toPrecision(4) }));
    } else if (kind === 'static') {
      const legs = S.spec.bh.cycles > 0 ? Math.round(Math.max(...result.s)) : 1;
      const sv = result.s[i];
      labels.push(mode === 'force' ? tl('스텝 {i} · λ={v}', { i, v: (+result.lam[i]).toPrecision(4) }) : legs > 1 ? tl('스텝 {i} · 구간 {a}/{b}', { i, a: Math.min(legs, Math.floor(sv) + (sv % 1 > 0 ? 1 : 0)) || 1, b: legs }) : tl('스텝 {i} · 진행 {v}%', { i, v: (100 * sv).toFixed(1) }));
    } else if (kind === 'modal') labels.push(tl('모드 {i}', { i: i + 1 }) + (result.useMass ? ` · ${(+result.freq[i]).toPrecision(4)} Hz` : ` · λ=${(+result.eig[i]).toPrecision(4)}`));
    else if (result.mechModes) labels.push(tl('기구 모드 {i}', { i: i + 1 }));
    else labels.push(tl('경로 {i}', { i }));
  }
  const fields = kind === 'static' ? ['barForce', 'barStress', 'energyDensity', 'foldDensity', 'bendDensity', 'stretchDensity', 'U', 'ux', 'uy', 'uz'] : ['U', 'ux', 'uy', 'uz'];
  if (kind === 'static') {
    const nb = res.model.bars.length, nh = res.model.hinges.length;
    const last = frames.subarray((count - 1) * stride + stride - 2 * nb - nh + nb, count * stride);
    const ms = S.spec.materials.default, b = S.spec.bh;
    const barPl = !!ms.yield || last.subarray(0, nb).some((v) => v > 0);
    const hingePl = !!b.plastic_hinge || b.fold_yield != null || b.bend_yield != null || last.subarray(nb).some((v) => v > 0);
    const pf = [];
    if (barPl) pf.push('peeqBar');
    if (hingePl) pf.push('peeqFold', 'peeqBend');
    fields.splice(2, 0, ...pf);
  }
  const summary = {};
  const notes = [];
  if (kind === 'static') {
    const L = count - 1;
    let umax = 0;
    for (let f = 0; f < count; f++) for (let k = 0; k < nn; k++) umax = Math.max(umax, Math.hypot(frames[f * stride + 3 * k], frames[f * stride + 3 * k + 1], frames[f * stride + 3 * k + 2]));
    const staged = !!result.stageEnd;
    summary[tl('풀이')] = staged ? tl('다단계 정적 ({n} 스텝)', { n: result.stages }) : mode === 'force' ? tl('호장법 (MGDCM)') : tl('강제 변위 (감쇠 뉴턴)');
    summary[tl('증분')] = L;
    summary[tl('최대 변위 (전 스텝, mm)')] = umax;
    const f = forceSeries(res);
    if (staged) {
      const STN = { completed: '완료', load_reached: '목표 하중 도달', max_increments: '최대 증분 도달', stop_criterion: '정지 조건', no_convergence: '수렴 실패로 중단', radius_underflow: '호장 반경이 너무 작아 중단', contact_blocked: '강제 변위 절점이 접촉에 막혀 중단' };
      const done = result.stageEnd.length;
      result.stageEnd.forEach((e, k) => {
        const stt = result.stageStatus[k];
        summary[tl('스텝 {n}', { n: k + 1 })] = `${STN[stt] ? tl(STN[stt]) : stt} · ${tl('프레임 {a}~{b}', { a: k ? result.stageEnd[k - 1] : 0, b: e })} · λ ${(+result.lam[e]).toPrecision(4)}`;
      });
      if (done < result.stages) notes.push(tl('스텝 {n} 에서 멈춰 이후 스텝은 계산하지 않았습니다', { n: done }));
    } else {
      if (mode === 'force') summary[tl('최종 하중 계수 λ')] = result.lam[L];
      summary[mode === 'force' ? tl('최종 하중 (N)') : tl('최종 반력 (N)')] = f.y[L];
      summary[tl('최대 반력/하중 (N)')] = Math.max(...f.y.map(Math.abs));
    }
    summary[tl('바 / 접힘 / 휨 에너지 (N·mm)')] = [result.US[L], result.UF[L], result.UB[L] + result.UE[L]];
    if (result.Wp[L]) summary[tl('소성 소산 (N·mm)')] = result.Wp[L];
    const ptop = plasticTop(res, L, 5);
    if (ptop.length) summary[tl('누적 소성 회전 상위 주름 (도)')] = ptop.map((q) => `${hingeName(res, q.j)} ${hingeKindName(res.model.hinges[q.j])} ${q.v.toFixed(1)}°`).join(', ');
    {
      const nb = res.model.bars.length;
      const off = L * stride + 2 * res.nd + 3 * nn + nb;
      let bm = 0, be = -1;
      for (let e = 0; e < nb; e++) if (frames[off + e] > bm) (bm = frames[off + e]), (be = e);
      if (be >= 0) summary[tl('바 PEEQ 최대')] = `${barName(res, be)} ${bm.toPrecision(3)}`;
    }
    res.values = { umax, fmax: Math.max(...f.y.map(Math.abs)), ffinal: f.y[L], energies: [result.US[L], result.UF[L], result.UB[L] + result.UE[L]], lam: mode === 'force' ? result.lam[L] : undefined };
    const retries = (result.notes || []).filter((q) => q === 'retry' || q === 'reduce_radius').length;
    const st = { completed: '완료', load_reached: '목표 하중 도달', max_increments: '최대 증분 도달', stop_criterion: '정지 조건', no_convergence: '수렴 실패로 중단', radius_underflow: '호장 반경이 너무 작아 중단', contact_blocked: '강제 변위 절점이 접촉에 막혀 중단' }[result.status];
    notes.push(tl('상태: {v}', { v: st ? tl(st) : result.status }));
    if (retries) notes.push(tl('증분 재시도 {n}회 (MERLIN2 방식 보폭 조절)', { n: retries }));
    if (S.spec.bh.contact && result.minDist && result.minDist[0] >= 0 && result.minDist[0] <= (S.spec.bh.gap || 0) * 1.0001) notes.push(tl('처음 형상에서 서로 다른 부품이 접촉 간격({g} mm) 이하로 붙어 있습니다. 누름판 등을 간격보다 조금 더 띄워 두세요', { g: S.spec.bh.gap }));
    if (result.status === 'contact_blocked' && S.spec.bh.contact) notes.push(tl('접촉 간격 {g} mm 로 해석했습니다. 막힌 곳이 더 접힐 수 없는 상태(겹겹이 납작해짐)가 아니라면, 간격이 작아 장벽이 가팔라서일 수 있으니 기하 접촉 아래 접촉 간격을 키워 다시 돌려 보세요', { g: +(S.spec.bh.gap || S.spec.sections['*'].thickness).toPrecision(4) }));
    if ((result.notes || []).includes('from_initial_state')) notes.push(tl('프리스트레스 상태(불러온 변형·내력·소성 이력)에서 시작. 그 상태의 하중은 고정 하중으로 유지'));
    if ((result.notes || []).includes('initial_state_mismatch')) notes.push(tl('불러온 상태의 절점·바·힌지 수가 지금 모델과 달라 처음 형상에서 시작했습니다'));
    const snaps = (result.notes || []).filter((q) => q === 'snap').length;
    if (snaps) notes.push(tl('하중 제어 스텝에서 극한점(스냅)을 만나 에너지 최소화로 다음 평형으로 넘긴 증분 {n}회', { n: snaps }));
    const emin = (result.notes || []).filter((q) => q === 'energy_min').length;
    if (emin) notes.push(tl('뉴턴이 수렴하지 않아 에너지 최소화로 넘긴 증분 {n}회 (접촉 해석)', { n: emin }));
  } else if (kind === 'modal') {
    summary[tl('모드 수')] = count;
    summary[tl('강체 모드')] = result.rigid;
    notes.push(result.useMass ? tl('질량 포함 고유진동수 (집중 질량: 패널 질량을 꼭짓점과 중심점에 균등 분배)') : tl('K 만의 고유값'));
    if (S.spec.prestress && S.prestress) notes.push(tl('프리스트레스 상태의 접선 강성(변형 형상 + 응력 강성 + 소성 이력)으로 계산'));
    if (S.spec.symmetry.length) notes.push(tl('대칭 조건이 있어 대칭 모드만 나옵니다'));
  } else {
    notes.push(tl('강체 패널 가정 (패널 휨 힌지를 구속으로 둠)'));
    if (result.mechModes) notes.push(tl('구동 주름이 없어 기구 모드(구속 야코비안의 영공간) {n}개를 보여 줍니다', { n: result.mechModes }));
    if (result.error) notes.push({ driver_not_found: tl('구동 주름을 찾지 못했습니다'), path_incompatible: tl('구동 목표까지 강체 접힘 경로가 이어지지 않아 중간에 멈췄습니다') }[result.error] || result.error);
  }
  if (result.dof) {
    const d = result.dof;
    summary[tl('기구 자유도 (강체 패널)')] = d.mechanisms;
    summary[tl('자기 응력 상태')] = d.selfStress;
    summary[tl('구속식 / 자유 자유도 / 계수')] = [d.constraints, d.freeDofs, d.rank];
  }
  if (result.cell) {
    const c = result.cell;
    if (c.found) {
      const curl = (c.generators || []).some((q) => q.angle > 0.5);
      summary[tl('단위 셀 자유도')] = c.dof;
      if (c.dofTrans >= 0) summary[tl('단위 셀 자유도 (평행 이동 반복만)')] = c.dofTrans;
      notes.push(tl('단위 셀 자유도: 모든 셀이 똑같이 접히는 균일 모드만 셉니다 (반복 방향 {n}개, {k}, 대칭 쌍 {p}개)', { n: c.generators.length, k: curl ? tl('셀 사이 회전 포함 (말림·원통)') : tl('평행 이동 반복'), p: c.pairs }));
      if (c.moved > 1e-6) notes.push(tl('입력 형상을 정확한 반복으로 다듬어 계산 (최대 이동 {v} mm)', { v: +c.moved.toPrecision(2) }));
      if (c.flat) notes.push(tl('평면 상태는 특이점이라 단위 셀 자유도도 크게 잡힙니다. 조금 접힌 형상으로 다시 해석하세요'));
    } else {
      notes.push({ no_period: tl('반복 단위 셀을 찾지 못했습니다. "주기 (40, 0), (0, 40)" 처럼 반복 벡터를 지정하거나, 반복이 보이는 형상을 넣어 주세요'), not_symmetric: tl('찾은 반복 방향으로 현재 형상이 반복되지 않습니다. 모든 셀이 똑같이 접힌 형상이나 평면 전개도를 넣어 주세요'), no_interior: tl('테두리에 닿지 않는 내부 꼭짓점이 없어 단위 셀을 찾을 수 없습니다') }[c.why] || tl('단위 셀 자유도를 계산하지 못했습니다'));
    }
  }
  if (kind === 'modal' && result.dof && result.dof.rigidRemoved === 0 && !result.useMass) notes.push(tl('K 의 0 고유값 수 = 강체 모드 + 기구 모드 (패널 휨·접힘 강성이 있으면 기구 모드는 작은 양수 고유값)'));
  summary.notes = notes;
  res.meta = { kind, solver: 'bh', frames: labels, fields, summary, mode, nInput: S.geo.nodes.length, mechModes: result.mechModes || 0, stageEnd: result.stageEnd || null };
}

function buildResult(kind, mode, model, result, frames, elapsed) {
  const nd = 3 * model.nodes.length;
  const nn = model.nodes.length;
  const stride = kind === 'static' ? result.stride : nd;
  const count = Math.floor(frames.length / stride);
  const res = { kind, mode, model, result, raw: frames, stride, nd, nn, count, elapsed };
  res.nodeArea = nodeAreas(model);
  buildMeta(res);
  return res;
}

function runWorker(kind, input) {
  return new Promise((resolveP, reject) => {
    if (S.worker) S.worker.terminate();
    const w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    S.worker = w;
    S.workerReject = reject;
    S.progress = { running: true, t0: performance.now(), stage: tl('모델 준비 중') };
    w.onmessage = (e) => {
      const d = e.data;
      if (d.type === 'progress') S.progress = { ...S.progress, ...d.status, elapsed: d.elapsed };
      else if (d.type === 'model') S.progress.stage = tl('해석 중 · 절점 {n} · 바 {b} · 힌지 {h}', { n: d.model.nodes.length, b: d.model.bars.length, h: d.model.hinges.length });
      else if (d.type === 'done') {
        S.progress = { running: false };
        w.terminate();
        S.worker = null;
        S.workerReject = null;
        resolveP(d);
      } else if (d.type === 'error') {
        S.progress = { running: false };
        w.terminate();
        S.worker = null;
        S.workerReject = null;
        reject(new Error(d.message));
      }
    };
    w.onerror = (e) => {
      S.progress = { running: false };
      reject(new Error(e.message || tl('계산 작업 오류')));
    };
    w.postMessage({ kind, input, chunk: 2 });
  });
}

function need() {
  if (!S.geo) throw new Error(tl('먼저 지오메트리를 불러오세요'));
}

export async function api(path, opts = {}) {
  const [p, qs] = path.split('?');
  const q = new URLSearchParams(qs || '');
  const body = opts.json;
  if (p === '/api/state') return state();
  if (p === '/api/examples') {
    const ex = await examples();
    const en = getLang() !== 'ko';
    return Object.entries(ex).map(([name, v]) => ({ name, title: (en && v.title_en) || v.title, note: (en && v.note_en) || v.note, prompts: (en && v.prompts_en) || v.prompts || [], file: v.file, group: (en && v.group_en) || v.group || '' }));
  }
  if (p.startsWith('/api/examples/')) {
    const name = p.split('/').pop();
    const ex = (await examples())[name];
    if (!ex) throw new Error(tl('예제가 없습니다'));
    const text = await (await fetch('examples/' + ex.file)).text();
    setModel(parseOBJ(text, ex.file));
    const ops = +q.get('preset') ? ex.ops : ex.ops.filter((o) => o.op === 'set_crease');
    if (ops.length) {
      const r = applyOps(S.spec, ops, S.geo);
      S.spec = r.spec;
      if (r.geo) S.geo = r.geo;
    }
    return state();
  }
  if (p === '/api/upload') {
    const { name, text } = opts.file;
    if (!/\.obj$/i.test(name)) throw new Error(tl('바-힌지 모델은 OBJ (삼각형·사각형 패널) 를 받습니다'));
    setModel(parseOBJ(text, name));
    return state();
  }
  if (p === '/api/ops') {
    need();
    const log = apply(body.ops);
    return { ...state(), log };
  }
  if (p === '/api/undo') {
    need();
    if (!S.undo.length) throw new Error(tl('되돌릴 내용이 없습니다'));
    const u = S.undo.pop();
    if (u.geo !== S.geo) S.result = null;
    S.spec = u.spec;
    S.geo = u.geo;
    S.stale = S.result !== null;
    return state();
  }
  if (p === '/api/reset') {
    stopWorker(tl('초기화로 해석을 중단했습니다'));
    S.gen += 1;
    S.geo = null;
    S.spec = null;
    S.result = null;
    return state();
  }
  if (p === '/api/chat') return chat(body.text, body.sel);
  if (p === '/api/solve') {
    need();
    const input = coreInput(S.spec, S.geo);
    const kind = input.analysis.type === 'modal' ? 'modal' : input.analysis.type === 'kinematic' ? 'kinematic' : 'static';
    input.spaces = spaceInputs(S.spec);
    if (S.spec.bh.cell) input.cell = S.spec.bh.cell_vectors ? { vectors: S.spec.bh.cell_vectors } : {};
    if (S.spec.prestress && S.prestress && kind !== 'kinematic') input.analysis.initial = S.prestress;
    const gen = S.gen;
    const d = await runWorker(kind, input);
    if (gen !== S.gen) throw new Error(tl('다른 모델을 불러와 해석을 중단했습니다'));
    if (kind === 'modal') d.result.useMass = input.analysis.useMass;
    S.result = buildResult(kind, input.analysis.type, d.model, d.result, d.frames, d.elapsed);
    if (kind === 'modal' && input.analysis.initial) S.result.prestress = input.analysis.initial.U;
    S.result.spaces = {};
    input.spaces.forEach((q, i) => (S.result.spaces[q.key] = d.result.spaces[i]));
    S.stale = false;
    S.solveTime = +d.elapsed.toFixed(2);
    return state();
  }
  if (p === '/api/progress') {
    const pr = S.progress;
    if (!pr.running) return { running: false };
    const el = (performance.now() - pr.t0) / 1000;
    const out = { running: true, elapsed: el, stage: pr.stage, inc: pr.icrm };
    if (pr.status !== undefined && pr.done === false) {
      const frac = pr.legs > 0 ? (pr.leg + Math.min(1, pr.dspmvd)) / pr.legs : Math.min(1, Math.abs(pr.lam));
      out.lam = Math.max(0, Math.min(1, frac));
      if (out.lam > 0.02) out.eta = (el * (1 - out.lam)) / out.lam;
    }
    return out;
  }
  if (p === '/api/cancel/solve') {
    if (S.worker) {
      stopWorker(tl('해석을 중단했습니다'));
      throw new Error(tl('해석을 중단했습니다'));
    }
    return {};
  }
  if (p === '/api/cancel/llm') {
    llm.cancel();
    return {};
  }
  if (p === '/api/creases') {
    need();
    return creases();
  }
  if (p === '/api/result/mesh') {
    const res = S.result;
    const m = res.model;
    const fe = new Map();
    for (const f of m.panels) for (let i = 0; i < f.length; i++) {
      const a = f[i], b = f[(i + 1) % f.length];
      fe.set(edgeKey(a, b), [a, b]);
    }
    const bars = m.bars && m.bars.length ? m.bars.map((b) => [b[0], b[1]]) : [...fe.values()];
    const U0 = res.kind === 'modal' && res.prestress ? res.prestress : null;
    const nodes = U0 && U0.length === 3 * m.nodes.length ? m.nodes.map((x, i) => [x[0] + U0[3 * i], x[1] + U0[3 * i + 1], x[2] + U0[3 * i + 2]]) : m.nodes;
    return { nodes, tris: m.tris, lines: [], fedges: bars, hedges: (m.hinges || []).map((h) => [h.n[0], h.n[1]]), nInput: S.geo.nodes.length, orig: m.orig };
  }
  if (p === '/api/result/frame') {
    const res = S.result;
    const i = +q.get('i');
    const field = q.get('field');
    const { U, vals, edge, edgeSet } = fieldValues(res, i, field);
    let lo = Infinity, hi = -Infinity;
    for (const v of vals) {
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
    if (res.kind === 'static' && (field.endsWith('Density') || field.startsWith('bar') || field.startsWith('peeq'))) {
      res._hi = res._hi || {};
      if (res._hi[field] === undefined) {
        let h = 0;
        for (let k = 0; k < res.count; k++) {
          const fv = fieldValues(res, k, field);
          for (const v of fv.edge || fv.vals) if (v !== null) h = Math.max(h, Math.abs(v));
        }
        res._hi[field] = h;
      }
      hi = res._hi[field];
      lo = field === 'barStress' ? -hi : 0;
    }
    let top = null;
    if (res.kind === 'static' && field.startsWith('peeq') && edge) {
      top = edge.map((v, q) => ({ q, v })).filter((o) => o.v !== null && o.v > 0 && o.v >= 0.01 * hi).sort((a, b) => b.v - a.v).slice(0, 5).map((o) => ({ q: o.q, v: o.v, name: field === 'peeqBar' ? barName(res, o.q) : hingeName(res, o.q) }));
    }
    return { U, values: Array.from(vals), edge: edge ? Array.from(edge) : null, edgeSet, top, min: lo, max: hi, label: res.meta.frames[i], time: res.kind === 'static' ? res.result.s[i] : 0 };
  }
  if (p === '/api/plots') return await plotList();
  if (p === '/api/relabel') {
    if (S.result) buildMeta(S.result);
    return true;
  }
  if (p === '/api/llm') {
    if (body) S.llm = llm.saveConfig({ ...S.llm, ...body });
    return { llm: llm.publicConfig(S.llm), status: await llm.status(S.llm) };
  }
  if (p === '/api/llm/test') return { test: await llm.test(S.llm) };
  if (p === '/api/export/spec') return S.spec.prestress && S.prestress ? { geometry: S.geo, spec: S.spec, state: S.prestress } : { geometry: S.geo, spec: S.spec };
  if (p === '/api/export/state') {
    need();
    if (!S.result || S.result.kind !== 'static' || !S.result.result.state) throw new Error(tl('저장할 정적 해석 결과가 없습니다'));
    const r = S.result;
    return { kind: 'bah-state', version: 1, geometry: S.geo, spec: S.spec, state: r.result.state, info: { source: S.geo.name, umax: r.values ? r.values.umax : null, lam: r.result.state.lam, stage: r.result.state.stage + 1, frames: r.count } };
  }
  if (p === '/api/import/state') {
    const d = body.json || body;
    if (!d || d.kind !== 'bah-state' || !d.state || !d.geometry) throw new Error(tl('상태 파일이 아닙니다'));
    const sp = clone(d.spec);
    const gone = new Set((sp.steps || []).flatMap((q) => q.release || []));
    const held = sp.bcs.concat(...(sp.steps || []).map((q) => q.bcs)).filter((b) => !gone.has(b.id));
    sp.bcs = held.map((b) => ({ ...b, value: 0, name: b.value ? tl('붙잡힘 ({v})', { v: b.name || b.id }) : b.name }));
    sp.loads = [];
    sp.steps = [];
    sp.edit_step = 1;
    sp.plots = [];
    sp.prestress = { source: (d.info && d.info.source) || d.geometry.name || '', umax: d.info ? d.info.umax : null, lam: d.info ? d.info.lam : null, stage: d.info ? d.info.stage : 1 };
    setModel(d.geometry, sp);
    S.prestress = d.state;
    return state();
  }
  if (p === '/api/import/spec') {
    setModel(body.geometry, body.spec);
    if (body.state && body.spec && body.spec.prestress) S.prestress = body.state;
    else if (S.spec.prestress) S.spec.prestress = null;
    return state();
  }
  throw new Error(tl('알 수 없는 요청: {v}', { v: p }));
}

function creases() {
  const g = S.geo;
  const pe = panelEdges(g);
  const marked = new Set((g.lines || []).map(([a, b]) => edgeKey(a, b)));
  const tol = S.spec.bh.tol || 3;
  const ang = new Map();
  let amax = 0;
  for (const [k, fl] of pe) {
    if (fl.length !== 2) continue;
    const [a, b] = k.split('-').map(Number);
    const f1 = g.panels[fl[0]], f2 = g.panels[fl[1]];
    let n1 = faceGeom(g.nodes, f1).n, n2 = faceGeom(g.nodes, f2).n;
    const dir = (f) => {
      const i = f.indexOf(a);
      return f[(i + 1) % f.length] === b;
    };
    if (dir(f1) === dir(f2)) n2 = n2.map((x) => -x);
    const c = Math.max(-1, Math.min(1, n1[0] * n2[0] + n1[1] * n2[1] + n1[2] * n2[2]));
    const d = (Math.acos(c) * 180) / Math.PI;
    ang.set(k, d);
    amax = Math.max(amax, d);
  }
  let note;
  const auto = new Map();
  if (marked.size) {
    for (const [k, d] of ang) auto.set(k, marked.has(k) || d >= tol ? 'fold' : 'bend');
    note = tl('OBJ 의 l(선)로 표시한 엣지와 꺾인 엣지는 접힘, 나머지는 휨으로 판정');
  } else if (ang.size && amax < tol) {
    for (const k of ang.keys()) auto.set(k, 'fold');
    note = tl('평평한 전개도라 내부 엣지를 모두 접힘으로 판정 (휨으로 바꿀 엣지는 직접 골라 주세요)');
  } else {
    for (const [k, d] of ang) auto.set(k, d >= tol ? 'fold' : 'bend');
    note = tl('꺾임 {v}도 이상은 접힘, 미만은 휨으로 판정', { v: tol });
  }
  const edges = [];
  for (const [k, fl] of pe) {
    const e = k.split('-').map(Number);
    const type = fl.length === 1 ? 'boundary' : S.spec.creases[k] || auto.get(k) || 'fold';
    edges.push({ edge: e, type, auto: fl.length === 1 ? 'boundary' : auto.get(k), angle: ang.get(k) ?? null });
  }
  return { edges, note };
}

async function chat(text, sel) {
  need();
  text = (text || '').trim();
  if (!text) throw new Error(tl('내용이 비어 있습니다'));
  const cfg = S.llm;
  const picked = sel && ((sel.points && sel.points.length) || (sel.segments && sel.segments.length)) ? sel : null;
  const ctx = { result: S.result, creaseSel: sel && sel.creases };
  const rr = rules.parse(text, S.geo, S.spec, picked, ctx);
  let ruleOk = rr.info.complete;
  if (ruleOk && rr.ops.length) {
    try {
      applyOps(S.spec, rr.ops, S.geo);
    } catch (e) {
      ruleOk = false;
      rr.reply += tl(' (적용 검사 실패: {v})', { v: e.message });
    }
  }
  const direct = ruleOk || (rr.info.ask && !rr.info.unknown) || rr.info.answered;
  const mode = cfg.mode;
  const useLlm = (mode === 'auto' || mode === 'llm' || (mode === 'rule_first' && !direct)) && llm.configured(cfg);
  if (mode === 'llm' && !llm.configured(cfg)) throw new Error(tl('LLM 이 설정되지 않았습니다. LLM 칸에 엔드포인트와 모델 이름을 넣어 주세요'));
  let ops = rr.ops, reply = rr.reply, engine = 'rule', note = '';
  if (useLlm) {
    try {
      const c = llm.context(S.geo, S.spec, S.result ? S.result.meta : null, picked);
      const r = await llm.ask(cfg, text, c, S.chat);
      try {
        applyOps(S.spec, r.ops, S.geo);
        ops = r.ops;
        reply = r.reply;
      } catch (e) {
        const r2 = await llm.ask(cfg, text, c, S.chat, e.message);
        ops = r2.ops;
        reply = r2.reply;
      }
      engine = 'llm';
    } catch (e) {
      if (e.name === 'AbortError') throw new Error(tl('LLM 요청을 중단했습니다'));
      if (mode === 'llm') throw new Error(tl('LLM 호출 실패: {v}', { v: e.message }));
      note = tl('LLM에 연결하지 못해 규칙 기반 해석 결과를 사용했습니다 ({v})', { v: String(e.message).slice(0, 120) });
    }
  } else if (mode === 'rule_first') note = ruleOk ? tl('규칙으로 바로 처리했습니다') : '';
  let error = null, log = [], action = null;
  if (engine === 'rule' && rr.info.undo) {
    if (S.undo.length) {
      const u = S.undo.pop();
      S.spec = u.spec;
      S.geo = u.geo;
      reply = tl('직전 상태로 되돌렸습니다.');
    } else reply = tl('되돌릴 내용이 없습니다.');
    ops = [];
  } else if (ops.length) {
    try {
      log = apply(ops);
    } catch (e) {
      error = e.message;
    }
  }
  if (engine === 'rule' && rr.info.run && !error && !rr.info.ask && !rr.info.unknown) action = 'solve';
  if (rr.info.view && engine === 'rule') action = action || 'view';
  S.chat.push({ role: 'user', content: text }, { role: 'assistant', content: JSON.stringify({ ops, reply }) });
  S.chat.splice(0, Math.max(0, S.chat.length - 12));
  return { ...state(), chat: { reply, ops, engine, model: engine === 'llm' ? cfg.model : null, note, error, log, action, view: rr.info.view || null } };
}
