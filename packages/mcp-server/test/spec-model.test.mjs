/**
 * 스펙업 모델 테스트
 * - 세트 효과: 웹 옥션 착용 장비 응답 구조(세트 부위만 남긴 픽스처)
 * - 회귀 보정: 알고 있는 계수로 만든 합성 데이터에서 계수를 되찾는지
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeEquippedItems, normalizeSearchResponse } from '../dist/normalizer.js';
import {
  buildSetContext,
  calibrate,
  delta,
  evaluate,
  itemFeatures,
  priorTheta,
  setChange,
} from '../dist/spec-model.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (n) => JSON.parse(fs.readFileSync(path.join(here, '..', 'fixtures', n), 'utf8'));

const ch = {
  name: 't', job: '아크', level: 293, mainKey: 'str', subKey: 'dex', isMagic: false,
  mainStat: 68000, subStat: 9700, attack: 6000, damagePct: 77, bossDamagePct: 436,
  criticalDamagePct: 95, ignoreDefensePct: 96.6, combatPower: 196000000,
};

test('착용 장비 응답 → 세트 집계 (제네시스 무기가 에테르넬 세트로 집계)', () => {
  const eq = normalizeEquippedItems(fx('equipped-sample.json'));
  const sets = buildSetContext(eq);
  const eternal = [...sets.names.entries()].find(([, n]) => n.startsWith('에테르넬'));
  assert.ok(eternal);
  assert.equal(sets.counts.get(eternal[0]), 7);
});

test('아케인 망토 → 에테르넬 망토 교체 시 에테르넬 8세트 효과 획득', () => {
  const eq = normalizeEquippedItems(fx('equipped-sample.json'));
  const sets = buildSetContext(eq);
  const cur = eq.find((e) => e.itemPart === '망토');
  const cand = normalizeSearchResponse(fx('search.json')).items[0];
  const sc = setChange(cand, cur, sets);
  assert.ok(sc.gained.includes('공격력 / 마력 +40'));
  assert.ok(sc.gained.includes('보스 몬스터 데미지 +15%'));
  assert.deepEqual(sc.lost, []); // 아케인 세트 1부위 → 잃는 효과 없음
  const d = delta(cand, cur, ch, sets);
  assert.equal(d.dBoss, 15);
});

test('잠재 "캐릭터 기준 9레벨 당 STR +1"은 레벨/9 만큼 깡스탯', () => {
  const f = itemFeatures(
    { itemId: 'x', itemName: 'x', starforce: 0, price: 0, priceFormatted: '', quantity: 1, totalOptions: {}, auctionPageUrl: '',
      additionalPotential: { grade: '레전드리', options: ['캐릭터 기준 9레벨 당 STR +2'] } },
    ch
  );
  assert.equal(f.flatMain, Math.floor(293 / 9) * 2);
});

test('변화 없는 교체는 0%', () => {
  const zero = { dS: 0, dp: 0, dD: 0, dd: 0, dB: 0, dq: 0, dDmg: 0, dBoss: 0, dCrit: 0, curIed: [], newIed: [] };
  const ev = evaluate(zero, ch, [6, 6000, 3, 3000, 2, 3000, 1], 380);
  assert.equal(ev.finalDamageChangePct, 0);
});

test('회귀 보정: 합성 데이터에서 실제 계수에 가깝게 수렴', () => {
  const truth = [6.4, 6500, 3.1, 3200, 2.3, 2600, 1.08];
  const prior = [5.5, 7500, 2.8, 3500, 2.0, 3000, 1];
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const samples = Array.from({ length: 30 }, () => {
    const d = {
      dS: Math.round(rnd() * 200), dp: Math.round(rnd() * 30), dD: Math.round(rnd() * 150), dd: Math.round(rnd() * 10),
      dB: Math.round(rnd() * 60), dq: Math.round(rnd() * 6), dDmg: 0, dBoss: Math.round((rnd() + 1) * 8), dCrit: 0,
      curIed: [], newIed: [],
    };
    const y = evaluate(d, ch, truth, 380).predictedCombatPowerChangePct / 100;
    return { d, y };
  });
  const cal = calibrate(samples, ch, prior);
  assert.equal(cal.used, true);
  assert.ok(cal.r2Fitted > 0.999, `R² ${cal.r2Fitted}`);
  assert.ok(cal.r2Fitted >= cal.r2Prior);
  // 주스탯 관련 계수는 오차 5% 이내
  assert.ok(Math.abs(cal.theta[0] / truth[0] - 1) < 0.05, `1+P ${cal.theta[0]}`);
  assert.ok(Math.abs(cal.theta[1] / truth[1] - 1) < 0.05, `A ${cal.theta[1]}`);
});

test('보정 표본이 부족하면 prior 그대로 사용', () => {
  const eq = normalizeEquippedItems(fx('equipped-sample.json'));
  const prior = priorTheta(ch, eq, 'web_auction_equipped');
  const cal = calibrate([], ch, prior.theta);
  assert.equal(cal.used, false);
  assert.deepEqual(cal.theta, prior.theta);
});
