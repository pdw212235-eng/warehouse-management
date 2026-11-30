// ─── 상태 ───────────────────────────────────────────────
const CFG       = window.WH_CONFIG || {};
const ENV       = CFG.ENV || 'dev';
const GS_URL    = CFG.GS_URL || '';
const GS_TOKEN  = CFG.GS_TOKEN || '';
const ADMIN_PIN = CFG.ADMIN_PIN || '';
// 운영 백엔드 ID. 개발판이 운영 시트에 기록하는 사고를 막는 안전장치.
const PROD_SCRIPT_ID = 'AKfycbzTbofbljbiXTIDM3cdnpPydGYjR-pw-W3dsDlYDisyIAKntTBNhwULZUZ4X4zuuySu0Q';
const BACKEND_BLOCK =
  !GS_URL ? 'config.js에 백엔드 URL이 없습니다' :
  (ENV !== 'prod' && GS_URL.includes(PROD_SCRIPT_ID)) ? '개발판이 운영 백엔드를 가리켜 차단했습니다' : '';
let settings  = null;          // 서버 설정 (v3에서는 operators만 의미가 있다)
let items     = [];            // 품목 마스터: [{id, category, name, minStock, note, hidden, active, aliases}]
let itemById  = {};
let records   = [];
let stockData = [];            // [{itemId, category, model(현재 이름), inQty, outQty, qty, minQty, status}]
let currentType        = 'in';
let currentStage       = 'dev';   // 입출고 화면에서 고른 구분 ('dev'|'mass'), 마지막 선택은 브라우저에 기억
let currentStockFilter = 'ALL';
let stockStageFilter   = 'ALL';   // 재고현황 구분 필터: 'ALL'|'dev'|'mass'
let stockQuery         = '';      // 재고현황 모델명 검색어
let settingsStage      = 'dev';   // 설정 > 모델 관리에서 보고 있는 구분 탭
let lastSyncTime = null;
let stockChart = null;
let currentSerial = null;
let detailItem = null;         // {id}
let detailTypeFilter = 'ALL';
let showHidden = false;
let noteBaseline = '';
let apiVersion = 0;          // 백엔드가 알려주는 API 버전 (옛 백엔드는 필드가 없어 0)
let detailHistory = null;    // 드로어 이력: {state:'loading'|'ok'|'failed', records}
let detailHistorySeq = 0;    // 이력 요청 순번 (늦게 온 응답 무시용)

const CATS = ['MCU', 'PC', 'SMPS', 'PCB', 'HARNESS'];
// v4: 품목마다 구분(개발/양산)이 있고 등록 후 바꿀 수 없다. 같은 모델명도 구분이 다르면 별개 품목(재고도 따로).
const STAGES      = ['dev', 'mass'];
const STAGE_LABEL = { dev: '개발', mass: '양산' };
function cssVar(n, fb) { try { return getComputedStyle(document.documentElement).getPropertyValue(n).trim() || fb; } catch (e) { return fb; } }
const STAGE_COLORS = { get dev() { return cssVar('--stage-dev', '#4f8cff'); }, get mass() { return cssVar('--stage-mass', '#c084fc'); } };   // 색은 style.css의 --stage-dev / --stage-mass에서 읽는다
const STAGE_KEY   = 'wh-stage';
function normalizeStage(v) { return (v === 'mass' || v === '양산') ? 'mass' : 'dev'; }   // 구분이 없는 품목은 개발
function otherStage(st) { return st === 'mass' ? 'dev' : 'mass'; }
function loadStagePref() {
  try { return normalizeStage(localStorage.getItem(STAGE_KEY)); } catch (e) { return 'dev'; }
}
function saveStagePref(st) {
  try { localStorage.setItem(STAGE_KEY, st); } catch (e) { /* 저장 못 해도 동작에는 지장 없다 */ }
}
const DEFAULT_MIN_STOCK = 5;   // 백엔드 CONFIG.MIN_STOCK과 같은 값 (입력칸 안내용)

// 설정 화면 편집본: 저장 버튼을 누르기 전까지 서버에 보내지 않고 화면에만 모아 둔다
let draftOperators = null;     // 담당자 이름 배열
let baseOperators  = [];       // 서버 기준 (변경 여부 비교용)
let draftItems     = null;     // [{key, id?, stage, category, name, minStock, active, isNew?, orig?}]
let newItemSeq     = 0;
const openCats    = new Set(); // 펼친 카테고리 (처음엔 모두 접힘). 키는 '구분:카테고리'
const showDeleted = new Set(); // "삭제된 모델" 구역을 펼친 카테고리 (같은 키)
const groupKey = (stage, cat) => stage + ':' + cat;

// ─── 초기화 ─────────────────────────────────────────────
window.addEventListener('DOMContentLoaded', async () => {
  if (ENV !== 'prod') {
    document.body.classList.add('env-dev');
    document.title = '[DEV] ' + document.title;
    document.querySelector('header h1').insertAdjacentHTML('beforeend', ' <b class="env-badge">DEV</b>');
  }
  // 재고 카드 클릭은 data 속성으로 받는다 (모델명에 따옴표가 있어도 깨지지 않게)
  document.getElementById('stock-list').addEventListener('click', e => {
    const card = e.target.closest('.stock-card[data-item-id]');
    if (card) openItemDetail(card.dataset.itemId);
  });
  initSettingsEvents();
  initStockEvents();
  setStage(loadStagePref(), { remember: false });
  renderClock();
  setInterval(renderClock, 1000);
  await loadData();
  setInterval(loadData, 5 * 60 * 1000);
});

// ─── 데이터 로드 (Sheets) ────────────────────────────────
async function loadData() {
  if (BACKEND_BLOCK) {
    setSyncStatus('error');
    showToast(BACKEND_BLOCK, 'error');
    if (!settings) applyFallbackData();
    return;
  }
  setSyncStatus('syncing');
  try {
    // client=4: 백엔드가 이 화면을 v4로 알아보게 한다 (표시가 없으면 옛 화면으로 보고 개발 품목만 준다)
    const res  = await fetch(GS_URL + '?action=all&client=4&token=' + GS_TOKEN, { cache: 'no-cache' });
    const data = await res.json();

    if (data.status !== 'ok') throw new Error(data.msg || 'API 오류');

    const ver     = Number(data.apiVersion) || 0;
    const rawStock = data.stock || [];
    const newSettings = data.settings || getDefaultSettings();
    let newItems, newStock, newRecords = (data.records || []).map(normalizeRecord);
    if (ver >= 3) {
      if (!Array.isArray(data.items)) throw new Error('v3 응답에 items가 없습니다');
      newItems  = data.items.map(normalizeItem);
      newStock  = rawStock;
    } else {
      // 옛 백엔드: 품목 ID가 없으니 카테고리+이름으로 임시 ID를 만들어 읽기만 한다
      newItems  = buildLegacyItems(newSettings, rawStock);
      newStock  = rawStock.map(s => ({ ...s, itemId: legacyId(s.category, s.model) }));
      newRecords = newRecords.map(r => ({ ...r, itemId: legacyId(r.category, r.model) }));
    }

    apiVersion = ver;
    settings   = newSettings;
    items      = newItems;
    stockData  = newStock;
    records    = newRecords;
    indexItems();

    lastSyncTime = new Date();
    setSyncStatus('ok');

    syncSettingsDraft();
    renderAll();

  } catch(e) {
    setSyncStatus('error');
    showToast('데이터 로드 실패: ' + e.message, 'error');
    if (!settings) applyFallbackData();
  }
}

// 서버에서 아무것도 못 받았을 때 쓰는 기본 화면 (읽기 전용)
function applyFallbackData() {
  settings = getDefaultSettings();
  items = buildLegacyItems(settings, []);
  indexItems();
  syncSettingsDraft();
  renderAll();
}

// 데이터가 바뀐 뒤 화면 전체를 다시 그린다 (로드·저장 공통)
function renderAll() {
  populateOperators(settings.operators || []);
  updateModels(true);
  renderStock();
  updateCurrentStock();
  renderSettings();
  updateReadOnlyUI();
  if (detailItem) {
    if (!itemById[detailItem.id]) { closeItemDetail(); }
    else { renderDetailHead(); renderDetailStats(); renderItemHistory(); }
  }
}

function setSyncStatus(state) {
  const dot = document.getElementById('sync-dot');
  dot.className = 'sync-indicator ' + state;
}

// ─── 품목 ────────────────────────────────────────────────
function toBool(v, dflt) {
  if (v === undefined || v === null || v === '') return dflt;
  return v === true || String(v).toUpperCase() === 'TRUE';
}
function normalizeItem(it) {
  const ms = (it.minStock === null || it.minStock === undefined || it.minStock === '') ? null : Number(it.minStock);
  return {
    id: String(it.id), stage: normalizeStage(it.stage), category: it.category, name: String(it.name ?? ''),
    minStock: (ms === null || isNaN(ms)) ? null : ms,
    note: it.note || '',
    hidden: toBool(it.hidden, false),
    active: toBool(it.active, true),
    aliases: Array.isArray(it.aliases) ? it.aliases.map(String) : [],
  };
}
function indexItems() {
  itemById = {};
  items.forEach(i => { itemById[i.id] = i; });
}
function stockOf(itemId) {
  return stockData.find(s => s.itemId === itemId);
}
function itemNameOf(s) {
  return (itemById[s.itemId] && itemById[s.itemId].name) || s.model;
}
// 재고 행의 구분: 품목 마스터가 우선, 없으면 행에 실린 값, 그것도 없으면 개발
function stageOfStock(s) {
  const it = itemById[s.itemId];
  return it ? it.stage : normalizeStage(s.stage);
}
function stageTagHtml(stage) {
  const st = normalizeStage(stage);
  return `<span class="stage-tag ${st}">${STAGE_LABEL[st]}</span>`;
}

// v3 이전 백엔드의 settings(models·minStock·hiddenItems·itemNotes)로 읽기 전용 품목 목록을 만든다
function legacyId(cat, name) { return 'legacy:' + cat + ':' + name; }
function buildLegacyItems(s, stockRows) {
  const models = s.models || {}, minMap = s.minStock || {}, notes = s.itemNotes || {};
  const hid = new Set(s.hiddenItems || []);
  const out = [], seen = new Set();
  const add = (cat, name) => {
    const id = legacyId(cat, name);
    if (seen.has(id)) return;
    seen.add(id);
    const mv = minMap[name];
    out.push(normalizeItem({
      id, category: cat, name,
      minStock: (mv === undefined || mv === '' || isNaN(Number(mv))) ? null : Number(mv),
      note: notes[cat + ':' + name] || '', hidden: hid.has(cat + ':' + name), active: true, aliases: [],
    }));
  };
  Object.entries(models).forEach(([cat, list]) => (list || []).forEach(n => add(cat, n)));
  stockRows.forEach(r => add(r.category, r.model));
  return out;
}

// ─── 읽기 전용 모드 ──────────────────────────────────────
// v4 이전 백엔드는 구분(개발/양산)을 몰라 새 요청을 보내면 구분이 어긋나거나 빈 기록 행이 생기므로, 버전이 4 미만이면 모든 쓰기를 막는다.
// (그 경우 구분이 없는 품목은 전부 개발로 본다)
function isReadOnly() {
  return apiVersion < 4;
}
function guardWrite() {
  if (!isReadOnly()) return false;
  showToast(lastSyncTime ? '백엔드가 v4가 아니라 읽기 전용입니다' : '서버에 연결되지 않아 저장할 수 없습니다', 'error');
  return true;
}
function updateReadOnlyUI() {
  const ro = isReadOnly();
  document.body.classList.toggle('readonly', ro);
  document.getElementById('readonly-banner').classList.toggle('visible', ro && !!lastSyncTime);
  document.getElementById('detail-note').readOnly = ro;
}

function populateOperators(ops) {
  const sel = document.getElementById('operator');
  const cur = sel.value;
  sel.innerHTML = '<option value="">-- 선택 --</option>' +
    ops.map(o => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join('');
  if (cur) sel.value = cur;
}

// HTML 본문·속성 어디에 넣어도 안전하게 이스케이프한다 (시트에서 온 값은 전부 이걸 거친다)
function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// ─── 설정 화면: 편집본 ───────────────────────────────────
const CAT_FULL = {MCU:'MCU', PC:'PC', SMPS:'SMPS', PCB:'PCB & 전자부품', HARNESS:'케이블'};

function sameList(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
function sameMin(a, b) {
  return (a === null || a === undefined) ? (b === null || b === undefined) : a === b;
}
function operatorsChanged() {
  return !!draftOperators && !sameList(draftOperators, baseOperators);
}
function itemIsChanged(d) {
  if (d.isNew) return true;
  const o = d.orig;
  return d.name !== o.name || !sameMin(d.minStock, o.minStock) || d.active !== o.active;
}
function countChanges() {
  return itemChangeList().length + (operatorsChanged() ? 1 : 0);
}

// 서버 데이터가 새로 오면, 사용자가 손대지 않은 부분만 새 값으로 바꾼다 (입력 중인 편집본을 지우지 않게)
function syncSettingsDraft() {
  const ops = (settings.operators || []).map(String);
  const opsClean = !draftOperators || !operatorsChanged();
  baseOperators = [...ops];
  if (opsClean) draftOperators = [...ops];
  if (!draftItems || itemChangeList().length === 0) resetItemsDraft();
}
function resetItemsDraft() {
  draftItems = items.map(i => ({
    key: i.id, id: i.id, stage: i.stage, category: i.category, name: i.name, minStock: i.minStock, active: i.active,
    orig: { name: i.name, minStock: i.minStock, active: i.active },
  }));
}
function draftByKey(key) {
  return draftItems.find(d => d.key === key);
}
// 같은 구분·같은 카테고리의 사용 중 품목과 이름이 겹치는지 (대소문자 무시). 개발 C3Pro와 양산 C3Pro는 함께 있어도 된다.
function nameTaken(stage, cat, name, exceptKey) {
  const low = name.toLowerCase();
  return draftItems.some(d => d.stage === stage && d.category === cat && d.active && d.key !== exceptKey && d.name.toLowerCase() === low);
}

// 저장할 품목 변경 목록: 삭제 → 수정·복구 → 추가 순서
function itemChangeList() {
  if (!draftItems) return [];
  const dels = [], upds = [], adds = [];
  draftItems.forEach(d => {
    if (d.isNew) {
      if (!d.active) return;
      const ch = { op: 'add', stage: d.stage, category: d.category, name: d.name };
      if (d.minStock !== null) ch.minStock = d.minStock;
      adds.push(ch);
      return;
    }
    if (!itemIsChanged(d)) return;
    const ch = { op: 'update', id: d.id };
    if (d.name !== d.orig.name) ch.name = d.name;
    if (!sameMin(d.minStock, d.orig.minStock)) ch.minStock = d.minStock;
    if (d.active !== d.orig.active) ch.active = d.active;
    (ch.active === false ? dels : upds).push(ch);
  });
  return [...dels, ...upds, ...adds];
}

// ─── 설정 화면: 그리기 ───────────────────────────────────
function renderSettings() {
  if (!draftItems || !draftOperators) return;
  renderOperatorChips();
  renderStageTabs();
  renderModelGroups();
  updateSaveBtn();
}

function updateSaveBtn() {
  const n = countChanges();
  const btn = document.getElementById('settings-save-btn');
  btn.textContent = n ? `💾 설정 저장 · 변경 ${n}건` : '💾 설정 저장';
  btn.classList.toggle('dirty', n > 0);
}

function renderOperatorChips() {
  const dis = isReadOnly() ? ' disabled' : '';
  const box = document.getElementById('op-chips');
  box.innerHTML = draftOperators.length
    ? draftOperators.map((o, i) => `<span class="chip"><span class="chip-name">${escapeHtml(o)}</span><button type="button" class="chip-x" data-action="op-del" data-idx="${i}" title="삭제"${dis}>✕</button></span>`).join('')
    : '<span class="set-empty">담당자가 없습니다</span>';
  document.getElementById('op-add-input').disabled = isReadOnly();
}

// 이름 칸: 평소엔 누르면 고칠 수 있는 버튼, 바뀐 줄은 아래에 "이름 변경: 옛→새"
function nameCellHtml(d) {
  let sub = '';
  if (d.isNew) sub = '<div class="set-sub new">신규</div>';
  else if (d.name !== d.orig.name) sub = `<div class="set-sub">이름 변경: ${escapeHtml(d.orig.name)}→${escapeHtml(d.name)}</div>`;
  return `<button type="button" class="set-name" data-action="rename" title="눌러서 이름 바꾸기">${escapeHtml(d.name)}</button>${sub}`;
}

function itemRowHtml(d, dis) {
  const st  = d.isNew ? null : stockOf(d.id);
  // 최소재고를 비우면 기본값이 적용된다: 원래 기본값이던 품목은 재고현황의 기준(minQty)을 안내로 보여준다
  const ph  = '기본 ' + ((!d.isNew && d.orig.minStock === null && st) ? st.minQty : DEFAULT_MIN_STOCK);
  const val = d.minStock === null ? '' : d.minStock;
  return `<div class="set-row${itemIsChanged(d) ? ' changed' : ''}" data-key="${escapeHtml(d.key)}">
    <div class="set-name-cell">${nameCellHtml(d)}</div>
    <label class="set-min"><span>최소</span><input type="number" class="set-min-input" min="0" step="1" value="${escapeHtml(val)}" placeholder="${escapeHtml(ph)}"${dis}></label>
    <button type="button" class="set-x" data-action="item-del" title="삭제"${dis}>✕</button>
  </div>`;
}

function deletedRowHtml(d, dis) {
  const st = d.isNew ? null : stockOf(d.id);
  const pending = !d.isNew && d.orig.active ? ' · 삭제 예정' : '';
  return `<div class="set-row deleted" data-key="${escapeHtml(d.key)}">
    <div class="set-name-cell"><span class="set-name-static">${escapeHtml(d.name)}</span><div class="set-sub">현재고 ${escapeHtml(st ? st.qty || 0 : 0)}개${pending}</div></div>
    <button type="button" class="restore-btn" data-action="item-restore"${dis}>복구</button>
  </div>`;
}

// 구분 탭: 탭 이름에 그 구분의 사용 중 품목 수를 보여 준다 (예 "양산 · 0개")
function renderStageTabs() {
  const box = document.getElementById('model-stage-tabs');
  if (!box) return;
  box.innerHTML = STAGES.map(st => {
    const n = draftItems.filter(d => d.stage === st && d.active).length;
    const on = st === settingsStage;
    return `<button type="button" class="stage-tab ${st}${on ? ' active' : ''}" data-action="stage-tab" data-stage="${st}" aria-pressed="${on}">${STAGE_LABEL[st]} · ${n}개</button>`;
  }).join('');
}

function renderModelGroups() {
  const dis = isReadOnly() ? ' disabled' : '';
  const st  = settingsStage;
  const stItems = draftItems.filter(d => d.stage === st);
  const hint = stItems.some(d => d.active) ? '' :
    `<div class="stage-empty ${st}">${STAGE_LABEL[st]} 품목을 등록하세요<small>아래 카테고리를 눌러 열고 모델명을 추가하세요</small></div>`;
  document.getElementById('model-groups').innerHTML = hint + CATS.map(cat => {
    const list    = stItems.filter(d => d.category === cat);
    const active  = list.filter(d => d.active);
    const deleted = list.filter(d => !d.active);
    const gk      = groupKey(st, cat);
    const open    = openCats.has(gk);
    let body = '';
    if (open) {
      body = '<div class="cat-body">' +
        active.map(d => itemRowHtml(d, dis)).join('') +
        `<div class="add-row"><input type="text" class="cat-add-input" data-cat="${cat}" placeholder="${STAGE_LABEL[st]} 모델명 입력" maxlength="60"${dis}><button type="button" class="add-btn" data-action="item-add" data-cat="${cat}"${dis}>+ 추가</button></div>`;
      if (deleted.length) {
        const showDel = showDeleted.has(gk);
        body += `<button type="button" class="deleted-toggle" data-action="deleted-toggle" data-cat="${cat}">${showDel ? '▲' : '▼'} 삭제된 모델 ${deleted.length}개 ${showDel ? '접기' : '보기'}</button>`;
        if (showDel) body += deleted.map(d => deletedRowHtml(d, dis)).join('');
      }
      body += '</div>';
    }
    return `<div class="cat-group">
      <button type="button" class="cat-head" data-action="cat-toggle" data-cat="${cat}" aria-expanded="${open}">
        <span class="cat-arrow">${open ? '▼' : '▶'}</span><span class="cat-name">${escapeHtml(CAT_FULL[cat])}</span><span class="cat-count">· ${active.length}개</span>
      </button>${body}</div>`;
  }).join('');
}

// ─── 설정 화면: 조작 ─────────────────────────────────────
// 한 번만 연결하는 이벤트 위임. 값은 data 속성으로 받고 인라인 핸들러에는 넣지 않는다.
function initSettingsEvents() {
  const page = document.getElementById('page-settings');
  page.addEventListener('click', e => {
    const el = e.target.closest('[data-action]');
    if (!el || !page.contains(el)) return;
    const action = el.dataset.action;
    const cat = CATS.includes(el.dataset.cat) ? el.dataset.cat : null;
    const row = el.closest('.set-row');
    switch (action) {
      case 'stage-tab':
        if (STAGES.includes(el.dataset.stage)) { settingsStage = el.dataset.stage; renderStageTabs(); renderModelGroups(); }
        break;
      case 'cat-toggle':     if (cat) { toggleSet(openCats, groupKey(settingsStage, cat)); renderModelGroups(); } break;
      case 'deleted-toggle': if (cat) { toggleSet(showDeleted, groupKey(settingsStage, cat)); renderModelGroups(); } break;
      case 'op-add':     addOperator(); break;
      case 'op-del':     removeOperator(Number(el.dataset.idx)); break;
      case 'item-add':   addItem(cat); break;
      case 'item-del':   if (row) deleteItem(row.dataset.key); break;
      case 'item-restore': if (row) restoreItem(row.dataset.key); break;
      case 'rename':     if (row) startRename(row); break;
    }
  });
  page.addEventListener('keydown', e => {
    const t = e.target;
    if (t.id === 'op-add-input' && e.key === 'Enter') { e.preventDefault(); addOperator(); }
    else if (t.classList.contains('cat-add-input') && e.key === 'Enter') { e.preventDefault(); addItem(t.dataset.cat); }
    else if (t.classList.contains('set-name-edit')) {
      if (e.key === 'Enter') { e.preventDefault(); commitRename(t); }
      else if (e.key === 'Escape') { e.preventDefault(); cancelRename(t); }
    }
  });
  page.addEventListener('input', e => {
    const t = e.target;
    if (!t.classList.contains('set-min-input')) return;
    const row = t.closest('.set-row');
    const d = row && draftByKey(row.dataset.key);
    if (!d || guardWrite()) return;
    d.minStock = parseMin(t.value);
    row.classList.toggle('changed', itemIsChanged(d));
    updateSaveBtn();
  });
  // blur는 버블링하지 않아 focusout으로 받는다 (이름 고치던 칸에서 벗어나면 확정)
  page.addEventListener('focusout', e => {
    if (e.target.classList.contains('set-name-edit')) commitRename(e.target);
  });
}

function toggleSet(set, v) {
  if (!v) return;
  if (set.has(v)) set.delete(v); else set.add(v);
}
// 최소재고 입력값: 빈 칸 = 기본값(null), 그 밖에는 0 이상의 정수
function parseMin(v) {
  if (String(v).trim() === '') return null;
  const n = Math.floor(Number(v));
  return isNaN(n) ? null : Math.max(0, n);
}

function addOperator() {
  if (guardWrite()) return;
  const inp = document.getElementById('op-add-input');
  const name = inp.value.trim();
  if (!name) return;
  if (draftOperators.some(o => o.toLowerCase() === name.toLowerCase())) {
    showToast('이미 있는 담당자입니다: ' + name, 'warn');
    return;
  }
  draftOperators.push(name);
  inp.value = '';
  renderOperatorChips();
  updateSaveBtn();
  inp.focus();
}
function removeOperator(idx) {
  if (guardWrite() || !(idx >= 0 && idx < draftOperators.length)) return;
  draftOperators.splice(idx, 1);
  renderOperatorChips();
  updateSaveBtn();
}

function addItem(cat) {
  if (guardWrite() || !cat) return;
  const inp = document.querySelector(`.cat-add-input[data-cat="${cat}"]`);
  const name = inp ? inp.value.trim() : '';
  if (!name) return;
  const st = settingsStage;
  if (nameTaken(st, cat, name, null)) {
    showToast(`${STAGE_LABEL[st]} ${CAT_FULL[cat]}에 같은 이름이 이미 있습니다: ${name}`, 'warn');
    return;
  }
  draftItems.push({ key: 'new_' + (++newItemSeq), stage: st, category: cat, name, minStock: null, active: true, isNew: true });
  renderStageTabs();
  renderModelGroups();
  updateSaveBtn();
  const next = document.querySelector(`.cat-add-input[data-cat="${cat}"]`);   // 이어서 바로 추가할 수 있게
  if (next) next.focus();
}

async function deleteItem(key) {
  if (guardWrite()) return;
  const d = draftByKey(key);
  if (!d) return;
  if (d.isNew) {
    draftItems = draftItems.filter(x => x !== d);     // 저장 전에 만든 줄은 그냥 없앤다
  } else {
    const st  = stockOf(d.id);
    const qty = st ? (st.qty || 0) : 0;
    if (qty !== 0 && !(await askDialog({ message: `${STAGE_LABEL[d.stage] || ''} ${d.name} — 현재고 ${qty}개가 남아 있습니다.\n삭제해도 기록과 재고는 남습니다. 계속할까요?`, okText: '삭제', danger: true }))) return;
    d.active = false;
  }
  renderStageTabs();
  renderModelGroups();
  updateSaveBtn();
}
function restoreItem(key) {
  if (guardWrite()) return;
  const d = draftByKey(key);
  if (!d) return;
  if (nameTaken(d.stage, d.category, d.name, d.key)) {
    showToast(`${STAGE_LABEL[d.stage]}에 같은 이름의 모델이 이미 있어 복구할 수 없습니다: ${d.name}`, 'warn');
    return;
  }
  d.active = true;
  renderStageTabs();
  renderModelGroups();
  updateSaveBtn();
}

// 이름 바꾸기: 이름 칸만 입력칸으로 바꾼다 (다른 줄의 ✕·입력칸은 그대로 두어 클릭이 씹히지 않게)
function startRename(row) {
  if (guardWrite()) return;
  const d = draftByKey(row.dataset.key);
  if (!d) return;
  const cell = row.querySelector('.set-name-cell');
  cell.innerHTML = '<input type="text" class="set-name-edit" maxlength="60">';
  const inp = cell.firstElementChild;
  inp.value = d.name;
  inp.focus();
  inp.select();
}
function refreshNameCell(row) {
  const d = draftByKey(row.dataset.key);
  if (!d) return;
  row.querySelector('.set-name-cell').innerHTML = nameCellHtml(d);
  row.classList.toggle('changed', itemIsChanged(d));
  updateSaveBtn();
}
function commitRename(inp) {
  if (inp.dataset.done) return;
  inp.dataset.done = '1';
  const row = inp.closest('.set-row');
  const d = row && draftByKey(row.dataset.key);
  if (!d) return;
  const name = inp.value.trim();
  if (name && name !== d.name) {
    if (nameTaken(d.stage, d.category, name, d.key)) {
      showToast(`${STAGE_LABEL[d.stage]} ${CAT_FULL[d.category]}에 같은 이름이 이미 있습니다: ${name}`, 'warn');
    } else {
      d.name = name;
    }
  }
  refreshNameCell(row);
}
function cancelRename(inp) {
  inp.dataset.done = '1';
  const row = inp.closest('.set-row');
  if (row) refreshNameCell(row);
}

// ─── 설정 저장 (Sheets) ──────────────────────────────────
// 품목 변경은 saveItems 한 번(전부 성공하거나 전부 실패), 담당자는 바뀐 경우에만 saveOperators.
async function saveSettings() {
  if (guardWrite()) return;
  const pending = [...document.querySelectorAll('#op-add-input, .cat-add-input')].find(i => i.value.trim());
  if (pending) {
    showToast('입력만 하고 추가하지 않은 이름이 있습니다 — + 추가를 누르거나 지워 주세요', 'warn');
    return;
  }
  const changes = itemChangeList();
  const opsChanged = operatorsChanged();
  if (!changes.length && !opsChanged) { showToast('변경된 내용이 없습니다', 'warn'); return; }

  setLoading(true);
  let touched = false;
  try {
    if (changes.length) {
      const res = await fetchPost({ action: 'saveItems', changes });
      touched = true;
      if (Array.isArray(res.items)) {
        items = res.items.map(normalizeItem);
        indexItems();
        resetItemsDraft();
      } else {
        draftItems = null;      // 응답에 items가 없으면 아래 loadData가 서버 값으로 다시 만든다
      }
    }
    if (opsChanged) {
      const res = await fetchPost({ action: 'saveOperators', operators: draftOperators });
      touched = true;
      settings = { ...settings, operators: Array.isArray(res.operators) ? res.operators.map(String) : [...draftOperators] };
      baseOperators = [...settings.operators];
      draftOperators = [...baseOperators];
    }
    showToast('설정이 Sheets에 저장되었습니다', 'success');
    setSyncStatus('ok');
  } catch(e) {
    if (e.uncertain) touched = true;   // 서버에 반영됐을 수도 있으니 아래에서 서버 값으로 다시 맞춘다
    showToast('저장 실패: ' + e.message, 'error', e.uncertain ? 7000 : undefined);
  } finally {
    setLoading(false);
    if (touched) { renderAll(); loadData(); }   // 이름이 바뀐 재고 행 등을 서버 기준으로 맞춘다
  }
}

// ─── 레코드 정규화 (시트 직접 입력 호환) ─────────────────
function normalizeRecord(r) {
  return { ...r, type: normalizeType(r.type), ts: normalizeTs(r.ts) };
}
function normalizeType(t) {
  if (!t) return 'in';
  if (t === '입고') return 'in';
  if (t === '출고') return 'out';
  return String(t).toLowerCase();
}
function normalizeTs(ts) {
  if (!ts) return new Date().toISOString();
  const s = String(ts).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s)) return s.replace(' ', 'T') + '+09:00';
  return s;
}

// ─── 입출고 타입 ─────────────────────────────────────────
function setType(t) {
  currentType = t;
  document.querySelectorAll('.type-btn').forEach(b => b.classList.remove('active'));
  document.querySelector('.type-btn.' + t).classList.add('active');
  updateSubmitBtn();
}
// 제출 버튼: 색은 입고/출고, 문구에는 구분을 넣어 잘못 고른 걸 한 번 더 알아보게 한다 (예 "▼ 양산 출고 기록")
function updateSubmitBtn() {
  const btn = document.getElementById('submit-btn');
  btn.className = 'submit-btn ' + (currentType === 'in' ? 'in-mode' : 'out-mode');
  btn.textContent = (currentType === 'in' ? '▲ ' : '▼ ') + STAGE_LABEL[currentStage] + (currentType === 'in' ? ' 입고 기록' : ' 출고 기록');
}

// ─── 구분 (개발 / 양산) ──────────────────────────────────
// 구분을 바꾸면 모델 선택지가 그 구분 품목으로 바뀌고, 이전에 고른 모델·시리얼은 풀린다.
function setStage(stage, opts) {
  stage = normalizeStage(stage);
  const changed = stage !== currentStage;
  currentStage = stage;
  if (!opts || opts.remember !== false) saveStagePref(stage);
  document.querySelectorAll('#stage-toggle .stage-btn').forEach(b => {
    const on = b.dataset.stage === stage;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  document.getElementById('page-record').dataset.stage = stage;
  document.getElementById('stage-note').textContent = STAGE_LABEL[stage] + ' 품목의 재고에 기록됩니다';
  const curTag = document.getElementById('cur-stage');
  curTag.textContent = STAGE_LABEL[stage];
  curTag.className = 'stage-tag ' + stage;
  updateSubmitBtn();
  if (changed) resetSerial();
  updateModels();
}

// ─── 모델 업데이트 ───────────────────────────────────────
// 지금 고른 구분 + 선택한 카테고리의 사용 중(active) 품목만 보여준다. value는 품목 ID, 표시는 현재 이름.
// keep=true면 지금 고른 품목을 (아직 목록에 있으면) 유지한다 — 데이터를 새로 받아도 선택이 풀리지 않게.
function updateModels(keep) {
  const cat      = document.getElementById('category').value;
  const modelSel = document.getElementById('model');
  const prev     = keep ? modelSel.value : '';

  modelSel.innerHTML = '<option value="">-- 선택 --</option>';
  if (cat) {
    modelSel.innerHTML += items
      .filter(i => i.stage === currentStage && i.category === cat && i.active)
      .map(i => `<option value="${escapeHtml(i.id)}">${escapeHtml(i.name)}</option>`).join('');
  }
  if (prev && [...modelSel.options].some(o => o.value === prev)) modelSel.value = prev;
  updateCurrentStock();
}

// ─── 현재 재고 표시 ──────────────────────────────────────
function updateCurrentStock() {
  const category = document.getElementById('category').value;
  const itemId   = document.getElementById('model').value;
  const el       = document.getElementById('current-stock');

  if (!category || !itemId) {
    el.textContent = '—';
    el.className = 'current-num';
    updateSerialUI();
    return;
  }

  const found = stockOf(itemId);
  if (!found) {
    el.textContent = '0';
    el.className = 'current-num ok';
  } else {
    const isLow = found.minQty > 0 && found.qty <= found.minQty;
    el.textContent = found.qty;
    el.className = 'current-num ' + (isLow ? 'low' : 'ok');
  }
  updateSerialUI();
}

function resetSerial() {
  currentSerial = null;
  updateSerialUI();
}

function updateSerialUI() {
  const cat = document.getElementById('category').value;
  const isSerialCat = cat === 'MCU' || cat === 'PC';
  const serialRow = document.getElementById('serial-row');
  const qtyInput  = document.getElementById('qty-input');
  const qtyBtns   = document.querySelectorAll('.qty-controls button');

  if (currentSerial && isSerialCat) {
    serialRow.style.display = 'block';
    document.getElementById('serial-value').textContent = currentSerial;
    qtyInput.value = 1;
    qtyInput.disabled = true;
    qtyBtns.forEach(b => b.disabled = true);
  } else {
    serialRow.style.display = 'none';
    qtyInput.disabled = false;
    qtyBtns.forEach(b => b.disabled = false);
  }
}

// ─── 수량 ───────────────────────────────────────────────
function changeQty(d) {
  if (currentSerial) return;
  const inp=document.getElementById('qty-input');
  inp.value=Math.max(1,parseInt(inp.value||1)+d);
}
function sanitizeQty(inp) {
  const v = parseInt(inp.value);
  inp.value = isNaN(v) || v < 1 ? 1 : v;
}

// ─── 기록 제출 ───────────────────────────────────────────
async function submitRecord() {
  if (guardWrite()) return;
  const operator = document.getElementById('operator').value;
  const category = document.getElementById('category').value;
  const itemId   = document.getElementById('model').value;
  const qty      = parseInt(document.getElementById('qty-input').value);
  const memo     = document.getElementById('memo').value.trim();

  if (!operator) { showToast('담당자를 선택하세요', 'error'); return; }
  if (!category) { showToast('카테고리를 선택하세요', 'error'); return; }
  if (!itemId)   { showToast('모델을 선택하세요', 'error'); return; }
  if (!qty||qty<1) { showToast('수량을 확인하세요', 'error'); return; }

  const item = itemById[itemId];
  if (!item) { showToast('품목을 찾을 수 없습니다 — 새로고침 후 다시 선택하세요', 'error'); return; }
  if (item.stage !== currentStage) { showToast('선택한 구분과 품목의 구분이 다릅니다 — 모델을 다시 선택하세요', 'error'); return; }
  const stageName = STAGE_LABEL[item.stage];

  const serial = currentSerial || '';
  // model은 기록 당시 이름으로 원장에 남는다 (재고 계산은 itemId 기준)
  const record = {
    id: Date.now(), ts: new Date().toISOString(),
    type: currentType, operator, itemId, category: item.category, model: item.name, qty, memo, serial
  };

  // 현재고보다 많이 출고하면 확인만 받는다 (막지는 않음)
  if (currentType === 'out') {
    const st  = stockOf(itemId);
    const cur = st ? (st.qty || 0) : 0;
    if (qty > cur && !(await askDialog({ message: `${stageName} 현재고 ${cur}개보다 많이 출고합니다. 계속할까요?`, okText: stageName + ' 출고' }))) return;
  }

  setLoading(true);
  const btn = document.getElementById('submit-btn');
  btn.disabled = true;

  try {
    await fetchPost(record);
    const label = (currentType==='in'?'▲ ':'▼ ') + stageName + (currentType==='in'?' 입고':' 출고') + ' 기록 완료';
    showToast(serial ? label + ' · ' + serial : label + ' ('+qty+'개)', 'success');
    document.getElementById('qty-input').value = 1;
    document.getElementById('memo').value = '';
    const wasSerial = !!serial;
    currentSerial = null;
    await loadData();
    if (wasSerial) {
      setTimeout(() => startScan(), 600);
    }
  } catch(e) {
    if (e.uncertain) {
      // 서버에는 들어갔을 수도 있다 — 다시 누르면 두 번 기록될 수 있으니 최신 기록을 불러와 보여준다
      showToast('기록 확인 필요: ' + e.message + '. 최근 기록을 확인한 뒤 없을 때만 다시 입력하세요', 'error', 7000);
      loadData();
    } else {
      showToast('기록 실패: ' + e.message, 'error');
    }
  } finally {
    setLoading(false);
    btn.disabled = false;
  }
}

// ─── fetch POST ──────────────────────────────────────────
// 백엔드(Code.gs)는 쓰기마다 항상 JSON {status:'ok'|'error'}로 답한다.
// 그러니 JSON이 아니거나 status가 'ok'가 아니면 성공으로 보지 않는다.
// JSON이 아닌 응답(구글 HTML 오류 페이지, 시간 초과 등)은 서버에서 저장됐는지 알 수 없으므로 uncertain 표시를 붙인다.
async function fetchPost(body) {
  if (BACKEND_BLOCK) throw new Error(BACKEND_BLOCK);
  const res = await fetch(GS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ ...body, client: 4, token: GS_TOKEN })
  });
  if (!res.ok) throw postUncertain('서버 응답 오류 (' + res.status + ')');
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch(e) {
    console.warn('fetchPost: JSON이 아닌 응답', res.status, text.slice(0, 300));
    throw postUncertain('서버가 알 수 없는 응답을 보냈습니다');
  }
  if (!data || typeof data !== 'object') throw postUncertain('서버 응답이 비어 있습니다');
  if (data.status === 'error') throw new Error(data.msg || 'API 오류');
  if (data.status !== 'ok') throw postUncertain('서버 응답에 처리 결과가 없습니다');
  return data;
}
function postUncertain(msg) {
  const e = new Error(msg + ' — 저장됐는지 확인할 수 없습니다');
  e.uncertain = true;
  return e;
}

// ─── 재고 차트 ───────────────────────────────────────────
const CAT_COLORS = {
  MCU: '#4f8cff', PC: '#00e0a1', SMPS: '#ffb347', PCB: '#a78bfa', HARNESS: '#fb923c'
};
const CAT_LABEL = {MCU:'MCU', PC:'PC', SMPS:'SMPS', PCB:'PCB', HARNESS:'케이블'};

// 차트는 구분·카테고리 필터를 따른다 (검색어는 목록에만 적용).
// 전체: 카테고리별 막대를 개발·양산 두 계열로 쌓는다. 카테고리를 고르면: 모델별 막대(구분 색, 부족하면 빨강).
function buildChartData() {
  const stages = stockStageFilter === 'ALL' ? STAGES : [stockStageFilter];
  const rows = visibleStock({ cat: currentStockFilter, stage: stockStageFilter });
  if (currentStockFilter === 'ALL') {
    return {
      labels: CATS.map(c => CAT_LABEL[c]),
      datasets: stages.map(st => ({
        label: STAGE_LABEL[st],
        data: CATS.map(c => rows.filter(s => s.category === c && stageOfStock(s) === st).reduce((sum, s) => sum + (s.qty || 0), 0)),
        backgroundColor: STAGE_COLORS[st],
      })),
    };
  }
  // 같은 이름이 개발·양산에 다 보이면 막대 이름에 구분을 붙여 구별한다
  const nameCount = {};
  rows.forEach(s => { const n = itemNameOf(s).toLowerCase(); nameCount[n] = (nameCount[n] || 0) + 1; });
  const labels = rows.map(s => itemNameOf(s) + (nameCount[itemNameOf(s).toLowerCase()] > 1 ? ' (' + STAGE_LABEL[stageOfStock(s)] + ')' : ''));
  return {
    labels,
    datasets: stages.map(st => ({
      label: STAGE_LABEL[st],
      data: rows.map(s => stageOfStock(s) === st ? (s.qty || 0) : null),
      backgroundColor: rows.map(s => (s.minQty > 0 && s.qty <= s.minQty) ? cssVar('--danger', '#ff5c5c') : STAGE_COLORS[st]),
    })),
  };
}

function renderChart() {
  const canvas = document.getElementById('stock-chart');
  if (!canvas || typeof Chart === 'undefined') return;

  const { labels, datasets } = buildChartData();
  datasets.forEach(d => { d.borderRadius = 4; d.borderSkipped = false; });
  // 범례는 HTML로 그린다 (막대 하나하나를 부족 표시로 빨갛게 칠해도 범례 색은 그대로 두려고)
  const stagesShown = datasets.map(d => d.label);
  STAGES.forEach(st => {
    const lg = document.getElementById('lg-' + st);
    if (lg) lg.style.display = stagesShown.includes(STAGE_LABEL[st]) ? '' : 'none';
  });
  const chartOpts = {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { display: false },
      tooltip: {
        backgroundColor: cssVar('--surface', '#1a1d27'),
        borderColor: cssVar('--border', '#2e3347'),
        borderWidth: 1,
        titleColor: cssVar('--text', '#e8eaf0'),
        bodyColor: cssVar('--muted', '#7b82a0'),
        callbacks: { label: ctx => ' ' + ctx.dataset.label + ' ' + ctx.parsed.y + ' 개' }
      }
    },
    scales: {
      x: {
        stacked: true,
        grid: { color: cssVar('--chart-grid', '#2e3347') },
        ticks: { color: cssVar('--chart-tick', '#7b82a0'), font: { family: cssVar('--mono', 'IBM Plex Mono'), size: 10 } }
      },
      y: {
        stacked: true,
        grid: { color: cssVar('--chart-grid', '#2e3347') },
        ticks: { color: cssVar('--chart-tick', '#7b82a0'), font: { family: cssVar('--mono', 'IBM Plex Mono'), size: 10 }, precision: 0 },
        beginAtZero: true
      }
    }
  };

  if (stockChart) {
    stockChart.data.labels = labels;
    stockChart.data.datasets = datasets;
    stockChart.update('none');
  } else {
    stockChart = new Chart(canvas, {
      type: 'bar',
      data: { labels, datasets },
      options: chartOpts
    });
  }
}

// ─── 재고현황 ────────────────────────────────────────────
function filterStock(cat, el) {
  currentStockFilter = cat;
  document.querySelectorAll('#stock-filter .filter-chip').forEach(c=>c.classList.remove('active'));
  el.classList.add('active');
  renderStock();
}
function setStockStage(stage, el) {
  stockStageFilter = (stage === 'dev' || stage === 'mass') ? stage : 'ALL';
  document.querySelectorAll('#stage-filter .filter-chip').forEach(c => c.classList.toggle('active', c === el));
  renderStock();
}
function initStockEvents() {
  const q = document.getElementById('stock-search');
  q.addEventListener('input', () => { stockQuery = q.value; renderStock(); });
  document.getElementById('stock-search-clear').addEventListener('click', () => {
    q.value = ''; stockQuery = ''; renderStock(); q.focus();
  });
}

// 검색어가 품목의 현재 이름 또는 옛 이름(aliases)에 들어 있는지 (대소문자 무시)
function matchesQuery(itemId, name, query) {
  const low = query.trim().toLowerCase();
  if (!low) return true;
  if (String(name).toLowerCase().includes(low)) return true;
  const it = itemById[itemId];
  return !!it && it.aliases.some(a => a.toLowerCase().includes(low));
}

// 목록·차트에 올릴 재고 행. 삭제된(inactive) 품목은 재고가 0이면 뺀다.
// cat·stage는 'ALL' 또는 값, query는 목록에서만 쓴다.
function visibleStock({ cat = 'ALL', stage = 'ALL', query = '' } = {}) {
  return stockData.filter(s => {
    if (cat !== 'ALL' && s.category !== cat) return false;
    if (stage !== 'ALL' && stageOfStock(s) !== stage) return false;
    const it = itemById[s.itemId];
    if (it && !it.active && (s.qty || 0) === 0) return false;
    return matchesQuery(s.itemId, itemNameOf(s), query);
  });
}

function lastRecordStr(itemId) {
  const lastRec = records
    .filter(r => r.itemId === itemId)
    .sort((a, b) => new Date(b.ts) - new Date(a.ts))[0];
  return lastRec
    ? new Date(lastRec.ts).toLocaleDateString('ko-KR', {month:'2-digit', day:'2-digit'})
      + ' ' + (lastRec.type === 'in' ? '▲' : '▼')
    : null;
}

function stockCardHtml(s, tag) {
  const isLow = !tag && s.minQty > 0 && s.qty <= s.minQty;
  const lastStr = lastRecordStr(s.itemId);
  const style = tag ? ' style="opacity:0.45;border-style:dashed"' : '';
  const st = stageOfStock(s);
  return `<div class="stock-card stage-${st} ${isLow?'low':''}" data-item-id="${escapeHtml(s.itemId)}"${style}>
    <div class="stock-tags">
      <span class="stock-cat">${escapeHtml(CAT_LABEL[s.category]||s.category)}</span>
      ${stageTagHtml(st)}
    </div>
    <div class="stock-info">
      <div class="stock-model">${escapeHtml(itemNameOf(s))}</div>
      ${lastStr ? `<div class="stock-last">${lastStr}</div>` : ''}
    </div>
    <div class="stock-qty">
      <div class="num ${isLow?'low':'ok'}">${escapeHtml(s.qty)}</div>
      <small>${tag ? escapeHtml(tag) : (isLow ? '⚠ 부족' : '정상')}</small>
    </div>
    <span class="stock-chevron">›</span>
  </div>`;
}

function renderStock() {
  const list   = document.getElementById('stock-list');
  const syncEl = document.getElementById('last-sync-text');
  if (lastSyncTime) syncEl.textContent = '최근 동기화: ' + lastSyncTime.toLocaleTimeString('ko-KR');
  document.getElementById('stock-search-clear').style.display = stockQuery ? '' : 'none';

  renderChart();

  // 숨김 구역: 숨긴 품목 + 삭제됐지만 재고가 남은 품목 (같은 구분·카테고리·검색 필터를 따른다)
  const rows = visibleStock({ cat: currentStockFilter, stage: stockStageFilter, query: stockQuery });
  const inFold = s => { const it = itemById[s.itemId]; return !!it && (it.hidden || !it.active); };
  const data = rows.filter(s => !inFold(s));
  const hiddenInView = rows.filter(inFold);

  if (!data.length && !hiddenInView.length) {
    const filtered = stockStageFilter !== 'ALL' || currentStockFilter !== 'ALL' || stockQuery.trim() !== '';
    const noItemsInStage = stockStageFilter !== 'ALL' && !items.some(i => i.stage === stockStageFilter);
    list.innerHTML = filtered
      ? `<div class="empty-state"><div class="icon">🔍</div>검색 결과가 없습니다${noItemsInStage ? `<br><small>${STAGE_LABEL[stockStageFilter]} 품목이 아직 없습니다 · 설정에서 등록하세요</small>` : ''}</div>`
      : '<div class="empty-state"><div class="icon">📦</div>기록된 재고가 없습니다</div>';
    return;
  }
  list.innerHTML = data.map(s => stockCardHtml(s, '')).join('');

  if (hiddenInView.length) {
    const nDel = hiddenInView.filter(s => !itemById[s.itemId].active).length;
    const label = nDel ? `숨김·삭제된 항목 ${hiddenInView.length}개` : `숨긴 항목 ${hiddenInView.length}개`;
    list.innerHTML += `<button onclick="toggleShowHidden()" style="width:100%;margin-top:10px;padding:11px;border-radius:8px;border:1px dashed var(--border);background:none;color:var(--muted);font-family:var(--mono);font-size:12px;cursor:pointer;">
      ${showHidden ? '▲ 접기' : `⊙ ${label} 보기`}
    </button>`;
    if (showHidden) {
      list.innerHTML += hiddenInView.map(s => stockCardHtml(s, itemById[s.itemId].active ? '숨김' : '삭제됨')).join('');
    }
  }
}

function toggleShowHidden() {
  showHidden = !showHidden;
  renderStock();
}

// ─── 아이템 상세 드로어 ──────────────────────────────────
function openItemDetail(itemId) {
  const item = itemById[itemId];
  if (!item) return;
  detailItem = { id: itemId };
  detailTypeFilter = 'ALL';

  renderDetailHead();
  renderDetailStats();

  document.querySelectorAll('.detail-filter .filter-chip').forEach(c => c.classList.remove('active'));
  document.querySelector('.detail-filter .filter-chip').classList.add('active');

  loadItemHistory(itemId);

  const noteEl = document.getElementById('detail-note');
  noteBaseline = item.note || '';
  noteEl.value = noteBaseline;
  setNoteStatus('');

  document.getElementById('detail-overlay').classList.add('visible');
  document.getElementById('detail-drawer').classList.add('visible');
}

// 제목·카테고리·숨김 버튼 (이름이 바뀌거나 숨김 상태가 바뀌면 다시 그린다)
function renderDetailHead() {
  const item = detailItem && itemById[detailItem.id];
  if (!item) return;
  document.getElementById('detail-title').textContent = item.name;
  const stageEl = document.getElementById('detail-stage');
  stageEl.textContent = STAGE_LABEL[item.stage];
  stageEl.className = 'stage-tag ' + item.stage;
  document.getElementById('detail-cat').textContent =
    (CAT_LABEL[item.category] || item.category).toUpperCase() + (item.active ? '' : ' · 삭제됨');

  const hideBtn = document.getElementById('hide-toggle-btn');
  hideBtn.textContent = item.hidden ? '⊕ 숨김 해제' : '⊖ 이 항목 숨기기';
  hideBtn.style.color = item.hidden ? 'var(--accent2)' : 'var(--muted)';
  hideBtn.style.borderColor = item.hidden ? 'rgba(0,224,161,0.3)' : 'var(--border)';
}

// 현재고·총입고·총출고는 재고현황(전체 기록 기준)에서 가져온다. records는 최근 200건뿐이라 합산하면 틀린다.
function renderDetailStats() {
  if (!detailItem) return;
  const found = stockOf(detailItem.id);
  const currentQty = found ? (found.qty || 0) : 0;
  const totalIn    = found ? (found.inQty || 0) : 0;
  const totalOut   = found ? (found.outQty || 0) : 0;
  const isLow = found && found.minQty > 0 && currentQty <= found.minQty;

  document.getElementById('detail-stats').innerHTML = `
    <div class="detail-stat">
      <div class="stat-val ${isLow ? 'low' : 'ok'}">${escapeHtml(currentQty)}</div>
      <div class="stat-lbl">현재고</div>
    </div>
    <div class="detail-stat">
      <div class="stat-val in">${escapeHtml(totalIn)}</div>
      <div class="stat-lbl">총 입고</div>
    </div>
    <div class="detail-stat">
      <div class="stat-val out">${escapeHtml(totalOut)}</div>
      <div class="stat-lbl">총 출고</div>
    </div>`;
}

// 드로어 이력: v3면 품목 전체 이력을 따로 불러오고, 아니면(또는 실패하면) 최근 200건에서 걸러 쓴다.
async function loadItemHistory(itemId) {
  const seq = ++detailHistorySeq;
  if (apiVersion < 3 || BACKEND_BLOCK) {      // itemHistory는 읽기 동작이라 v3 백엔드에서도 쓸 수 있다
    detailHistory = { state: 'failed', records: [] };
    renderItemHistory();
    return;
  }
  detailHistory = { state: 'loading', records: [] };
  renderItemHistory();
  try {
    const url = GS_URL + '?action=itemHistory&client=4&itemId=' + encodeURIComponent(itemId)
              + '&token=' + encodeURIComponent(GS_TOKEN);
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) throw new Error('서버 응답 오류 (' + res.status + ')');
    const data = await res.json();
    if (data.status !== 'ok') throw new Error(data.msg || 'API 오류');
    if (seq !== detailHistorySeq || !detailItem) return;   // 그 사이 드로어를 닫았거나 다른 품목을 열었으면 무시
    detailHistory = { state: 'ok', records: (data.records || []).map(normalizeRecord) };
  } catch(e) {
    console.warn('itemHistory 불러오기 실패, 최근 200건으로 표시합니다', e);
    if (seq !== detailHistorySeq || !detailItem) return;
    detailHistory = { state: 'failed', records: [] };
  }
  renderItemHistory();
}

// 품목 하나를 saveItems로 고치고, 응답의 전체 품목 목록으로 상태를 맞춘다 (메모·숨김 공통)
async function saveItemChange(change) {
  const res = await fetchPost({ action: 'saveItems', changes: [change] });
  if (!Array.isArray(res.items)) throw new Error('서버 응답에 items가 없습니다');
  items = res.items.map(normalizeItem);
  indexItems();
  if (draftItems && itemChangeList().length === 0) resetItemsDraft();   // 설정 화면에 쓰던 편집본은 손댄 게 없을 때만 새로 맞춘다
  return res;
}

async function toggleHideItem() {
  if (!detailItem || guardWrite()) return;
  const item = itemById[detailItem.id];
  if (!item) return;
  const hide = !item.hidden;

  setLoading(true);
  try {
    await saveItemChange({ op: 'update', id: item.id, hidden: hide });
    showToast(hide ? '항목이 숨겨졌습니다' : '숨김이 해제되었습니다', 'success');
    renderStock();
    renderSettings();
    closeItemDetail();
  } catch(e) {
    showToast('저장 실패: ' + e.message, 'error');
  } finally {
    setLoading(false);
  }
}

function setNoteStatus(msg, cls) {
  const el = document.getElementById('detail-note-status');
  el.textContent = msg;
  el.className = 'detail-note-status' + (cls ? ' ' + cls : '');
}

function onNoteInput() {
  const changed = document.getElementById('detail-note').value !== noteBaseline;
  setNoteStatus(changed ? '수정중 · 입력창 밖을 누르면 저장' : '');
}

// 메모는 누구나 수정 가능 (PIN 없음). 포커스가 빠질 때 Sheets에 저장된다.
async function saveItemNote() {
  if (!detailItem || isReadOnly()) return;
  const noteEl = document.getElementById('detail-note');
  const text   = noteEl.value.trim();
  if (text === noteBaseline) { setNoteStatus(''); return; }

  const id = detailItem.id;
  setNoteStatus('저장중…');
  const stillOpen = () => detailItem && detailItem.id === id;   // 저장 도중 드로어를 닫거나 다른 항목을 열었는지
  try {
    await saveItemChange({ op: 'update', id, note: text });
    if (!stillOpen()) return;          // 닫았으면 UI는 건드리지 않는다
    noteBaseline = text;
    setNoteStatus('저장됨', 'saved');
    setTimeout(() => { if (stillOpen() && noteBaseline === text) setNoteStatus(''); }, 2000);
  } catch(e) {
    showToast('메모 저장 실패: ' + e.message, 'error');
    if (stillOpen()) setNoteStatus('저장 실패 · 다시 시도하세요', 'error');
  }
}

function closeItemDetail() {
  const noteEl = document.getElementById('detail-note');
  if (detailItem && noteEl.value.trim() !== noteBaseline) saveItemNote();
  document.getElementById('detail-overlay').classList.remove('visible');
  document.getElementById('detail-drawer').classList.remove('visible');
  detailItem = null;
  detailHistory = null;
  detailHistorySeq++;     // 진행 중인 이력 요청은 결과를 버린다
}

function filterItemHistory(type, el) {
  detailTypeFilter = type;
  document.querySelectorAll('.detail-filter .filter-chip').forEach(c => c.classList.remove('active'));
  el.classList.add('active');
  renderItemHistory();
}

function renderItemHistory() {
  if (!detailItem) return;
  const item = itemById[detailItem.id];
  const list = document.getElementById('detail-history-list');
  if (detailHistory && detailHistory.state === 'loading') {
    list.innerHTML = '<div class="empty-state"><div class="icon">⏳</div>불러오는 중…</div>';
    return;
  }
  // 전체 이력을 받았으면 그대로, 아니면 최근 200건에서 걸러 쓴다
  const full = detailHistory && detailHistory.state === 'ok';
  let data = full
    ? detailHistory.records
    : records.filter(r => r.itemId === detailItem.id);
  if (detailTypeFilter !== 'ALL') data = data.filter(r => r.type === detailTypeFilter);
  const notice = full ? '' : '<div class="stock-last" style="margin:0 0 8px">최근 200건 기준</div>';

  if (!data.length) {
    list.innerHTML = notice + '<div class="empty-state"><div class="icon">📋</div>기록이 없습니다</div>';
    return;
  }
  list.innerHTML = notice + data.map(r => {
    const d = new Date(r.ts);
    const dateStr = d.toLocaleDateString('ko-KR') + ' ' + d.toLocaleTimeString('ko-KR', {hour:'2-digit', minute:'2-digit'});
    // 기록에 남은 이름이 지금 이름과 다르면 당시 이름을 작게 덧붙인다
    const oldName = (item && r.model && String(r.model).trim() !== item.name)
      ? ` <span class="hist-oldname">(당시: ${escapeHtml(String(r.model).trim())})</span>` : '';
    return `<div class="hist-item">
      <span class="hist-badge ${escapeHtml(r.type)}">${r.type === 'in' ? '▲ 입고' : '▼ 출고'}</span>
      <div class="hist-info">
        <div class="hist-meta">${escapeHtml(r.operator || '—')}${oldName}</div>
        <div class="hist-meta">${escapeHtml(dateStr)}${r.memo ? ' · ' + escapeHtml(r.memo) : ''}${r.serial ? ' · SN:' + escapeHtml(r.serial) : ''}</div>
      </div>
      <div class="hist-qty">${escapeHtml(r.qty ?? '—')}개</div>
    </div>`;
  }).join('');
}

function goRecord(type) {
  if (!detailItem) return;
  const item = itemById[detailItem.id];
  if (!item) return;
  if (!item.active) { showToast('삭제된 품목은 입출고할 수 없습니다', 'warn'); return; }
  const { id, category, stage } = item;   // 드로어를 닫으면 detailItem이 비므로 먼저 복사
  closeItemDetail();

  switchTab('record', document.querySelector('nav button'));
  setType(type);
  setStage(stage);                         // 품목의 구분까지 맞춰서 넘긴다

  document.getElementById('category').value = category;
  resetSerial();
  updateModels();
  document.getElementById('model').value = id;
  updateCurrentStock();

  document.getElementById('memo').value = '';
  document.getElementById('qty-input').value = 1;
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ─── Data Matrix / QR 스캔 (zxing-wasm) ─────────────────
let scanStream  = null;
let scanTimer   = null;
let zxingRead   = null;
let isDecoding  = false;
let scanIgnoreCode = '';
let scanIgnoreUntil = 0;

async function loadZxingWasm() {
  if (zxingRead) return zxingRead;
  const { readBarcodesFromImageData } = await import(
    'https://esm.sh/zxing-wasm@2/reader'
  );
  zxingRead = readBarcodesFromImageData;
  return zxingRead;
}

const SCAN_HINT = '카메라를 QR코드에 가져다 대세요 · 인식 시 자동 적용';

function setScanHint(text, warn) {
  const el = document.getElementById('scan-hint');
  el.textContent = text;
  el.classList.toggle('warn', !!warn);
}

// 카메라를 못 쓸 때 이유를 사람이 알아볼 말로
function cameraErrorText(e) {
  if (!navigator.mediaDevices) return '이 주소에서는 카메라를 쓸 수 없습니다 (https 주소에서만 가능)';
  switch (e && e.name) {
    case 'NotAllowedError':      return '카메라 권한이 거부됐습니다';
    case 'NotFoundError':
    case 'OverconstrainedError': return '카메라를 찾을 수 없습니다';
    case 'NotReadableError':     return '다른 앱이 카메라를 쓰고 있습니다';
    default:                     return '스캔 기능을 시작하지 못했습니다';
  }
}

async function startScan() {
  const manual = document.getElementById('scan-manual');
  const video  = document.getElementById('scan-video');
  manual.value = '';
  video.style.display = '';
  setScanHint(SCAN_HINT, false);
  document.getElementById('scan-overlay').classList.add('visible');

  try {
    const readBarcodes = await loadZxingWasm();

    const allDevices  = await navigator.mediaDevices.enumerateDevices();
    const videoDevices = allDevices.filter(d => d.kind === 'videoinput');
    const back = videoDevices.find(d => /back|rear|후면/i.test(d.label));
    const deviceId = (back || videoDevices[videoDevices.length - 1])?.deviceId;

    const stream = await navigator.mediaDevices.getUserMedia({
      video: deviceId ? { deviceId: { exact: deviceId } } : { facingMode: 'environment' }
    });
    // 권한 창을 기다리는 사이 사용자가 스캔 창을 닫았으면 카메라를 바로 끈다
    if (!document.getElementById('scan-overlay').classList.contains('visible')) {
      stream.getTracks().forEach(t => t.stop());
      return;
    }
    scanStream = stream;
    video.srcObject = scanStream;
    await video.play();

    const canvas = document.createElement('canvas');
    const ctx    = canvas.getContext('2d', { willReadFrequently: true });

    scanTimer = setInterval(async () => {
      if (isDecoding || !scanStream) return;
      if (video.readyState < video.HAVE_ENOUGH_DATA) return;

      isDecoding = true;
      try {
        canvas.width  = video.videoWidth;
        canvas.height = video.videoHeight;
        ctx.drawImage(video, 0, 0);
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const results   = await readBarcodes(imageData, {
          formats:   ['DataMatrix', 'QRCode'],
          tryHarder: true,
        });
        if (results.length > 0) {
          const code = results[0].text.trim();
          // 방금 "아니오"라고 한 코드가 카메라에 그대로 잡혀 있으면 잠시 무시한다 (같은 질문이 계속 뜨지 않게)
          if (code === scanIgnoreCode && Date.now() < scanIgnoreUntil) return;
          const result = await applyScannedCode(code);   // 구분 확인 창이 뜨는 동안 이 루프는 멈춰 있다(isDecoding)
          if (result === 'declined') { scanIgnoreCode = code; scanIgnoreUntil = Date.now() + 4000; }
          else closeScan();
        }
      } finally {
        isDecoding = false;
      }
    }, 150);

  } catch(e) {
    // 창은 닫지 않는다 — 카메라 없이도 코드를 직접 입력해 쓸 수 있게 기다린다
    console.warn('카메라 시작 실패', e);
    if (scanTimer)  { clearInterval(scanTimer); scanTimer = null; }
    if (scanStream) { scanStream.getTracks().forEach(t => t.stop()); scanStream = null; }
    video.style.display = 'none';
    setScanHint(cameraErrorText(e) + ' · 아래에 QR 코드를 직접 입력하세요', true);
    manual.focus();
  }
}

// 직접 입력: 맞는 품목을 찾으면 창을 닫고, 못 찾으면 고쳐 쓸 수 있게 창을 그대로 둔다
async function applyManualCode() {
  const input = document.getElementById('scan-manual');
  const code  = input.value.trim();
  if (!code) { showToast('QR 코드를 입력하세요', 'warn'); input.focus(); return; }
  if (await applyScannedCode(code) === 'ok') closeScan();
  else input.select();
}

function closeScan() {
  document.getElementById('scan-overlay').classList.remove('visible');
  if (scanTimer)  { clearInterval(scanTimer); scanTimer = null; }
  if (scanStream) { scanStream.getTracks().forEach(t => t.stop()); scanStream = null; }
  isDecoding = false;
}

// 코드의 모델명을 그 구분 품목의 현재 이름 또는 옛 이름(aliases)과 대소문자 무시로 비교한다.
// 사용 중인 품목을 먼저 찾고, 없을 때만 삭제된 품목을 찾는다.
function findItemByCode(modelCode, stage) {
  const low  = modelCode.toLowerCase();
  const byName  = i => i.name.toLowerCase() === low;
  const byAlias = i => i.aliases.some(a => a.toLowerCase() === low);
  const pool = items.filter(i => i.stage === stage);
  const live = pool.filter(i => i.active), dead = pool.filter(i => !i.active);
  return live.find(byName) || live.find(byAlias) || dead.find(byName) || dead.find(byAlias) || null;
}

// 품목을 찾아 입출고 화면에 채운다. 결과: 'ok'(채움) | 'none'(못 찾음·삭제됨) | 'declined'(다른 구분 전환을 거절)
// 지금 고른 구분에서 먼저 찾고, 거기 없고 다른 구분에만 있으면 구분을 바꿀지 묻는다.
async function applyScannedCode(code) {
  if (!code) return 'none';

  let modelCode = code;
  let serial = null;
  if (code.length > 10 && /^\d{10}$/.test(code.slice(-10))) {
    modelCode = code.slice(0, -10);
    serial = code;
  }

  const here  = findItemByCode(modelCode, currentStage);
  let item = (here && here.active) ? here : null;
  if (!item) {
    const other = otherStage(currentStage);
    const there = findItemByCode(modelCode, other);
    if (there && there.active) {
      const yes = await askDialog({
        message: `${STAGE_LABEL[currentStage]}에는 없고 ${STAGE_LABEL[other]}에 있는 품목입니다.\n${other === 'mass' ? '양산으로' : '개발로'} 바꿔서 입력할까요?`,
        okText: '예', cancelText: '아니오',
      });
      if (!yes) return 'declined';
      item = there;
    } else {
      const dead = here || there;
      if (dead) showToast('삭제된 품목입니다 (' + STAGE_LABEL[dead.stage] + ' ' + dead.name + ') — 입출고할 수 없습니다', 'warn');
      else showToast('일치하는 모델 없음 — 직접 선택하세요: ' + code, 'warn');
      return 'none';
    }
  }
  setStage(item.stage);                     // 같은 구분이면 그대로, 바뀌면 모델·시리얼이 풀린다
  document.getElementById('category').value = item.category;
  updateModels();
  document.getElementById('model').value = item.id;
  currentSerial = serial;
  updateCurrentStock();
  const renamed = modelCode.toLowerCase() !== item.name.toLowerCase() ? ` (옛 이름 ${modelCode})` : '';
  const sn = STAGE_LABEL[item.stage];
  const msg = serial ? `모델: ${sn} ${item.name}${renamed} · SN: ${serial}` : `모델 인식: ${sn} ${item.name}${renamed}`;
  showToast(msg, 'success');
  switchTab('record', document.querySelector('nav button'));
  return 'ok';
}

// ─── 탭 전환 ─────────────────────────────────────────────
// ─── 화면 안 대화상자 ─────────────────────────────────────
// 브라우저 기본 prompt/confirm은 앱 안 브라우저 등에서 막혀 있어 예외가 나고 버튼이 아무 반응 없이 죽는다.
// input이 있으면 입력값(취소 시 null), 없으면 true/false 를 돌려준다.
function askDialog({ message, input = false, inputType = 'text', inputMode = '', okText = '확인', cancelText = '취소', danger = false }) {
  return new Promise(resolve => {
    const ov = document.getElementById('dlg-overlay');
    const inp = document.getElementById('dlg-input');
    const ok = document.getElementById('dlg-ok'), cancel = document.getElementById('dlg-cancel');
    document.getElementById('dlg-msg').textContent = message;
    inp.style.display = input ? '' : 'none';
    inp.type = inputType;
    inp.inputMode = inputMode;
    inp.value = '';
    ok.textContent = okText;
    cancel.textContent = cancelText;
    ok.classList.toggle('danger', danger);

    const finish = value => {
      ov.classList.remove('visible');
      ok.onclick = cancel.onclick = ov.onclick = inp.onkeydown = null;
      document.removeEventListener('keydown', onKey, true);
      resolve(value);
    };
    const accept  = () => finish(input ? inp.value : true);
    const decline = () => finish(input ? null : false);
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); decline(); }
      else if (e.key === 'Enter' && document.activeElement !== cancel) { e.preventDefault(); accept(); }
    };
    ok.onclick = accept;
    cancel.onclick = decline;
    ov.onclick = e => { if (e.target === ov) decline(); };   // 바깥을 누르면 취소
    document.addEventListener('keydown', onKey, true);

    ov.classList.add('visible');
    (input ? inp : ok).focus();
  });
}

async function switchTab(name, btn) {
  if (name === 'settings') {
    const pin = await askDialog({ message: '관리자 PIN을 입력하세요', input: true, inputType: 'password', inputMode: 'numeric' });
    if (pin === null) return;
    if (pin !== ADMIN_PIN) { showToast('PIN이 올바르지 않습니다', 'error'); return; }
  }
  document.querySelectorAll('.page').forEach(p=>p.classList.remove('active'));
  document.querySelectorAll('nav button').forEach(b=>b.classList.remove('active'));
  document.getElementById('page-'+name).classList.add('active');
  btn.classList.add('active');
  if (name === 'stock') renderChart();
}

// ─── 유틸 ────────────────────────────────────────────────
function renderClock() {
  document.getElementById('clock').textContent=new Date().toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit',second:'2-digit'});
}
function setLoading(v) {
  document.getElementById('loading-overlay').classList.toggle('visible', v);
}
let toastTimer = null;
function showToast(msg,type='success',ms=2800) {
  const t=document.getElementById('toast');
  t.textContent=msg; t.className='toast '+type; t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(()=>t.classList.remove('show'),ms);
}
function getDefaultSettings() {
  return {
    operators:['창고지기'],
    models:{MCU:['STM32F4','ATmega328','ESP32'],PC:['Raspberry Pi 4','Jetson Nano'],SMPS:['24V 5A','12V 10A'],PCB:['메인보드 Rev1','센서보드 Rev2'],HARNESS:['전원 하네스 A','CAN 케이블']},
    minStock:{},
    itemNotes:{}
  };
}
