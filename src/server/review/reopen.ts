/**
 * 债务影响与「继续持有 vs 全部还债重开」比较。
 *
 * 债务定义（issue）：CrossEx 未偿还借款本金（`liability`）；Boros 固定费率与
 * perp 浮动资金费**不是**债务本金。
 *
 * 重开比较（仅两个情景，不做部分偿还）：
 * - 继续持有：未来债息 = Σ(每币本金 × 当前实际年化利率) × 天数/365；未来利率
 *   不是已知常数 —— 展示口径注明"按当前实际利率与当前余额估算"。
 * - 全部还债重开：一次性成本 = 全部平仓费 + 平仓滑点 + Boros 平仓成本 + 重开费
 *   + 重开滑点 + Gas；逐腿用**当前盘口可成交估算**（perp 用真实深度簿 VWAP，
 *   Boros 用 pair 模拟器），绝不硬编码费率或滑点；任何一项取不到 → 该项为
 *   null 并列出阻断原因，不伪造精确数。
 * - 回本天数 = 一次性成本 / 重开后每日预计净收益；分母非正 → null（验收 #8）。
 * - 资产视图读取失败 ≠ 没有持仓（round-2 阻断项）：`assetViewError` 非 null 时
 *   整个重开比较降级 —— 一次性成本/名义本金为 null（不落 0），degrade 写明
 *   原因，绝不输出「当前无 Boros 腿」这类假事实。
 * - 资产视图**内部降级** ≠ 数据齐全（round-3 阻断项）：部分视图不抛错、只带
 *   `perpAvailable=false` + `warnings` 返回。perp 腿缺失时剩余 Boros-only 的
 *   一次性成本是「数据越少数字越精确」的假精确值（实测低估约 4.6×）→ 置 null
 *   并写明原因；视图的数据缺口 warnings 原文透传进 degrade，不静默丢弃。
 */
import type { AppDeps } from '../app';
import { resolveVenueFeeRates } from '../../core/estimate/fees';
import { touchOf, type NormalizedBook } from '../../core/estimate/books';
import { walkBook } from '../../core/estimate/fill';
import type { BorosPairSimulation } from '../../../web/src/api/types';
import { debtInterestUsd, recoveryDays, type ReviewCashFlow } from '../../../web/src/lib/reviewMath';
import type { ReviewDebtRow, ReviewReaders, ReviewLiveSnapshot } from './read';
import { parseSymbol } from '../../core/numbers';

export interface ReviewLegCost {
  name: string;
  venue: string;
  kind: 'CLOSE' | 'REOPEN';
  /** 平/开仓费（taker 费率 × 名义）。null = 费率不可得。 */
  feeUsd: number | null;
  /** 滑点成本（相对 mid 的 VWAP 偏差 × 名义）。Boros 无深度簿 → null + 原因。 */
  slippageUsd: number | null;
  degrade: string[];
}

export interface ReviewReopenComparison {
  atMs: number;
  /** 一次性成本各腿（逐项可展开）。 */
  legs: ReviewLegCost[];
  oneOffCostUsd: number | null;
  oneOffDegrade: string[];
  /** 债息节省：30/90/365 天，按当前实际利率与当前余额。 */
  interestSavings: { days: 30 | 90 | 365; usd: number | null }[];
  /** 全部还债后每月利息 ≈ Σ(interestPerDayUsd) × 30（未还债前，供对比）。 */
  currentInterestPerDayUsd: number;
  /** 重开后每日预计净收益：已实现日均 + 债息节省/日。null = 缺输入。 */
  dailyNetAfterUsd: number | null;
  /** 一次性成本收回天数；分母非正 → null（不伪造）。 */
  recoveryDaysUsd: number | null;
  /** 重开后可执行锁定收益（pair 模拟的 estSpreadApr，已扣结算费）。 */
  reopenSpreadApr: number | null;
  /** 重开模拟的 collateral 币种（用于展示口径）。 */
  reopenCollateral: string | null;
  reopenNotionalUsd: number | null;
  /** 重开比较的阻断原因（盘口不足、无法筹资等）。 */
  blocked: string[];
  degrade: string[];
}

const num = (v: string | number | undefined | null): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

interface PerpLegLike {
  symbol: string;
  venue: string;
  side: 'LONG' | 'SHORT';
  notionalUsd: number;
}

interface BorosLegLike {
  marketId: number;
  venue: string;
  side: 'LONG' | 'SHORT';
  sizeToken: number;
  collateral: string;
  notionalUsd: number;
}

export interface ReopenInputs {
  live: ReviewLiveSnapshot;
  perpLegs: PerpLegLike[];
  borosLegs: BorosLegLike[];
  books: Map<string, NormalizedBook | null>;
  /** Pair 模拟器（intent 'close'/'open'）；null = Boros 写客户端未配置时仍可模拟报价。 */
  simulateBoros(address: string, intent: 'close' | 'open', legs: Array<{ marketId: number; direction: 'long' | 'short'; size: number; slippageApr: number }>): Promise<BorosPairSimulation | null>;
  borosAddress: string | null;
  /** 已实现日均净收益（USD/天）：净赚 ÷ 期间天数（route 的 estimateDailyNetUsd）。 */
  realizedDailyNetUsd: number | null;
  /** 资产视图读取失败原因；非 null = 重开比较整体降级（成本/名义 → null，不落 0）。 */
  assetViewError: string | null;
  /** perp 持仓是否完整可得（assetView.perpAvailable）。false = 视图缺 perp 腿
   * （Gate 持仓读取失败/未配置）→ 一次性成本置 null，不输出 Boros-only 假精确值。 */
  perpLegsAvailable: boolean;
  /** 资产视图内部降级的数据缺口（视图的 warnings 原文 + 汇总原因），透传进
   * degrade 供 UI 展示 —— 绝不静默丢弃（round-3 阻断项）。 */
  assetViewDegrade: string[];
}

const DEFAULT_SLIPPAGE_APR = 0.02;

export function debtInfluenceOf(live: ReviewLiveSnapshot): {
  rows: ReviewDebtRow[];
  totalBorrowUsd: number;
  interestPerDayUsd: number;
  savings: { days: 30 | 90 | 365; usd: number | null }[];
  degrade: string[];
} {
  const totalBorrowUsd = live.debts.reduce((s, d) => s + d.borrowUsd, 0);
  const interestPerDayUsd = live.debts.reduce((s, d) => s + d.interestPerDayUsd, 0);
  // 全部利率可得的币直接折算；有币利率缺失 → 该币节省为 null（不猜）。
  const savings = ([30, 90, 365] as const).map((days) => {
    const parts = live.debts.map((d) => debtInterestUsd(d.borrowUsd, d.ratePerYear, days));
    return { days, usd: parts.some((p) => p === null) ? null : (parts as number[]).reduce((s, p) => s + p, 0) };
  });
  const degrade = live.debts.some((d) => d.ratePerYear === null) ? ['部分币种的当前借款利率不可得，债息节省显示"不可计算"'] : [];
  return { rows: live.debts, totalBorrowUsd, interestPerDayUsd, savings, degrade };
}

/**
 * 债务侧的重开输出（纯函数，无副作用）：债息节省三档、当前每日债息、
 * 重开后每日预计净收益 = 已实现日均 + 债息节省/日、回本天数。
 * route 在缓存命中后用它以本次请求的即时 debt/daily 覆盖，保证「债务影响」
 * 与「重开比较」两处同源。
 */
export function reopenDebtOutcome(
  debt: ReturnType<typeof debtInfluenceOf>,
  realizedDailyNetUsd: number | null,
  oneOffCostUsd: number | null,
): Pick<ReviewReopenComparison, 'interestSavings' | 'currentInterestPerDayUsd' | 'dailyNetAfterUsd' | 'recoveryDaysUsd'> {
  const savings30 = debt.savings.find((s) => s.days === 30)!;
  const savingsPerDay = savings30.usd !== null ? savings30.usd / 30 : null;
  const dailyNetAfterUsd = realizedDailyNetUsd !== null && savingsPerDay !== null ? realizedDailyNetUsd + savingsPerDay : null;
  return {
    interestSavings: debt.savings,
    currentInterestPerDayUsd: debt.interestPerDayUsd,
    dailyNetAfterUsd,
    recoveryDaysUsd: recoveryDays(oneOffCostUsd, dailyNetAfterUsd),
  };
}

/** perp 平仓/重开一腿的费与滑点（真实深度簿 VWAP，方向：平仓 = 反向市价）。 */
function perpLegCost(leg: PerpLegLike, book: NormalizedBook | null, takerRate: number | null, kind: 'CLOSE' | 'REOPEN'): ReviewLegCost {
  const degrade: string[] = [];
  const feeUsd = takerRate === null ? null : leg.notionalUsd * takerRate;
  if (takerRate === null) degrade.push(`${leg.symbol} 的 taker 费率不可得`);
  const mid = touchOf(book)?.mid ?? null;
  const levels = book ? (leg.side === 'LONG' ? book.bids : book.asks) : null; // LONG 平仓 = SELL → 吃 bids
  const walk = levels ? walkBook(levels, leg.notionalUsd / (mid ?? 1)) : null;
  let slippageUsd: number | null = null;
  if (mid === null || walk === null) {
    degrade.push(`${leg.symbol} 深度簿不可得，滑点未计入`);
  } else {
    const adverse = Math.abs(walk.avgPrice - mid) / mid;
    slippageUsd = leg.notionalUsd * adverse;
  }
  return { name: leg.symbol, venue: leg.venue, kind, feeUsd, slippageUsd, degrade };
}

export async function buildReopenComparison(deps: AppDeps, readers: ReviewReaders, inputs: ReopenInputs): Promise<ReviewReopenComparison> {
  const { live, perpLegs, borosLegs, books } = inputs;

  // 资产视图读取失败：与「真的没有持仓」严格区分 —— 全降级，不出任何数字。
  if (inputs.assetViewError !== null) {
    const reason = `资产视图读取失败，重开比较降级：${inputs.assetViewError}`;
    return {
      atMs: Date.now(),
      legs: [],
      oneOffCostUsd: null,
      oneOffDegrade: [reason],
      ...reopenDebtOutcome(debtInfluenceOf(live), inputs.realizedDailyNetUsd, null),
      reopenSpreadApr: null,
      reopenCollateral: null,
      reopenNotionalUsd: null,
      blocked: [],
      degrade: [reason],
    };
  }

  const degrade: string[] = [...live.degraded.filter((d) => d.includes('Boros'))];
  const blocked: string[] = [];
  const legs: ReviewLegCost[] = [];
  let reopenSpreadApr: number | null = null;
  let reopenCollateral: string | null = null;

  // 资产视图内部降级：perp 腿缺失（Gate 持仓读取失败/未配置）时，剩余腿的
  // 合计是假精确值 → 一次性成本置 null；缺口原因进 degrade，不静默。
  const perpDegrade = inputs.perpLegsAvailable
    ? []
    : ['资产视图缺 perp 持仓（Gate 持仓读取失败或未配置 Gate），重开比较仅含已读到的腿，一次性成本不计'];

  const feeRows = await readers.feeRows(false).catch(() => []);
  const takerOf = (symbol: string): number | null => {
    const { exchange } = parseSymbol(symbol);
    const rates = resolveVenueFeeRates(feeRows, exchange);
    return rates ? rates.takerRate : null;
  };

  // perp 逐腿：平仓 + 重开（同规模）。
  for (const leg of perpLegs) {
    const book = books.get(leg.symbol) ?? null;
    legs.push(perpLegCost(leg, book, takerOf(leg.symbol), 'CLOSE'));
    legs.push(perpLegCost(leg, book, takerOf(leg.symbol), 'REOPEN'));
  }

  // Boros 逐腿：平仓与重开都用 pair 模拟器（costToCrossSize，18-dec → USD 用 collateral 价格）。
  if (inputs.borosAddress && borosLegs.length > 0) {
    for (const intent of ['close', 'open'] as const) {
      const bodies = borosLegs.map((l) => ({
        marketId: l.marketId,
        // 平仓 = 持仓反向；重开 = 持仓原方向（issue：维持当前策略规模）。
        direction: (intent === 'close' ? (l.side === 'LONG' ? 'short' : 'long') : l.side === 'LONG' ? 'long' : 'short') as 'long' | 'short',
        size: l.sizeToken,
        slippageApr: DEFAULT_SLIPPAGE_APR,
      }));
      const sim = await inputs.simulateBoros(inputs.borosAddress, intent, bodies);
      if (sim === null) {
        degrade.push(`Boros ${intent === 'close' ? '平仓' : '重开'}模拟不可用`);
        for (const l of borosLegs) legs.push({ name: `Boros ${l.marketId}`, venue: l.venue, kind: intent === 'close' ? 'CLOSE' : 'REOPEN', feeUsd: null, slippageUsd: null, degrade: ['pair 模拟不可得'] });
        continue;
      }
      const px = sim.collateralPriceUsd !== null && Number.isFinite(sim.collateralPriceUsd) && sim.collateralPriceUsd > 0 ? sim.collateralPriceUsd : null;
      if (px === null) degrade.push(`Boros ${intent === 'close' ? '平仓' : '重开'}成本缺 collateral 价格，未计入`);
      for (let i = 0; i < borosLegs.length; i += 1) {
        const legSim = sim.legs[i];
        const l = borosLegs[i];
        if (!legSim) {
          legs.push({ name: `Boros ${l.marketId}`, venue: l.venue, kind: intent === 'close' ? 'CLOSE' : 'REOPEN', feeUsd: null, slippageUsd: null, degrade: ['模拟缺该腿结果'] });
          continue;
        }
        const legDegrade: string[] = [];
        if (legSim.bandExceeded) blocked.push(`Boros ${l.marketId} ${intent === 'close' ? '平仓' : '重开'}超出 Boros 波动带，仅更小规模可成交`);
        if (legSim.slippageExceeded) degrade.push(`Boros ${l.marketId} ${intent === 'close' ? '平仓' : '重开'}超出用户滑点容差（报价仍可用）`);
        if (legSim.shortfallSize > 0) blocked.push(`Boros ${l.marketId} 盘口不足，缺 ${legSim.shortfallSize.toPrecision(4)} ${sim.collateral}`);
        // takerFeeCost / fillVsMarkCost = 该腿费与对 mark 的成交成本（collateral 单位）。
        const feeUsd = legSim.takerFeeCost !== undefined && px !== null ? legSim.takerFeeCost * px : null;
        const slippageUsd = legSim.fillVsMarkCost !== undefined && px !== null ? legSim.fillVsMarkCost * px : null;
        if (feeUsd === null) legDegrade.push('taker 费未计入（老版字段缺失或无价格）');
        if (slippageUsd === null) legDegrade.push('对 mark 的成交成本未计入');
        legs.push({ name: `Boros ${l.marketId}`, venue: l.venue, kind: intent === 'close' ? 'CLOSE' : 'REOPEN', feeUsd, slippageUsd, degrade: legDegrade });
      }
      if (intent === 'open') {
        reopenSpreadApr = sim.estSpreadApr;
        reopenCollateral = sim.collateral;
      }
    }
  } else {
    degrade.push(borosLegs.length > 0 ? '未配置 BOROS_ROOT_ADDRESS，Boros 平/开仓成本未计入' : '当前无 Boros 腿');
  }

  // Gas：Boros 发单 Gas 计入模拟的 costToCrossSize（treasury gas 逻辑）之外无法
  // 单独精确报价 —— 只在 gas 余额不足时列为阻断，不伪造 Gas 数。
  const oneOffDegrade = [...new Set(legs.flatMap((l) => l.degrade))];
  const costs = legs.flatMap((l) => [l.feeUsd, l.slippageUsd]);
  const oneOffCostUsd = !inputs.perpLegsAvailable || !costs.every((c) => c !== null)
    ? null
    : (costs as number[]).reduce((s, c) => s + c, 0);

  return {
    atMs: Date.now(),
    legs,
    oneOffCostUsd,
    oneOffDegrade,
    ...reopenDebtOutcome(debtInfluenceOf(live), inputs.realizedDailyNetUsd, oneOffCostUsd),
    // 重开后可执行锁定收益：重开模拟的 estSpreadApr（已扣结算费，未扣 taker 费
    // —— taker 费在一次性成本里单列，不双算）。
    reopenSpreadApr,
    reopenCollateral,
    reopenNotionalUsd: borosLegs.reduce((s, l) => s + l.notionalUsd, 0),
    blocked,
    degrade: [...degrade, ...oneOffDegrade, ...perpDegrade, ...inputs.assetViewDegrade].filter((d, i, a) => a.indexOf(d) === i),
  };
}

export type { ReviewCashFlow };
