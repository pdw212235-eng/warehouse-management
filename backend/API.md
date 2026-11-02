# 데이터 구조 · API (v4)

## v4 — 개발품 / 양산품 구분 (2026-11-02)

**품목마다 구분(개발 또는 양산)을 하나 둔다.** 같은 모델명이라도 개발 품목과 양산 품목은 **별개의 품목**이라
재고·입출고·최소재고·메모가 따로 간다. 수량을 한 품목 안에서 나누지 않는다.

- 값: API는 `stage: 'dev' | 'mass'`, 시트에는 `개발` / `양산` 으로 적는다.
- **구분은 등록할 때 정하고 바꿀 수 없다.** 개발품이 양산에 들어가면 양산 품목을 새로 등록한다(옛 이력은 개발 쪽에 남는다).
- 옮기기: v3까지의 품목·기록은 **전부 개발**로 표시한다. 양산 품목은 v4 이후 등록부터 시작한다.
- 같은 구분·같은 카테고리 안에서만 이름이 겹치면 안 된다(대소문자 무시, 사용 중 품목 기준). 개발 `C3Pro`와 양산 `C3Pro`는 함께 있을 수 있다.

### 시트 변경 (열은 항상 맨 뒤에 붙인다)
| 시트 | 추가 열 | 값 |
|---|---|---|
| `품목` | **J 개발/양산** | `개발` / `양산` |
| `입출고원장` | **K 개발/양산** | 기록 당시 품목의 구분. 비어 있으면 품목ID(J)로 채운다 |
| `재고현황` | **I 개발/양산** | 품목의 구분 |

### API 변경 (apiVersion 4)
- `items[]`, `stock[]`, `records[]`에 `stage` 추가.
- `saveItems` 추가 `{ op:'add', stage, category, name, minStock? }` — `stage` 생략 시 `'dev'`(v3 화면 호환).
  수정에서 `stage`를 지금과 다르게 보내면 오류(`구분은 바꿀 수 없습니다`).
- 입출고 기록은 `itemId`로 품목을 정하므로 구분이 자동으로 따라간다. 이름으로 찾는 옛 방식(itemId 없음)은 **개발 품목에서만** 찾는다.
- **화면 버전 구별:** v4 화면은 GET에 `client=4`, POST 본문에 `client: 4`를 붙인다. 표시가 없으면 새로고침 안 한 옛 화면(v3)으로 보고
  `items/stock/records/itemHistory`를 **개발 품목만** 주며, 양산 품목에 대한 기록·수정·양산 추가는 "새로고침하세요" 오류로 거절한다.
  (옛 화면은 `items`를 그대로 쓰므로 이렇게 안 하면 양산 품목이 이름만 같게 섞여 보인다 — 2026-11-02 품질 검증에서 발견)
- 옛 화면 호환용 `settings.models/minStock/hiddenItems/itemNotes`도 **개발 품목만** 담는다.
- 새 열 머리글은 `개발/양산`(원장 C열 머리글 `구분`은 입고/출고라서 겹치지 않게).
- 옮기기 `migrateToV4()`: 여러 번 실행해도 안전, 첫 요청 때 자동. `schemaVersion: 4` 기록.
- 화면 v4는 `apiVersion < 4`이면 읽기 전용.

---

## v3 (아래는 v3 기준 설명, v4 변경은 위 표를 우선한다)

v3의 핵심: **품목마다 바뀌지 않는 ID**를 두고, 기록·재고·최소재고·메모·숨김을 전부 ID로 묶는다.
모델명은 ID에 달린 표시용 값이라 바꿔도 재고·이력이 따라간다.

## 시트

### `품목` (새 시트, v3에서 생성) — 품목 마스터
| 열 | 이름 | 값 |
|---|---|---|
| A | id | `it_` + 8자리 (예 `it_3f9a1c2e`). 한 번 정하면 안 바뀐다 |
| B | 카테고리 | `MCU` `PC` `SMPS` `PCB` `HARNESS` |
| C | 모델명 | 현재 이름 |
| D | 최소재고 | 숫자. 비어 있으면 기본값(CONFIG.MIN_STOCK = 5) |
| E | 메모 | 상세화면 메모 |
| F | 숨김 | TRUE/FALSE — 재고현황 목록에서 접어두기 |
| G | 사용 | TRUE/FALSE — FALSE면 "삭제됨": 입출고 선택지에서 빠지지만 기록·재고는 남는다 |
| H | 옛이름 | JSON 배열 (예 `["NotePC"]`). 이름을 바꾸면 자동으로 쌓인다. QR 라벨·시트 직접 입력 인식용 |
| I | 수정 | 마지막 수정 시각 |

### `입출고원장` — A~I 그대로, **J열 추가**
A 타임스탬프 | B 담당자 | C 구분 | D 카테고리 | E 모델 | F 수량 | G 메모 | H id | I 시리얼 | **J 품목ID**
- E(모델)는 기록 당시 이름 그대로 둔다(이력 보존). 재고 계산은 J로 묶는다.
- J가 빈 행(시트에 직접 입력 등)은 재계산 때 카테고리+이름(옛이름 포함)으로 찾아 채운다. 못 찾으면 `사용=FALSE` 품목을 새로 만들어 연결한다.
- 열 위치로 읽고 쓰므로 **열 순서를 바꾸면 안 된다**. 새 열은 항상 맨 뒤에 붙인다.

### `재고현황` — 계산 결과, A~G 그대로 + **H 품목ID**
A 카테고리 | B 모델명(현재 이름) | C 총입고 | D 총출고 | E 현재고 | F 최소기준 | G 상태 | H 품목ID

### `설정` A2 JSON
- v3부터 `operators`만 실제로 쓴다. `models/minStock/hiddenItems/itemNotes`는 이전 데이터로 남겨두되(되돌리기용) 읽지 않는다.
- `schemaVersion: 3`이 기록된다.

## 옮기기 (v2 이하 → v3)
`migrateToV3()` — 여러 번 실행해도 안전. `품목` 시트가 없으면 첫 요청 때 자동 실행된다.
1. `settings.models` 순서대로 품목을 만든다. 최소재고 = `minStock[이름]`, 메모 = `itemNotes["카테고리:이름"]`, 숨김 = `hiddenItems`에 있으면 TRUE.
2. 원장에만 있고 models에 없는 (카테고리, 이름)은 `사용=FALSE` 품목으로 만든다.
3. 원장 J열을 채우고 재고현황을 다시 계산한다.

## API

공통: `token` 필수. 응답 `{status:'ok'|'error', msg?, apiVersion:3}`. 쓰기는 전부 잠금(LockService) 안에서 한 번에 하나씩.

### GET `?action=all`
```
{ status, apiVersion: 3,
  settings: { operators, ...옛 화면 호환용 models/minStock/hiddenItems/itemNotes (품목 시트에서 만들어 냄) },
  items:   [{ id, category, name, minStock /*숫자 또는 null=기본값*/, note, hidden, active, aliases:[] }],
  records: [{ ts, operator, type, category, model /*당시 이름*/, qty, memo, id, serial, itemId }],  // 최근 200건
  stock:   [{ itemId, category, model /*현재 이름*/, inQty, outQty, qty, minQty, status }] }
```

### GET `?action=itemHistory&itemId=it_xxx`
`{ status, records: [그 품목 전체, 최신순] }` — 옛 방식 `category&model`도 받는다.

### POST 입출고 기록 (action 없음 또는 `addRecord`)
`{ type:'in'|'out', operator, itemId, category, model, qty, memo, serial, ts, id }`
- `itemId`가 있으면 그 품목으로 기록(E열엔 현재 이름). 없으면(옛 화면) 카테고리+이름/옛이름으로 찾는다.
- 형식 오류(type, qty 정수≥1, 품목 못 찾음)는 `status:'error'`.

### POST `{ action:'saveItems', changes:[...] }` → `{ status, items }`
한 번에 여러 변경. 하나라도 틀리면 아무것도 저장하지 않는다.
- 추가: `{ op:'add', category, name, minStock? }`
- 수정: `{ op:'update', id, name?, category?, minStock? /*null=기본값*/, note?, hidden?, active? }`
  - 이름이 바뀌면 옛 이름이 `aliases`에 자동 추가
  - 같은 카테고리의 사용 중 품목과 이름이 겹치면 오류
- 응답의 `items`는 변경 후 전체 품목 목록

### POST `{ action:'saveOperators', operators:[...] }` → `{ status, operators }`

### POST `{ action:'saveSettings', settings }` — 옛 화면 호환 전용
operators는 그대로 저장. `models`에 있는데 품목에 없는 이름은 추가, `minStock`·`itemNotes`·`hiddenItems`는 이름/키로 찾아 반영. **품목을 지우거나 비활성화하지는 않는다.**

## 운영 반영 순서
백엔드 v3 붙여넣기·배포 → (첫 요청 때 자동 옮기기, 또는 편집기에서 `migrateToV3` 실행) → 화면 반영.
화면 v3는 `apiVersion < 3`이면 **읽기 전용**으로 동작한다(옛 백엔드에 새 요청을 보내면 빈 기록 행이 생기기 때문).
