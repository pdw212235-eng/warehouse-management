// 로컬 가짜 백엔드 서버 — 운영 데이터 스냅샷 위에서 Code.gs를 그대로 돌린다. 구글에는 아무것도 보내지 않는다.
// 화면을 이 서버에 붙이면 입고·출고·설정 저장 같은 쓰기까지 운영을 건드리지 않고 시험할 수 있다.
//   node backend/test/server.mjs <스냅샷.json> [포트=8790]
// 화면 쪽: 저장소를 복사한 뒤 복사본 config.js만 { ENV:'dev', GS_URL:'http://127.0.0.1:8790/exec', ... } 로 바꿔 띄운다.
// 확인용 주소:
//   GET  /__state?sheet=입출고원장   시트 내용(JSON 2차원 배열) — 시트에 실제로 뭐가 들어갔는지 볼 때
//   POST /__reset                   스냅샷으로 처음부터 다시
//   POST /__ledger-append           원장에 행 직접 추가(시트에 손으로 입력한 경우 흉내), 본문 = JSON 배열 한 행
import fs from 'node:fs';
import http from 'node:http';
import { createBackend } from './fake-apps-script.mjs';

const snapPath = process.argv[2];
if (!snapPath) { console.error('사용법: node backend/test/server.mjs <스냅샷.json> [포트]'); process.exit(1); }
const port = Number(process.argv[3] || 8790);
const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
let be = createBackend(snap);

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' };
const send = (res, code, body, type = 'application/json; charset=utf-8') => {
  res.writeHead(code, { 'Content-Type': type, ...cors });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'OPTIONS') return send(res, 204, '');
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    try {
      if (url.pathname === '/exec' && req.method === 'GET') {
        const out = be.ctx.doGet({ parameter: Object.fromEntries(url.searchParams) });
        console.log('GET ', url.searchParams.get('action') || 'all');
        return send(res, 200, out.text);
      }
      if (url.pathname === '/exec' && req.method === 'POST') {
        const out = be.ctx.doPost({ postData: { contents: raw } });
        let action = '?'; try { action = JSON.parse(raw).action || 'addRecord'; } catch (e) {}
        console.log('POST', action, '→', JSON.parse(out.text).status);
        return send(res, 200, out.text);
      }
      if (url.pathname === '/__state') {
        const sh = be.sheets[url.searchParams.get('sheet') || '입출고원장'];
        return sh ? send(res, 200, sh.rows) : send(res, 404, { error: '없는 시트' });
      }
      if (url.pathname === '/__reset' && req.method === 'POST') {
        be = createBackend(snap);
        console.log('초기화');
        return send(res, 200, { ok: true });
      }
      if (url.pathname === '/__ledger-append' && req.method === 'POST') {
        be.sheets['입출고원장'].appendRow(JSON.parse(raw));
        return send(res, 200, { ok: true });
      }
      send(res, 404, { error: '없는 주소' });
    } catch (e) {
      console.error(e);
      send(res, 500, { status: 'error', msg: String(e.message || e) });
    }
  });
}).listen(port, '127.0.0.1', () => console.log(`가짜 백엔드: http://127.0.0.1:${port}/exec (스냅샷 ${snapPath})`));
