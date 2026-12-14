/**
 * 组合复盘的纯数学：Modified Dietz 年化、期间净赚、重开回本天数、债息节省。
 *
 * 单一实现（ADR-0001 的同类决策）：web 面板展示与 `/api/review` 服务端计算都
 * import 本模块，两侧口径永不漂移。无浏览器 API、无 IO，全部纯函数。
 *
 * 口径（docs/adr/0003）：
 * - 主收益 = 期间净赚金额：期末净资产 − 期初净资产 − 外部入金 + 外部提款；
 * - 主年化 = Modified Dietz：外部资金流按投入时点加权，入金/提款不计收益；
 * - 数据缺失（期初/期末/资金流任一不可得）必须返回 null（"不可计算"），
 *   绝不以 0 代替。
 */

/** 一笔外部现金流：入金为正、提款为负。 */
export interface ReviewCashFlow {
  /** USD 等值。 */
  amountUsd: number;
  /** 发生时刻（ms epoch），必须在 [startMs, endMs] 之外不记入该期间。 */
  atMs: number;
}

export interface DietzResult {
  /** 期间收益率（小数，0.01 = 1%），未年化。 */
  fraction: number;
  /** 年化：(1 + fraction)^(365/天数) − 1。 */
  annualized: number;
  /** 期间不足 30 天：年化是短周期外推，UI 必须带"短周期"标注。 */
  shortPeriod: boolean;
}

const isNum = (v: number | null | undefined): v is number =>
  typeof v === 'number' && Number.isFinite(v);

/**
 * 期间净赚：`期末 − 期初 − 入金 + 提款`。任一输入缺失 → null。
 * 账户间划转不在此列（它们不改变组合净资产，由调用方过滤掉）。
 */
export function periodNetPnl(
  v0: number | null,
  v1: number | null,
  flows: readonly ReviewCashFlow[],
  startMs: number,
  endMs: number,
): number | null {
  // 一条现金流自身缺失（金额/时刻非有限值）是数据缺口：拒绝计算，不静默跳过。
  if (flows.some((f) => !isNum(f.amountUsd) || !isNum(f.atMs))) return null;
  if (!isNum(v0) || !isNum(v1) || !isNum(startMs) || !isNum(endMs) || endMs < startMs) return null;
  const deposits = flows
    .filter((f) => isNum(f.amountUsd) && f.atMs > startMs && f.atMs <= endMs && f.amountUsd > 0)
    .reduce((s, f) => s + f.amountUsd, 0);
  const withdrawals = flows
    .filter((f) => isNum(f.amountUsd) && f.atMs > startMs && f.atMs <= endMs && f.amountUsd < 0)
    .reduce((s, f) => s - f.amountUsd, 0);
  return v1 - v0 - deposits + withdrawals;
}

/**
 * Modified Dietz：`R = (V1 − V0 − ΣCF) / (V0 + Σ w_i·CF_i)`，
 * `w_i = (end − t_i) / (end − start)`（该现金流在期间剩余时间的权重）。
 *
 * 年化用复合：`(1 + R)^(365/天数) − 1`；天数按自然日（毫秒差 / 86400000）。
 * 拒绝输出（返回 null）：V0/V1 缺失、期间无效、V0 + Σw·CF ≤ 0（分母无意义）、
 * 或 1 + R ≤ 0（亏损超过 −100% 不可年化）。`fraction` 本身在这些情况下
 * 也一并返回 null：展示层不挑能算的一半。
 */
export function modifiedDietz(
  v0: number | null,
  v1: number | null,
  flows: readonly ReviewCashFlow[],
  startMs: number,
  endMs: number,
): DietzResult | null {
  const net = periodNetPnl(v0, v1, flows, startMs, endMs);
  if (net === null) return null;
  const spanMs = endMs - startMs;
  const weighted = flows.reduce((s, f) => {
    if (!isNum(f.amountUsd) || !isNum(f.atMs)) return s;
    if (f.atMs <= startMs || f.atMs > endMs) return s;
    const w = (endMs - f.atMs) / spanMs;
    return s + w * f.amountUsd;
  }, 0);
  const denominator = (v0 as number) + weighted;
  if (!(denominator > 0)) return null;
  const fraction = net / denominator;
  if (!(1 + fraction > 0)) return null;
  const days = spanMs / 86_400_000;
  const annualized = Math.pow(1 + fraction, 365 / days) - 1;
  if (!Number.isFinite(annualized)) return null;
  return { fraction, annualized, shortPeriod: days < 30 };
}

/**
 * 一次性成本收回天数：`一次性成本 / 每日预计净收益`。
 * 分母缺失、非正时返回 null —— 绝不显示虚假回本天数（验收 #8）。
 */
export function recoveryDays(oneOffCostUsd: number | null, dailyNetUsd: number | null): number | null {
  if (!isNum(oneOffCostUsd) || !isNum(dailyNetUsd) || oneOffCostUsd < 0) return null;
  if (!(dailyNetUsd > 0)) return null;
  return oneOffCostUsd / dailyNetUsd;
}

/**
 * 债息节省：`本金 × 年化利率 × 天数/365`。任一输入缺失 → null。
 * 未来利率不是已知常数 —— 调用方必须以"按当前实际利率"的口径展示。
 */
export function debtInterestUsd(
  principalUsd: number | null,
  aprFraction: number | null,
  days: number,
): number | null {
  if (!isNum(principalUsd) || !isNum(aprFraction) || !isNum(days) || days <= 0) return null;
  return principalUsd * aprFraction * (days / 365);
}
