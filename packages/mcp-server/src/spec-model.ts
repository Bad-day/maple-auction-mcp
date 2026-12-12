/**
 * 장비 교체 시 최종 데미지 변화 계산 (공식 기반 + 웹 옥션 전투력으로 보정)
 *
 * 데미지 ∝ K × T × (100 + 데미지% + 보공%) × (135 + 크뎀%) × (1 − 보스방어율 × 남은방어율) × (기타 불변 요소)
 *   K = 4 × 주스탯 + 부스탯 (스탯 계수)
 *   주스탯 M = A_M × (1 + P_M) + N_M    A: %적용 깡스탯 합, P: 주스탯%(올스탯% 포함), N: %미적용(심볼 등)
 *   공격력 T = B × (1 + Q)              B: 깡공 합, Q: 공%
 *
 * 캐릭터 고유값 θ = [1+P_M, A_M, 1+P_D, A_D, 1+Q, B]
 *   - prior: 착용 장비·심볼 합계와 Nexon API 최종 스탯으로 역산 (출처를 다 모을 수 없어 오차 있음)
 *   - 보정: 웹 옥션이 매물마다 주는 "내 캐릭터 기준 전투력 증가량"으로 θ를 회귀 (ridge, prior로 수축)
 *     전투력도 스탯 × 공격력 곱 구조라, 스탯·공격력만 다른 매물에서는
 *       ΔCP/CP ≈ (pM·4ΔS + aM·4Δp/100 + pD·ΔD + aD·Δd/100)/K + (q·ΔB + b·Δq/100)/T
 *     로 θ에 대해 선형이다.
 */
import { AuctionItem, formatMeso, ItemSetInfo } from '@maple-auction/shared';
import { sumPotentialLines } from './normalizer.js';

export type StatKey = 'str' | 'dex' | 'int' | 'luk';

export interface CharacterBase {
  name: string;
  job: string;
  level: number;
  mainKey: StatKey;
  subKey: StatKey;
  isMagic: boolean;
  /** 최종 주스탯 / 부스탯 / 공격력(마력) */
  mainStat: number;
  subStat: number;
  attack: number;
  damagePct: number;
  bossDamagePct: number;
  criticalDamagePct: number;
  ignoreDefensePct: number;
  combatPower: number;
}

export interface Features {
  flatMain: number;
  pctMain: number;
  flatSub: number;
  pctSub: number;
  flatAtk: number;
  pctAtk: number;
  dmg: number;
  boss: number;
  critDmg: number;
  iedLines: number[];
}

/** [1+P_M, A_M, 1+P_D, A_D, 1+Q, B, 전투력의 데미지·보공 반영률] */
export type Theta = [number, number, number, number, number, number, number];
export const THETA_LABELS = [
  '1+주스탯%',
  '%적용 주스탯 합',
  '1+부스탯%',
  '%적용 부스탯 합',
  '1+공%',
  '깡공 합',
  '전투력의 데미지·보공 반영률',
];

const SUB_OF: Record<StatKey, StatKey> = { str: 'dex', dex: 'str', int: 'luk', luk: 'dex' };
export const subStatOf = (main: StatKey): StatKey => SUB_OF[main];

const PER_LEVEL_RE = /^캐릭터 기준 (\d+)레벨 당 (STR|DEX|INT|LUK) \+(\d+)$/;
const IED_RE = /^몬스터 방어율 무시 \+(\d+)%$/;

function isSymbol(item: AuctionItem): boolean {
  return (item.categories ?? []).some((c) => c.includes('심볼')) || item.itemName.includes('심볼');
}

function clean(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** 아이템 한 개가 주는 스탯 (잠재·에디·추옵·스타포스·주문서 포함) */
export function itemFeatures(item: AuctionItem | null | undefined, ch: CharacterBase): Features {
  const zero: Features = {
    flatMain: 0, pctMain: 0, flatSub: 0, pctSub: 0, flatAtk: 0, pctAtk: 0, dmg: 0, boss: 0, critDmg: 0, iedLines: [],
  };
  if (!item) return zero;
  const o = item.totalOptions ?? {};
  const lines = [...(item.potential?.options ?? []), ...(item.additionalPotential?.options ?? [])].map(clean);
  const s = sumPotentialLines(lines);

  let perLvMain = 0;
  let perLvSub = 0;
  const iedLines: number[] = [];
  if ((o.ignoreDefensePct ?? 0) > 0) iedLines.push(o.ignoreDefensePct!);
  for (const l of lines) {
    const m = l.match(PER_LEVEL_RE);
    if (m) {
      const v = Math.floor(ch.level / Number(m[1])) * Number(m[3]);
      const k = m[2].toLowerCase();
      if (k === ch.mainKey) perLvMain += v;
      if (k === ch.subKey) perLvSub += v;
    }
    const ied = l.match(IED_RE);
    if (ied) iedLines.push(Number(ied[1]));
  }

  const allPct = o.allStatPct ?? 0;
  return {
    flatMain: (o[ch.mainKey] ?? 0) + (s[ch.mainKey] ?? 0) + perLvMain,
    pctMain: allPct + (s[`${ch.mainKey}Percent`] ?? 0),
    flatSub: (o[ch.subKey] ?? 0) + (s[ch.subKey] ?? 0) + perLvSub,
    pctSub: allPct + (s[`${ch.subKey}Percent`] ?? 0),
    flatAtk: (ch.isMagic ? o.magicPower ?? 0 : o.attackPower ?? 0) + (ch.isMagic ? s.magicAttack ?? 0 : s.physicalAttack ?? 0),
    pctAtk: ch.isMagic ? s.magicAttackPercent ?? 0 : s.physicalAttackPercent ?? 0,
    dmg: (o.damagePct ?? 0) + (s.damagePercent ?? 0),
    boss: (o.bossDamagePct ?? 0) + (s.bossDamagePercent ?? 0),
    critDmg: s.criticalDamagePercent ?? 0,
    iedLines,
  };
}

export interface Delta {
  dS: number; dp: number; dD: number; dd: number; dB: number; dq: number;
  dDmg: number; dBoss: number; dCrit: number;
  curIed: number[]; newIed: number[];
  setSummary?: string[];
}

// ---------------------------------------------------------------------------
// 세트 효과
// ---------------------------------------------------------------------------

export interface SetContext {
  counts: Map<string, number>;
  effects: Map<string, ItemSetInfo['effects']>;
  names: Map<string, string>;
}

export function buildSetContext(equipped: AuctionItem[]): SetContext {
  const counts = new Map<string, number>();
  const effects = new Map<string, ItemSetInfo['effects']>();
  const names = new Map<string, string>();
  for (const it of equipped) {
    const s = it.setInfo;
    if (!s) continue;
    counts.set(s.setId, (counts.get(s.setId) ?? 0) + 1);
    if (!effects.has(s.setId)) effects.set(s.setId, s.effects);
    names.set(s.setId, s.setName);
  }
  return { counts, effects, names };
}

function setLineFeatures(lines: string[], ch: CharacterBase): Features {
  const f: Features = {
    flatMain: 0, pctMain: 0, flatSub: 0, pctSub: 0, flatAtk: 0, pctAtk: 0, dmg: 0, boss: 0, critDmg: 0, iedLines: [],
  };
  for (const raw of lines) {
    const l = clean(raw);
    let m: RegExpMatchArray | null;
    if ((m = l.match(/^올스탯 \+(\d+)$/))) {
      f.flatMain += +m[1];
      f.flatSub += +m[1];
    } else if ((m = l.match(/^(STR|DEX|INT|LUK) \+(\d+)$/))) {
      const k = m[1].toLowerCase();
      if (k === ch.mainKey) f.flatMain += +m[2];
      if (k === ch.subKey) f.flatSub += +m[2];
    } else if ((m = l.match(/^공격력 \/ 마력 \+(\d+)$/))) f.flatAtk += +m[1];
    else if ((m = l.match(/^공격력 \+(\d+)$/))) f.flatAtk += ch.isMagic ? 0 : +m[1];
    else if ((m = l.match(/^마력 \+(\d+)$/))) f.flatAtk += ch.isMagic ? +m[1] : 0;
    else if ((m = l.match(/^보스 몬스터 (?:공격 시 )?데미지 \+(\d+)%$/))) f.boss += +m[1];
    else if ((m = l.match(/^몬스터 방어율 무시 \+(\d+)%$/))) f.iedLines.push(+m[1]);
    else if ((m = l.match(/^데미지 \+(\d+)%$/))) f.dmg += +m[1];
    else if ((m = l.match(/^크리티컬 데미지 \+(\d+)%$/))) f.critDmg += +m[1];
  }
  return f;
}

function linesBetween(effects: ItemSetInfo['effects'] | undefined, lo: number, hi: number): string[] {
  return (effects ?? []).filter((e) => e.partsCount > lo && e.partsCount <= hi).flatMap((e) => e.lines);
}

export interface SetChange {
  gained: string[];
  lost: string[];
  summary: string[];
}

/** 교체로 생기거나 사라지는 세트 효과 */
export function setChange(candidate: AuctionItem, current: AuctionItem | null, ctx: SetContext | null): SetChange {
  const out: SetChange = { gained: [], lost: [], summary: [] };
  if (!ctx) return out;
  const cs = candidate.setInfo;
  const os = current?.setInfo;
  if (cs && os && cs.setId === os.setId) return out;
  if (cs) {
    const n0 = ctx.counts.get(cs.setId) ?? 0;
    const g = linesBetween(ctx.effects.get(cs.setId) ?? cs.effects, n0, n0 + 1);
    out.gained.push(...g);
    out.summary.push(`${cs.setName} ${n0}→${n0 + 1}세트${g.length ? ` (+ ${g.join(', ')})` : ' (추가 효과 없음)'}`);
  }
  if (os) {
    const n0 = ctx.counts.get(os.setId) ?? 1;
    const l = linesBetween(ctx.effects.get(os.setId) ?? os.effects, n0 - 1, n0);
    out.lost.push(...l);
    out.summary.push(`${os.setName} ${n0}→${n0 - 1}세트${l.length ? ` (− ${l.join(', ')})` : ' (잃는 효과 없음)'}`);
  }
  return out;
}

export function delta(
  candidate: AuctionItem,
  current: AuctionItem | null,
  ch: CharacterBase,
  sets: SetContext | null = null
): Delta {
  const sc = setChange(candidate, current, sets);
  const g = setLineFeatures(sc.gained, ch);
  const l = setLineFeatures(sc.lost, ch);
  const n0 = itemFeatures(candidate, ch);
  const c0 = itemFeatures(current, ch);
  const add = (a: Features, b: Features): Features => ({
    flatMain: a.flatMain + b.flatMain,
    pctMain: a.pctMain + b.pctMain,
    flatSub: a.flatSub + b.flatSub,
    pctSub: a.pctSub + b.pctSub,
    flatAtk: a.flatAtk + b.flatAtk,
    pctAtk: a.pctAtk + b.pctAtk,
    dmg: a.dmg + b.dmg,
    boss: a.boss + b.boss,
    critDmg: a.critDmg + b.critDmg,
    iedLines: [...a.iedLines, ...b.iedLines],
  });
  const n = add(n0, g);
  const c = add(c0, l);
  return {
    dS: n.flatMain - c.flatMain,
    dp: n.pctMain - c.pctMain,
    dD: n.flatSub - c.flatSub,
    dd: n.pctSub - c.pctSub,
    dB: n.flatAtk - c.flatAtk,
    dq: n.pctAtk - c.pctAtk,
    dDmg: n.dmg - c.dmg,
    dBoss: n.boss - c.boss,
    dCrit: n.critDmg - c.critDmg,
    curIed: c.iedLines,
    newIed: n.iedLines,
    setSummary: sc.summary,
  };
}

// ---------------------------------------------------------------------------
// prior
// ---------------------------------------------------------------------------

export interface PriorInfo {
  theta: Theta;
  source: 'web_auction_equipped' | 'nexon_api_equipment';
  notes: string[];
}

/**
 * 착용 장비 합계로 θ 추정.
 *  P_M = Σ(주스탯% + 올스탯%) (장비 잠재·추옵만 — 유니온·어빌 등은 누락되어 하한값)
 *  A_M = (M − 심볼) / (1 + P_M)   → 누락된 %미적용 스탯은 A에 흡수됨
 *  Q   = Σ 공% (장비만, 하한값),   B = T / (1 + Q)
 */
export function priorTheta(ch: CharacterBase, equipped: AuctionItem[], source: PriorInfo['source']): PriorInfo {
  let pM = 0, pD = 0, q = 0, symbolMain = 0;
  for (const it of equipped) {
    if (isSymbol(it)) {
      symbolMain += it.totalOptions?.[ch.mainKey] ?? 0;
      continue;
    }
    const f = itemFeatures(it, ch);
    pM += f.pctMain;
    pD += f.pctSub;
    q += f.pctAtk;
  }
  const notes = [
    `장비 주스탯%+올스탯% 합 ${pM}%, 부스탯% 합 ${pD}%, 공% 합 ${q}% (장비 외 출처는 누락된 하한값)`,
    `심볼 주스탯 ${symbolMain} (%미적용으로 처리)${source === 'nexon_api_equipment' ? ' — Nexon 장비 데이터에는 심볼이 없어 0' : ''}`,
  ];
  const onePM = 1 + pM / 100;
  const onePD = 1 + pD / 100;
  const oneQ = 1 + q / 100;
  const aM = Math.max(1, (ch.mainStat - symbolMain) / onePM);
  const aD = Math.max(1, ch.subStat / onePD);
  const b = Math.max(1, ch.attack / oneQ);
  return { theta: [onePM, aM, onePD, aD, oneQ, b, 1], source, notes };
}

// ---------------------------------------------------------------------------
// 평가
// ---------------------------------------------------------------------------

function iedRemain(lines: number[]): number {
  return lines.reduce((r, l) => r * (1 - l / 100), 1);
}

export interface Evaluation {
  statRatio: number;
  attackRatio: number;
  damageRatio: number;
  critRatio: number;
  iedRatio: number;
  /** 전투력 예측 변화율 (%) — 스탯·공격력 + 데미지·보공(보정된 반영률) */
  predictedCombatPowerChangePct: number;
  /** 최종 데미지 변화율 (%) */
  finalDamageChangePct: number;
}

export function evaluate(d: Delta, ch: CharacterBase, theta: Theta, bossDefensePct: number): Evaluation {
  const [pM, aM, pD, aD, q, b, cpDmgWeight] = theta;
  const M = ch.mainStat, D = ch.subStat, T = ch.attack;
  const M2 = M + pM * d.dS + (aM * d.dp) / 100 + (d.dS * d.dp) / 100;
  const D2 = D + pD * d.dD + (aD * d.dd) / 100 + (d.dD * d.dd) / 100;
  const statRatio = (4 * M2 + D2) / (4 * M + D);
  const T2 = T + q * d.dB + (b * d.dq) / 100 + (d.dB * d.dq) / 100;
  const attackRatio = T2 / T;

  const pool = 100 + ch.damagePct + ch.bossDamagePct;
  const damageRatio = (pool + d.dDmg + d.dBoss) / pool;
  const crit = 135 + ch.criticalDamagePct;
  const critRatio = (crit + d.dCrit) / crit;

  const remNow = Math.max(0.0001, 1 - ch.ignoreDefensePct / 100);
  const remNew = Math.min(1, (remNow / Math.max(0.0001, iedRemain(d.curIed))) * iedRemain(d.newIed));
  const pdr = bossDefensePct / 100;
  const fNow = Math.max(0, 1 - pdr * remNow);
  const fNew = Math.max(0, 1 - pdr * remNew);
  const iedRatio = fNow > 0 ? fNew / fNow : 1;

  const total = statRatio * attackRatio * damageRatio * critRatio * iedRatio;
  return {
    statRatio,
    attackRatio,
    damageRatio,
    critRatio,
    iedRatio,
    predictedCombatPowerChangePct: round((statRatio * attackRatio * (1 + cpDmgWeight * (damageRatio - 1)) - 1) * 100, 3),
    finalDamageChangePct: round((total - 1) * 100, 3),
  };
}

function round(v: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

// ---------------------------------------------------------------------------
// 보정 (ridge 회귀)
// ---------------------------------------------------------------------------

export interface CalibrationSample {
  d: Delta;
  /** 웹 옥션 전투력 증가량 / 현재 전투력 */
  y: number;
}

export interface Calibration {
  used: boolean;
  reason?: string;
  samples: number;
  excludedSamples: number;
  theta: Theta;
  priorTheta: Theta;
  /** 전투력 증가율 예측 정확도 */
  r2Prior: number | null;
  r2Fitted: number | null;
  rmsePctPointPrior: number | null;
  rmsePctPointFitted: number | null;
}

function featureRow(d: Delta, ch: CharacterBase): number[] {
  const K = 4 * ch.mainStat + ch.subStat;
  const T = ch.attack;
  const pool = 100 + ch.damagePct + ch.bossDamagePct;
  return [
    (4 * d.dS) / K,
    (4 * d.dp) / (100 * K),
    d.dD / K,
    d.dd / (100 * K),
    d.dB / T,
    d.dq / (100 * T),
    (d.dDmg + d.dBoss) / pool,
  ];
}

function solve(A: number[][], bv: number[]): number[] | null {
  const n = bv.length;
  const M = A.map((row, i) => [...row, bv[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-300) return null;
    [M[c], M[piv]] = [M[piv], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

function fitStats(rows: number[][], ys: number[], theta: Theta) {
  const pred = rows.map((x) => x.reduce((s, v, i) => s + v * theta[i], 0));
  // 참고: 선형 근사 (교차항 제외)
  const mean = ys.reduce((a, b) => a + b, 0) / ys.length;
  const ssTot = ys.reduce((s, y) => s + (y - mean) ** 2, 0);
  const ssRes = ys.reduce((s, y, i) => s + (y - pred[i]) ** 2, 0);
  return {
    r2: ssTot > 0 ? round(1 - ssRes / ssTot, 4) : null,
    rmse: round(Math.sqrt(ssRes / ys.length) * 100, 4),
  };
}

/**
 * θ를 prior 쪽으로 수축시키는 ridge 회귀.
 *  최소화: Σ((y − xθ)/σy)² + Σ((θk − θ0k)/(τ·θ0k))²
 *  σy = 전투력 변화율 관측 오차 가정(0.1%p), τ = prior 상대 불확실성(40%)
 * 데이터에 변동이 없는 항목은 prior 값이 유지된다.
 */
export function calibrate(
  samples: CalibrationSample[],
  ch: CharacterBase,
  prior: Theta,
  opts: { sigmaY?: number; tau?: number; minSamples?: number } = {}
): Calibration {
  const sigmaY = opts.sigmaY ?? 0.001;
  const tau = opts.tau ?? 0.4;
  const minSamples = opts.minSamples ?? 5;

  // 크뎀·방무가 바뀌는 매물은 전투력 공식에서의 비중을 몰라 회귀에서 제외
  // (데미지·보공은 7번째 계수 '전투력 반영률'로 함께 추정)
  const usable = samples.filter(
    (s) => s.d.dCrit === 0 && s.d.newIed.join() === s.d.curIed.join() && Number.isFinite(s.y)
  );
  const base: Calibration = {
    used: false,
    samples: usable.length,
    excludedSamples: samples.length - usable.length,
    theta: prior,
    priorTheta: prior,
    r2Prior: null,
    r2Fitted: null,
    rmsePctPointPrior: null,
    rmsePctPointFitted: null,
  };
  if (usable.length < minSamples) {
    return { ...base, reason: `보정용 매물이 ${usable.length}건으로 부족 (최소 ${minSamples}건)` };
  }

  const rows = usable.map((s) => featureRow(s.d, ch));
  const ys = usable.map((s) => s.y);
  const n = 7;
  const A: number[][] = Array.from({ length: n }, () => Array(n).fill(0));
  const bv: number[] = Array(n).fill(0);
  const w = 1 / sigmaY ** 2;
  for (let r = 0; r < rows.length; r++) {
    for (let i = 0; i < n; i++) {
      bv[i] += w * rows[r][i] * ys[r];
      for (let j = 0; j < n; j++) A[i][j] += w * rows[r][i] * rows[r][j];
    }
  }
  for (let i = 0; i < n; i++) {
    const lam = 1 / ((i === 6 ? 1 : tau) * prior[i]) ** 2;
    A[i][i] += lam;
    bv[i] += lam * prior[i];
  }
  const sol = solve(A, bv);
  if (!sol || sol.some((v) => !Number.isFinite(v))) {
    return { ...base, reason: '회귀 계산 실패 (수치 불안정)' };
  }
  // 물리적 하한: 1+P ≥ 1, A·B ≥ 1, 전투력 반영률 ≥ 0
  const theta = sol.map((v, i) => (i === 6 ? Math.max(0, v) : Math.max(1, v))) as Theta;
  const pf = fitStats(rows, ys, prior);
  const ff = fitStats(rows, ys, theta);
  return {
    ...base,
    used: true,
    theta,
    r2Prior: pf.r2,
    r2Fitted: ff.r2,
    rmsePctPointPrior: pf.rmse,
    rmsePctPointFitted: ff.rmse,
  };
}

/** θ를 "깡 주스탯 몇 개와 같은 효과인지"로 표현 (해석용) */
export function equivalents(theta: Theta, ch: CharacterBase) {
  const [pM, aM, pD, aD, q, b] = theta;
  const K = 4 * ch.mainStat + ch.subStat;
  const T = ch.attack;
  /** 깡 주스탯 1이 K를 상대적으로 얼마나 올리는지 */
  const perFlatMain = (4 * pM) / K; // 깡 주스탯 1의 K 상대 증가
  const r = (v: number) => round(v, 2);
  return {
    [`${ch.mainKey.toUpperCase()} 1%`]: r((4 * aM) / 100 / K / perFlatMain),
    [`${ch.subKey.toUpperCase()} 1`]: r(pD / K / perFlatMain),
    [`${ch.subKey.toUpperCase()} 1%`]: r(aD / 100 / K / perFlatMain),
    [`${ch.isMagic ? '마력' : '공격력'} 1`]: r(q / T / perFlatMain),
    [`${ch.isMagic ? '마력' : '공격력'} 1%`]: r(b / 100 / T / perFlatMain),
    [`깡 ${ch.mainKey.toUpperCase()} 1 = 최종뎀(%)`]: round(perFlatMain * 100, 5),
  };
}

export function formatEfficiency(price: number, pct: number): { value: number | null; text: string } {
  if (!(pct > 0) || !(price > 0)) return { value: null, text: '스펙 하락 또는 동일' };
  const v = Math.round(price / pct);
  return { value: v, text: `최종뎀 1%당 ${formatMeso(v)} 메소` };
}
