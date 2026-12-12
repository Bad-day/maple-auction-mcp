#!/usr/bin/env node
/**
 * Maple Auction MCP 서버 (stdio)
 *
 * 공식 @modelcontextprotocol/sdk 기반. initialize / ping / tools/list / tools/call 등
 * 프로토콜 처리는 SDK가 담당한다.
 *
 * 이 파일은 bin 엔트리이므로 조건 없이 main()을 실행한다.
 * (이전 버전은 import.meta.url 비교로 실행 여부를 판단해, 한글 경로에서 서버가 아예 시작되지 않았다.)
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { MapleAuctionMcpService } from './service.js';
import { log } from './log.js';

const VERSION = '1.4.0';

const potentialGrade = z.enum(['노멀', '레어', '에픽', '유니크', '레전드리']);

const num = (d: string) => z.number().nonnegative().optional().describe(d);

/** 웹 옥션 potentialOptionSum / additionalPotentialOptionSum 키 (filter-preset 스키마 기준) */
const potentialSumShape = {
  strPercent: num('STR% 합계 (올스탯%를 포함해 계산됨 — 실측 확인)'),
  dexPercent: num('DEX% 합계 (올스탯% 포함)'),
  intPercent: num('INT% 합계 (올스탯% 포함)'),
  lukPercent: num('LUK% 합계 (올스탯% 포함)'),
  allStatsPercent: num('올스탯% 합계'),
  maxHpPercent: num('최대 HP% 합계'),
  physicalAttackPercent: num('공격력% 합계'),
  magicAttackPercent: num('마력% 합계'),
  bossDamagePercent: num('보스 몬스터 공격 시 데미지% 합계'),
  ignoreMonsterDefense: num('몬스터 방어율 무시%'),
  damagePercent: num('데미지% 합계'),
  criticalDamagePercent: num('크리티컬 데미지% 합계'),
  criticalPercent: num('크리티컬 확률% 합계'),
  skillCooldownReduction: num('재사용 대기시간 감소(초)'),
  itemDropPercent: num('아이템 드롭률% 합계'),
  mesosObtainedPercent: num('메소 획득량% 합계'),
  physicalAttack: num('공격력(+수치) 합계'),
  magicAttack: num('마력(+수치) 합계'),
  str: num('STR(+수치) 합계'),
  dex: num('DEX(+수치) 합계'),
  int: num('INT(+수치) 합계'),
  luk: num('LUK(+수치) 합계'),
  allStats: num('올스탯(+수치) 합계'),
};
const additionalPotentialSumShape = {
  ...potentialSumShape,
  strPerLevel: num('캐릭터 기준 9레벨 당 STR'),
  dexPerLevel: num('캐릭터 기준 9레벨 당 DEX'),
  intPerLevel: num('캐릭터 기준 9레벨 당 INT'),
  lukPerLevel: num('캐릭터 기준 9레벨 당 LUK'),
};
const bonusStatShape = {
  exStr: num('추옵 STR 최소 (아이템 추옵 STR 합, 예: 100)'),
  exDex: num('추옵 DEX 최소'),
  exInt: num('추옵 INT 최소'),
  exLuk: num('추옵 LUK 최소'),
  exPhysicalAttack: num('추옵 공격력 최소'),
  exMagicAttack: num('추옵 마력 최소'),
  exBossDamagePercent: num('추옵 보공% 최소'),
  exDamagePercent: num('추옵 데미지% 최소'),
  exAllStatsPercent: num('추옵 올스탯% 최소'),
  exMaxHp: num('추옵 최대 HP 최소'),
};

/** 검색·시세 공통 옵션 필터 (웹 옥션 서버에서 필터링, 응답으로 재검증) */
const optionFilterShape = {
  itemDetailCategory: z
    .string()
    .optional()
    .describe('웹 옥션 상세 분류 코드. 예: "ARMOR"(방어구 전체), "ARMOR_ARMOR_CAPE"(망토), "ARMOR_ARMOR_SHOES", "ARMOR_ACCESSORY_RING", "ARMOR_ACCESSORY_PENDANT", "ARMOR_ACCESSORY_BELT", "ARMOR_ACCESSORY_EMBLEM"'),
  potentialMin: z.object(potentialSumShape).strict().optional().describe('윗잠 옵션 합계 최소값. 예: { "strPercent": 30 }'),
  additionalPotentialMin: z
    .object(additionalPotentialSumShape)
    .strict()
    .optional()
    .describe('아랫잠(에디셔널) 옵션 합계 최소값. 예: { "strPercent": 6, "physicalAttack": 10 }'),
  bonusStatMin: z.object(bonusStatShape).strict().optional().describe('추가옵션 최소값. 예: { "exStr": 100 }'),
  minCuttableCount: z.number().int().min(0).optional().describe('가위 사용 잔여 횟수 최소'),
  maxCuttableCount: z.number().int().min(0).optional().describe('가위 사용 잔여 횟수 최대'),
};


function ok(service: MapleAuctionMcpService, data: unknown, usesBridge: boolean): CallToolResult {
  const payload = usesBridge
    ? { dataSource: service.bridge.currentDataSource() ?? 'live', ...(data as object) }
    : data;
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

function fail(err: unknown): CallToolResult {
  const message = err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: 'text', text: `[오류] ${message}` }] };
}

function wrap<A>(
  service: MapleAuctionMcpService,
  usesBridge: boolean,
  fn: (args: A) => Promise<unknown> | unknown
) {
  return async (args: A): Promise<CallToolResult> => {
    try {
      return ok(service, await fn(args), usesBridge);
    } catch (err) {
      return fail(err);
    }
  };
}

const searchShape = {
  itemName: z.string().min(1).describe('검색할 아이템 이름 (예: "에테르넬 파이렛 케이프"). 띄어쓰기는 웹 옥션 검색과 동일하게 처리됨'),
  exactMatch: z.boolean().optional().describe('아이템 이름 정확히 일치 여부'),
  currentWorldOnly: z.boolean().optional().describe('받은 결과 중 내 월드 매물만 남김'),
  minPrice: z.number().nonnegative().optional().describe('최소 가격 (메소)'),
  maxPrice: z.number().nonnegative().optional().describe('최대 가격 (메소)'),
  minStarforce: z.number().int().min(0).max(30).optional(),
  maxStarforce: z.number().int().min(0).max(30).optional(),
  potentialGrade: potentialGrade.optional().describe('윗잠 등급'),
  additionalPotentialGrade: potentialGrade.optional().describe('아랫잠 등급'),
  ...optionFilterShape,
  potentialKeyword: z.string().optional().describe('받은 결과 안에서 잠재/추옵 텍스트 포함 여부로 추가 필터 (서버 필터 아님)'),
  sortBy: z
    .enum(['price_asc', 'price_desc', 'combat_power_desc', 'starforce_desc'])
    .optional()
    .describe('받은 페이지 안에서의 정렬 (웹 옥션 조회 자체는 항상 가격 낮은 순, 기본 price_asc)'),
  limit: z.number().int().min(1).max(20).optional().describe('반환 개수 (최대 20, 기본 20)'),
  page: z.number().int().min(1).optional().describe('웹 옥션 결과 페이지 (기본 1)'),
  forceRefresh: z.boolean().optional().describe('캐시 무시 (검색 횟수 1회 차감)'),
};

export function createMcpServer(service: MapleAuctionMcpService): McpServer {
  const server = new McpServer({ name: 'maple-auction-mcp', version: VERSION });

  server.registerTool(
    'get_bridge_health',
    {
      title: '브릿지 연결 진단',
      description:
        'MCP 서버 ↔ 크롬 확장 브릿지 연결 상태, 마지막 heartbeat, 데모 모드 여부, Nexon API 키 설정 여부를 확인합니다. 웹 옥션 검색 횟수를 소모하지 않습니다. 다른 도구가 실패하면 먼저 이 도구로 원인을 확인하세요.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    wrap(service, false, () => service.getBridgeHealth())
  );

  server.registerTool(
    'get_auction_status',
    {
      title: '웹 옥션 상태',
      description:
        '메이플스토리 웹 옥션(auction.maplestory.nexon.com) 로그인 상태, 캐릭터 정보(닉네임/레벨/직업/전투력), 보유 메소/메이플포인트, 남은 일일 검색 횟수를 조회합니다.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    wrap(service, true, () => service.getAuctionStatus())
  );

  server.registerTool(
    'search_auction_items',
    {
      title: '매물 검색',
      description:
        '웹 옥션에서 판매 중인 매물을 개당 가격 낮은 순으로 검색합니다(1페이지 최대 20건). 웹 옥션 검색 1회마다 일일 검색 횟수(100회)가 1회 차감되며, 같은 조건은 5분간 캐시되어 재조회 시 차감되지 않습니다. 가격·스타포스·잠재 등급·잠재 옵션 합계·추옵·가위 조건은 웹 옥션 서버에서 필터링되고, 응답 데이터로 재검증해 조건을 충족하지 않는 매물에는 unmetConditions가 표시됩니다. 결과의 serverTotal/totalPages로 전체 매물 수를 확인하고, 더 필요하면 page를 늘려 호출하세요.',
      inputSchema: searchShape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrap(service, true, (args) => service.searchAuctionItems(args))
  );

  server.registerTool(
    'get_market_price',
    {
      title: '시세 조회',
      description:
        '웹 옥션 [시세] 탭의 거래 완료 내역(최근 거래순, 1페이지 최대 20건)과 통계(평균/중앙값/최저/최고/편차율)를 조회합니다. 웹 옥션 조회 1회마다 일일 검색 횟수가 1회 차감되며 같은 조건은 5분 캐시됩니다. 통계는 반환된 거래 건만으로 계산되므로 동일 옵션 비교 시 스타포스/잠재 조건을 함께 지정하세요.',
      inputSchema: {
        itemName: z.string().min(1).describe('시세를 조회할 아이템 이름'),
        exactMatch: z.boolean().optional(),
        minStarforce: z.number().int().min(0).max(30).optional(),
        maxStarforce: z.number().int().min(0).max(30).optional(),
        potentialGrade: potentialGrade.optional(),
        additionalPotentialGrade: potentialGrade.optional(),
        minPrice: z.number().nonnegative().optional(),
        maxPrice: z.number().nonnegative().optional(),
        ...optionFilterShape,
        limit: z.number().int().min(1).max(20).optional().describe('거래 건수 (최대 20, 기본 20)'),
        page: z.number().int().min(1).optional().describe('웹 옥션 결과 페이지 (기본 1)'),
        forceRefresh: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrap(service, true, (args) => service.getMarketPrice(args))
  );

  server.registerTool(
    'get_wishlist',
    {
      title: '찜목록 조회',
      description: '웹 옥션 [찜목록]에 저장된 매물과 옵션, 가격을 조회합니다.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    wrap(service, true, () => service.getWishlist())
  );

  server.registerTool(
    'manage_wishlist',
    {
      title: '찜 등록/해제',
      description:
        '매물을 [찜목록]에 등록(add)하거나 해제(remove)합니다. 직접 구매는 지원하지 않으며, 찜한 매물은 사용자가 웹 옥션에서 직접 구매합니다.',
      inputSchema: {
        action: z.enum(['add', 'remove']),
        itemId: z.string().min(1).describe('search_auction_items 결과의 itemId ("tradeSn:subIdx" 형식)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    wrap(service, true, (args) => service.manageWishlist(args))
  );

  server.registerTool(
    'open_item_in_browser',
    {
      title: '옥션 탭 열기',
      description:
        '크롬의 웹 옥션 탭을 앞으로 가져오고 [구매]/[시세]/[찜목록] 화면으로 전환합니다. itemId를 주면 해당 매물을 화면에 하이라이트합니다.',
      inputSchema: {
        target: z.enum(['wishlist', 'buy', 'market']),
        itemId: z.string().optional(),
      },
    },
    wrap(service, true, (args) => service.openItemInBrowser(args))
  );

  server.registerTool(
    'get_my_character_equipment',
    {
      title: '캐릭터 장비/스탯',
      description:
        'Nexon Open API로 캐릭터의 장착 장비와 종합 능력치를 조회합니다. NEXON_OPEN_API_KEY 필요. characterName을 생략하면 웹 옥션에 로그인된 캐릭터를 사용합니다. 결과는 1시간 캐시됩니다.',
      inputSchema: {
        characterName: z.string().optional().describe('캐릭터 닉네임'),
        forceRefresh: z.boolean().optional().describe('캐시 무시'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrap(service, false, (args) =>
      service.getMyCharacterEquipment(args.characterName, Boolean(args.forceRefresh))
    )
  );

  server.registerTool(
    'compare_spec_up',
    {
      title: '스펙업 비교 (최종 데미지)',
      description:
        '착용 장비 대비 매물 교체 시 예상 최종 데미지 변화(%)와 최종뎀 1%당 메소를 계산합니다. 착용 장비는 웹 옥션에서 직접 읽고(매물과 같은 형식, 심볼 포함), 캐릭터 최종 스탯은 Nexon Open API(키 필요)를 사용합니다. 스탯 계수는 웹 옥션이 매물마다 주는 내 캐릭터 기준 전투력 증가량으로 회귀 보정하며, 결과의 model.calibration에 적합도(R²)와 환산 계수가 표시됩니다. itemId/itemIds(최근 검색 결과) 또는 searchParams(검색 조건, 검색 횟수 1회 차감) 중 하나가 필요합니다.',
      inputSchema: {
        characterName: z.string().optional().describe('생략 시 웹 옥션 로그인 캐릭터'),
        itemId: z.string().optional().describe('최근 search_auction_items 결과의 매물 ID'),
        itemIds: z.array(z.string()).max(50).optional().describe('여러 매물 ID'),
        searchParams: z.object(searchShape).optional().describe('이 조건으로 검색한 매물들을 일괄 비교 (search_auction_items와 같은 파라미터)'),
        targetSlot: z.string().optional().describe('교체 부위 (예: "망토", "반지"). 생략 시 매물 분류로 판단'),
        bossDefensePct: z.number().min(0).max(1000).optional().describe('보스 방어율 % (기본 380, 하드 유피테르·익스트림 보스급)'),
        calibrate: z.boolean().optional().describe('웹 옥션 전투력으로 계수 보정 (기본 true)'),
        sortBy: z.enum(['damage_desc', 'efficiency_asc']).optional().describe('기본 efficiency_asc (1%당 메소 적은 순)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrap(service, true, (args) => service.compareSpecUp(args))
  );

  return server;
}

async function main(): Promise<void> {
  const service = new MapleAuctionMcpService();
  await service.initialize();

  const server = createMcpServer(service);
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await service.shutdown().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // MCP 클라이언트가 종료되면 stdin이 닫힌다 → 브릿지 포트도 함께 해제
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);

  await server.connect(transport);
  log(`MCP 서버 시작 (v${VERSION})`);
}

main().catch((err) => {
  log(`치명적 오류: ${err instanceof Error ? err.stack : String(err)}`);
  process.exit(1);
});
