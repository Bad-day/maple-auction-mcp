# Maple Auction MCP

메이플스토리 웹 옥션(`https://auction.maplestory.nexon.com`)을 AI 클라이언트(Claude, Cursor, Antigravity 등)에서 조회할 수 있게 해 주는 MCP 서버와 크롬 확장 프로그램입니다.

- 판매 중 매물 검색 (잠재·에디셔널·추옵·스타포스·가위 조건)
- 거래 완료 시세 조회와 통계 (평균 / 중앙값 / 최저 / 최고 / 편차율)
- 찜목록 조회·등록·해제
- Nexon Open API 기반 캐릭터 장비 조회와 교체 시 최종 데미지 근사 비교

**구매와 판매는 지원하지 않습니다.** 마음에 드는 매물은 찜목록에 넣고, 사용자가 웹 옥션에서 직접 구매합니다.

---

## 동작 구조

```text
MCP 클라이언트 ──stdio──▶ MCP 서버 (Node.js)
                              │  ws://127.0.0.1:19595/ws  (chrome-extension Origin만 허용)
                              ▼
                     크롬 확장 background.js
                              │  chrome.tabs.sendMessage
                              ▼
                  옥션 탭 content.js ──CustomEvent──▶ interceptor.js (페이지 MAIN world)
                                                          │  credentials: include
                                                          ▼
                                       api.mskr.nexon.com/v1/market/web/*
```

- 웹 옥션 API 호출은 **로그인된 옥션 탭 안에서** 페이지 세션(쿠키)으로 이뤄집니다. MCP 서버는 계정 정보나 쿠키를 다루지 않습니다.
- `interceptor.js`는 페이지가 보내는 요청에서 `accountId` / `worldId` / `characterId`와 클라이언트 헤더를 수집하고, 아래 허용 목록의 API만 호출합니다. 임의 URL을 호출하는 경로는 없습니다.

| 작업 | 엔드포인트 |
| :--- | :--- |
| 매물 검색 | `POST items/searches/tool-tip` |
| 시세(거래 완료) | `POST items/searches/sold/tool-tip` |
| 찜목록 조회 / 등록 / 해제 | `GET` / `POST` / `DELETE wishlists` |
| 남은 검색 횟수 | `GET daily-limit` |
| 캐릭터 레벨·직업·전투력 | `GET character-info` |

- 원본 응답은 서버의 `normalizer.ts`가 내부 타입으로 변환합니다.
- MCP 서버가 여러 개 실행돼도 동작합니다 (Claude 앱은 대화·세션마다 서버를 따로 띄울 수 있음). 먼저 포트를 잡은 프로세스가 브릿지를 맡고, 나머지는 `/peer`로 붙어 요청을 중계합니다. 브릿지를 맡은 프로세스가 종료되거나 포트가 비면 남은 프로세스가 자동으로 이어받습니다.

## MCP 도구

| 도구 | 설명 | 검색 횟수 차감 |
| :--- | :--- | :---: |
| `get_bridge_health` | 브릿지 포트, 확장 연결, 데모 모드, API 키 상태 진단 | - |
| `get_auction_status` | 로그인 캐릭터, 보유 메소, 남은 검색 횟수 | - |
| `search_auction_items` | 판매 중 매물 검색 (개당 가격 낮은 순, 페이지당 최대 20건) | 1회 |
| `get_market_price` | 거래 완료 내역과 통계 (최근 거래순, 페이지당 최대 20건) | 1회 |
| `get_wishlist` | 찜목록 조회 | - |
| `manage_wishlist` | 찜 등록 / 해제 (변경 후 재조회로 반영 확인) | - |
| `open_item_in_browser` | 옥션 탭 포커스 및 구매 / 시세 / 찜목록 화면 전환 | - |
| `get_my_character_equipment` | Nexon Open API 장비·스탯 조회 (1시간 캐시) | - |
| `compare_spec_up` | 착용 장비 대비 매물 교체 시 최종 데미지 증감·1%당 메소 (세트 효과 포함, 웹 옥션 전투력으로 계수 보정) | 조건 검색 시 1회 |

- 같은 조건의 검색·시세 조회는 **5분간 캐시**되어 다시 차감되지 않습니다.
- 차감 여부는 웹 옥션 `daily-limit` 응답 변화로 확인했습니다.

### 검색·시세 옵션 필터

필터는 웹 옥션 서버로 그대로 전달됩니다. 응답으로 받은 매물마다 조건을 다시 계산해서, 맞지 않는 매물에는 `unmetConditions`와 경고를 붙입니다.

| 파라미터 | 웹 옥션 필드 | 예시 |
| :--- | :--- | :--- |
| `itemDetailCategory` | `itemCategory.itemDetailCategory` | `"ARMOR"`, `"ARMOR_ARMOR_CAPE"`, `"ARMOR_ACCESSORY_RING"` |
| `minStarforce` / `maxStarforce` | `enhancementOption.starforceMin/Max` | `22` |
| `potentialGrade` / `additionalPotentialGrade` | `potentialGrade` / `additionalPotentialGrade` | `"레전드리"` (코드 4) |
| `potentialMin` | `potentialOptionSum` | `{ "strPercent": 30 }` |
| `additionalPotentialMin` | `additionalPotentialOptionSum` | `{ "strPercent": 6, "physicalAttack": 10 }` |
| `bonusStatMin` | `exStr`, `exPhysicalAttack` 등 | `{ "exStr": 100 }` |
| `minCuttableCount` / `maxCuttableCount` | `etcOption.cuttableCountMin/Max` | `1` |
| `minPrice` / `maxPrice` | `price.min/max` | 메소 단위 |

- **STR% / DEX% / INT% / LUK% 합계에는 올스탯%가 포함됩니다.**
  - 실측 예: 윗잠 `STR +13%, STR +13%, 올스탯 +7%` 매물이 `strPercent ≥ 30` 조건 검색 결과에 포함됨 (13 + 13 + 7 = 33)

**검증 상태**

- 실제 조건 검색 요청과 키 순서까지 일치하고, 응답으로 조건 충족을 확인한 필터
  - 키워드, 상세 분류, 스타포스 최소, 윗잠 등급, 윗잠·아랫잠 옵션 합계(`strPercent`, `physicalAttack`), 추옵 STR, 가위 횟수
- 웹 옥션 필터 프리셋에 정의된 키를 사용하지만, 실제 요청으로는 아직 확인하지 않은 필터
  - 가격 범위, 스타포스 최대, 아랫잠 등급, 그 외 옵션 키

## 스펙업 계산 (`compare_spec_up`)

```text
최종뎀 배율 = (4·주스탯 + 부스탯)비 × 공격력비 × (100 + 데미지% + 보공%)비 × (135 + 크뎀%)비 × 방무비
주스탯 = A × (1 + P) + N        A: %적용 깡스탯 합, P: 주스탯%(올스탯% 포함), N: %미적용(심볼 등)
공격력 = B × (1 + Q)            B: 깡공 합, Q: 공%
```

1. **착용 장비**: 웹 옥션 `inventory/equipped`에서 매물과 같은 형식으로 읽음 (심볼·세트 정보 포함). 실패 시 Nexon API 장비로 대체.
2. **캐릭터 최종 스탯**: Nexon Open API (`NEXON_OPEN_API_KEY` 필요).
3. **교체 차이**: 잠재·에디셔널·추옵·스타포스·주문서, `캐릭터 기준 9레벨 당` 옵션, **세트 효과 증감**(제네시스 무기의 세트 집계 포함).
4. **계수 추정 (prior)**: P·Q는 착용 장비 % 합계, A·B는 최종 스탯에서 역산.
5. **계수 보정**: 웹 옥션이 매물마다 주는 "내 캐릭터 기준 전투력 증가량"으로 [1+P, A, 1+P_부, A_부, 1+Q, B, 전투력의 데미지·보공 반영률]을 ridge 회귀 (prior로 수축). 결과에 적합도(R²)와 "주스탯 1% = 깡 주스탯 N" 같은 환산값 표시.
6. **보스 방어율**: 기본 380% (`bossDefensePct`로 변경).

실측 검증 (망토 21건, 웹 옥션 전투력 증가량 대비): 세트 효과 미반영 R² −1.28 → 반영 후 prior R² 0.975 → 보정 후 R² 1.000, leave-one-out 오차 0.06%p.

한계: 크뎀·방무가 바뀌는 매물은 보정에서 제외(공식값 사용), 크리티컬 확률 100% 가정, 부스탯 매핑이 특수한 직업(듀얼블레이드·섀도어·카데나·제논·데몬어벤져)은 부정확, 럭키 아이템 추가 집계 미반영.

## 설치

### Claude 데스크톱 앱 (권장)

1. [Releases](https://github.com/Bad-day/maple-auction-mcp/releases) 또는 `npm run pack:mcpb`로 만든 `maple-auction-mcp-<버전>.mcpb`를 준비합니다.
2. Claude 앱 **설정 → 확장 프로그램** 화면에 파일을 끌어다 놓거나, **고급 설정 → 확장 프로그램 설치**로 선택합니다. 앱 내장 Node.js로 실행되므로 Node.js 설치가 필요 없습니다.
3. 아래 "브라우저 확장 로드"를 진행합니다.

### 1. 빌드 (Node.js 18 이상)

```bash
npm install
npm run build
npm test        # 선택: 단위 + 통합 테스트
```

### 2. 브라우저 확장 로드 (크롬 / 웨일 등 Chromium 계열)

1. `chrome://extensions` (웨일: `whale://extensions`)를 엽니다.
2. 개발자 모드를 켜고 **압축해제된 확장 프로그램을 로드합니다**를 누른 뒤, `packages/chrome-extension` 폴더를 선택합니다.
3. 이미 로드돼 있었다면 확장의 **새로고침** 버튼을 누르고, 열려 있는 옥션 탭도 F5로 새로고침합니다.
4. 확장 아이콘을 눌러 `auction.maplestory.nexon.com` 사이트 접근을 **허용**합니다 ("액세스가 요청됨"으로 표시되면 확장이 옥션 페이지에서 동작하지 않음).
5. `https://auction.maplestory.nexon.com/buy`에서 로그인합니다.

### 3. MCP 클라이언트 등록

`<프로젝트 경로>`를 실제 경로로 바꾸세요. Windows에서는 `C:/...`처럼 슬래시를 써도 됩니다.

**Claude 데스크톱**

설정 파일 위치는 Windows `%APPDATA%\Claude\claude_desktop_config.json`, macOS `~/Library/Application Support/Claude/claude_desktop_config.json`입니다.

```json
{
  "mcpServers": {
    "maple-auction": {
      "command": "node",
      "args": ["<프로젝트 경로>/packages/mcp-server/dist/index.js"],
      "env": {
        "NEXON_OPEN_API_KEY": "<선택: Nexon Open API 키>"
      }
    }
  }
}
```

**Claude Code**

```bash
claude mcp add maple-auction -e NEXON_OPEN_API_KEY=<키> -- node "<프로젝트 경로>/packages/mcp-server/dist/index.js"
```

**Cursor / Antigravity 등**

위와 같은 `command` / `args` / `env`를 각 클라이언트의 MCP 설정 파일에 등록합니다.

### 환경변수

| 변수 | 기본값 | 설명 |
| :--- | :--- | :--- |
| `NEXON_OPEN_API_KEY` | 없음 | [Nexon Open API](https://openapi.nexon.com) 키. 캐릭터 장비 조회와 스펙업 비교에 필요 (`--api-key` 인자로도 지정 가능) |
| `MAPLE_AUCTION_BRIDGE_PORT` | `19595` | 브릿지 포트. 바꾸면 `background.js`의 `BRIDGE_PORT`도 같이 변경 |
| `MAPLE_AUCTION_EXTENSION_ID` | 없음 | 지정하면 해당 확장 ID의 연결만 허용 |
| `MAPLE_AUCTION_MIN_INTERVAL_MS` | `3000` | 검색·시세 호출 최소 간격 (모든 MCP 서버 프로세스 합산) |
| `MAPLE_AUCTION_RATE_LIMIT_BACKOFF_MS` | `5000,10000` | 웹 옥션 HTTP 429 수신 시 재시도 대기 (목록 길이 = 최대 재시도 횟수) |
| `MAPLE_AUCTION_DEMO_MODE` | `false` | `true`면 확장이 연결되지 않았을 때 `fixtures/`의 샘플 응답을 반환 (`dataSource: "demo"` 표시) |

## 사용 예시

- "에테르넬 파이렛 케이프 22성 이상, 윗잠 레전드리 STR 30% 이상인 매물 찾아줘"
- "방금 찾은 조건으로 최근 거래 시세도 보여주고, 지금 최저가가 시세보다 싼지 알려줘"
- "가장 싼 매물 찜해 줘"
- "찜목록 보여주고 옥션 창 띄워줘"
- "`<캐릭터명>` 장비 기준으로 위 매물들 교체하면 최종 데미지 얼마나 오르는지 비교해줘" (Nexon Open API 키 필요)

## 연결 확인과 문제 해결

1. MCP 클라이언트에서 `get_bridge_health`를 호출해 `ready: true`인지 확인합니다. `false`라면 `hints`에 원인이 표시됩니다.
2. 브라우저로 `http://127.0.0.1:19595/health`를 열어 `extensionConnected`를 확인합니다.
3. 서버 로그는 stderr로 출력됩니다. Claude 데스크톱에서는 `logs/mcp-server-maple-auction.log`에 기록됩니다.

| 증상 | 원인 / 조치 |
| :--- | :--- |
| `확장 프로그램이 MCP 브릿지에 연결되어 있지 않습니다` | 확장이 로드됐는지, 옥션 탭이 열려 있는지 확인. 확장은 최대 30초 안에 자동 재연결 |
| `브릿지 포트 ... 다른 프로그램이 사용 중` | 이 MCP가 아닌 프로그램(이전 Python 서버 등)이 포트 사용 중. 종료하면 자동으로 다시 연결 |
| `웹 옥션 세션 정보(...)를 아직 확보하지 못했습니다` | 확장 설치·업데이트 후 옥션 탭을 새로고침하지 않은 경우. F5 후 재시도 |
| `[RATE_LIMITED] ... HTTP 429` | 짧은 시간에 호출이 많아 웹 옥션이 거부. 서버가 5초·10초 후 자동 재시도하며, 그래도 실패하면 잠시 후 다시 요청. 일일 검색 횟수 소진과는 다름 (거부된 요청은 횟수 미차감으로 관측) |
| `[NOT_LOGGED_IN] ... HTTP 401/403` | 옥션 로그인 세션 만료. 다시 로그인 |
| 결과에 `unmetConditions`가 있음 | 웹 옥션 필터 결과가 요청 조건과 다르게 계산됨. 해당 필터 의미를 확인 필요 |

## 개발

```text
packages/
├── shared/                  공통 타입, 메소 포맷터, 브릿지 액션 허용 목록
├── mcp-server/
│   ├── src/index.ts         MCP stdio 엔트리, 도구 스키마
│   ├── src/service.ts       도구별 로직
│   ├── src/bridge-server.ts 확장 브릿지 (WebSocket)
│   ├── src/normalizer.ts    웹 옥션 API 요청 바디 생성, 응답 정규화, 필터 재검증
│   ├── src/cache.ts         5분 캐시
│   ├── src/nexon-api.ts     Nexon Open API 클라이언트
│   ├── src/spec-simulator.ts 최종 데미지 근사 계산
│   ├── src/demo-bridge.ts   데모 모드 응답
│   ├── fixtures/            웹 옥션 실제 응답 형식 샘플 (계정 식별 정보 제거)
│   └── test/                정규화 단위 테스트, MCP 통합 테스트
└── chrome-extension/        MV3 확장 (background / content / interceptor / popup)
```

- 테스트는 `npm test`로 실행합니다.
- 통합 테스트는 실제 MCP SDK 클라이언트로 서버를 실행하고, 크롬 확장 대신 가짜 WebSocket 클라이언트를 붙여 검증합니다.
- 웹 옥션 API 응답 형식이 바뀌면 개발자도구에서 HAR을 내보내 `fixtures/`를 갱신합니다. 이때 `accountId`, `characterId` 같은 계정 식별 정보는 지우고 넣습니다. HAR 원본은 `.gitignore`에 포함돼 있어 커밋되지 않습니다.

## 제한 사항

- 웹 옥션의 비공개 내부 API를 사용합니다. 넥슨이 API를 변경하면 동작이 멈출 수 있습니다.
- 사이트 자동화는 넥슨 이용약관상 제재 대상이 될 수 있습니다. 검색·시세 요청은 기본 3초 간격으로 실행되며(1.2초 간격에서 HTTP 429 실측), 호출 빈도를 낮게 유지하세요.
- `compare_spec_up`의 최종 데미지 계산은 단순화한 근사식입니다. 실제 수치와 다를 수 있습니다.
- `open_item_in_browser`의 개별 매물 하이라이트는 화면 요소 선택자가 확정되지 않아 동작하지 않을 수 있습니다.
