import { describe, expect, it } from 'vitest';
import { debtInterestUsd, modifiedDietz, periodNetPnl, recoveryDays, type ReviewCashFlow } from './reviewMath';

// 期间：2026-09-01 00:00 UTC+8 → 2026-10-01 00:00 UTC+8（30 天）。
const START = Date.parse('2026-08-31T16:00:00Z');
const END = START + 30 * 86_400_000;
const DAY = 86_400_000;

describe('periodNetPnl', () => {
  it('无资金流：期末减期初', () => {
    expect(periodNetPnl(10_000, 10_500, [], START, END)).toBe(500);
  });

  it('期中入金不计为收益', () => {
    const flows: ReviewCashFlow[] = [{ amountUsd: 1_000, atMs: START + 15 * DAY }];
    // 期末 11,500 = 期初 10,000 + 入金 1,000 → 净赚 500。
    expect(periodNetPnl(10_000, 11_500, flows, START, END)).toBe(500);
  });

  it('期中提款为负现金流', () => {
    const flows: ReviewCashFlow[] = [{ amountUsd: -2_000, atMs: START + 15 * DAY }];
    // 期末 9,000 = 10,000 − 2,000 + 净赚 1,000。
    expect(periodNetPnl(10_000, 9_000, flows, START, END)).toBe(1_000);
  });

  it('任一净值缺失返回 null，不以 0 代替', () => {
    const flows: ReviewCashFlow[] = [{ amountUsd: 1_000, atMs: START + DAY }];
    expect(periodNetPnl(null, 10_000, flows, START, END)).toBeNull();
    expect(periodNetPnl(10_000, null, flows, START, END)).toBeNull();
  });

  it('期间外的资金流不计入', () => {
    const flows: ReviewCashFlow[] = [
      { amountUsd: 500, atMs: START - DAY },
      { amountUsd: 700, atMs: END + DAY },
    ];
    expect(periodNetPnl(10_000, 10_200, flows, START, END)).toBe(200);
  });
});

describe('modifiedDietz', () => {
  it('验收 #7 固定用例：无资金流 = 期间收益年化', () => {
    // 30 天赚 1% → 年化 (1.01)^(365/30) − 1。
    const r = modifiedDietz(10_000, 10_100, [], START, END);
    expect(r).not.toBeNull();
    expect(r!.fraction).toBeCloseTo(0.01, 12);
    expect(r!.annualized).toBeCloseTo(Math.pow(1.01, 365 / 30) - 1, 9);
    expect(r!.shortPeriod).toBe(false);
  });

  it('验收 #7 固定用例：期中入金按剩余时间加权', () => {
    // 第 15 天入金 1,000，30 天净赚 500（见上）：分母 = 10,000 + 0.5×1,000。
    const r = modifiedDietz(10_000, 11_500, [{ amountUsd: 1_000, atMs: START + 15 * DAY }], START, END);
    expect(r!.fraction).toBeCloseTo(500 / 10_500, 12);
  });

  it('验收 #7 固定用例：期中提款', () => {
    // 第 15 天提款 2,000，30 天净赚 1,000：分母 = 10,000 + 0.5×(−2,000) = 9,000。
    const r = modifiedDietz(10_000, 9_000, [{ amountUsd: -2_000, atMs: START + 15 * DAY }], START, END);
    expect(r!.fraction).toBeCloseTo(1_000 / 9_000, 12);
  });

  it('验收 #7 固定用例：多次加减资金', () => {
    const flows: ReviewCashFlow[] = [
      { amountUsd: 5_000, atMs: START + 10 * DAY },
      { amountUsd: -1_000, atMs: START + 20 * DAY },
    ];
    // 期末 15,000，期初 10,000：净赚 = 15,000 − 10,000 − 5,000 + 1,000 = 1,000。
    // 分母 = 10,000 + (20/30)×5,000 + (10/30)×(−1,000) = 13,000。
    const r = modifiedDietz(10_000, 15_000, flows, START, END);
    expect(r!.fraction).toBeCloseTo(1_000 / 13_000, 12);
  });

  it('验收 #7 固定用例：短周期标注', () => {
    const r = modifiedDietz(10_000, 10_010, [], START, START + 5 * DAY);
    expect(r).not.toBeNull();
    expect(r!.shortPeriod).toBe(true);
  });

  it('验收 #7 固定用例：现金流缺失拒绝输出年化', () => {
    // atMs 缺失的现金流无法加权 → 整体不可计算，不静默当 0 处理。
    const bad = [{ amountUsd: 1_000, atMs: Number.NaN }] as unknown as ReviewCashFlow[];
    expect(modifiedDietz(10_000, 11_000, bad, START, END)).toBeNull();
    const badAmount = [{ amountUsd: Number.NaN, atMs: START + DAY }] as unknown as ReviewCashFlow[];
    expect(modifiedDietz(10_000, 11_000, badAmount, START, END)).toBeNull();
  });

  it('分母 ≤ 0 拒绝输出', () => {
    // 提款超过本金：分母 10,000 + 0.5×(−24,000) < 0。
    const r = modifiedDietz(10_000, 1_000, [{ amountUsd: -24_000, atMs: START + 15 * DAY }], START, END);
    expect(r).toBeNull();
  });

  it('亏损超过 100% 不可年化', () => {
    expect(modifiedDietz(1_000, 0, [], START, END)).toBeNull();
  });
});

describe('recoveryDays', () => {
  it('验收 #8：正常回本天数', () => {
    expect(recoveryDays(120, 10)).toBe(12);
  });

  it('验收 #8：分母非正不显示虚假回本天数', () => {
    expect(recoveryDays(120, 0)).toBeNull();
    expect(recoveryDays(120, -5)).toBeNull();
    expect(recoveryDays(120, null)).toBeNull();
  });
});

describe('debtInterestUsd', () => {
  it('债息节省：本金 × 利率 × 天数/365', () => {
    expect(debtInterestUsd(10_000, 0.365, 30)).toBeCloseTo(300, 9);
  });

  it('缺失拒绝输出', () => {
    expect(debtInterestUsd(null, 0.1, 30)).toBeNull();
    expect(debtInterestUsd(1_000, null, 30)).toBeNull();
    expect(debtInterestUsd(1_000, 0.1, 0)).toBeNull();
  });
});
