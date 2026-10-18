# 자재 입출고 관리 (warehouse-management)

자재 입출고 웹앱. 저장소가 두 개이고 **코드는 같으며 `config.js`만 다르다.**
- 개발판 `warehouse-management-dev`: 여기서 고치고 검증한다 (시트 사본 백엔드).
- 운영판 `warehouse-management`: 팀이 실제로 쓰는 것. 개발판에서 검증된 커밋을 그대로 받아온다.
- 2026-10-18 v3로 첫 전환(품목 고정 ID, 새 설정 화면). 이후에도 개발판 → 운영판 순서를 지킨다.

## 운영/개발 분리 규칙

| | 운영판 | 개발판 |
|---|---|---|
| 저장소 | `pdw212235-eng/warehouse-management` | `pdw212235-eng/warehouse-management-dev` |
| 로컬 | `~/dev/warehouse-management` | `~/dev/warehouse-management-dev` |
| 주소 | pdw212235-eng.github.io/warehouse-management | pdw212235-eng.github.io/warehouse-management-dev |
| 백엔드 | 운영 시트 + Apps Script | **시트 사본** + 사본의 Apps Script |

- 개발판과 운영판의 차이는 `config.js` 하나뿐이다 (`ENV`, `GS_URL`, 토큰, PIN).
- `ENV !== 'prod'`인데 `GS_URL`이 운영 백엔드면 app.js가 **모든 요청을 차단**한다 (`BACKEND_BLOCK`).
  테스트 기록이 운영 시트에 들어가는 사고를 막는 장치이니 지우지 말 것.
- 개발판 로컬의 `prod` 리모트는 fetch 전용이다 (push URL을 막아둠). 운영 반영은 운영판 로컬(`~/dev/warehouse-management`)에서
  `git fetch dev && git merge --ff-only dev/main` 으로 받고 푸시한다. 운영 `config.js`는 운영값 그대로 둔다.
- 헤더의 주황색 DEV 배지와 탭 제목 `[DEV]`로 두 사이트를 구분한다.

## 백엔드 (Apps Script)

- 코드는 `backend/Code.gs`(현재 v3), 데이터 구조와 API 약속은 `backend/API.md`. 백엔드를 고치면 `node backend/test/run.mjs`(가짜 시트, 36개 검사)를 돌린다.
  실제 데이터로 돌리려면 GET action=all 응답을 저장해 인자로 준다.
- v3: 품목마다 고정 ID(`품목` 시트), 원장 J열 = 품목ID, 이름을 바꾸면 옛 이름은 aliases에 쌓여 QR 라벨도 인식된다.
- 개발용 웹앱(사본 시트): `AKfycbz1xF…` — 2026-10-12 분리 실측 확인, 2026-10-18 v3 배포·자동 옮기기 완료(재고 59종 합계 전후 일치).
- 개발 사본에 남은 테스트 흔적: 원장 `[개발판 연결 테스트]` 1건과 `[검증]` 7건, `품목` 시트의 삭제 상태 `검증테스트B/C2/D`.
- 운영 백엔드는 아직 v1(구 코드). 화면 v3는 `apiVersion < 3`이면 읽기 전용으로 동작한다.

## 운영 반영(덮어쓰기) 체크리스트

1. 개발판에서 기능 검증 완료 (폰에서 QR 스캔 포함 — 카메라는 HTTPS 주소에서만 됨)
2. 시트 구조가 바뀌었으면 운영 시트에 같은 열/시트를 먼저 추가 (마이그레이션)
3. 운영 Apps Script에 `backend/Code.gs` 붙여넣기 → **배포 관리 → 기존 배포 수정 → 새 버전**
   (첫 요청 때 `품목` 시트 생성·원장 J열 채우기가 자동으로 된다. 전후 재고 합계를 반드시 비교할 것)
   (새 배포를 만들면 URL이 바뀌어 운영판이 끊긴다)
4. 운영 저장소에 코드 반영. 단, 운영 `config.js`는 `ENV: 'prod'` + 운영 `GS_URL` 유지
5. 운영 주소에서 조회 + 입고 1건 확인
6. 개발용 시트 사본/웹앱 정리 (운영 데이터 사본이 공개 URL로 남지 않게)
