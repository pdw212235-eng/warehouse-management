// ─── 환경 설정 ──────────────────────────────────────────
// 개발판과 운영판은 이 파일만 다르다. 이 파일은 운영값이다 — 개발판에서 받아올 때 덮어쓰지 말 것.
window.WH_CONFIG = {
  ENV: 'prod',       // 'dev' | 'prod'
  GS_URL: 'https://script.google.com/macros/s/AKfycbzTbofbljbiXTIDM3cdnpPydGYjR-pw-W3dsDlYDisyIAKntTBNhwULZUZ4X4zuuySu0Q/exec',  // 운영 백엔드
  GS_TOKEN: 'TEAM_SECRET_2024',
  ADMIN_PIN: '5552',
};
