const CONFIG = {
  SECRET_TOKEN: 'TEAM_SECRET_2024',
  MIN_STOCK: 5,                 // 설정에 최소재고가 없는 모델에 적용되는 기본값
  SHEET_LEDGER:   '입출고원장',
  SHEET_STOCK:    '재고현황',
  SHEET_SETTINGS: '설정',
  API_VERSION: 2,               // 화면이 새 요청(saveNote 등)을 써도 되는지 판단하는 값
  RECORD_LIMIT: 200,            // action=all 이 내려주는 최근 기록 수
  CATEGORIES: ['MCU', 'PC', 'SMPS', 'PCB', 'HARNESS'],
  SETTINGS_MAX_CHARS: 45000,    // 시트 셀 한도(5만자)보다 조금 작게
};

// 입출고원장 열 위치 (A~I). 읽기·쓰기 모두 위치로 접근하므로 시트 열 순서를 바꾸면 안 된다.
// A 타임스탬프 | B 담당자 | C 구분 | D 카테고리 | E 모델 | F 수량 | G 메모 | H id | I 시리얼

// ─── GET 핸들러 ─────────────────────────────────────────
function doGet(e) {
  try {
    if (e.parameter.token !== CONFIG.SECRET_TOKEN)
      return jsonRes({ status: 'error', msg: '인증 실패' });

    // 품목 하나의 전체 이력 (최근 200건 제한 없음)
    if (e.parameter.action === 'itemHistory') {
      const category = String(e.parameter.category || '');
      const model    = String(e.parameter.model || '');
      if (!category || !model) return jsonRes({ status: 'error', msg: '카테고리와 모델이 필요합니다' });
      return jsonRes({ status: 'ok', apiVersion: CONFIG.API_VERSION,
                       records: getRecords({ category, model }) });
    }

    const settings = loadSettings();
    const records  = getRecords({ limit: CONFIG.RECORD_LIMIT });
    const stock    = getStock();
    return jsonRes({ status: 'ok', apiVersion: CONFIG.API_VERSION, settings, records, stock });

  } catch(err) {
    return jsonRes({ status: 'error', msg: err.message });
  }
}

// ─── POST 핸들러 ────────────────────────────────────────
function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents);
    if (body.token !== CONFIG.SECRET_TOKEN)
      return jsonRes({ status: 'error', msg: '인증 실패' });

    // 쓰기는 한 번에 하나씩 — 동시에 저장하면 재고현황 재계산·설정이 서로 덮어쓴다
    return withLock(() => {
      switch (body.action) {
        case 'saveSettings':
          saveSettings(body.settings);
          return jsonRes({ status: 'ok' });

        case 'saveNote':
          return jsonRes({ status: 'ok', itemNotes: saveNote(body.key, body.text) });

        case 'setHidden':
          return jsonRes({ status: 'ok', hiddenItems: setHidden(body.key, body.hidden) });

        case undefined:
        case null:
        case '':
        case 'addRecord':
          // 기본: 입출고 기록 추가 (옛 화면은 action 없이 보낸다)
          addRecord(body);
          refreshStockSheet();
          return jsonRes({ status: 'ok' });

        default:
          // 예전엔 모르는 요청도 기록으로 들어가 빈 행이 생겼다
          throw new Error('알 수 없는 요청: ' + body.action);
      }
    });

  } catch(err) {
    return jsonRes({ status: 'error', msg: err.message });
  }
}

function withLock(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) throw new Error('다른 저장이 진행 중입니다. 잠시 후 다시 시도하세요');
  try { return fn(); } finally { lock.releaseLock(); }
}

// ─── 입출고 기록 추가 ────────────────────────────────────
function addRecord(body) {
  const type = normalizeType(body.type);
  if (type !== 'in' && type !== 'out') throw new Error('입출고 구분이 올바르지 않습니다');

  const qty = Number(body.qty);
  if (!Number.isInteger(qty) || qty < 1) throw new Error('수량은 1 이상의 정수여야 합니다');

  const category = String(body.category || '').trim();
  const model    = String(body.model || '').trim();
  if (!category || !model) throw new Error('카테고리와 모델이 필요합니다');

  const sheet = SpreadsheetApp.getActiveSpreadsheet()
                              .getSheetByName(CONFIG.SHEET_LEDGER);
  sheet.appendRow([
    body.ts || new Date().toISOString(),
    safeText(body.operator),
    type,
    safeText(category),
    safeText(model),
    qty,
    forceText(body.memo),
    body.id || Date.now(),
    forceText(body.serial),   // I열: 시리얼번호
  ]);
}

function normalizeType(t) {
  if (t === '입고') return 'in';
  if (t === '출고') return 'out';
  return String(t || '').toLowerCase();
}

// = + - @ 로 시작하면 시트가 수식으로 실행한다 → 앞에 ' 를 붙여 글자로 고정
function safeText(v) {
  const s = String(v ?? '').trim();
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

// 메모·시리얼은 항상 글자로 저장 (숫자만 있으면 시트가 숫자로 바꿔 앞자리 0이 사라지거나 지수 표기가 됨)
function forceText(v) {
  const s = String(v ?? '').trim();
  return s ? "'" + s : '';
}

// ─── 기록 조회 (최신순) ─────────────────────────────────
// filter: { limit } 또는 { category, model } (품목 지정 시 개수 제한 없음)
function getRecords(filter) {
  filter = filter || {};
  const sheet = SpreadsheetApp.getActiveSpreadsheet()
                              .getSheetByName(CONFIG.SHEET_LEDGER);
  const data = sheet.getDataRange().getValues();
  if (data.length <= 1) return [];

  const start = String(data[0][0]).includes('타임스탬프') ? 1 : 0;
  const byItem = filter.category && filter.model;
  const result = [];

  for (let i = data.length - 1; i >= start; i--) {
    const r = data[i];
    if (!r[0]) continue;
    if (byItem && (String(r[3]) !== filter.category || String(r[4]) !== filter.model)) continue;
    result.push(rowToRecord(r));
    if (!byItem && filter.limit && result.length >= filter.limit) break;
  }
  return result;
}

function rowToRecord(r) {
  return {
    ts:       r[0] instanceof Date ? r[0].toISOString() : r[0],
    operator: r[1] || '',
    type:     r[2] || '',
    category: r[3] || '',
    model:    r[4] || '',
    qty:      Number(r[5]) || 0,
    memo:     r[6] || '',
    id:       r[7] || '',
    serial:   r[8] || '',
  };
}

// ─── 재고현황 조회 ───────────────────────────────────────
function getStock() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet()
                              .getSheetByName(CONFIG.SHEET_STOCK);
  const data = sheet.getDataRange().getValues();
  if (data.length <= 1) return [];

  const start = isNaN(data[0][2]) ? 1 : 0;
  const result = [];

  for (let i = start; i < data.length; i++) {
    const r = data[i];
    if (!r[0] || !r[1]) continue;
    result.push({
      category: r[0] || '',
      model:    r[1] || '',
      inQty:    Number(r[2]) || 0,
      outQty:   Number(r[3]) || 0,
      qty:      Number(r[4]) || 0,
      minQty:   Number(r[5]) || 0,
      status:   r[6] || '',
    });
  }
  return result;
}

// ─── 재고현황 시트 재계산 ────────────────────────────────
function refreshStockSheet() {
  const ss       = SpreadsheetApp.getActiveSpreadsheet();
  const ledger   = ss.getSheetByName(CONFIG.SHEET_LEDGER);
  const stockSh  = ss.getSheetByName(CONFIG.SHEET_STOCK);
  const settings = loadSettings();
  const minStock = settings.minStock || {};

  const ledData = ledger.getDataRange().getValues();
  const start   = String(ledData[0][0]).includes('타임스탬프') ? 1 : 0;

  const inMap  = {}, outMap = {}, catMap = {};

  for (let i = start; i < ledData.length; i++) {
    const r = ledData[i];
    if (!r[3] || !r[4]) continue;
    const key = r[3] + '||' + r[4];
    catMap[key] = r[3];
    const qty  = Number(r[5]) || 0;
    const type = normalizeType(r[2]);   // 시트에 직접 입력한 '입고'/'출고'도 인식

    if (type === 'in')       inMap[key]  = (inMap[key]  || 0) + qty;
    else if (type === 'out') outMap[key] = (outMap[key] || 0) + qty;
  }

  // 입출고 기록 없어도 settings 모델 목록에 있으면 포함
  const allModels = settings.models || {};
  Object.entries(allModels).forEach(([cat, mList]) => {
    (mList || []).forEach(model => {
      const key = cat + '||' + model;
      if (!catMap[key]) catMap[key] = cat;
    });
  });

  // 목록에 없는 카테고리는 맨 뒤로
  const catRank = cat => { const i = CONFIG.CATEGORIES.indexOf(cat); return i < 0 ? 999 : i; };
  const keys = Object.keys(catMap).sort((a, b) => {
    const ia = catRank(catMap[a]);
    const ib = catRank(catMap[b]);
    return ia !== ib ? ia - ib : a.localeCompare(b);
  });

  const rows = [['카테고리', '모델명', '총입고', '총출고', '현재고', '최소기준', '상태']];
  keys.forEach(key => {
    const [cat, model] = key.split('||');
    const inQ   = inMap[key]  || 0;
    const outQ  = outMap[key] || 0;
    const cur   = inQ - outQ;
    const minQ  = minStock[model] !== undefined ? minStock[model] : CONFIG.MIN_STOCK;
    rows.push([cat, model, inQ, outQ, cur, minQ, cur <= minQ ? '부족' : '정상']);
  });

  // 지우고 쓰면 그 사이 조회가 빈 재고를 받는다 → 덮어쓴 뒤 남는 아래쪽 행만 지운다
  const oldLast = stockSh.getLastRow();
  stockSh.getRange(1, 1, rows.length, 7).setValues(rows);
  if (oldLast > rows.length)
    stockSh.getRange(rows.length + 1, 1, oldLast - rows.length, 7).clearContent();
}

// ─── 설정 로드/저장 ──────────────────────────────────────
// 화면 표시용: 읽기 실패 시 기본값
function loadSettings() {
  try { return loadSettingsStrict(); } catch(e) { return getDefaultSettings(); }
}

// 저장용: 셀 내용이 깨져 있으면 기본값으로 덮어쓰지 않도록 예외를 낸다
function loadSettingsStrict() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CONFIG.SHEET_SETTINGS);
  if (!sheet) return getDefaultSettings();
  const val = sheet.getRange('A2').getValue();
  if (!val) return getDefaultSettings();
  try { return JSON.parse(val); }
  catch(e) { throw new Error('설정 시트(A2)를 읽을 수 없습니다. 시트를 확인하세요'); }
}

function writeSettings(settings) {
  const json = JSON.stringify(settings);
  if (json.length > CONFIG.SETTINGS_MAX_CHARS)
    throw new Error('설정이 너무 커서 저장할 수 없습니다 (' + json.length + '자)');
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(CONFIG.SHEET_SETTINGS);
  if (!sheet) sheet = ss.insertSheet(CONFIG.SHEET_SETTINGS);
  sheet.getRange('A1').setValue('settings_json');
  sheet.getRange('A2').setValue(json);
}

// 설정 탭 저장: 보낸 항목만 바꾸고 나머지(메모·숨김 등)는 보존
function saveSettings(incoming) {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming))
    throw new Error('설정 형식이 올바르지 않습니다');
  writeSettings(Object.assign({}, loadSettingsStrict(), incoming));
  refreshStockSheet();
}

// 품목 메모 하나만 바꾼다 (화면이 오래된 설정을 들고 있어도 다른 항목을 덮어쓰지 않음)
function saveNote(key, text) {
  key = checkItemKey(key);
  const s = loadSettingsStrict();
  const notes = s.itemNotes || {};
  const t = String(text ?? '').trim();
  if (t) notes[key] = t; else delete notes[key];
  s.itemNotes = notes;
  writeSettings(s);
  return notes;
}

// 품목 숨김 하나만 바꾼다
function setHidden(key, hidden) {
  key = checkItemKey(key);
  const s = loadSettingsStrict();
  const set = new Set(s.hiddenItems || []);
  if (hidden) set.add(key); else set.delete(key);
  s.hiddenItems = [...set];
  writeSettings(s);
  return s.hiddenItems;
}

function checkItemKey(key) {
  key = String(key || '');
  if (!/^[^:]+:.+$/.test(key)) throw new Error('품목 키 형식이 올바르지 않습니다 (카테고리:모델)');
  return key;
}

function getDefaultSettings() {
  return {
    operators: ['창고지기'],
    models: {
      MCU:     ['STM32F4', 'ATmega328', 'ESP32'],
      PC:      ['Raspberry Pi 4', 'Jetson Nano'],
      SMPS:    ['24V 5A', '12V 10A'],
      PCB:     ['메인보드 Rev1', '센서보드 Rev2'],
      HARNESS: ['전원 하네스 A', 'CAN 케이블'],
    },
    minStock: {},
    hiddenItems: [],
    itemNotes: {},
  };
}

function debugLedger() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet()
                              .getSheetByName(CONFIG.SHEET_LEDGER);
  const data = sheet.getDataRange().getValues();
  const start = String(data[0][0]).includes('타임스탬프') ? 1 : 0;

  for (let i = start; i < data.length; i++) {
    const r = data[i];
    if (!r[3] || !r[4]) continue;
    Logger.log(`type: "${r[2]}" | cat: "${r[3]}" | model: "${r[4]}" | qty: ${r[5]}`);
  }
}

// ─── 유틸 ────────────────────────────────────────────────
function jsonRes(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
