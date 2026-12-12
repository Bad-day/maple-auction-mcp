/**
 * 메이플 웹 옥션 내부 API(api.mskr.nexon.com/v1/market/web) 응답 ↔ MCP 내부 타입 변환.
 *
 * 스키마 근거: 2026-12-12 캡처한 HAR (test/fixtures/*.json)
 * - POST items/searches/tool-tip       → 판매 중 매물
 * - POST items/searches/sold/tool-tip  → 거래 완료 내역
 * - GET  wishlists                     → 찜목록
 * - GET  daily-limit                   → 일일 검색/등록 횟수
 */
import {
  AuctionItem,
  AuctionQuotaInfo,
  formatMeso,
  ItemPotentialInfo,
  ItemSetInfo,
  ItemStatOptions,
  MarketPriceParams,
  MarketPriceRecord,
  PotentialGrade,
  SearchAuctionParams,
} from '@maple-auction/shared';

export const AUCTION_BUY_URL = 'https://auction.maplestory.nexon.com/buy';

/** API 잠재 등급 코드 ↔ 한국어 등급 (HAR 확인: 1 레어, 2 에픽, 3 유니크, 4 레전드리) */
const GRADE_BY_CODE: Record<number, PotentialGrade> = { 1: '레어', 2: '에픽', 3: '유니크', 4: '레전드리' };
const CODE_BY_GRADE: Partial<Record<PotentialGrade, number>> = { 레어: 1, 에픽: 2, 유니크: 3, 레전드리: 4 };

/** 확인된 정렬값. 나머지 정렬은 받은 페이지 안에서 로컬 정렬한다. */
const SORT_ACTIVE_PRICE_ASC = 'PRICE_PER_ITEM_ASC';
const SORT_SOLD_RECENT = 'TRADE_DATE_DESC';

// ---------------------------------------------------------------------------
// Raw 타입 (필요한 필드만)
// ---------------------------------------------------------------------------

interface RawStat {
  str?: number;
  dex?: number;
  int?: number;
  luk?: number;
  all?: number;
  mhp?: number;
  mmp?: number;
  pad?: number;
  mad?: number;
  dam?: number;
  bdr?: number;
  imdr?: number;
}

interface RawPotential {
  grade?: number | null;
  entries?: Array<{ grade?: number; text?: string }>;
}

export interface RawMarketItem {
  _id: string;
  tradeSn: string;
  subIdx: number;
  isMyWorld?: boolean;
  itemName: string;
  itemIcon?: { fallBackUrl?: string };
  starforce?: number;
  quantity?: number;
  price: number | string;
  pricePerItem?: number | string;
  wishlistCount?: number;
  endDate?: string;
  status?: string;
  tradeDate?: string | null;
  attackPowerDiff?: number | null;
  toolTip?: {
    starforce?: number;
    categories?: string[];
    reqJob?: string;
    reqLevel?: number;
    tradeDesc?: string[];
    setItemInfo?: {
      encryptedSetItemId?: string;
      setItemName?: string;
      effects?: Array<{ partsCount?: number; descriptions?: string[] }>;
    } | null;
    stat?: RawStat;
    exOptionStat?: RawStat;
    upgradeInfo?: {
      starForce?: { current?: number };
      exOption?: { entries?: Array<{ text?: string }> };
      potential?: RawPotential;
      additionalPotential?: RawPotential;
    };
  };
}

export interface RawSearchResponse {
  page?: number;
  limit?: number;
  total?: number;
  totalPages?: number;
  hasNext?: boolean;
  items: RawMarketItem[];
}

export interface RawDailyLimit {
  search?: { limit?: number; remaining?: number };
  register?: { limit?: number; remaining?: number };
}

// ---------------------------------------------------------------------------
// 변환
// ---------------------------------------------------------------------------

function toNumber(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'string') {
    const n = Number(v.replace(/,/g, ''));
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function cleanText(s: string | undefined): string {
  return (s ?? '').replace(/\s+/g, ' ').trim();
}

function toPotential(raw: RawPotential | undefined): ItemPotentialInfo | undefined {
  const grade = raw?.grade ? GRADE_BY_CODE[raw.grade] : undefined;
  if (!grade) return undefined;
  return {
    grade,
    options: (raw?.entries ?? []).map((e) => cleanText(e.text)).filter(Boolean),
  };
}

/** toolTip.stat = 기본 + 추옵 + 스타포스 + 주문서 합산 (잠재능력 제외) */
function toStatOptions(stat: RawStat | undefined): ItemStatOptions {
  const s = stat ?? {};
  return {
    str: toNumber(s.str),
    dex: toNumber(s.dex),
    int: toNumber(s.int),
    luk: toNumber(s.luk),
    allStatPct: toNumber(s.all),
    maxHp: toNumber(s.mhp),
    maxMp: toNumber(s.mmp),
    attackPower: toNumber(s.pad),
    magicPower: toNumber(s.mad),
    damagePct: toNumber(s.dam),
    bossDamagePct: toNumber(s.bdr),
    ignoreDefensePct: toNumber(s.imdr),
  };
}

/** 스펙업 시뮬레이터 슬롯 이름 (Nexon Open API item_equipment_slot 기준에 맞춤) */
function toItemPart(categories: string[] | undefined): string | undefined {
  if (!categories || categories.length === 0) return undefined;
  if (categories[0] === '무기') return '무기';
  return categories[categories.length - 1];
}

function remainingTime(endDate: string | undefined, now = Date.now()): string | undefined {
  if (!endDate) return undefined;
  const ms = new Date(endDate).getTime() - now;
  if (!Number.isFinite(ms)) return undefined;
  if (ms <= 0) return '종료';
  const totalMin = Math.floor(ms / 60000);
  return `${Math.floor(totalMin / 60)}시간 ${totalMin % 60}분`;
}

export function normalizeMarketItem(raw: RawMarketItem, now = Date.now()): AuctionItem {
  const tip = raw.toolTip ?? {};
  const up = tip.upgradeInfo ?? {};
  const price = toNumber(raw.price);
  const unitPrice = toNumber(raw.pricePerItem ?? raw.price);
  const quantity = toNumber(raw.quantity) || 1;
  const exLines = (up.exOption?.entries ?? []).map((e) => cleanText(e.text)).filter(Boolean);
  const categories = tip.categories ?? undefined;

  return {
    itemId: raw._id,
    tradeSn: raw.tradeSn,
    subIdx: raw.subIdx,
    itemName: raw.itemName,
    itemPart: toItemPart(categories),
    categories,
    starforce: toNumber(raw.starforce ?? tip.starforce ?? up.starForce?.current),
    price,
    priceFormatted: formatMeso(price),
    unitPrice: quantity > 1 ? unitPrice : undefined,
    quantity,
    potential: toPotential(up.potential),
    additionalPotential: toPotential(up.additionalPotential),
    totalOptions: toStatOptions(tip.stat),
    bonusStatSummary: exLines.length ? exLines.join(', ') : undefined,
    combatPowerDelta: raw.attackPowerDiff ?? undefined,
    remainingTime: remainingTime(raw.endDate, now),
    endDate: raw.endDate,
    status: raw.status,
    isMyWorld: raw.isMyWorld,
    wishlistCount: raw.wishlistCount,
    reqJob: tip.reqJob,
    reqLevel: tip.reqLevel,
    iconUrl: raw.itemIcon?.fallBackUrl,
    setInfo: toSetInfo(tip.setItemInfo),
    bonusStats: tip.exOptionStat ? toStatOptions(tip.exOptionStat) : undefined,
    cuttableRemaining: parseCuttable(tip.tradeDesc),
    auctionPageUrl: AUCTION_BUY_URL,
  };
}

function toSetInfo(raw: NonNullable<RawMarketItem['toolTip']>['setItemInfo']): ItemSetInfo | undefined {
  if (!raw?.encryptedSetItemId) return undefined;
  return {
    setId: raw.encryptedSetItemId,
    setName: raw.setItemName ?? '',
    effects: (raw.effects ?? []).map((e) => ({
      partsCount: toNumber(e.partsCount),
      // "올스탯  +50, 최대 HP / 최대 MP  +2500" 처럼 한 줄에 여러 효과가 있을 수 있음
      lines: (e.descriptions ?? []).flatMap((d) => d.split(/,\s*/)).map(cleanText).filter(Boolean),
    })),
  };
}

/** "(가위 사용 잔여 횟수 : 9 / 10)" → 9 */
function parseCuttable(descs: string[] | undefined): number | undefined {
  for (const d of descs ?? []) {
    const m = d.match(/가위 사용 잔여 횟수\s*:\s*(\d+)/);
    if (m) return Number(m[1]);
  }
  return undefined;
}

/** 웹 옥션 inventory/equipped 응답 → 착용 장비 (매물과 같은 toolTip 구조) */
export interface RawEquippedItem {
  pos: number;
  toolTip?: RawMarketItem['toolTip'] & { itemName?: string };
}

export function normalizeEquippedItems(raw: { items?: RawEquippedItem[] } | null | undefined): AuctionItem[] {
  if (!raw || !Array.isArray(raw.items)) {
    throw new Error('웹 옥션 착용 장비 응답 형식이 예상과 다릅니다 (items 배열 없음).');
  }
  return raw.items
    .filter((e) => e.toolTip)
    .map((e) => {
      const tip = e.toolTip!;
      const item = normalizeMarketItem({
        _id: `equipped:${e.pos}`,
        tradeSn: '',
        subIdx: 0,
        itemName: tip.itemName ?? '',
        price: 0,
        starforce: tip.starforce,
        toolTip: tip,
      });
      return { ...item, priceFormatted: '장착 중', remainingTime: undefined };
    });
}

export function normalizeSoldItem(raw: RawMarketItem): MarketPriceRecord {
  const item = normalizeMarketItem(raw);
  const soldPrice = item.price;
  return {
    tradeId: raw._id,
    tradeSn: raw.tradeSn,
    subIdx: raw.subIdx,
    itemName: raw.itemName,
    starforce: item.starforce,
    soldPrice,
    soldPriceFormatted: formatMeso(soldPrice),
    unitPrice: toNumber(raw.pricePerItem ?? raw.price),
    quantity: item.quantity,
    soldAt: raw.tradeDate ?? '',
    potential: item.potential,
    additionalPotential: item.additionalPotential,
    bonusStatSummary: item.bonusStatSummary,
    totalOptions: item.totalOptions,
    categories: item.categories,
    isMyWorld: raw.isMyWorld,
    combatPowerDelta: item.combatPowerDelta,
    bonusStats: item.bonusStats,
    cuttableRemaining: item.cuttableRemaining,
  };
}

export function normalizeSearchResponse(raw: RawSearchResponse) {
  if (!raw || !Array.isArray(raw.items)) {
    throw new Error(
      `웹 옥션 검색 응답 형식이 예상과 다릅니다 (items 배열 없음). 최상위 키: [${raw && typeof raw === 'object' ? Object.keys(raw).join(', ') : typeof raw}]`
    );
  }
  return {
    items: raw.items.map((it) => normalizeMarketItem(it)),
    page: raw.page,
    total: raw.total,
    totalPages: raw.totalPages,
    hasNext: raw.hasNext,
  };
}

export function normalizeQuota(raw: RawDailyLimit | null | undefined): AuctionQuotaInfo | null {
  if (!raw?.search) return null;
  const searchLimit = toNumber(raw.search.limit) || 100;
  const searchRemaining = toNumber(raw.search.remaining);
  const sellLimit = toNumber(raw.register?.limit) || 20;
  return {
    searchUsed: Math.max(0, searchLimit - searchRemaining),
    searchLimit,
    searchRemaining,
    sellUsed: Math.max(0, sellLimit - toNumber(raw.register?.remaining ?? sellLimit)),
    sellLimit,
  };
}

/** itemId("tradeSn:subIdx") → 찜 API 파라미터 */
export function parseItemId(itemId: string): { tradeSn: string; subIdx: number } {
  const idx = itemId.lastIndexOf(':');
  const tradeSn = idx > 0 ? itemId.slice(0, idx) : '';
  const subIdx = idx > 0 ? Number(itemId.slice(idx + 1)) : NaN;
  if (!tradeSn || !Number.isInteger(subIdx)) {
    throw new Error(
      `매물 ID 형식이 올바르지 않습니다: "${itemId}". search_auction_items 결과의 itemId("tradeSn:subIdx" 형식)를 사용하세요.`
    );
  }
  return { tradeSn, subIdx };
}

/** 띄어쓰기 차이("파이렛 케이프" vs "파이렛케이프")를 무시한 이름 비교용 */
export function compactName(name: string): string {
  return name.replace(/\s+/g, '').toLowerCase();
}

// ---------------------------------------------------------------------------
// 요청 바디 (accountId / worldId / characterId 는 확장 프로그램이 세션에서 채운다)
// ---------------------------------------------------------------------------

export interface MarketSearchBody {
  page: number;
  limit: number;
  sortType: string;
  filters: Record<string, unknown>;
}

/** 검색·시세 공통 필터 파라미터 */
export interface OptionFilterParams {
  itemName: string;
  itemDetailCategory?: string;
  minPrice?: number;
  maxPrice?: number;
  minStarforce?: number;
  maxStarforce?: number;
  potentialGrade?: PotentialGrade;
  additionalPotentialGrade?: PotentialGrade;
  potentialMin?: Record<string, number>;
  additionalPotentialMin?: Record<string, number>;
  bonusStatMin?: Record<string, number>;
  minCuttableCount?: number;
  maxCuttableCount?: number;
}

function definedNumbers(obj: Record<string, number> | undefined): Record<string, number> | undefined {
  if (!obj) return undefined;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * 웹 옥션 filters 객체.
 * 키 이름·중첩 구조·순서는 실제 조건 검색 요청(test/fixtures/filtered-search-request.json)과
 * 저장된 필터 프리셋(filter-preset) 기준. 지정하지 않은 조건은 보내지 않는다.
 */
export function buildFilters(p: OptionFilterParams): Record<string, unknown> {
  const filters: Record<string, unknown> = { keyword: p.itemName.trim() };

  if (p.itemDetailCategory) {
    filters.itemCategory = { itemDetailCategory: p.itemDetailCategory };
  }

  if (p.minPrice !== undefined || p.maxPrice !== undefined) {
    filters.price = { min: p.minPrice ?? null, max: p.maxPrice ?? null };
  }

  const enh: Record<string, unknown> = {};
  if (p.minStarforce !== undefined) enh.starforceMin = p.minStarforce;
  if (p.maxStarforce !== undefined) enh.starforceMax = p.maxStarforce;
  if (p.potentialGrade) enh.potentialGrade = CODE_BY_GRADE[p.potentialGrade] ?? null;
  const potSum = definedNumbers(p.potentialMin);
  if (potSum) enh.potentialOptionSum = potSum;
  if (p.additionalPotentialGrade) enh.additionalPotentialGrade = CODE_BY_GRADE[p.additionalPotentialGrade] ?? null;
  const addSum = definedNumbers(p.additionalPotentialMin);
  if (addSum) enh.additionalPotentialOptionSum = addSum;
  const ex = definedNumbers(p.bonusStatMin);
  if (ex) Object.assign(enh, ex);
  if (Object.keys(enh).length > 0) filters.enhancementOption = enh;

  if (p.minCuttableCount !== undefined || p.maxCuttableCount !== undefined) {
    const etc: Record<string, number> = {};
    if (p.minCuttableCount !== undefined) etc.cuttableCountMin = p.minCuttableCount;
    if (p.maxCuttableCount !== undefined) etc.cuttableCountMax = p.maxCuttableCount;
    filters.etcOption = etc;
  }

  return filters;
}

// ---------------------------------------------------------------------------
// 서버 필터 결과 재검증
// ---------------------------------------------------------------------------

type SumMap = Record<string, number>;

const STAT_KEYS = ['str', 'dex', 'int', 'luk'] as const;

/**
 * 잠재 옵션 줄 → 웹 옥션 OptionSum 키별 합계.
 * 올스탯%는 allStatsPercent 와 각 스탯% 양쪽에 더한다.
 * (실측: 윗잠 "STR +13%, STR +13%, 올스탯 +7%" 매물이 strPercent ≥ 30 조건 검색 결과로 반환됨 → 26이 아닌 33으로 계산)
 */
export function sumPotentialLines(lines: string[]): SumMap {
  const s: SumMap = {};
  const add = (k: string, v: number) => {
    s[k] = (s[k] ?? 0) + v;
  };
  for (const raw of lines) {
    const line = cleanText(raw);
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^(STR|DEX|INT|LUK) \+(\d+)%$/))) add(`${m[1].toLowerCase()}Percent`, +m[2]);
    else if ((m = line.match(/^(STR|DEX|INT|LUK) \+(\d+)$/))) add(m[1].toLowerCase(), +m[2]);
    else if ((m = line.match(/^올스탯 \+(\d+)%$/))) {
      add('allStatsPercent', +m[1]);
      for (const k of STAT_KEYS) add(`${k}Percent`, +m[1]);
    } else if ((m = line.match(/^올스탯 \+(\d+)$/))) {
      add('allStats', +m[1]);
      for (const k of STAT_KEYS) add(k, +m[1]);
    } else if ((m = line.match(/^공격력 \+(\d+)%$/))) add('physicalAttackPercent', +m[1]);
    else if ((m = line.match(/^공격력 \+(\d+)$/))) add('physicalAttack', +m[1]);
    else if ((m = line.match(/^마력 \+(\d+)%$/))) add('magicAttackPercent', +m[1]);
    else if ((m = line.match(/^마력 \+(\d+)$/))) add('magicAttack', +m[1]);
    else if ((m = line.match(/^보스 몬스터 공격 시 데미지 \+(\d+)%$/))) add('bossDamagePercent', +m[1]);
    else if ((m = line.match(/^데미지 \+(\d+)%$/))) add('damagePercent', +m[1]);
    else if ((m = line.match(/^크리티컬 데미지 \+(\d+)%$/))) add('criticalDamagePercent', +m[1]);
    else if ((m = line.match(/^크리티컬 확률 \+(\d+)%$/))) add('criticalPercent', +m[1]);
    else if ((m = line.match(/^최대 HP \+(\d+)%$/))) add('maxHpPercent', +m[1]);
    else if ((m = line.match(/^아이템 드롭률 \+(\d+)%$/))) add('itemDropPercent', +m[1]);
    else if ((m = line.match(/^메소 획득량 \+(\d+)%$/))) add('mesosObtainedPercent', +m[1]);
  }
  return s;
}

/** 줄 파싱으로 재검증 가능한 OptionSum 키 (그 외 키는 서버 결과를 그대로 신뢰) */
const VERIFIABLE_POTENTIAL_KEYS = new Set([
  'strPercent', 'dexPercent', 'intPercent', 'lukPercent', 'allStatsPercent',
  'str', 'dex', 'int', 'luk', 'allStats',
  'physicalAttackPercent', 'physicalAttack', 'magicAttackPercent', 'magicAttack',
  'bossDamagePercent', 'damagePercent', 'criticalDamagePercent', 'criticalPercent',
  'maxHpPercent', 'itemDropPercent', 'mesosObtainedPercent',
]);

/** 추가옵션 필터 키 → toolTip.exOptionStat 필드 */
const BONUS_KEY_TO_STAT: Record<string, keyof ItemStatOptions> = {
  exStr: 'str',
  exDex: 'dex',
  exInt: 'int',
  exLuk: 'luk',
  exPhysicalAttack: 'attackPower',
  exMagicAttack: 'magicPower',
  exBossDamagePercent: 'bossDamagePct',
  exDamagePercent: 'damagePct',
  exAllStatsPercent: 'allStatPct',
  exMaxHp: 'maxHp',
};

const GRADE_ORDER: PotentialGrade[] = ['노멀', '레어', '에픽', '유니크', '레전드리'];

export interface VerifiableItem {
  price?: number;
  starforce: number;
  potential?: ItemPotentialInfo;
  additionalPotential?: ItemPotentialInfo;
  bonusStats?: ItemStatOptions;
  cuttableRemaining?: number;
}

/** 필터 중 응답 데이터로 확인할 수 없는 조건 목록 */
export function uncheckedConditions(p: OptionFilterParams): string[] {
  const out: string[] = [];
  if (p.itemDetailCategory) out.push(`itemDetailCategory=${p.itemDetailCategory}`);
  for (const k of Object.keys(definedNumbers(p.potentialMin) ?? {}))
    if (!VERIFIABLE_POTENTIAL_KEYS.has(k)) out.push(`potentialMin.${k}`);
  for (const k of Object.keys(definedNumbers(p.additionalPotentialMin) ?? {}))
    if (!VERIFIABLE_POTENTIAL_KEYS.has(k)) out.push(`additionalPotentialMin.${k}`);
  for (const k of Object.keys(definedNumbers(p.bonusStatMin) ?? {}))
    if (!BONUS_KEY_TO_STAT[k]) out.push(`bonusStatMin.${k}`);
  return out;
}

/**
 * 매물이 요청 조건을 만족하는지 응답 데이터로 재계산한다.
 * 서버가 조건을 무시하거나 의미가 다르게 동작하는 경우를 드러내기 위한 용도.
 * 반환: 충족하지 않는 조건 설명 목록 (빈 배열 = 확인 가능한 조건 모두 충족)
 */
export function findUnmetConditions(item: VerifiableItem, p: OptionFilterParams): string[] {
  const unmet: string[] = [];
  if (p.minStarforce !== undefined && item.starforce < p.minStarforce)
    unmet.push(`스타포스 ${item.starforce} < ${p.minStarforce}`);
  if (p.maxStarforce !== undefined && item.starforce > p.maxStarforce)
    unmet.push(`스타포스 ${item.starforce} > ${p.maxStarforce}`);
  if (p.minPrice !== undefined && item.price !== undefined && item.price < p.minPrice)
    unmet.push(`가격 ${item.price} < ${p.minPrice}`);
  if (p.maxPrice !== undefined && item.price !== undefined && item.price > p.maxPrice)
    unmet.push(`가격 ${item.price} > ${p.maxPrice}`);

  const gradeCheck = (label: string, want: PotentialGrade | undefined, got: ItemPotentialInfo | undefined) => {
    if (!want) return;
    const have = got ? GRADE_ORDER.indexOf(got.grade) : 0;
    if (have < GRADE_ORDER.indexOf(want)) unmet.push(`${label} ${got?.grade ?? '없음'} < ${want}`);
  };
  gradeCheck('윗잠 등급', p.potentialGrade, item.potential);
  gradeCheck('아랫잠 등급', p.additionalPotentialGrade, item.additionalPotential);

  const sumCheck = (label: string, want: Record<string, number> | undefined, got: ItemPotentialInfo | undefined) => {
    const w = definedNumbers(want);
    if (!w) return;
    const sums = sumPotentialLines(got?.options ?? []);
    for (const [k, min] of Object.entries(w)) {
      if (!VERIFIABLE_POTENTIAL_KEYS.has(k)) continue;
      const v = sums[k] ?? 0;
      if (v < min) unmet.push(`${label} ${k} 합계 ${v} < ${min}`);
    }
  };
  sumCheck('윗잠', p.potentialMin, item.potential);
  sumCheck('아랫잠', p.additionalPotentialMin, item.additionalPotential);

  const bonus = definedNumbers(p.bonusStatMin);
  if (bonus && item.bonusStats) {
    for (const [k, min] of Object.entries(bonus)) {
      const field = BONUS_KEY_TO_STAT[k];
      if (!field) continue;
      const v = item.bonusStats[field] ?? 0;
      if (v < min) unmet.push(`추옵 ${k} ${v} < ${min}`);
    }
  }

  if (item.cuttableRemaining !== undefined) {
    if (p.minCuttableCount !== undefined && item.cuttableRemaining < p.minCuttableCount)
      unmet.push(`가위 잔여 ${item.cuttableRemaining} < ${p.minCuttableCount}`);
    if (p.maxCuttableCount !== undefined && item.cuttableRemaining > p.maxCuttableCount)
      unmet.push(`가위 잔여 ${item.cuttableRemaining} > ${p.maxCuttableCount}`);
  }
  return unmet;
}

export function buildActiveSearchBody(p: SearchAuctionParams): MarketSearchBody {
  return {
    page: p.page ?? 1,
    limit: Math.min(Math.max(p.limit ?? 20, 1), 20),
    sortType: SORT_ACTIVE_PRICE_ASC,
    filters: buildFilters(p),
  };
}

export function buildSoldSearchBody(p: MarketPriceParams): MarketSearchBody {
  return {
    page: p.page ?? 1,
    limit: Math.min(Math.max(p.limit ?? 20, 1), 20),
    sortType: SORT_SOLD_RECENT,
    filters: buildFilters(p),
  };
}
