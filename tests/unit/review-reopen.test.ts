/**
 * 重开比较的债务侧口径（验收 #8）：已知输入 → 已知 dailyNetAfterUsd /
 * recoveryDaysUsd 的固定用例，钉住「已实现日均不再被二次除以 30」。
 * 数据标注：mock（live/模拟器字段镜像真实 schema，collateralPriceUsd = 1）。
 */
import { describe, expect, it } from 'vitest';
import { buildReopenComparison, debtInfluenceOf, reopenDebtOutcome } from '../../src/server/review/reopen';
import type { ReviewReaders } from '../../src/server/review/read';

// 本金 36,500、年化 10% → 10 USD/天债息；30 天节省 = 300。
const live = {
  atMs: Date.now(),
  crossexUsd: 20_000,
  borosUsd: 1_000,
  walletUsd: 100,
  netUsd: 21_100,
  borrowUsd: 36_500,
  marginUsedUsd: 1_000,
  strategyCapitalUsd: 5_000,
  debts: [{ coin: 'USDT', venue: 'CROSSEX', borrowUsd: 36_500, ratePerYear: 0.1, interestPerDayUsd: 10 }],
  degraded: [],
  stale: false,
} as never;

const readers = { feeRows: async () => [] } as unknown as ReviewReaders;

// 一条 Boros 腿的平/开仓模拟：费 0.5、对 mark 成本 0.2（collateral USDT 1:1）。
const simulateBoros = async () => ({
  legs: [
    {
      marketId: 1,
      marketName: 'm1',
      venue: 'HYPERLIQUID',
      base: 'BTC',
      direction: 'short' as const,
      execApr: 0.05,
      worstApr: 0.06,
      estFillSize: 100,
      shortfallSize: 0,
      bookStatus: 'OK' as const,
      marginRequired: 10,
      slippageApr: 0.01,
      sizing: { targetSize: 100, deltaSize: -100, limitSize: 100 },
      takerFeeCost: 0.5,
      fillVsMarkCost: 0.2,
    },
  ],
  receiveLeg: null,
  estSpreadApr: 0.031,
  worstSpreadApr: 0.028,
  costToCrossSize: 0.7,
  feeDragApr: 0.001,
  marginRequiredTotal: 10,
  hedgedSize: 100,
  unhedgedSize: 0,
  collateral: 'USDT',
  collateralPriceUsd: 1,
  marginMode: 'cross' as const,
  bands: {},
});

const borosLeg = {
  marketId: 1,
  venue: 'HYPERLIQUID',
  side: 'SHORT' as const,
  sizeToken: 100,
  collateral: 'USDT',
  notionalUsd: 5_000,
};

describe('reopen 债务侧口径（验收 #8）', () => {
  it('已知输入：日均 10 + 债息节省/日 10 → dailyNetAfterUsd = 20，不再二次 ÷30', async () => {
    // route 传入的是日均（如当月净赚 130 ÷ 13 天 = 10 USD/天）。
    const out = await buildReopenComparison({} as never, readers, {
      live,
      perpLegs: [],
      borosLegs: [borosLeg],
      books: new Map(),
      simulateBoros: simulateBoros as never,
      borosAddress: '0x1111111111111111111111111111111111111111',
      realizedDailyNetUsd: 10,
      assetViewError: null,
      perpLegsAvailable: true,
      assetViewDegrade: [],
    });
    // 债息节省 30 天 = 36,500 × 0.1 × 30/365 = 300 → 每日 10。
    expect(out.interestSavings.find((s) => s.days === 30)!.usd).toBeCloseTo(300, 9);
    // dailyNetAfter = 10 + 10 = 20（此前 bug：10/30 + 10 ≈ 10.33）。
    expect(out.dailyNetAfterUsd).toBeCloseTo(20, 9);
    // 一次性成本 = 平+开 两腿 × (0.5 费 + 0.2 滑点) = 1.4 → 回本 1.4/20 = 0.07 天。
    expect(out.oneOffCostUsd).toBeCloseTo(1.4, 9);
    expect(out.recoveryDaysUsd).toBeCloseTo(0.07, 9);
  });

  it('分母缺失或非正：dailyNetAfterUsd 为 null 时回本天数拒绝输出', async () => {
    // 期间不足 → 日均 null。
    const out = await buildReopenComparison({} as never, readers, {
      live,
      perpLegs: [],
      borosLegs: [],
      books: new Map(),
      simulateBoros: async () => null,
      borosAddress: null,
      realizedDailyNetUsd: null,
      assetViewError: null,
      perpLegsAvailable: true,
      assetViewDegrade: [],
    });
    expect(out.dailyNetAfterUsd).toBeNull();
    expect(out.recoveryDaysUsd).toBeNull();
  });

  it('资产视图读取失败：整体降级，成本/名义为 null（不落 0），degrade 写明原因而非「当前无 Boros 腿」', async () => {
    const out = await buildReopenComparison({} as never, readers, {
      live,
      perpLegs: [],
      borosLegs: [],
      books: new Map(),
      simulateBoros: async () => null,
      borosAddress: '0x1111111111111111111111111111111111111111',
      realizedDailyNetUsd: 10,
      assetViewError: 'Gate API error (HTTP 401) [INVALID_KEY]',
      perpLegsAvailable: true,
      assetViewDegrade: [],
    });
    // 假事实不可出现：账户实际有持仓，只是这次读失败。
    expect(out.degrade.join()).toContain('资产视图读取失败');
    expect(out.degrade.join()).toContain('INVALID_KEY');
    expect(out.degrade.join()).not.toContain('当前无 Boros 腿');
    // 不以 0 伪装（验收 #9 / round-2 阻断项）：成本与名义本金均为 null。
    expect(out.oneOffCostUsd).toBeNull();
    expect(out.reopenNotionalUsd).toBeNull();
    expect(out.legs).toHaveLength(0);
    // recoveryDays 随成本 null 拒绝输出。
    expect(out.recoveryDaysUsd).toBeNull();
  });

  it('资产视图内部降级（不抛错）：perp 腿缺失 → 成本置 null 不出 Boros-only 假精确值，warnings 透传进 degrade', async () => {
    const out = await buildReopenComparison({} as never, readers, {
      live,
      perpLegs: [], // Gate 持仓读取失败 → perp 腿缺失（不是「没有持仓」）。
      borosLegs: [borosLeg],
      books: new Map(),
      simulateBoros: simulateBoros as never,
      borosAddress: '0x1111111111111111111111111111111111111111',
      realizedDailyNetUsd: 10,
      assetViewError: null,
      perpLegsAvailable: false,
      assetViewDegrade: [
        "Couldn't load Gate positions right now (auth) — showing the Boros side only.",
        'Borrow interest unavailable — the total PnL omits it (auth).',
      ],
    });
    // Boros 腿与模拟器都可用 —— 若缺口被丢弃，这里会是 1.4 的假精确值。
    expect(out.oneOffCostUsd).toBeNull();
    expect(out.recoveryDaysUsd).toBeNull();
    // degrade 写明 perp 缺失原因，且视图 warnings 原文透出（不静默丢弃）。
    expect(out.degrade.join()).toContain('资产视图缺 perp 持仓');
    expect(out.degrade.join()).toContain("Couldn't load Gate positions");
    expect(out.degrade.join()).toContain('Borrow interest unavailable');
  });

  it('reopenDebtOutcome 纯函数：同一 debt/daily 输入可被 route 用于缓存命中后的同源覆盖', () => {
    const debt = debtInfluenceOf(live);
    const out = reopenDebtOutcome(debt, 10, 60);
    expect(out.currentInterestPerDayUsd).toBeCloseTo(10, 9);
    expect(out.dailyNetAfterUsd).toBeCloseTo(20, 9);
    expect(out.recoveryDaysUsd).toBeCloseTo(3, 9);
    // 债息节省为 null（利率缺失）→ 不猜。
    const noRate = { ...debt, savings: debt.savings.map((s) => ({ ...s, usd: null })) };
    expect(reopenDebtOutcome(noRate, 10, 60).dailyNetAfterUsd).toBeNull();
    expect(reopenDebtOutcome(noRate, 10, 60).recoveryDaysUsd).toBeNull();
  });
});
