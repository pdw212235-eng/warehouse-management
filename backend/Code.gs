const CONFIG = {
  SECRET_TOKEN: 'TEAM_SECRET_2024',
  MIN_STOCK: 5,
  SHEET_LEDGER:   '입출고원장',
  SHEET_STOCK:    '재고현황',
  SHEET_SETTINGS: '설정',
};

// ─── GET 핸들러 ─────────────────────────────────────────
function doGet(e) {
  try {
    if (e.parameter.token !== CONFIG.SECRET_TOKEN)
      return jsonRes({ status: 'error', msg: '인증 실패' });

    const settings = loadSettings();
    const records  = getRecords();
    const stock    = getStock();
    return jsonRes({ status: 'ok', settings, records, stock });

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

    if (body.action === 'saveSettings') {
      saveSettings(body.settings);
      return jsonRes({ status: 'ok' });
    }

    // 기본: 입출고 기록 추가
    addRecord(body);
    refreshStockSheet();
    return jsonRes({ status: 'ok' });

  } catch(err) {
    return jsonRes({ status: 'error', msg: err.message });
  }
}

// ─── 입출고 기록 추가 ────────────────────────────────────
function addRecord(body) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet()
                              .getSheetByName(CONFIG.SHEET_LEDGER);
  sheet.appendRow([
    body.ts         || new Date().toISOString(),
    body.operator   || '',
    body.type       || '',
    body.category   || '',
    body.model      || '',
    Number(body.qty) || 0,
    body.memo       || '',
    body.id         || Date.now(),
    body.serial     || '',   // I열: 시리얼번호
  ]);
}

// ─── 기록 조회 (최대 200건, 최신순) ─────────────────────
function getRecords() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet()
                              .getSheetByName(CONFIG.SHEET_LEDGER);
  const data = sheet.getDataRange().getValues();
  if (data.length <= 1) return [];

  const start = String(data[0][0]).includes('타임스탬프') ? 1 : 0;
  const result = [];

  for (let i = data.length - 1; i >= start; i--) {
    const r = data[i];
    if (!r[0]) continue;
    result.push({
      ts:       r[0] instanceof Date ? r[0].toISOString() : r[0],
      operator: r[1] || '',
      type:     r[2] || '',
      category: r[3] || '',
      model:    r[4] || '',
      qty:      Number(r[5]) || 0,
      memo:     r[6] || '',
      id:       r[7] || '',
      serial:   r[8] || '',
    });
    if (result.length >= 200) break;
  }
  return result;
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
    const qty = Number(r[5]) || 0;

    // ↓ 이 줄 추가
    const type = r[2] === '입고' ? 'in' : r[2] === '출고' ? 'out' : String(r[2]).toLowerCase();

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

  const catOrder = ['MCU', 'MINI_PC', 'SMPS', 'PCB', 'HARNESS'];
  const keys = Object.keys(catMap).sort((a, b) => {
    const ia = catOrder.indexOf(catMap[a]);
    const ib = catOrder.indexOf(catMap[b]);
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

  stockSh.clearContents();
  stockSh.getRange(1, 1, rows.length, 7).setValues(rows);
}

// ─── 설정 로드/저장 ──────────────────────────────────────
function loadSettings() {
  const ss    = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(CONFIG.SHEET_SETTINGS);
  if (!sheet) return getDefaultSettings();
  const val = sheet.getRange('A2').getValue();
  if (!val)  return getDefaultSettings();
  try { return JSON.parse(val); } catch(e) { return getDefaultSettings(); }
}

function saveSettings(settings) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(CONFIG.SHEET_SETTINGS);
  if (!sheet) sheet = ss.insertSheet(CONFIG.SHEET_SETTINGS);
  sheet.getRange('A1').setValue('settings_json');
  sheet.getRange('A2').setValue(JSON.stringify(settings));
  refreshStockSheet();
}

function getDefaultSettings() {
  return {
    operators: ['창고지기'],
    models: {
      MCU:     ['STM32F4', 'ATmega328', 'ESP32'],
      MINI_PC: ['Raspberry Pi 4', 'Jetson Nano'],
      SMPS:    ['24V 5A', '12V 10A'],
      PCB:     ['메인보드 Rev1', '센서보드 Rev2'],
      HARNESS: ['전원 하네스 A', 'CAN 케이블'],
    },
    minStock: {},
  };
}
function debugLedger() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet()
                              .getSheetByName('입출고원장');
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
