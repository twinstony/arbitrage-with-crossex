import { describe, expect, it } from 'vitest';
import {
  buildCumulative,
  buildMonthlyTable,
  monthEndMs,
  reviewMonths,
} from '../../src/server/review/months';
import { REVIEW_START_MS, ReviewFile } from '../../src/server/review/store';

// 固定"现在"：2026-12-15 12:00 (UTC+8)，当前月份是 2026-12（MTD）。
const NOW = Date.parse('2026-12-15T04:00:00Z');
const DAY = 86_400_000;

function store(): ReviewFile {
  const file = new ReviewFile(null);
  file.putMonth({
    month: '2026-08',
    endEquityUsd: 10_000,
    endBorrowUsd: 2_000,
    source: 'USER',
    note: '起点快照',
  });
  file.putMonth({ month: '2026-09', endEquityUsd: 10_050, endBorrowUsd: 2_000, source: 'CURVE_ESTIMATE', precisionUsd: 150 });
  // 10 月末用服务端快照提供（月末 ±24h 内）。
  file.appendSnapshot({
    atMs: monthEndMs('2026-10') - 3_600_000,
    netUsd: 10_364,
    crossexUsd: 8_000,
    borosUsd: 1_364,
    walletUsd: 1_000,
    borrowUsd: 1_800,
    marginUsedUsd: 500,
    degraded: [],
  });
  file.putMonth({ month: '2026-11', endEquityUsd: 10_500, endBorrowUsd: 1_500, source: 'USER' });
  // 12 月末未到 → MTD 用实时净值。
  return file;
}

describe('reviewMonths / monthEndMs', () => {
  it('月份从 2026-09 到当前 UTC+8 月份，跨月自动出现（验收 #1）', () => {
    expect(reviewMonths(NOW)).toEqual(['2026-09', '2026-10', '2026-11', '2026-12']);
  });

  it('月末边界 = 下月 1 日 00:00 (UTC+8)', () => {
    expect(monthEndMs('2026-09')).toBe(Date.parse('2026-10-01T00:00:00+08:00'));
  });
});

describe('buildMonthlyTable', () => {
  it('9 月：期初=起点快照、期末=曲线估算，净赚 = 期末−期初−入金+提款', () => {
    const data = store().read();
    const rows = buildMonthlyTable({ store: data, nowMs: NOW, liveNetUsd: 21_067.51, liveBorrowUsd: 1_500, liveStrategyCapitalUsd: 4_000, realizedByWindow: () => null });
    const sep = rows.find((r) => r.month === '2026-09')!;
    expect(sep.v0.usd).toBe(10_000);
    expect(sep.v0.source).toBe('USER');
    expect(sep.v1.usd).toBe(10_050);
    expect(sep.v1.source).toBe('CURVE_ESTIMATE');
    expect(sep.v1.precisionUsd).toBe(150);
    // 9 月有一笔 1000.3144559 入金（期后三笔之一）。
    expect(sep.depositsUsd).toBeCloseTo(1_000.3144559, 6);
    expect(sep.netPnl).toBeCloseTo(10_050 - 10_000 - 1_000.3144559, 6);
    expect(sep.quality).toBe('estimate');
    expect(sep.isCurrent).toBe(false);
  });

  it('10 月：月末取 ±24h 内的服务端快照（source SNAPSHOT）', () => {
    const rows = buildMonthlyTable({ store: store().read(), nowMs: NOW, liveNetUsd: 21_067.51, liveBorrowUsd: 1_500, liveStrategyCapitalUsd: 4_000, realizedByWindow: () => null });
    const oct = rows.find((r) => r.month === '2026-10')!;
    expect(oct.v1.source).toBe('SNAPSHOT');
    expect(oct.v1.usd).toBe(10_364);
    // 10 月 2 日入金 5,000 → 净赚 = 10,364 − 10,050 − 5,000。
    expect(oct.netPnl).toBeCloseTo(10_364 - 10_050 - 5_000, 6);
  });

  it('12 月（当前）MTD：期末是实时净值，标 LIVE，无入金', () => {
    const rows = buildMonthlyTable({ store: store().read(), nowMs: NOW, liveNetUsd: 10_600, liveBorrowUsd: 1_500, liveStrategyCapitalUsd: 4_000, realizedByWindow: () => 42 });
    const dec = rows.find((r) => r.month === '2026-12')!;
    expect(dec.isCurrent).toBe(true);
    expect(dec.v1.source).toBe('LIVE');
    expect(dec.v1.usd).toBe(10_600);
    expect(dec.netPnl).toBeCloseTo(10_600 - 10_500, 6);
    expect(dec.realizedNetPnl).toBe(42);
    expect(dec.strategyDietz).not.toBeNull();
  });

  it('验收 #3：Modified Dietz 年化逐月计算', () => {
    const rows = buildMonthlyTable({ store: store().read(), nowMs: NOW, liveNetUsd: 10_600, liveBorrowUsd: 1_500, liveStrategyCapitalUsd: 4_000, realizedByWindow: () => null });
    const nov = rows.find((r) => r.month === '2026-11')!;
    // 11 月：期初 10,364（快照）→ 期末 10,500；期内有一笔 10,999.99 入金（种子）。
    expect(nov.depositsUsd).toBeCloseTo(10_999.99, 6);
    expect(nov.netPnl).toBeCloseTo(10_500 - 10_364 - 10_999.99, 6);
    expect(nov.dietz).not.toBeNull();
    expect(nov.dietz!.fraction).toBeLessThan(0);
  });

  it('验收 #5：日历参考净额原样展示，9 月 +10.08 vs −15.34 的差异 +25.42 可见且不修正', () => {
    const rows = buildMonthlyTable({ store: store().read(), nowMs: NOW, liveNetUsd: 10_600, liveBorrowUsd: 1_500, liveStrategyCapitalUsd: 4_000, realizedByWindow: () => null });
    const sep = rows.find((r) => r.month === '2026-09')!;
    expect(sep.ref).toEqual({ pageUsd: 10.08, sumUsd: -15.34, diffUsd: 25.42 });
  });

  it('数据缺口：起点缺失时 9 月 netPnl 与年化为 null（不以 0 代替，验收 #9）', () => {
    const file = new ReviewFile(null);
    file.putMonth({ month: '2026-09', endEquityUsd: 10_050, endBorrowUsd: 2_000, source: 'USER' });
    const rows = buildMonthlyTable({ store: file.read(), nowMs: NOW, liveNetUsd: 10_600, liveBorrowUsd: 1_500, liveStrategyCapitalUsd: 4_000, realizedByWindow: () => null });
    const sep = rows.find((r) => r.month === '2026-09')!;
    expect(sep.v0.source).toBe('GAP');
    expect(sep.netPnl).toBeNull();
    expect(sep.dietz).toBeNull();
    expect(sep.quality).toBe('gap');
    expect(sep.degrade.join('')).toContain('期初');
  });

  it('期末与期初共用同一端点值，账户间划转不计收益（验收 #6）', () => {
    const file = new ReviewFile(null);
    file.putMonth({ month: '2026-08', endEquityUsd: 10_000, endBorrowUsd: 0, source: 'USER' });
    file.putMonth({ month: '2026-09', endEquityUsd: 10_200, endBorrowUsd: 0, source: 'USER' });
    file.putFlow({ id: 'x1', kind: 'INTERNAL', atMs: REVIEW_START_MS + 5 * DAY, amountUsd: 3_000, note: '钱包 → CrossEx 划转' });
    const rows = buildMonthlyTable({ store: file.read(), nowMs: Date.parse('2026-10-15T04:00:00Z'), liveNetUsd: null, liveBorrowUsd: null, liveStrategyCapitalUsd: null, realizedByWindow: () => null });
    const sep = rows.find((r) => r.month === '2026-09')!;
    expect(sep.internalUsd).toBe(3_000);
    // 期内还有种子入金 1,000.3144559（9 月 18 日充值）。
    expect(sep.depositsUsd).toBeCloseTo(1_000.3144559, 6);
    expect(sep.netPnl).toBeCloseTo(10_200 - 10_000 - 1_000.3144559, 6);
  });
});

describe('buildCumulative', () => {
  it('全期：起点 → 实时净值，期后三笔入金 17,000.3044559 进入资金流，期前两笔不计（验收 #4）', () => {
    const cum = buildCumulative({ store: store().read(), nowMs: NOW, liveNetUsd: 27_100, liveBorrowUsd: 1_500, liveStrategyCapitalUsd: 4_000 });
    // 五笔播种 20,444.2230419，期前两笔 3,443.918586 → 期后 17,000.3044559。
    expect(cum.depositsUsd).toBeCloseTo(17_000.3044559, 6);
    // 净赚 = 27,100 − 10,000 − 17,000.3044559。
    expect(cum.netPnl).toBeCloseTo(27_100 - 10_000 - 17_000.3044559, 6);
    expect(cum.dietz).not.toBeNull();
    expect(cum.strategyDietz).not.toBeNull();
  });

  it('起点缺失：累计年化拒绝输出（验收 #7）', () => {
    const cum = buildCumulative({ store: new ReviewFile(null).read(), nowMs: NOW, liveNetUsd: 27_100, liveBorrowUsd: 1_500, liveStrategyCapitalUsd: 4_000 });
    expect(cum.v0.source).toBe('GAP');
    expect(cum.netPnl).toBeNull();
    expect(cum.dietz).toBeNull();
    expect(cum.quality).toBe('gap');
  });
});
