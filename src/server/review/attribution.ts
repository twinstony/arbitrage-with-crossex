/**
 * 收益归因（窗口：复盘起点 → 现在，与当月 MTD 两个窗口）。
 *
 * 原则（issue「避免重复计成本」）：
 * - 同一现金流只归入一个类别；账本里认不出的 statementType **原样单列**为
 *   "未归属/其他"，绝不猜、不静默置零、不并进已知组混加。
 * - Boros 结算净额 `settleUsd` 已扣结算费、`tradePnlUsd` 已扣交易费
 *   （asset view 字段语义），归因只**展示**内嵌费用（settleFeeUsd/
 *   tradeFeeUsd），不再扣一遍。
 * - 稳定币（USDT/USDC）账本行按 1:1 折 USD；非稳定币行保留原币金额、
 *   USD 列为 null —— 不用假汇率把不同口径混加。
 * - 逐行归期按账本 `createTime`（UTC+8 自然月），跨期未平仓的生命周期
 *   PnL 不整段归月：已实现 PnL 只来自窗口内**平仓**的行（asset view 的
 *   perpClosed 文档化的窗口近似）。
 */
import type { AppDeps } from '../app';
import type { AssetGroupOut, AssetViewOut } from '../routes/assetView';
import type { ReviewReaders } from './read';

export interface ReviewLedgerItem {
  coin: string;
  /** 带符号合计（+ = 收到，− = 付出），原币单位。 */
  change: number;
  count: number;
  /** 稳定币 1:1 折算；非稳定币为 null（不猜汇率）。 */
  usd: number | null;
}

export interface ReviewLedgerGroup {
  /** 账本原始 statementType。 */
  type: string;
  /** 已知类别的展示名；未知类别为 null（前端显示"未归属/其他"）。 */
  label: string | null;
  items: ReviewLedgerItem[];
  /** 组内稳定币 USD 合计；组内含非稳定币行时为 null。 */
  usd: number | null;
}

export interface ReviewBorosWindow {
  settleUsd: number;
  settleFeeUsd: number;
  rebateUsd: number;
  tradePnlUsd: number;
  tradeFeeUsd: number;
}

export interface ReviewPerpWindow {
  /** 窗口内平仓的实现 PnL（净额，含该腿费用口径见 asset view）。 */
  closedPnlUsd: number;
  closedFundingUsd: number;
  closedFeesUsd: number;
  closedCount: number;
}

export interface ReviewAttribution {
  fromMs: number;
  toMs: number;
  ledgerCapped: boolean;
  groups: ReviewLedgerGroup[];
  boros: ReviewBorosWindow | null;
  perp: ReviewPerpWindow | null;
  degrade: string[];
}

/** 稳定币（1:1 USD 口径）。 */
export const STABLE_COINS = new Set(['USDT', 'USDC', 'USD', 'FDUSD', 'TUSD']);

const KNOWN_LABELS: Record<string, string> = {
  FUNDING_FEE: '资金费（带符号：+ 收 / − 付）',
  FEE: '交易/结算手续费（− = 支出）',
  INTEREST: '借款利息（− = 支出）',
};

const num = (v: string | number | undefined | null): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export async function buildAttribution(readers: ReviewReaders, deps: AppDeps, fromMs: number, toMs: number): Promise<ReviewAttribution> {
  const degrade: string[] = [];
  const fromSec = Math.floor(fromMs / 1000);

  const { rows, capped } = await readers.accountBookWindow(fromMs, toMs).catch(() => ({ rows: [], capped: false }));
  if (capped) degrade.push('账本行数超出读取上限，归因可能不完整');

  // (type, coin) → 合计。
  const byKey = new Map<string, { type: string; coin: string; change: number; count: number }>();
  for (const row of rows) {
    const type = row.statementType ?? '';
    const coin = (row.coin ?? '?').toUpperCase();
    const key = `${type}\u0000${coin}`;
    const prev = byKey.get(key);
    const change = num(row.change);
    if (prev) {
      prev.change += change;
      prev.count += 1;
    } else {
      byKey.set(key, { type, coin, change, count: 1 });
    }
  }
  const groups: ReviewLedgerGroup[] = [];
  const byType = new Map<string, ReviewLedgerGroup>();
  for (const entry of byKey.values()) {
    let group = byType.get(entry.type);
    if (!group) {
      group = { type: entry.type, label: KNOWN_LABELS[entry.type] ?? null, items: [], usd: null };
      byType.set(entry.type, group);
      groups.push(group);
    }
    const usd = STABLE_COINS.has(entry.coin) ? entry.change : null;
    group.items.push({ coin: entry.coin, change: entry.change, count: entry.count, usd });
  }
  for (const group of groups) {
    group.usd = group.items.every((i) => i.usd !== null) ? group.items.reduce((s, i) => s + (i.usd ?? 0), 0) : null;
    group.items.sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
  }
  // 已知类别在前、未归属殿后，组间不混加。
  groups.sort((a, b) => Number(b.label !== null) - Number(a.label !== null));

  // Boros 与 perp 窗口归因：复用资产视图（同一 since 窗口的缓存）。
  let boros: ReviewBorosWindow | null = null;
  let perp: ReviewPerpWindow | null = null;
  try {
    const view: AssetViewOut = await readers.assetView(fromSec, false);
    const sumHistory = (assets: AssetGroupOut[]): ReviewBorosWindow =>
      assets.flatMap((g) => g.borosHistory).reduce(
        (acc, h) => ({
          settleUsd: acc.settleUsd + h.settleUsd,
          settleFeeUsd: acc.settleFeeUsd + h.settleFeeUsd,
          rebateUsd: acc.rebateUsd + h.rebateUsd,
          tradePnlUsd: acc.tradePnlUsd + h.tradePnlUsd,
          tradeFeeUsd: acc.tradeFeeUsd + h.tradeFeeUsd,
        }),
        { settleUsd: 0, settleFeeUsd: 0, rebateUsd: 0, tradePnlUsd: 0, tradeFeeUsd: 0 },
      );
    boros = sumHistory(view.assets);
    // perp 窗口与持仓读取强相关（round-3 阻断项）：positions 或平仓历史读取
    // 失败时，perpClosed 为空是「数据缺失」而非「窗口内没有平仓」—— 置 null
    // 并写明原因，绝不静默为 0（零会伪装成「无平仓」）。
    if (!view.perpAvailable || !view.perpClosedAvailable) {
      degrade.push('Gate 持仓/平仓历史读取失败，perp 窗口归因不可用（原因见资产视图 warnings）');
    } else {
      const closed = view.assets.flatMap((g) => g.perpClosed);
      perp = {
        closedPnlUsd: closed.reduce((s, c) => s + c.closedPnlUsd, 0),
        closedFundingUsd: closed.reduce((s, c) => s + c.fundingUsd, 0),
        closedFeesUsd: closed.reduce((s, c) => s + c.feesUsd, 0),
        closedCount: closed.reduce((s, c) => s + c.count, 0),
      };
    }
  } catch (err) {
    degrade.push(`Boros/perp 窗口归因不可用：${(err as Error).message}`);
  }

  return { fromMs, toMs, ledgerCapped: capped, groups, boros, perp, degrade };
}

/** 已实现组合净收益（复盘口径）：perp 平仓 PnL + Boros 交易实现 PnL + Boros 结算净额
 * —— Boros 两项均已扣各自费用，不重复扣减；债息在账本 INTEREST 组单列，不并入。 */
export function realizedNetUsd(attr: ReviewAttribution): number | null {
  const parts = [attr.perp?.closedPnlUsd, attr.boros?.tradePnlUsd, attr.boros?.settleUsd];
  return parts.some((p) => p === undefined || p === null) ? null : (parts as number[]).reduce((s, p) => s + p, 0);
}
