const CONFIG = {
  SECRET_TOKEN: 'TEAM_SECRET_2024',
  MIN_STOCK: 5,                 // 품목에 최소재고가 비어 있을 때 쓰는 기본값
  SHEET_LEDGER:   '입출고원장',
  SHEET_STOCK:    '재고현황',
  SHEET_SETTINGS: '설정',
  SHEET_ITEMS:    '품목',
  API_VERSION: 4,               // 화면이 새 요청을 써도 되는지 판단하는 값 (backend/API.md)
  SCHEMA_VERSION: 4,
  RECORD_LIMIT: 200,            // action=all 이 내려주는 최근 기록 수
  CATEGORIES: ['MCU', 'PC', 'SMPS', 'PCB', 'HARNESS'],
  STAGES: { dev: '개발', mass: '양산' },   // 품목 구분. 등록할 때 정하고 바꾸지 않는다
  SETTINGS_MAX_CHARS: 45000,    // 시트 셀 한도(5만자)보다 조금 작게
};

// 시트 열 위치(0부터). 읽기·쓰기 모두 위치로 접근하므로 시트 열 순서를 바꾸면 안 된다. 새 열은 맨 뒤에.
// 입출고원장: A 타임스탬프 | B 담당자 | C 입출고 | D 카테고리 | E 모델(당시 이름) | F 수량 | G 메모 | H id | I 시리얼 | J 품목ID | K 개발/양산
const LED = { TS: 0, OPERATOR: 1, TYPE: 2, CATEGORY: 3, MODEL: 4, QTY: 5, MEMO: 6, ID: 7, SERIAL: 8, ITEM: 9, STAGE: 10, WIDTH: 11 };
// 품목: A id | B 카테고리 | C 모델명 | D 최소재고 | E 메모 | F 숨김 | G 사용 | H 옛이름(JSON) | I 수정 | J 개발/양산
const ITEM_HEADER = ['id', '카테고리', '모델명', '최소재고', '메모', '숨김', '사용', '옛이름', '수정', '개발/양산'];
const STOCK_HEADER = ['카테고리', '모델명', '총입고', '총출고', '현재고', '최소기준', '상태', '품목ID', '개발/양산'];
const LEDGER_STAGE_HEADER = '개발/양산';   // 원장 C열 머리글 '구분'(입고/출고)과 헷갈리지 않게

// 시트 글자 ↔ API 값. 비어 있거나 모르는 값은 개발로 본다(v3까지의 품목·기록은 전부 개발).
function stageFromLabel(v) { return String(v || '').trim() === CONFIG.STAGES.mass ? 'mass' : 'dev'; }
function stageLabel(stage) { return CONFIG.STAGES[stage] || CONFIG.STAGES.dev; }

// ─── GET 핸들러 ─────────────────────────────────────────
function doGet(e) {
  try {
    if (e.parameter.token !== CONFIG.SECRET_TOKEN)
      return jsonRes({ status: 'error', msg: '인증 실패' });

    if (!isMigrated()) withLock(() => { if (!isMigrated()) runMigration_(); });

    // 품목 하나의 전체 이력 (최근 200건 제한 없음)
    if (e.parameter.action === 'itemHistory') {
      const items = readItems();
      let itemId = String(e.parameter.itemId || '');
      if (!itemId && e.parameter.category && e.parameter.model) {   // 옛 방식 (개발 품목만)
        const found = makeResolver(items)(String(e.parameter.category), String(e.parameter.model), 'dev');
        itemId = found ? found.id : '';
      }
      if (!itemId) return jsonRes({ status: 'error', msg: '품목을 지정하세요' });
      const recs = getRecords({ itemId, items });
      return jsonRes({ status: 'ok', records: isLegacyClient(e.parameter.client) ? devOnly(recs) : recs });
    }

    const items    = readItems();
    const settings = loadSettings();
    const legacy   = isLegacyClient(e.parameter.client);
    // 옛 화면에는 개발 품목만: 최근 기록도 개발 기록만 200건
    const records  = legacy ? getRecords({ limit: CONFIG.RECORD_LIMIT, items, stage: 'dev' })
                            : getRecords({ limit: CONFIG.RECORD_LIMIT, items });
    return jsonRes({
      status:   'ok',
      settings: Object.assign({ operators: settings.operators || [] }, legacySettingsFromItems(items)),
      items:    (legacy ? devOnly(items) : items).map(publicItem),
      records:  records,
      stock:    legacy ? devOnly(getStock()) : getStock(),
    });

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
      if (!isMigrated()) runMigration_();

      switch (body.action) {
        case 'saveItems': {
          const legacy = isLegacyClient(body.client);
          const saved = saveItems(body.changes, legacy);
          return jsonRes({ status: 'ok', items: (legacy ? devOnly(saved) : saved).map(publicItem) });
        }

        case 'saveOperators':
          return jsonRes({ status: 'ok', operators: saveOperators(body.operators) });

        case 'saveSettings':          // 옛 화면 호환 전용
          saveLegacySettings(body.settings);
          return jsonRes({ status: 'ok' });

        case undefined:
        case null:
        case '':
        case 'addRecord':
          addRecord(body, isLegacyClient(body.client));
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

// 새로고침 안 한 옛 화면(v3)은 품목 목록을 그대로 쓰므로 양산 품목이 섞이면 안 된다.
// v4 화면은 GET에 client=4, POST 본문에 client:4 를 붙인다. 없으면 옛 화면으로 보고 개발 품목만 보여준다.
function isLegacyClient(v) { return !(Number(v) >= 4); }
function devOnly(list) { return list.filter(x => (x.stage || 'dev') === 'dev'); }
const OLD_SCREEN_MSG = '화면이 옛 버전입니다. 새로고침한 뒤 다시 시도하세요';

function withLock(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) throw new Error('다른 저장이 진행 중입니다. 잠시 후 다시 시도하세요');
  try { return fn(); } finally { lock.releaseLock(); }
}

// ─── 품목 (마스터) ──────────────────────────────────────
function itemsSheet() {
  return SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CONFIG.SHEET_ITEMS);
}

function readItems() {
  const sheet = itemsSheet();
  if (!sheet || sheet.getLastRow() < 2) return [];
  // 옮기기 전 품목 시트는 9열일 수 있다 → 있는 열까지만 읽고, 없는 J열(개발/양산)은 개발로 본다
  const width = Math.min(ITEM_HEADER.length, sheet.getMaxColumns());
  const data = sheet.getRange(2, 1, sheet.getLastRow() - 1, width).getValues();
  return data.filter(r => r[0]).map(r => ({
    id:       String(r[0]),
    category: String(r[1]),
    name:     String(r[2]),
    minStock: r[3] === '' || r[3] === null ? null : Number(r[3]),
    note:     String(r[4] || ''),
    hidden:   isTrue(r[5]),
    active:   isTrue(r[6]),
    aliases:  parseAliases(r[7]),
    _updated: r[8] || '',
    stage:    stageFromLabel(r[9]),
  }));
}

// 시트 열이 n개보다 적게 잘려 있으면 범위 오류가 나므로 쓰기 전에 늘린다
function ensureCols(sheet, n) {
  if (sheet.getMaxColumns() < n) sheet.insertColumnsAfter(sheet.getMaxColumns(), n - sheet.getMaxColumns());
}

function writeItems(items) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = itemsSheet() || ss.insertSheet(CONFIG.SHEET_ITEMS);
  ensureCols(sheet, ITEM_HEADER.length);
  const now = new Date();
  const rows = [ITEM_HEADER].concat(items.map(it => [
    it.id,
    it.category,
    forceText(it.name),                        // "0012" 같은 이름이 숫자로 바뀌지 않게
    it.minStock === null || it.minStock === undefined ? '' : it.minStock,
    forceText(it.note),
    !!it.hidden,
    !!it.active,
    it.aliases && it.aliases.length ? JSON.stringify(it.aliases) : '',
    it._touched ? now : (it._updated || ''),
    stageLabel(it.stage),
  ]));
  const oldLast = sheet.getLastRow();
  sheet.getRange(1, 1, rows.length, ITEM_HEADER.length).setValues(rows);
  if (oldLast > rows.length)
    sheet.getRange(rows.length + 1, 1, oldLast - rows.length, ITEM_HEADER.length).clearContent();
  sheet.setFrozenRows(1);
}

function publicItem(it) {
  return { id: it.id, stage: it.stage || 'dev', category: it.category, name: it.name, minStock: it.minStock,
           note: it.note, hidden: it.hidden, active: it.active, aliases: it.aliases || [] };
}

function newItemId(items) {
  const used = new Set(items.map(it => it.id));
  let id;
  do { id = 'it_' + Utilities.getUuid().replace(/-/g, '').slice(0, 8); } while (used.has(id));
  return id;
}

// (카테고리, 이름, 구분) → 품목. 같은 구분 안에서만, 사용 중 품목 우선, 현재 이름 → 옛이름 → 대소문자 무시 순.
function makeResolver(items) {
  return function(category, name, stage) {
    const cat = String(category || ''), nm = String(name ?? ''), st = stage === 'mass' ? 'mass' : 'dev';
    if (!cat || !nm) return null;
    const inCat = items.filter(it => it.category === cat && (it.stage || 'dev') === st);
    const ordered = inCat.filter(it => it.active).concat(inCat.filter(it => !it.active));
    const low = nm.toLowerCase();
    return ordered.find(it => it.name === nm)
        || ordered.find(it => (it.aliases || []).includes(nm))
        || ordered.find(it => it.name.toLowerCase() === low || (it.aliases || []).some(a => a.toLowerCase() === low))
        || null;
  };
}

// 화면에서 온 품목 변경을 한 번에 적용. 하나라도 틀리면 아무것도 저장하지 않는다.
function saveItems(changes, legacy) {
  if (!Array.isArray(changes) || !changes.length) throw new Error('변경 내용이 없습니다');
  const items = readItems().map(it => Object.assign({}, it, { aliases: (it.aliases || []).slice() }));
  if (legacy) changes.forEach(c => {
    const target = c.op === 'update' ? items.find(x => x.id === c.id) : null;
    if ((c.op === 'add' && c.stage === 'mass') || (target && target.stage === 'mass')) throw new Error(OLD_SCREEN_MSG);
  });
  let stockAffected = false;

  changes.forEach((c, i) => {
    const where = '변경 ' + (i + 1) + ': ';
    if (c.op === 'add') {
      const item = {
        id: newItemId(items),
        stage: checkStage(c.stage, where),
        category: checkCategory(c.category, where),
        name: checkName(c.name, where),
        minStock: checkMinStock(c.minStock, where),
        note: '', hidden: false, active: true, aliases: [], _touched: true,
      };
      items.push(item);
      stockAffected = true;

    } else if (c.op === 'update') {
      const it = items.find(x => x.id === c.id);
      if (!it) throw new Error(where + '없는 품목입니다 (' + c.id + ')');
      if (c.stage !== undefined && checkStage(c.stage, where) !== (it.stage || 'dev'))
        throw new Error(where + '구분(개발/양산)은 바꿀 수 없습니다 — 다른 구분으로 새로 등록하세요');
      if (c.name !== undefined) {
        const name = checkName(c.name, where);
        if (name !== it.name) {
          if (!it.aliases.includes(it.name)) it.aliases.push(it.name);   // 옛 이름 보관 (QR 라벨 인식용)
          it.aliases = it.aliases.filter(a => a !== name);
          it.name = name;
          stockAffected = true;
        }
      }
      if (c.category !== undefined) { it.category = checkCategory(c.category, where); stockAffected = true; }
      if (c.minStock !== undefined) { it.minStock = checkMinStock(c.minStock, where); stockAffected = true; }
      if (c.note     !== undefined) it.note   = String(c.note ?? '').trim();
      if (c.hidden   !== undefined) it.hidden = !!c.hidden;
      if (c.active   !== undefined) { it.active = !!c.active; stockAffected = true; }
      it._touched = true;

    } else {
      throw new Error(where + '알 수 없는 변경 종류: ' + c.op);
    }
  });

  // 같은 구분·같은 카테고리의 사용 중 품목끼리 이름이 겹치면 안 된다 (개발 C3Pro와 양산 C3Pro는 별개)
  const seen = {};
  items.filter(it => it.active).forEach(it => {
    const k = (it.stage || 'dev') + '\u0000' + it.category + '\u0000' + it.name.toLowerCase();
    if (seen[k]) throw new Error(stageLabel(it.stage) + ' ' + it.category + '에 같은 이름의 모델이 이미 있습니다: ' + it.name);
    seen[k] = true;
  });

  writeItems(items);
  if (stockAffected) refreshStockSheet(items);
  return items;
}

function checkStage(stage, where) {
  if (stage === undefined || stage === null || stage === '') return 'dev';   // v3 화면은 구분을 안 보낸다
  if (stage !== 'dev' && stage !== 'mass') throw new Error(where + '구분이 올바르지 않습니다 (' + stage + ')');
  return stage;
}
function checkCategory(cat, where) {
  cat = String(cat || '');
  if (!CONFIG.CATEGORIES.includes(cat)) throw new Error(where + '카테고리가 올바르지 않습니다 (' + cat + ')');
  return cat;
}
function checkName(name, where) {
  name = String(name ?? '').trim();
  if (!name) throw new Error(where + '모델명이 비어 있습니다');
  if (name.length > 80) throw new Error(where + '모델명이 너무 깁니다');
  return name;
}
function checkMinStock(v, where) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(where + '최소재고는 0 이상의 정수여야 합니다');
  return n;
}

// 옛 화면이 쓰던 settings 모양을 품목 시트로부터 만들어 준다 (운영 반영 중 옛 화면 호환)
function legacySettingsFromItems(items) {
  const models = {}, minStock = {}, hiddenItems = [], itemNotes = {};
  CONFIG.CATEGORIES.forEach(c => { models[c] = []; });
  items.filter(it => (it.stage || 'dev') === 'dev').forEach(it => {   // 옛 화면은 개발 품목만 안다
    const key = it.category + ':' + it.name;
    if (it.active) (models[it.category] = models[it.category] || []).push(it.name);
    if (it.minStock !== null) minStock[it.name] = it.minStock;
    if (it.hidden) hiddenItems.push(key);
    if (it.note) itemNotes[key] = it.note;
  });
  return { models, minStock, hiddenItems, itemNotes };
}

// ─── 입출고 기록 ────────────────────────────────────────
function ledgerSheet() {
  return SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CONFIG.SHEET_LEDGER);
}
function ledgerStart(data) {
  return data.length && String(data[0][0]).includes('타임스탬프') ? 1 : 0;
}

function addRecord(body, legacy) {
  const type = normalizeType(body.type);
  if (type !== 'in' && type !== 'out') throw new Error('입출고 구분이 올바르지 않습니다');

  const qty = Number(body.qty);
  if (!Number.isInteger(qty) || qty < 1) throw new Error('수량은 1 이상의 정수여야 합니다');

  const items = readItems();
  const item = body.itemId
    ? items.find(it => it.id === String(body.itemId))
    : makeResolver(items)(body.category, body.model, 'dev'); // 옛 화면은 이름으로 보낸다 (개발 품목만)
  if (!item) throw new Error('품목을 찾을 수 없습니다: ' + (body.itemId || (body.category + ' / ' + body.model)));
  if (legacy && item.stage === 'mass') throw new Error(OLD_SCREEN_MSG);

  ledgerSheet().appendRow([
    body.ts || new Date().toISOString(),
    safeText(body.operator),
    type,
    item.category,
    forceText(item.name),        // 기록 당시 이름
    qty,
    forceText(body.memo),
    body.id || Date.now(),
    forceText(body.serial),      // I열: 시리얼번호
    item.id,                     // J열: 품목ID
    stageLabel(item.stage),      // K열: 기록 당시 구분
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

// 항상 글자로 저장 (숫자만 있으면 시트가 숫자로 바꿔 앞자리 0이 사라지거나 지수 표기가 됨)
function forceText(v) {
  const s = String(v ?? '').trim();
  return s ? "'" + s : '';
}

// filter: { limit, items } 또는 { itemId, items } (품목 지정 시 개수 제한 없음)
function getRecords(filter) {
  const data = ledgerSheet().getDataRange().getValues();
  const start = ledgerStart(data);
  if (data.length <= start) return [];
  const items = filter.items || readItems();
  const resolve = makeResolver(items);
  const byId = {};
  items.forEach(it => { byId[it.id] = it; });
  const result = [];

  for (let i = data.length - 1; i >= start; i--) {
    const r = data[i];
    if (!r[LED.TS]) continue;
    const rec = rowToRecord(r, resolve, byId);
    if (filter.itemId && rec.itemId !== filter.itemId) continue;
    if (filter.stage && rec.stage !== filter.stage) continue;
    result.push(rec);
    if (!filter.itemId && filter.limit && result.length >= filter.limit) break;
  }
  return result;
}

function rowToRecord(r, resolve, byId) {
  const cat = String(r[LED.CATEGORY] ?? ''), model = String(r[LED.MODEL] ?? '');
  let itemId = String(r[LED.ITEM] || '');
  const rowStage = r[LED.STAGE] ? stageFromLabel(r[LED.STAGE]) : '';
  if (!itemId && resolve) { const it = resolve(cat, model, rowStage || 'dev'); itemId = it ? it.id : ''; }  // 아직 J열이 비어 있는 행
  const stage = rowStage || (byId && byId[itemId] ? (byId[itemId].stage || 'dev') : 'dev');
  return {
    ts:       r[LED.TS] instanceof Date ? r[LED.TS].toISOString() : r[LED.TS],
    operator: r[LED.OPERATOR] || '',
    type:     r[LED.TYPE] || '',
    category: cat,
    model:    model,
    qty:      Number(r[LED.QTY]) || 0,
    memo:     r[LED.MEMO] === '' ? '' : String(r[LED.MEMO]),
    id:       r[LED.ID] || '',
    serial:   r[LED.SERIAL] === '' ? '' : String(r[LED.SERIAL]),
    itemId:   itemId,
    stage:    stage,
  };
}

// ─── 재고현황 ───────────────────────────────────────────
function getStock() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CONFIG.SHEET_STOCK);
  const data = sheet.getDataRange().getValues();
  if (data.length <= 1) return [];

  const start = isNaN(data[0][2]) ? 1 : 0;
  const result = [];
  for (let i = start; i < data.length; i++) {
    const r = data[i];
    if (!r[0] || r[1] === '') continue;
    result.push({
      itemId:   String(r[7] || ''),
      stage:    stageFromLabel(r[8]),
      category: String(r[0]),
      model:    String(r[1]),
      inQty:    Number(r[2]) || 0,
      outQty:   Number(r[3]) || 0,
      qty:      Number(r[4]) || 0,
      minQty:   Number(r[5]) || 0,
      status:   r[6] || '',
    });
  }
  return result;
}

// 원장을 품목ID로 묶어 재고현황을 다시 쓴다. J열이 빈 행은 이름으로 찾아 채우고,
// 끝내 못 찾은 (카테고리, 이름)은 '사용 안 함' 품목으로 만들어 연결한다.
function refreshStockSheet(itemsIn) {
  const ss      = SpreadsheetApp.getActiveSpreadsheet();
  const ledger  = ledgerSheet();
  const stockSh = ss.getSheetByName(CONFIG.SHEET_STOCK);
  const items   = itemsIn || readItems();
  let itemsDirty = false;

  const data  = ledger.getDataRange().getValues();
  const start = ledgerStart(data);
  const resolve = makeResolver(items);
  const byId = {};
  items.forEach(it => { byId[it.id] = it; });
  const inMap = {}, outMap = {}, used = {};
  const jCol = [], kCol = [];
  let jDirty = false, kDirty = false;

  for (let i = start; i < data.length; i++) {
    const r = data[i];
    let itemId = String(r[LED.ITEM] || '');
    const cat = String(r[LED.CATEGORY] ?? ''), model = String(r[LED.MODEL] ?? '');
    const rowStage = r[LED.STAGE] ? stageFromLabel(r[LED.STAGE]) : 'dev';
    if (itemId && !byId[itemId]) itemId = '';     // 품목 시트에서 행을 지운 경우 → 이름으로 다시 연결

    if (!itemId && cat && model) {
      let it = resolve(cat, model, rowStage);
      if (!it) {
        it = { id: newItemId(items), stage: rowStage, category: cat, name: model, minStock: null, note: '',
               hidden: false, active: false, aliases: [], _touched: true };
        items.push(it);
        byId[it.id] = it;
        itemsDirty = true;
      }
      itemId = it.id;
      jDirty = true;
    }
    jCol.push([itemId]);
    // K열(개발/양산)이 비어 있으면 품목의 구분으로 채운다 (v3까지의 기록은 전부 개발)
    const kNow = String(r[LED.STAGE] || '');
    const kWant = itemId ? stageLabel(byId[itemId].stage) : kNow;
    kCol.push([kWant]);
    if (kWant !== kNow) kDirty = true;
    if (!itemId) continue;

    used[itemId] = true;
    const qty  = Number(r[LED.QTY]) || 0;
    const type = normalizeType(r[LED.TYPE]);   // 시트에 직접 입력한 '입고'/'출고'도 인식
    if (type === 'in')       inMap[itemId]  = (inMap[itemId]  || 0) + qty;
    else if (type === 'out') outMap[itemId] = (outMap[itemId] || 0) + qty;
  }

  if (itemsDirty) writeItems(items);
  if ((jDirty || kDirty) && jCol.length) {
    ensureCols(ledger, LED.WIDTH);
    if (start === 1) {
      ledger.getRange(1, LED.ITEM + 1).setValue('품목ID');
      ledger.getRange(1, LED.STAGE + 1).setValue(LEDGER_STAGE_HEADER);
    }
    if (jDirty) ledger.getRange(start + 1, LED.ITEM + 1, jCol.length, 1).setValues(jCol);
    if (kDirty) ledger.getRange(start + 1, LED.STAGE + 1, kCol.length, 1).setValues(kCol);
  }

  // 사용 중 품목 + 기록이 있는 품목. 목록에 없는 카테고리는 맨 뒤로
  const catRank = c => { const i = CONFIG.CATEGORIES.indexOf(c); return i < 0 ? 999 : i; };
  const stageRank = it => (it.stage === 'mass' ? 1 : 0);
  const shown = items.filter(it => it.active || used[it.id]).sort((a, b) =>
    stageRank(a) - stageRank(b) || catRank(a.category) - catRank(b.category) || a.name.localeCompare(b.name));

  const rows = [STOCK_HEADER].concat(shown.map(it => {
    const inQ = inMap[it.id] || 0, outQ = outMap[it.id] || 0, cur = inQ - outQ;
    const minQ = it.minStock !== null ? it.minStock : CONFIG.MIN_STOCK;
    return [it.category, forceText(it.name), inQ, outQ, cur, minQ, cur <= minQ ? '부족' : '정상', it.id, stageLabel(it.stage)];
  }));

  // 지우고 쓰면 그 사이 조회가 빈 재고를 받는다 → 덮어쓴 뒤 남는 아래쪽 행만 지운다
  ensureCols(stockSh, STOCK_HEADER.length);
  const oldLast = stockSh.getLastRow();
  const width = Math.max(STOCK_HEADER.length, stockSh.getLastColumn() || 0);
  stockSh.getRange(1, 1, rows.length, STOCK_HEADER.length).setValues(rows);
  if (oldLast > rows.length)
    stockSh.getRange(rows.length + 1, 1, oldLast - rows.length, width).clearContent();
}

// ─── 설정 (담당자) ──────────────────────────────────────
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

function saveOperators(list) {
  if (!Array.isArray(list)) throw new Error('담당자 목록 형식이 올바르지 않습니다');
  const ops = [...new Set(list.map(s => String(s ?? '').trim()).filter(Boolean))];
  if (!ops.length) throw new Error('담당자가 한 명 이상 있어야 합니다');
  const s = loadSettingsStrict();
  s.operators = ops;
  writeSettings(s);
  return ops;
}

// 옛 화면의 설정 저장(전체 상태를 보냄)을 품목 시트에 반영. 품목을 지우거나 비활성화하지는 않는다.
function saveLegacySettings(incoming) {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming))
    throw new Error('설정 형식이 올바르지 않습니다');
  if (Array.isArray(incoming.operators)) saveOperators(incoming.operators);

  const items = readItems();
  const resolve = makeResolver(items);
  Object.entries(incoming.models || {}).forEach(([cat, names]) => {
    (names || []).forEach(name => {
      name = String(name ?? '').trim();
      if (!name || !CONFIG.CATEGORIES.includes(cat)) return;
      const found = resolve(cat, name, 'dev');
      if (!found) items.push({ id: newItemId(items), stage: 'dev', category: cat, name, minStock: null, note: '',
                               hidden: false, active: true, aliases: [], _touched: true });
      else if (!found.active) { found.active = true; found._touched = true; }
    });
  });
  // 아래 세 가지는 옛 화면이 전체 상태를 보내므로 목록에 없으면 해제로 본다
  const devItems = items.filter(it => (it.stage || 'dev') === 'dev');   // 옛 화면은 개발 품목만 안다
  if (incoming.minStock) devItems.forEach(it => {
    const v = incoming.minStock[it.name];
    const next = v === undefined ? null : checkMinStock(v, '');
    if (next !== it.minStock) { it.minStock = next; it._touched = true; }
  });
  if (Array.isArray(incoming.hiddenItems)) {
    const set = new Set(incoming.hiddenItems);
    devItems.forEach(it => { const h = set.has(it.category + ':' + it.name); if (h !== it.hidden) { it.hidden = h; it._touched = true; } });
  }
  if (incoming.itemNotes) devItems.forEach(it => {
    const n = String(incoming.itemNotes[it.category + ':' + it.name] || '');
    if (n !== it.note) { it.note = n; it._touched = true; }
  });

  writeItems(items);
  refreshStockSheet(items);
}

function getDefaultSettings() {
  return { operators: ['창고지기'] };
}

// ─── 옮기기: v2 이하 → v3 → v4 ──────────────────────────
// 편집기에서 직접 실행해도 되고, 첫 요청 때 자동으로 실행된다. 여러 번 실행해도 안전.
function migrateToV4() {
  const summary = withLock(runMigration_);
  Logger.log(JSON.stringify(summary));
  return summary;
}
function migrateToV3() { return migrateToV4(); }   // 예전 이름

function runMigration_() {
  const v3 = runMigrationV3_();
  // v4: 모든 품목에 구분 기록 (비어 있으면 개발) → 원장 K열 채우기·재고 재계산
  const items = readItems().map(it => Object.assign(it, { stage: it.stage || 'dev' }));
  writeItems(items);
  refreshStockSheet(items);
  const settings = loadSettingsStrict();
  settings.schemaVersion = CONFIG.SCHEMA_VERSION;
  writeSettings(settings);
  return Object.assign(v3, { schemaVersion: CONFIG.SCHEMA_VERSION });
}

function isMigrated() {
  return !!itemsSheet() && Number(loadSettings().schemaVersion) >= CONFIG.SCHEMA_VERSION;
}

function runMigrationV3_() {
  const settings = loadSettingsStrict();
  let items = readItems();
  const created = items.length === 0;

  if (created) {
    // 1) 설정의 모델 목록 → 품목
    const models    = settings.models || {};
    const minStock  = settings.minStock || {};
    const hidden    = new Set(settings.hiddenItems || []);
    const notes     = settings.itemNotes || {};
    const cats = CONFIG.CATEGORIES.concat(Object.keys(models).filter(c => !CONFIG.CATEGORIES.includes(c)));
    const seen = {};
    cats.forEach(cat => (models[cat] || []).forEach(raw => {
      const name = String(raw ?? '').trim();
      if (!name || seen[cat + '\u0000' + name]) return;
      seen[cat + '\u0000' + name] = true;
      const key = cat + ':' + name;
      items.push({
        id: newItemId(items), category: cat, name,
        minStock: minStock[name] === undefined ? null : Number(minStock[name]),
        note: String(notes[key] || ''), hidden: hidden.has(key),
        active: true, aliases: [], _touched: true,
      });
    }));
    writeItems(items);
  }

  // 2) 원장 J열 채우기 + 원장에만 있는 품목 생성 + 재고 재계산 (refreshStockSheet가 함께 한다)
  refreshStockSheet(items);

  settings.schemaVersion = Math.max(Number(settings.schemaVersion) || 0, 3);
  writeSettings(settings);       // models/minStock 등 옛 키는 되돌리기용으로 그대로 둔다
  return { itemsCreated: created, items: readItems().length };
}

// ─── 유틸 ────────────────────────────────────────────────
function isTrue(v) { return v === true || String(v).toUpperCase() === 'TRUE'; }

function parseAliases(v) {
  if (!v) return [];
  try { const a = JSON.parse(v); return Array.isArray(a) ? a.map(String) : []; } catch(e) { return []; }
}

function jsonRes(obj) {
  obj.apiVersion = CONFIG.API_VERSION;
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
