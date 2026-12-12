import {
  AuctionItem,
  AuctionQuotaInfo,
  AuctionStatus,
  BridgeResponse,
  FilterVerification,
  calculateMarketPriceSummary,
  ManageWishlistParams,
  ManageWishlistResult,
  MarketPriceParams,
  MarketPriceRecord,
  MarketPriceResult,
  OpenItemInBrowserParams,
  OpenItemInBrowserResult,
  SearchAuctionParams,
  SearchAuctionResult,
} from '@maple-auction/shared';
import { AuctionSearchCache } from './cache.js';
import { LocalBridgeServer } from './bridge-server.js';
import { NexonOpenApiClient } from './nexon-api.js';
import { SpecUpSimulator } from './spec-simulator.js';
import {
  AUCTION_BUY_URL,
  buildActiveSearchBody,
  buildSoldSearchBody,
  MarketSearchBody,
  normalizeMarketItem,
  normalizeQuota,
  normalizeSearchResponse,
  normalizeSoldItem,
  findUnmetConditions,
  OptionFilterParams,
  parseItemId,
  uncheckedConditions,
  RawDailyLimit,
  RawMarketItem,
  RawSearchResponse,
} from './normalizer.js';

/**
 * 확장 프로그램 응답 data 형식.
 * - 실데이터: { raw: <웹 옥션 API 원본 JSON>, dailyLimit?: <daily-limit 원본> }
 * - 데모:     { items / records / quota } (이미 내부 타입)
 */
interface BridgeSearchData {
  raw?: RawSearchResponse;
  dailyLimit?: RawDailyLimit;
  items?: AuctionItem[];
  records?: MarketPriceRecord[];
  quota?: AuctionQuotaInfo;
}

interface BridgeWishlistData {
  raw?: { items?: RawMarketItem[] };
  items?: AuctionItem[];
  wishlistCount?: number;
}

function unwrap<T>(resp: BridgeResponse<T>, fallbackMessage: string): T {
  if (!resp.success || resp.data === undefined) {
    const code = resp.error?.code ? `[${resp.error.code}] ` : '';
    throw new Error(code + (resp.error?.message || fallbackMessage));
  }
  return resp.data;
}

function toSearchPage(data: BridgeSearchData) {
  if (data.raw) return normalizeSearchResponse(data.raw);
  return { items: data.items ?? [], page: undefined, total: undefined, totalPages: undefined, hasNext: undefined };
}

function toQuota(data: BridgeSearchData): AuctionQuotaInfo | null {
  return normalizeQuota(data.dailyLimit) ?? data.quota ?? null;
}

/** 서버 필터 결과를 응답 데이터로 재검증하고 매물마다 unmetConditions 를 붙인다 */
function verifyFilters<T extends { unmetConditions?: string[] }>(
  items: T[],
  params: OptionFilterParams,
  toCheck: (it: T) => Parameters<typeof findUnmetConditions>[0]
): FilterVerification {
  let mismatched = 0;
  for (const it of items) {
    const unmet = findUnmetConditions(toCheck(it), params);
    if (unmet.length) {
      it.unmetConditions = unmet;
      mismatched++;
    } else {
      delete it.unmetConditions;
    }
  }
  return { checkedItems: items.length, mismatchedItems: mismatched, uncheckedConditions: uncheckedConditions(params) };
}

function verificationWarning(v: FilterVerification): string | undefined {
  if (!v.mismatchedItems) return undefined;
  return `⚠️ 웹 옥션 필터 결과 ${v.checkedItems}건 중 ${v.mismatchedItems}건이 요청 조건을 충족하지 않는 것으로 계산됩니다. 해당 매물의 unmetConditions를 확인하세요 (서버 필터 의미가 다르거나 무시되었을 수 있음).`;
}

function toWishlistItems(data: BridgeWishlistData): AuctionItem[] {
  if (data.raw) {
    const list = data.raw.items;
    if (!Array.isArray(list)) throw new Error('웹 옥션 찜목록 응답 형식이 예상과 다릅니다 (items 배열 없음).');
    return list.map((it) => ({ ...normalizeMarketItem(it), isWishlisted: true }));
  }
  return data.items ?? [];
}

/**
 * CLI 인자에서 --api-key 추출
 */
export function parseCliApiKey(): string | undefined {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--api-key');
  if (idx !== -1 && args[idx + 1]) {
    return args[idx + 1];
  }
  return process.env.NEXON_OPEN_API_KEY;
}

export class MapleAuctionMcpService {
  public readonly cache = new AuctionSearchCache(300);
  public readonly bridge = new LocalBridgeServer();
  public readonly nexonApi = new NexonOpenApiClient(parseCliApiKey());
  private readonly searchMeta = new Map<
    string,
    {
      serverTotal?: number;
      page?: number;
      totalPages?: number;
      hasNext?: boolean;
      filterVerification?: FilterVerification;
    }
  >();

  public async initialize(): Promise<void> {
    await this.bridge.start();
  }

  public async shutdown(): Promise<void> {
    await this.bridge.stop();
  }

  /**
   * 0. 진단: 브릿지/확장/데모모드/API 키 상태 (웹 옥션 호출 없음)
   */
  public getBridgeHealth() {
    const h = this.bridge.getHealth();
    const hints: string[] = [];
    if (h.listenError) hints.push(h.listenError);
    else if (h.mode === 'starting') hints.push('브릿지 연결을 준비하는 중입니다. 몇 초 후 다시 확인하세요.');
    else if (!h.extensionConnected)
      hints.push(
        '브라우저 확장 미연결: 크롬/웨일 확장 관리(chrome://extensions, whale://extensions)에서 확장을 로드하고, 옥션 사이트 접근을 허용한 뒤 https://auction.maplestory.nexon.com/buy 탭을 열어 로그인하세요.'
      );
    if (h.lastStatus && !h.lastStatus.loggedIn) hints.push('옥션 탭이 로그인되지 않은 상태입니다.');
    if (!this.nexonApi.hasApiKey())
      hints.push('NEXON_OPEN_API_KEY 미설정: get_my_character_equipment / compare_spec_up 사용 불가.');
    if (h.demoMode) hints.push('MAPLE_AUCTION_DEMO_MODE=true: 확장 미연결 시 가짜 데모 데이터가 반환됩니다.');
    return {
      ...h,
      nexonApiKeyConfigured: this.nexonApi.hasApiKey(),
      ready: h.listening && h.extensionConnected,
      hints,
    };
  }

  /**
   * 1. 옥션 상태 및 남은 검색 횟수 조회 (검색 횟수 소모 없음)
   */
  public async getAuctionStatus(): Promise<AuctionStatus> {
    const resp = await this.bridge.sendAction<Record<string, never>, AuctionStatus>('GET_STATUS', {});
    return unwrap(resp, '웹 옥션 상태를 가져오지 못했습니다.');
  }

  /**
   * 2. 판매 중 매물 검색
   * 웹 옥션 검색 1회 = 일일 검색 횟수 1회 차감 (HAR 확인). 같은 조건은 5분 캐시.
   */
  public async searchAuctionItems(params: SearchAuctionParams): Promise<SearchAuctionResult> {
    const purchaseGuide = {
      auctionBuyUrl: AUCTION_BUY_URL,
      howToBuy:
        '직접 구매(메소 차감)는 지원하지 않습니다. 마음에 드는 매물의 itemId로 manage_wishlist(action="add")를 호출해 찜한 뒤 웹 옥션 [찜목록]에서 직접 구매하세요.',
    };

    const cached = this.cache.getSearchCache(params);
    if (cached) {
      const filtered = this.cache.filterAndSortItems(cached.items, params);
      return {
        fromCache: true,
        cacheTtlSecondsRemaining: cached.ttlRemainingSec,
        quota: cached.quota,
        warning: AuctionSearchCache.buildQuotaWarning(cached.quota),
        totalCount: filtered.length,
        ...(this.searchMeta.get(this.cache.buildBaseSearchKey(params)) ?? {}),
        items: filtered,
        purchaseGuide,
      };
    }

    const body = buildActiveSearchBody(params);
    const resp = await this.bridge.sendAction<{ body: MarketSearchBody }, BridgeSearchData>('SEARCH_ITEMS', { body });
    const data = unwrap(resp, '매물 검색에 실패했습니다.');
    const page = toSearchPage(data);
    const quota = toQuota(data) ?? this.fallbackQuota();

    const filterVerification = verifyFilters(page.items, params, (it) => it);
    this.cache.setSearchCache(params, page.items, quota);
    const meta = {
      serverTotal: page.total,
      page: page.page,
      totalPages: page.totalPages,
      hasNext: page.hasNext,
      filterVerification,
    };
    this.searchMeta.set(this.cache.buildBaseSearchKey(params), meta);
    const filtered = this.cache.filterAndSortItems(page.items, params);

    return {
      fromCache: false,
      quota,
      warning: [verificationWarning(filterVerification), AuctionSearchCache.buildQuotaWarning(quota)]
        .filter(Boolean)
        .join('\n') || undefined,
      totalCount: filtered.length,
      ...meta,
      items: filtered,
      purchaseGuide,
    };
  }

  /**
   * 3. 시세(거래 완료) 조회 및 통계 — 검색 횟수 1회 차감
   */
  public async getMarketPrice(params: MarketPriceParams): Promise<MarketPriceResult> {
    const cached = this.cache.getMarketPriceCache(params);
    if (cached) {
      const filtered = this.cache.filterMarketPriceRecords(cached.records, params);
      return {
        fromCache: true,
        itemName: params.itemName,
        summary: calculateMarketPriceSummary(filtered),
        recentTrades: filtered,
        quota: cached.quota,
      };
    }

    const body = buildSoldSearchBody(params);
    const resp = await this.bridge.sendAction<{ body: MarketSearchBody }, BridgeSearchData>('GET_MARKET_PRICE', {
      body,
    });
    const data = unwrap(resp, '시세 조회에 실패했습니다.');
    let records: MarketPriceRecord[];
    let serverTotal: number | undefined;
    if (data.raw) {
      if (!Array.isArray(data.raw.items)) normalizeSearchResponse(data.raw); // 형식 오류 메시지
      records = data.raw.items.map((it) => normalizeSoldItem(it));
      serverTotal = data.raw.total;
    } else {
      records = data.records ?? [];
    }
    const filterVerification = verifyFilters(records, params, (r) => ({ ...r, price: r.soldPrice }));
    const quota = toQuota(data) ?? this.fallbackQuota();

    this.cache.setMarketPriceCache(params, records, quota);
    const filtered = this.cache.filterMarketPriceRecords(records, params);

    return {
      fromCache: false,
      itemName: params.itemName,
      summary: calculateMarketPriceSummary(filtered),
      recentTrades: filtered,
      quota,
      serverTotal,
      filterVerification,
    };
  }

  /**
   * 4. 찜목록 조회
   */
  public async getWishlist(): Promise<{ items: AuctionItem[]; count: number; wishlistUrl: string }> {
    const resp = await this.bridge.sendAction<Record<string, never>, BridgeWishlistData>('GET_WISHLIST', {});
    const items = toWishlistItems(unwrap(resp, '찜목록 조회에 실패했습니다.'));
    this.cache.registerItems(items);
    return { items, count: items.length, wishlistUrl: AUCTION_BUY_URL };
  }

  /**
   * 5. 찜 등록 / 해제
   */
  public async manageWishlist(params: ManageWishlistParams): Promise<ManageWishlistResult> {
    const target = parseItemId(params.itemId);
    const bridgeAction = params.action === 'add' ? 'ADD_WISHLIST' : 'REMOVE_WISHLIST';
    const resp = await this.bridge.sendAction<{ itemId: string; tradeSn: string; subIdx: number }, BridgeWishlistData>(
      bridgeAction,
      { itemId: params.itemId, ...target }
    );
    const data = unwrap(resp, '찜목록 변경에 실패했습니다.');
    const items = toWishlistItems(data);
    const nowWishlisted = items.some((it) => it.itemId === params.itemId);
    const isAdd = params.action === 'add';

    // 변경 후 찜목록을 다시 받아 실제 반영 여부를 검증한다 (데모 응답은 목록이 없을 수 있음)
    if (data.raw && nowWishlisted !== isAdd) {
      throw new Error(
        `웹 옥션이 요청을 받았지만 찜목록에 반영되지 않았습니다 (action=${params.action}, itemId=${params.itemId}). 매물이 판매 완료되었거나 찜 한도를 초과했을 수 있습니다.`
      );
    }

    return {
      success: true,
      action: params.action,
      itemId: params.itemId,
      message: isAdd
        ? `매물(${params.itemId})을 [찜목록]에 추가했습니다. 웹 옥션 [찜목록] 탭에서 확인 후 직접 구매하세요.`
        : `매물(${params.itemId})을 [찜목록]에서 제거했습니다.`,
      wishlistCount: data.raw ? items.length : (data.wishlistCount ?? items.length),
      directPurchaseGuide: {
        wishlistUrl: AUCTION_BUY_URL,
        instruction: '웹 옥션 상단 [찜목록] 탭에서 찜한 매물을 재검색 없이 바로 확인·구매할 수 있습니다.',
      },
    };
  }

  private fallbackQuota(): AuctionQuotaInfo {
    return (
      this.bridge.getLastStatus()?.quota ?? {
        searchUsed: 0,
        searchLimit: 100,
        searchRemaining: 100,
        sellUsed: 0,
        sellLimit: 20,
      }
    );
  }

  /**
   * 6. 브라우저 웹 옥션 화면 포커스 및 매물 하이라이트
   */
  public async openItemInBrowser(
    params: OpenItemInBrowserParams
  ): Promise<OpenItemInBrowserResult> {
    const resp = await this.bridge.sendAction<
      OpenItemInBrowserParams,
      { focusedTabUrl: string; target: string; highlightedItemId?: string }
    >('FOCUS_AND_HIGHLIGHT', params);

    if (!resp.success || !resp.data) {
      throw new Error(resp.error?.message || '브라우저 탭 포커스에 실패했습니다.');
    }

    return {
      success: true,
      focusedTabUrl: resp.data.focusedTabUrl,
      highlightedItemId: resp.data.highlightedItemId,
      message: params.itemId
        ? `크롬 메이플 옥션 탭을 활성화하고 매물(${params.itemId})을 화면에 하이라이트했습니다. 웹 페이지에서 옵션을 확인 후 구매하세요.`
        : `크롬 메이플 옥션 [${params.target}] 화면을 활성화했습니다 (${resp.data.focusedTabUrl}).`,
    };
  }

  /**
   * 7. Nexon Open API 기반 내 캐릭터 장착 장비 및 스탯 조회
   */
  public async getMyCharacterEquipment(characterName?: string, forceRefresh = false) {
    let targetName = characterName?.trim();
    if (!targetName) {
      const cachedName = this.bridge.getLastStatus()?.character?.name;
      if (cachedName && cachedName !== '확인중') {
        targetName = cachedName;
      } else if (this.bridge.currentDataSource()) {
        const status = await this.getAuctionStatus();
        const liveName = status.character?.name;
        if (liveName && liveName !== '확인중') targetName = liveName;
      }
    }
    if (!targetName) {
      throw new Error(
        '조회할 캐릭터를 알 수 없습니다. characterName을 지정하거나, 옥션 탭에 로그인된 상태로 확장 프로그램을 연결하세요.'
      );
    }
    return this.nexonApi.getCharacterEquipment(targetName, forceRefresh);
  }

  /**
   * 8. 내 캐릭터 장착 장비 vs 경매장 매물 스펙업(최종 데미지 증감률 및 가성비) 비교
   */
  public async compareSpecUp(params: {
    characterName?: string;
    itemId?: string;
    searchParams?: SearchAuctionParams;
    targetSlot?: string;
    sortBy?: 'damage_desc' | 'efficiency_asc';
  }) {
    const character = await this.getMyCharacterEquipment(params.characterName, false);

    let candidates: AuctionItem[] = [];
    if (params.itemId) {
      const found = this.cache.getItemById(params.itemId);
      if (found) {
        candidates = [found];
      }
    }
    if (candidates.length === 0 && params.searchParams) {
      const searchRes = await this.searchAuctionItems(params.searchParams);
      candidates = searchRes.items;
    }
    if (candidates.length === 0) {
      throw new Error(
        params.itemId
          ? `매물(${params.itemId})이 최근 검색 결과 캐시에 없습니다. search_auction_items로 먼저 검색하거나 searchParams를 함께 지정하세요.`
          : '비교할 매물이 없습니다. itemId(최근 검색 결과의 매물) 또는 searchParams를 지정하세요.'
      );
    }

    const comparisons = candidates.map((candidate) =>
      SpecUpSimulator.compareCandidate(character, candidate, params.targetSlot)
    );

    const sortMode = params.sortBy ?? 'damage_desc';
    comparisons.sort((a, b) => {
      if (sortMode === 'efficiency_asc') {
        const effA = a.mesoPerOnePctFinalDamage ?? Number.MAX_SAFE_INTEGER;
        const effB = b.mesoPerOnePctFinalDamage ?? Number.MAX_SAFE_INTEGER;
        return effA - effB;
      }
      return b.estimatedFinalDamageChangePct - a.estimatedFinalDamageChangePct;
    });

    return {
      character: {
        name: character.characterName,
        world: character.worldName,
        job: character.characterClass,
        level: character.characterLevel,
        combatPower: character.combatPower,
        mainStatName: character.mainStatName,
        attackTypeName: character.attackTypeName,
      },
      comparedCount: comparisons.length,
      comparisons,
      purchaseGuide:
        '가장 스펙업 효율이 좋은 매물의 itemId를 manage_wishlist(action="add")로 찜한 뒤 https://auction.maplestory.nexon.com/buy 의 [찜목록]에서 안전하게 구매하세요.',
    };
  }
}
