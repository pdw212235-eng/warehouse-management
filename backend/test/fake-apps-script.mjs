// 구글 없이 Code.gs를 돌리는 가짜 Apps Script 환경. 시험(run.mjs)과 로컬 가짜 서버(server.mjs)가 함께 쓴다.
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';

const here = new URL('.', import.meta.url).pathname;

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


// 합성 데이터 (스냅샷을 안 줬을 때)
export const SAMPLE = {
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

// snap: GET action=all 응답(v3면 품목 시트·J열까지 있는 상태로, 그 전이면 옛 형식으로 시작)
export function createBackend(snap = SAMPLE) {
  const code = fs.readFileSync(here + '../Code.gs', 'utf8');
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
  // 기본은 v4 화면처럼 client=4 를 붙인다. 옛 화면(v3) 흉내는 legacyGet / legacyPost
  const get  = (p = {}) => JSON.parse(ctx.doGet({ parameter: { token: TOKEN, client: '4', ...p } }).text);
  const post = body => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ token: TOKEN, client: 4, ...body }) } }).text);
  const legacyGet  = (p = {}) => JSON.parse(ctx.doGet({ parameter: { token: TOKEN, ...p } }).text);
  const legacyPost = body => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ token: TOKEN, ...body }) } }).text);

  return { sheets, ctx, get, post, legacyGet, legacyPost, fromV3, oldStock, keyOf, TOKEN };
}
