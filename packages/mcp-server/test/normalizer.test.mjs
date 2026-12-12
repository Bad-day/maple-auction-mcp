/**
 * 실제 웹 옥션 응답(HAR에서 추출, 계정/캐릭터 ID 마스킹) 기반 정규화 테스트
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildActiveSearchBody,
  buildSoldSearchBody,
  normalizeQuota,
  normalizeSearchResponse,
  normalizeSoldItem,
  parseItemId,
} from '../dist/normalizer.js';
import { AuctionSearchCache } from '../dist/cache.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (name) => JSON.parse(fs.readFileSync(path.join(here, '..', 'fixtures', name), 'utf8'));

test('검색 응답 → AuctionItem', () => {
  const page = normalizeSearchResponse(fx('search.json'));
  assert.equal(page.items.length, 5);
  assert.equal(page.total, 440);
  assert.equal(page.hasNext, true);

  const it = page.items[0];
  assert.equal(it.itemId, `${it.tradeSn}:${it.subIdx}`);
  assert.equal(it.itemName, '에테르넬 파이렛케이프');
  assert.equal(typeof it.price, 'number'); // 원본은 문자열 "899999900"
  assert.equal(it.price, 899999900);
  assert.equal(it.priceFormatted, '8억 9999만 9900');
  assert.equal(it.itemPart, '망토');
  assert.deepEqual(it.categories, ['방어구', '망토']);
  assert.equal(it.totalOptions.str, 121);
  assert.equal(it.totalOptions.attackPower, 9);
  assert.equal(it.combatPowerDelta, 3006922);
  assert.ok(it.bonusStatSummary.length > 0);
  // 오름차순 정렬 유지
  for (let i = 1; i < page.items.length; i++) assert.ok(page.items[i].price >= page.items[i - 1].price);
});

test('잠재 등급 코드 → 한국어 등급, 옵션 줄 정리', () => {
  const sold = fx('sold.json').items.concat(fx('wishlist.json').items);
  const withPot = sold.map(normalizeSoldItem).filter((r) => r.potential);
  for (const r of withPot) {
    assert.ok(['레어', '에픽', '유니크', '레전드리'].includes(r.potential.grade));
    for (const line of r.potential.options) assert.doesNotMatch(line, /\s{2,}/);
  }
});

test('거래 완료 → MarketPriceRecord', () => {
  const recs = fx('sold.json').items.map(normalizeSoldItem);
  assert.equal(recs.length, 5);
  for (const r of recs) {
    assert.ok(r.soldPrice > 0);
    assert.match(r.soldAt, /^\d{4}-\d{2}-\d{2}T/);
  }
});

test('daily-limit → quota', () => {
  const q = normalizeQuota(fx('daily-limit.json'));
  assert.equal(q.searchLimit, 100);
  assert.equal(q.searchUsed + q.searchRemaining, 100);
  assert.equal(normalizeQuota(null), null);
});

test('itemId ↔ tradeSn/subIdx', () => {
  const req = fx('wishlist-add-request.json');
  assert.deepEqual(parseItemId(`${req.tradeSn}:${req.subIdx}`), { tradeSn: req.tradeSn, subIdx: req.subIdx });
  assert.throws(() => parseItemId('item-1002'), /형식이 올바르지 않습니다/);
});

test('요청 바디가 실제 웹 옥션 요청과 같은 구조', () => {
  const real = fx('search-request.json');
  const body = buildActiveSearchBody({ itemName: real.filters.keyword });
  assert.equal(body.sortType, real.sortType);
  assert.equal(body.limit, real.limit);
  assert.equal(body.page, real.page);
  assert.deepEqual(body.filters, real.filters);

  const sold = buildSoldSearchBody({ itemName: 'x' });
  assert.equal(sold.sortType, 'TRADE_DATE_DESC');

  const f = buildActiveSearchBody({ itemName: 'x', minStarforce: 22, potentialGrade: '레전드리', maxPrice: 100 }).filters;
  assert.deepEqual(f.enhancementOption, { starforceMin: 22, potentialGrade: 4 });
  assert.deepEqual(f.price, { min: null, max: 100 });
});

test('띄어쓰기가 다른 검색어로도 결과가 걸러지지 않음', () => {
  const items = normalizeSearchResponse(fx('search.json')).items;
  const cache = new AuctionSearchCache(300);
  // 검색어 "에테르넬 파이렛 케이프" vs 아이템명 "에테르넬 파이렛케이프"
  assert.equal(cache.filterAndSortItems(items, { itemName: '에테르넬 파이렛 케이프' }).length, 5);
  assert.equal(cache.filterAndSortItems(items, { itemName: '에테르넬 파이렛 케이프', exactMatch: true }).length, 5);
});

// ---------------------------------------------------------------------------
// 조건 검색 (실측: 레전드리 + 윗잠 STR% 30 + 아랫잠 STR%/공격력 + 추옵 STR 100 + 22성 + 가위 1~10)
// ---------------------------------------------------------------------------
import { findUnmetConditions, sumPotentialLines } from '../dist/normalizer.js';

const filteredParams = {
  itemName: '에테르넬 파이렛 케이프',
  itemDetailCategory: 'ARMOR',
  minStarforce: 22,
  potentialGrade: '레전드리',
  potentialMin: { strPercent: 30 },
  additionalPotentialMin: { strPercent: 1, physicalAttack: 1 },
  bonusStatMin: { exStr: 100 },
  minCuttableCount: 1,
  maxCuttableCount: 10,
};

test('조건 검색 요청 바디가 실제 웹 옥션 요청과 키 순서까지 동일', () => {
  const real = fx('filtered-search-request.json');
  const body = buildActiveSearchBody(filteredParams);
  assert.equal(JSON.stringify(body.filters), JSON.stringify(real.filters));
  assert.equal(body.sortType, real.sortType);
});

test('조건 검색 응답 매물 정규화 (추옵, 가위)', () => {
  const [it] = normalizeSearchResponse(fx('filtered-search.json')).items;
  assert.equal(it.starforce, 22);
  assert.equal(it.potential.grade, '레전드리');
  assert.equal(it.bonusStats.str, 114);
  assert.equal(it.cuttableRemaining, 9);
});

test('STR% 합계는 올스탯%를 포함 (STR13 + STR13 + 올스탯7 = 33)', () => {
  const [it] = normalizeSearchResponse(fx('filtered-search.json')).items;
  const s = sumPotentialLines(it.potential.options);
  assert.equal(s.strPercent, 33);
  assert.equal(s.allStatsPercent, 7);
});

test('서버가 돌려준 매물은 요청 조건을 모두 충족', () => {
  const [it] = normalizeSearchResponse(fx('filtered-search.json')).items;
  assert.deepEqual(findUnmetConditions(it, filteredParams), []);
});

test('조건을 높이면 미충족 사유가 정확히 표시됨', () => {
  const [it] = normalizeSearchResponse(fx('filtered-search.json')).items;
  const unmet = findUnmetConditions(it, {
    ...filteredParams,
    minStarforce: 23,
    potentialMin: { strPercent: 34 },
    additionalPotentialMin: { strPercent: 10 },
    bonusStatMin: { exStr: 120 },
    minCuttableCount: 10,
  });
  assert.equal(unmet.length, 5);
  assert.ok(unmet.some((u) => u.includes('윗잠 strPercent 합계 33 < 34')));
  assert.ok(unmet.some((u) => u.includes('아랫잠 strPercent 합계 9 < 10')));
  assert.ok(unmet.some((u) => u.includes('추옵 exStr 114 < 120')));
});
