// 백엔드(Code.gs)를 구글 없이 돌려보는 테스트.
// 시트를 흉내 내는 가짜 SpreadsheetApp 위에서 옮기기·이름 바꾸기·기록·옛 화면 호환을 확인한다.
//   node backend/test/run.mjs [스냅샷.json]
// 스냅샷은 GET action=all 응답(옛 백엔드 형식). 없으면 아래 합성 데이터를 쓴다.
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';

const here = new URL('.', import.meta.url).pathname;
const code = fs.readFileSync(here + '../Code.gs', 'utf8');

// ─── 가짜 시트 ──────────────────────────────────────────
// 시트처럼: "'"로 시작하면 글자로 저장(따옴표는 빠짐), 숫자처럼 생긴 글자는 숫자로 바뀐다.
function toCell(v) {
  if (typeof v === 'string') {
    if (v.startsWith("'")) return v.slice(1);
    if (v !== '' && /^-?\d+(\.\d+)?$/.test(v)) return Number(v);
    if (/^[=+]/.test(v)) return '#FORMULA:' + v;          // 수식으로 실행된 흔적
  }
  return v === undefined || v === null ? '' : v;
}
class Sheet {
  constructor(name, rows = []) { this.name = name; this.rows = rows.map(r => r.map(toCell)); this.maxCols = 26; this.frozen = 0; }
  width() { return Math.max(0, ...this.rows.map(r => r.length)); }
  getLastRow() { let n = this.rows.length; while (n && this.rows[n - 1].every(v => v === '')) n--; return n; }
  getLastColumn() { return this.width(); }
  getMaxColumns() { return this.maxCols; }
  insertColumnsAfter(_, n) { this.maxCols += n; }
  setFrozenRows(n) { this.frozen = n; }
  appendRow(vals) { this.rows.splice(this.getLastRow(), 0, vals.map(toCell)); }
  getDataRange() { const h = this.getLastRow(), w = this.width(); return this._range(1, 1, Math.max(h, 1), Math.max(w, 1)); }
  getRange(a, c, nr = 1, nc = 1) {
    if (typeof a === 'string') { const m = a.match(/^([A-Z])(\d+)$/); return this._range(+m[2], m[1].charCodeAt(0) - 64, 1, 1); }
    return this._range(a, c, nr, nc);
  }
  _range(r0, c0, nr, nc) {
    const sh = this;
    if (c0 + nc - 1 > sh.maxCols) throw new Error(`범위가 시트 열 수(${sh.maxCols})를 넘음`);
    const cell = (r, c) => (sh.rows[r] || [])[c] ?? '';
    const put = (r, c, v) => { while (sh.rows.length <= r) sh.rows.push([]); const row = sh.rows[r]; while (row.length <= c) row.push(''); row[c] = toCell(v); };
    return {
      getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => cell(r0 - 1 + i, c0 - 1 + j))),
      getValue: () => cell(r0 - 1, c0 - 1),
      setValues: vals => { if (vals.length !== nr || vals.some(r => r.length !== nc)) throw new Error('setValues 크기 불일치'); vals.forEach((row, i) => row.forEach((v, j) => put(r0 - 1 + i, c0 - 1 + j, v))); },
      setValue: v => put(r0 - 1, c0 - 1, v),
      clearContent: () => { for (let i = 0; i < nr; i++) for (let j = 0; j < nc; j++) put(r0 - 1 + i, c0 - 1 + j, ''); },
    };
  }
}
function makeSpreadsheet(sheets) {
  return {
    getSheetByName: n => sheets[n] || null,
    insertSheet: n => (sheets[n] = new Sheet(n)),
  };
}

// ─── 데이터 준비 ────────────────────────────────────────
const snapPath = process.argv[2];
const snap = snapPath ? JSON.parse(fs.readFileSync(snapPath, 'utf8')) : {
  settings: {
    operators: ['홍길동', '김철수'],
    models: { MCU: ['A40', 'C3Pro'], PC: ['NotePC', 'NUC11'], SMPS: ['UHP-350-5'], PCB: ['0012'], HARNESS: ['122'] },
    minStock: { A40: 0, NotePC: 0 }, hiddenItems: ['HARNESS:122'], itemNotes: { 'PC:NotePC': '출장 대여용' },
  },
  records: [
    { ts: '2026-10-01T01:00:00.000Z', operator: '홍길동', type: 'in', category: 'PC', model: 'NotePC', qty: 3, memo: '신규', id: 1, serial: '' },
    { ts: '2026-10-02T01:00:00.000Z', operator: '김철수', type: 'out', category: 'PC', model: 'NotePC', qty: 1, memo: '평가', id: 2, serial: '' },
    { ts: '2026-10-03T01:00:00.000Z', operator: '홍길동', type: 'in', category: 'MCU', model: 'C3Pro', qty: 2, memo: 2505300020, id: 3, serial: 'C3Pro2505300020' },
    { ts: '2026-10-04T01:00:00.000Z', operator: '홍길동', type: '입고', category: 'PCB', model: 'OldBoard', qty: 4, memo: '', id: 4, serial: '' },
  ],
};
const fromV3 = Array.isArray(snap.items);   // v3 백엔드 응답이면 이미 품목 시트·J열이 있는 상태에서 시작
const ledgerHead = ['타임스탬프', '담당자', '구분', '카테고리', '모델', '수량', '메모', 'id', '시리얼'].concat(fromV3 ? ['품목ID'] : []);
const ledgerRows = [ledgerHead]
  .concat(snap.records.slice().reverse().map(r => [r.ts, r.operator, r.type, r.category, String(r.model), r.qty, r.memo, r.id, r.serial].concat(fromV3 ? [r.itemId] : [])));
// 옛 백엔드가 계산했던 재고 (v3는 품목ID별, 그 전은 카테고리:이름별 입·출고 합)
const keyOf = r => fromV3 ? r.itemId : r.category + ':' + r.model;
const oldStock = {};
snap.records.forEach(r => {
  const k = keyOf(r), t = r.type === '입고' ? 'in' : r.type === '출고' ? 'out' : r.type;
  oldStock[k] = oldStock[k] || { in: 0, out: 0 };
  oldStock[k][t] += r.qty;
});

const sheets = {
  '설정': new Sheet('설정', [['settings_json'], [JSON.stringify(fromV3 ? { ...snap.settings, schemaVersion: 3 } : snap.settings)]]),
  '입출고원장': new Sheet('입출고원장', ledgerRows),
  '재고현황': new Sheet('재고현황', [['카테고리', '모델명', '총입고', '총출고', '현재고', '최소기준', '상태']]),
};
if (fromV3) sheets['품목'] = new Sheet('품목', [['id', '카테고리', '모델명', '최소재고', '메모', '숨김', '사용', '옛이름', '수정']]
  .concat(snap.items.map(i => [i.id, i.category, "'" + i.name, i.minStock ?? '', i.note ? "'" + i.note : '', i.hidden, i.active, i.aliases.length ? JSON.stringify(i.aliases) : '', ''])));
const ctx = {
  SpreadsheetApp: { getActiveSpreadsheet: () => makeSpreadsheet(sheets) },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
  Utilities: { getUuid: () => crypto.randomUUID() },
  ContentService: { createTextOutput: t => ({ text: t, setMimeType() { return this; } }), MimeType: { JSON: 'json' } },
  Logger: { log() {} },
  console,
};
vm.createContext(ctx);
vm.runInContext(code, ctx);

const TOKEN = 'TEAM_SECRET_2024';
const get  = (p = {}) => JSON.parse(ctx.doGet({ parameter: { token: TOKEN, ...p } }).text);
const post = body => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ token: TOKEN, ...body }) } }).text);

// ─── 검사 ───────────────────────────────────────────────
let fail = 0, pass = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log('  통과 ' + msg); } else { fail++; console.log('  실패 ' + msg); } };
const ledger = () => sheets['입출고원장'].rows;

console.log(`1. 첫 조회 때 자동 옮기기 (${fromV3 ? 'v3 → v4' : 'v2 → v4'})`);
let d = get();
ok(d.status === 'ok' && d.apiVersion === 4, 'apiVersion 4 응답');
const modelCount = Object.values(snap.settings.models).flat().length;
ok(d.items.filter(i => i.active).length === modelCount, `사용 중 품목 수 = 설정 모델 수 (${modelCount})`);
ok(ledger().slice(1).every(r => r[3] === '' || String(r[9] || '').startsWith('it_')), '원장 J열이 전부 품목ID로 채워짐');
ok(ledger()[0][9] === '품목ID', '원장 J1 머리글');
const stockBy = k => d.stock.find(s => (fromV3 ? s.itemId : s.category + ':' + s.model) === k);
const mism = Object.entries(oldStock).filter(([k, v]) => { const s = stockBy(k); return !s || s.inQty !== v.in || s.outQty !== v.out; });
ok(mism.length === 0, `옮긴 뒤 재고 합계가 옛 계산과 모두 일치 (${Object.keys(oldStock).length}종)` + (mism.length ? ' 불일치: ' + mism.map(m => m[0]).join(', ') : ''));
const ms = snap.settings.minStock || {};
ok(d.items.every(i => (ms[i.name] === undefined ? i.minStock === null : i.minStock === Number(ms[i.name]))), '최소재고 이전 (값 있음=그 값, 없음=기본값)');
ok(d.stock.every(s => { const it = d.items.find(i => i.id === s.itemId); return it && s.minQty === (it.minStock ?? 5); }), '재고현황 최소기준 = 품목 최소재고 또는 기본 5');
const notes = snap.settings.itemNotes || {}, hidden = new Set(snap.settings.hiddenItems || []);
ok(d.items.every(i => i.note === (notes[i.category + ':' + i.name] || '') && i.hidden === hidden.has(i.category + ':' + i.name)), '메모·숨김 이전');
ok(sheets['설정'].rows[1][0].includes('"schemaVersion":4'), '설정에 schemaVersion 4 기록');
ok(d.items.every(i => i.stage === 'dev'), '기존 품목은 전부 개발');
ok(sheets['품목'].rows.slice(1).filter(r => r[0]).every(r => r[9] === '개발') && sheets['품목'].rows[0][9] === '구분', '품목 시트 J열(구분) 전부 개발');
ok(ledger().slice(1).every(r => r[3] === '' || r[10] === '개발') && ledger()[0][10] === '구분', '원장 K열(구분) 전부 개발');
ok(sheets['재고현황'].rows.slice(1).filter(r => r[0]).every(r => r[8] === '개발'), '재고현황 I열(구분) 전부 개발');
ok(d.stock.every(s => s.stage === 'dev') && d.records.every(r => r.stage === 'dev'), '응답의 재고·기록 구분도 개발');
ok(d.records.every(r => r.itemId), '조회 기록마다 itemId 있음');
const legacy = d.settings;
ok(JSON.stringify(legacy.models[Object.keys(snap.settings.models)[0]]) === JSON.stringify(snap.settings.models[Object.keys(snap.settings.models)[0]]), '옛 화면용 settings.models 모양 유지');

console.log('2. 다시 옮겨도 그대로 (여러 번 실행 안전)');
const idsBefore = JSON.stringify(d.items.map(i => i.id));
ctx.migrateToV3();
ok(JSON.stringify(get().items.map(i => i.id)) === idsBefore, '품목 ID 그대로');

console.log('3. 이름 바꾸기 → 재고·이력이 따라감');
const target = d.stock.filter(s => s.inQty + s.outQty > 0).sort((a, b) => (b.inQty + b.outQty) - (a.inQty + a.outQty))[0];
const before = { ...target };
let r = post({ action: 'saveItems', changes: [{ op: 'update', id: target.itemId, name: target.model + '_새이름' }] });
ok(r.status === 'ok', `${before.model} → ${before.model}_새이름 저장`);
d = get();
const after = d.stock.find(s => s.itemId === before.itemId);
ok(after && after.model === before.model + '_새이름' && after.qty === before.qty && after.inQty === before.inQty, `재고 그대로 따라감 (현재고 ${before.qty})`);
ok(!d.stock.some(s => s.model === before.model && s.category === before.category), '옛 이름으로 된 빈 품목이 생기지 않음');
const it = d.items.find(i => i.id === before.itemId);
ok(it.aliases.includes(before.model), '옛 이름이 aliases에 보관됨');
const hist = get({ action: 'itemHistory', itemId: before.itemId });
ok(hist.records.length === snap.records.filter(x => fromV3 ? x.itemId === before.itemId : (x.category === before.category && String(x.model) === before.model)).length, `전체 이력 ${hist.records.length}건 그대로`);
ok(hist.records.every(x => x.model === before.model || (fromV3 && snap.records.some(y => y.id === x.id && y.model === x.model))), '이력의 당시 이름은 보존');

console.log('4. 옛 화면이 옛 이름으로 기록해도 같은 품목으로 들어감');
const rowsBefore = ledger().length;
r = post({ type: 'in', operator: '테스트', category: before.category, model: before.model, qty: 2, memo: '=1+1', serial: '0012' });
ok(r.status === 'ok', '옛 이름으로 입고 2개');
ok(get().stock.find(s => s.itemId === before.itemId).qty === before.qty + 2, '현재고 +2');
const last = ledger()[ledger().length - 1];
ok(last[4] === before.model + '_새이름' && last[9] === before.itemId, '원장엔 현재 이름 + 품목ID로 기록');
ok(last[6] === '=1+1' && last[8] === '0012', '메모 수식 차단(글자로), 시리얼 앞자리 0 보존');

console.log('5. 잘못된 요청은 아무것도 남기지 않음');
const n0 = ledger().length;
ok(post({ type: 'in', category: 'PC', model: '없는모델', qty: 1 }).status === 'error', '없는 품목 기록 → 오류');
ok(post({ type: 'in', itemId: before.itemId, qty: 0 }).status === 'error', '수량 0 → 오류');
ok(post({ action: 'saveNote', key: 'PC:x', text: 'y' }).status === 'error', '모르는 요청 → 오류');
ok(ledger().length === n0, '원장 행 수 변화 없음');
const other = d.items.find(i => i.active && i.category === it.category && i.id !== it.id);
if (other) {
  const snapItems = JSON.stringify(sheets['품목'].rows);
  r = post({ action: 'saveItems', changes: [{ op: 'update', id: other.id, minStock: 7 }, { op: 'update', id: other.id, name: it.name.toUpperCase() }] });
  ok(r.status === 'error' && JSON.stringify(sheets['품목'].rows) === snapItems, '이름 중복(대소문자 무시)이면 묶음 전체 취소');
}

console.log('6. 추가·삭제·복구');
r = post({ action: 'saveItems', changes: [{ op: 'add', category: 'PC', name: '신규PC', minStock: 2 }] });
const added = r.items.find(i => i.name === '신규PC');
ok(added && added.active && added.minStock === 2, '추가');
ok(get().stock.some(s => s.itemId === added.id && s.qty === 0 && s.minQty === 2), '재고현황에 0개로 나타남');
r = post({ action: 'saveItems', changes: [{ op: 'update', id: before.itemId, active: false }] });
d = get();
ok(!d.settings.models[before.category].includes(it.name), '삭제하면 옛 화면 모델 목록에서 빠짐');
ok(d.stock.some(s => s.itemId === before.itemId), '삭제해도 기록이 있으면 재고현황에 남음');
post({ action: 'saveItems', changes: [{ op: 'update', id: before.itemId, active: true }] });
ok(get().items.find(i => i.id === before.itemId).active, '복구');

console.log('7. 옛 화면의 설정 저장(전체 상태) → 아무것도 안 바뀌어야 함');
d = get();
const itemsSnap = JSON.stringify(d.items), stockSnap = JSON.stringify(d.stock);
r = post({ action: 'saveSettings', settings: d.settings });
const d2 = get();
ok(r.status === 'ok' && JSON.stringify(d2.items) === itemsSnap && JSON.stringify(d2.stock) === stockSnap, '받은 설정을 그대로 되돌려 저장하면 품목·재고 변화 없음');

console.log('8. 시트에 직접 입력한 행(J열 없음, 처음 보는 이름)');
sheets['입출고원장'].rows.push(['2026-10-10T00:00:00.000Z', '수기', '입고', 'SMPS', '수기모델', 5, '', 99, '']);
post({ type: 'in', itemId: added.id, qty: 1 });          // 아무 쓰기나 하면 재계산된다
d = get();
const manual = d.items.find(i => i.name === '수기모델');
ok(manual && !manual.active, '처음 보는 이름은 "사용 안 함" 품목으로 생성');
ok(d.stock.some(s => s.itemId === manual.id && s.qty === 5), '그 재고 5개가 재고현황에 잡힘');
ok(manual.stage === 'dev', 'K열 없는 수기 행은 개발로 연결');

console.log('9. 품목 시트에서 행을 손으로 지운 경우');
const victim = d.items.find(i => i.id === added.id);
sheets['품목'].rows = sheets['품목'].rows.filter(row => row[0] !== victim.id);
post({ type: 'in', itemId: d.items.find(i => i.active && i.id !== victim.id).id, qty: 1 });
d = get();
ok(d.items.some(i => i.name === '신규PC') && d.stock.some(s => s.model === '신규PC' && s.qty === 1), '기록은 이름으로 다시 연결돼 재고 유지');

console.log('10. 양산 품목 등록 — 같은 이름의 개발 품목과 별개');
d = get();
const devItem = d.items.find(i => i.active && i.stage === 'dev' && d.stock.some(s => s.itemId === i.id && s.qty > 0));
const devQty0 = d.stock.find(s => s.itemId === devItem.id).qty;
r = post({ action: 'saveItems', changes: [{ op: 'add', stage: 'mass', category: devItem.category, name: devItem.name, minStock: 3 }] });
ok(r.status === 'ok', `양산 "${devItem.name}" 등록 (개발에 같은 이름 있음)`);
const massItem = r.items.find(i => i.stage === 'mass' && i.name === devItem.name);
ok(massItem && massItem.id !== devItem.id && massItem.minStock === 3, '별도 품목ID·최소재고');
d = get();
ok(d.stock.find(s => s.itemId === massItem.id)?.qty === 0 && d.stock.find(s => s.itemId === massItem.id)?.stage === 'mass', '양산 재고 0으로 따로 잡힘');
ok(sheets['품목'].rows.some(row => row[0] === massItem.id && row[9] === '양산'), '품목 시트 J열 = 양산');

console.log('11. 입고·출고가 구분별 재고에만 반영');
r = post({ type: 'in', operator: '시험', itemId: massItem.id, category: massItem.category, model: massItem.name, qty: 5 });
ok(r.status === 'ok', '양산 입고 5');
r = post({ type: 'out', operator: '시험', itemId: massItem.id, category: massItem.category, model: massItem.name, qty: 2 });
ok(r.status === 'ok', '양산 출고 2');
d = get();
ok(d.stock.find(s => s.itemId === massItem.id).qty === 3, '양산 현재고 3');
ok(d.stock.find(s => s.itemId === devItem.id).qty === devQty0, `개발 현재고 그대로 (${devQty0})`);
const massRows = ledger().filter(row => row[9] === massItem.id);
ok(massRows.length === 2 && massRows.every(row => row[10] === '양산'), '원장 K열 = 양산');
const mh = get({ action: 'itemHistory', itemId: massItem.id });
ok(mh.records.length === 2 && mh.records.every(x => x.stage === 'mass'), '양산 이력 2건만, 구분 mass');
ok(get().records.slice(0, 2).every(x => x.stage === 'mass' && x.itemId === massItem.id), '최근 기록에 구분 표시');

console.log('12. 옛 방식(이름) 기록은 개발 품목으로만');
r = post({ type: 'in', operator: '옛화면', category: devItem.category, model: devItem.name, qty: 1 });
d = get();
ok(r.status === 'ok' && d.stock.find(s => s.itemId === devItem.id).qty === devQty0 + 1 && d.stock.find(s => s.itemId === massItem.id).qty === 3, '이름만 보낸 기록 → 개발 +1, 양산 그대로');
ok(get({ action: 'itemHistory', category: devItem.category, model: devItem.name }).records.every(x => x.itemId === devItem.id), '옛 방식 이력 조회도 개발 품목');

console.log('13. 중복·구분 변경 막기');
let snapItems = JSON.stringify(sheets['품목'].rows);
r = post({ action: 'saveItems', changes: [{ op: 'update', id: massItem.id, minStock: 9 }, { op: 'add', stage: 'mass', category: massItem.category, name: massItem.name.toLowerCase() === massItem.name ? massItem.name.toUpperCase() : massItem.name.toLowerCase() }] });
ok(r.status === 'error' && JSON.stringify(sheets['품목'].rows) === snapItems, '양산 안에서 이름 중복(대소문자 무시) → 묶음 전체 취소');
r = post({ action: 'saveItems', changes: [{ op: 'update', id: massItem.id, stage: 'dev' }] });
ok(r.status === 'error' && /바꿀 수 없/.test(r.msg) && JSON.stringify(sheets['품목'].rows) === snapItems, '구분 변경 → 오류, 변화 없음');
r = post({ action: 'saveItems', changes: [{ op: 'add', stage: 'xx', category: 'PC', name: '아무거나' }] });
ok(r.status === 'error', '잘못된 구분 값 → 오류');
r = post({ action: 'saveItems', changes: [{ op: 'update', id: massItem.id, stage: 'mass', minStock: 4 }] });
ok(r.status === 'ok' && r.items.find(i => i.id === massItem.id).minStock === 4, '같은 구분을 다시 보내는 건 허용');

console.log('14. 이름 바꾸기·삭제가 다른 구분에 영향 없음');
r = post({ action: 'saveItems', changes: [{ op: 'update', id: massItem.id, name: massItem.name + '-M' }] });
d = get();
ok(r.status === 'ok' && d.items.find(i => i.id === devItem.id).name === devItem.name && !d.items.find(i => i.id === devItem.id).aliases.includes(devItem.name + '-M'), '양산 이름 변경 → 개발 품목 그대로');
ok(d.items.find(i => i.id === massItem.id).aliases.includes(devItem.name), '옛 이름은 양산 품목에만 보관');
post({ action: 'saveItems', changes: [{ op: 'update', id: massItem.id, active: false }] });
d = get();
ok(d.items.find(i => i.id === devItem.id).active && d.stock.some(s => s.itemId === massItem.id && s.qty === 3), '양산 삭제 → 개발 그대로, 양산 재고는 남음');
post({ action: 'saveItems', changes: [{ op: 'update', id: massItem.id, active: true }] });

console.log('15. 옛 화면 호환: 설정에는 개발 품목만');
d = get();
ok(!Object.values(d.settings.models).flat().includes(massItem.name + '-M'), '옛 화면 모델 목록에 양산 없음');
const itemsBefore15 = JSON.stringify(d.items);
r = post({ action: 'saveSettings', settings: d.settings });
ok(r.status === 'ok' && JSON.stringify(get().items) === itemsBefore15, '옛 화면 설정 저장 → 양산 포함 아무것도 안 바뀜');
r = post({ action: 'saveItems', changes: [{ op: 'add', category: 'PC', name: '구분없이추가' }] });
ok(r.status === 'ok' && r.items.find(i => i.name === '구분없이추가').stage === 'dev', 'stage 없이 추가(v3 화면) → 개발');

console.log('16. 시트에 직접 쓴 양산 행 (J열 없음, K열=양산)');
sheets['입출고원장'].rows.push(['2026-11-01T00:00:00.000Z', '수기', '입고', 'SMPS', '수기양산', 7, '', 98, '', '', '양산']);
post({ type: 'in', itemId: devItem.id, qty: 1 });
d = get();
const manualMass = d.items.find(i => i.name === '수기양산');
ok(manualMass && manualMass.stage === 'mass' && !manualMass.active, '처음 보는 이름 → "사용 안 함" 양산 품목 생성');
ok(d.stock.some(s => s.itemId === manualMass.id && s.qty === 7 && s.stage === 'mass'), '그 재고 7개가 양산으로 잡힘');

console.log('17. v4 옮기기 다시 실행해도 그대로');
const before17 = JSON.stringify(get().items.map(i => [i.id, i.stage, i.name]));
ctx.migrateToV4();
ok(JSON.stringify(get().items.map(i => [i.id, i.stage, i.name])) === before17, '품목 ID·구분·이름 그대로');

console.log(`\n결과: 통과 ${pass} / 실패 ${fail}`);
process.exit(fail ? 1 : 0);
