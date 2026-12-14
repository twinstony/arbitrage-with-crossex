/**
 * 组合复盘的持久化：`<dataDir>/review.json`，一个钱包一份。
 *
 * 保存四类东西（验收 #10：刷新页面、服务重启后不丢失）：
 * - `months`：历史月末组合快照（用户提供或曲线估算），每条带来源与精度；
 * - `flows`：外部资金流（入金/提款）与账户间划转 —— 划转不计收益；
 * - `dailyRefs`：用户提供的盈亏日历参考值（**净额**，已扣手续费/资金费/债息，
 *   任何展示不得再次扣减这些项目）；
 * - `snapshots`：服务端自动记录的每日组合快照（当前净值实时读取后落盘），
 *   月末最近的一条成为下个月的期初候选；
 * - `audit`：每次手工修正的前后值（验收：手工修正留审计记录）。
 *
 * 复盘起点固定为 2026-08-31 00:00（UTC+8），9 月为第一个完整月份；五笔充值
 * 与三个月的日历参考值在首启时播种（来源：用户提供的材料核对记录）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readOwnerJson } from '../secretFile';

/** 2026-08-31 00:00 (UTC+8)。 */
export const REVIEW_START_MS = Date.parse('2026-08-30T16:00:00Z');

/** 月末快照来源。 */
export type ReviewValueSource = 'USER' | 'CURVE_ESTIMATE' | 'SNAPSHOT';

export interface ReviewMonthInput {
  /** YYYY-MM。 */
  month: string;
  /** 该月月末（下月 1 日 00:00 UTC+8）的组合净资产。null = 数据缺口。 */
  endEquityUsd: number | null;
  /** 同一时点的 CrossEx 未偿还借款本金。null = 数据缺口。 */
  endBorrowUsd: number | null;
  source: ReviewValueSource;
  /** 来源精度（如曲线读图的 ±USD 误差）；USER/SNAPSHOT 可空。 */
  precisionUsd?: number | null;
  note?: string;
}

export type ReviewFlowKind = 'DEPOSIT' | 'WITHDRAW' | 'INTERNAL';

export interface ReviewFlowRow {
  id: string;
  kind: ReviewFlowKind;
  atMs: number;
  /** USD 等值；DEPOSIT 为正、WITHDRAW 为负、INTERNAL 任意符号。 */
  amountUsd: number;
  note?: string;
}

export interface ReviewDailyRefRow {
  /** YYYY-MM。 */
  month: string;
  /** 盈亏日历"页面月盈亏"（净额）。 */
  pageUsd: number | null;
  /** 盈亏日历逐日相加（净额）。 */
  sumUsd: number | null;
  note?: string;
}

export interface ReviewSnapshot {
  atMs: number;
  /** 组合净资产 = CrossEx 净权益 + Boros 权益 + 钱包稳定币（见 snapshot.ts）。 */
  netUsd: number | null;
  crossexUsd: number | null;
  borosUsd: number | null;
  walletUsd: number | null;
  /** CrossEx 未偿还借款本金。 */
  borrowUsd: number | null;
  /** CrossEx 持仓占用初始保证金。 */
  marginUsedUsd: number | null;
  /** 当次读取的降级原因（降级视图，不猜测）。 */
  degraded: string[];
}

export interface ReviewAuditRow {
  atMs: number;
  action: string;
  before: unknown;
  after: unknown;
}

export interface ReviewStoreData {
  /** 数据版本，改结构时递增。 */
  v: 1;
  months: Record<string, ReviewMonthInput>;
  flows: ReviewFlowRow[];
  dailyRefs: Record<string, ReviewDailyRefRow>;
  /** 每天最多一条：append 以 UTC+8 日期为键替换。 */
  snapshots: ReviewSnapshot[];
  audit: ReviewAuditRow[];
}

const AUDIT_MAX_ROWS = 500;

/** 首启播种：用户提供的充值五笔与三个月的盈亏日历参考（材料核对记录）。 */
const SEED_FLOWS: ReviewFlowRow[] = [
  { id: 'seed-deposit-0826-usdt', kind: 'DEPOSIT', atMs: Date.parse('2026-08-26T10:24:31Z'), amountUsd: 899.988, note: 'Gate 链上充值 USDT（期前，含在起点净值，不重复计入期后资金流）' },
  { id: 'seed-deposit-0826-usdc', kind: 'DEPOSIT', atMs: Date.parse('2026-08-26T10:58:06Z'), amountUsd: 2543.930586, note: 'Gate 链上充值 USDC（期前，含在起点净值，不重复计入期后资金流）' },
  { id: 'seed-deposit-0918', kind: 'DEPOSIT', atMs: Date.parse('2026-09-18T15:17:35Z'), amountUsd: 1000.3144559, note: 'Gate 链上充值 USDT' },
  { id: 'seed-deposit-1002', kind: 'DEPOSIT', atMs: Date.parse('2026-10-02T03:15:09Z'), amountUsd: 5000, note: 'Gate 链上充值 USDC' },
  { id: 'seed-deposit-1113', kind: 'DEPOSIT', atMs: Date.parse('2026-11-12T23:00:44Z'), amountUsd: 10999.99, note: 'Gate 链上充值 USDT' },
];

const SEED_REFS: ReviewDailyRefRow[] = [
  { month: '2026-09', pageUsd: 10.08, sumUsd: -15.34, note: '盈亏日历"页面月盈亏"与逐日相加差 +25.42，原样展示不修正' },
  { month: '2026-10', pageUsd: 314.32, sumUsd: 314.32 },
  { month: '2026-11', pageUsd: 143.44, sumUsd: 143.44 },
];

const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isNumOrNull = (v: unknown): v is number | null => v === null || (typeof v === 'number' && Number.isFinite(v));

function parseStore(raw: unknown): ReviewStoreData | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== 1 || typeof r.months !== 'object' || r.months === null || !Array.isArray(r.flows)) return null;
  const months: Record<string, ReviewMonthInput> = {};
  for (const [k, v] of Object.entries(r.months as Record<string, unknown>)) {
    if (!/^\d{4}-\d{2}$/.test(k) || !v || typeof v !== 'object') continue;
    const m = v as Record<string, unknown>;
    if (!isNumOrNull(m.endEquityUsd) || !isNumOrNull(m.endBorrowUsd) || !isStr(m.source)) continue;
    months[k] = {
      month: k,
      endEquityUsd: m.endEquityUsd,
      endBorrowUsd: m.endBorrowUsd,
      source: m.source as ReviewValueSource,
      precisionUsd: isNumOrNull(m.precisionUsd) ? m.precisionUsd : null,
      note: typeof m.note === 'string' ? m.note : undefined,
    };
  }
  const flows: ReviewFlowRow[] = (r.flows as unknown[]).flatMap((f) => {
    if (!f || typeof f !== 'object') return [];
    const e = f as Record<string, unknown>;
    if (!isStr(e.id) || !isStr(e.kind) || typeof e.atMs !== 'number' || !Number.isFinite(e.atMs) || typeof e.amountUsd !== 'number' || !Number.isFinite(e.amountUsd)) return [];
    return [{ id: e.id, kind: e.kind as ReviewFlowKind, atMs: e.atMs, amountUsd: e.amountUsd, note: typeof e.note === 'string' ? e.note : undefined }];
  });
  const dailyRefs: Record<string, ReviewDailyRefRow> = {};
  for (const [k, v] of Object.entries((r.dailyRefs ?? {}) as Record<string, unknown>)) {
    if (!/^\d{4}-\d{2}$/.test(k) || !v || typeof v !== 'object') continue;
    const e = v as Record<string, unknown>;
    if (!isNumOrNull(e.pageUsd) || !isNumOrNull(e.sumUsd)) continue;
    dailyRefs[k] = { month: k, pageUsd: e.pageUsd, sumUsd: e.sumUsd, note: typeof e.note === 'string' ? e.note : undefined };
  }
  const snapshots: ReviewSnapshot[] = (r.snapshots as unknown[] | undefined ?? []).flatMap((s) => {
    if (!s || typeof s !== 'object') return [];
    const e = s as Record<string, unknown>;
    if (typeof e.atMs !== 'number' || !Number.isFinite(e.atMs) || !Array.isArray(e.degraded)) return [];
    const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    return [{
      atMs: e.atMs,
      netUsd: num(e.netUsd),
      crossexUsd: num(e.crossexUsd),
      borosUsd: num(e.borosUsd),
      walletUsd: num(e.walletUsd),
      borrowUsd: num(e.borrowUsd),
      marginUsedUsd: num(e.marginUsedUsd),
      degraded: e.degraded.filter((d): d is string => typeof d === 'string'),
    }];
  });
  const audit: ReviewAuditRow[] = (r.audit as unknown[] | undefined ?? []).flatMap((a) => {
    if (!a || typeof a !== 'object') return [];
    const e = a as Record<string, unknown>;
    if (!isStr(e.action) || typeof e.atMs !== 'number' || !Number.isFinite(e.atMs)) return [];
    return [{ atMs: e.atMs, action: e.action, before: e.before, after: e.after }];
  });
  return { v: 1, months, flows, dailyRefs, snapshots, audit };
}

function emptyStore(): ReviewStoreData {
  return { v: 1, months: {}, flows: [...SEED_FLOWS], dailyRefs: Object.fromEntries(SEED_REFS.map((r) => [r.month, r])), snapshots: [], audit: [] };
}

/** 该条快照所属的 UTC+8 日期（YYYY-MM-DD），append 时替换同日旧值。 */
export function cnsDayKey(atMs: number): string {
  // UTC+8 = UTC + 8h：先加再取 ISO 日期。
  return new Date(atMs + 8 * 3_600_000).toISOString().slice(0, 10);
}

export class ReviewFile {
  private readonly file: string | null;
  private memory: ReviewStoreData | null = null;

  /** `null` 保存在内存（tests）。 */
  constructor(dataDir: string | null) {
    this.file = dataDir === null ? null : path.join(dataDir, 'review.json');
  }

  read(): ReviewStoreData {
    if (this.file === null) return this.memory ?? emptyStore();
    return readOwnerJson(this.file, parseStore) ?? emptyStore();
  }

  write(data: ReviewStoreData): void {
    if (this.file === null) {
      this.memory = data;
      return;
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /** 手工修正入审计（验收：手工修正留审计记录）。`after` 是修正后的
   * 目标值本身（不能是整个 store —— 那会形成循环引用）。 */
  mutate(action: string, before: unknown, after: unknown, apply: (prev: ReviewStoreData) => ReviewStoreData): ReviewStoreData {
    const prev = this.read();
    const next = apply(prev);
    next.audit = [...next.audit, { atMs: Date.now(), action, before, after }].slice(-AUDIT_MAX_ROWS);
    this.write(next);
    return next;
  }

  putMonth(input: ReviewMonthInput): ReviewStoreData {
    return this.mutate(`month:${input.month}`, this.read().months[input.month] ?? null, input, (prev) => ({
      ...prev,
      months: { ...prev.months, [input.month]: input },
    }));
  }

  putFlow(row: ReviewFlowRow): ReviewStoreData {
    return this.mutate(`flow:${row.id}`, this.read().flows.find((f) => f.id === row.id) ?? null, row, (prev) => ({
      ...prev,
      flows: [...prev.flows.filter((f) => f.id !== row.id), row],
    }));
  }

  removeFlow(id: string): ReviewStoreData {
    return this.mutate(`flow:${id}:remove`, this.read().flows.find((f) => f.id === id) ?? null, null, (prev) => ({
      ...prev,
      flows: prev.flows.filter((f) => f.id !== id),
    }));
  }

  putRef(row: ReviewDailyRefRow): ReviewStoreData {
    return this.mutate(`ref:${row.month}`, this.read().dailyRefs[row.month] ?? null, row, (prev) => ({
      ...prev,
      dailyRefs: { ...prev.dailyRefs, [row.month]: row },
    }));
  }

  /** 每日快照：同日（UTC+8）替换旧值，月末那条自动成为下月期初候选。 */
  appendSnapshot(snapshot: ReviewSnapshot): ReviewStoreData {
    const day = cnsDayKey(snapshot.atMs);
    return this.mutate(`snapshot:${day}`, null, snapshot, (prev) => ({
      ...prev,
      snapshots: [...prev.snapshots.filter((s) => cnsDayKey(s.atMs) !== day), snapshot].slice(-730),
    }));
  }
}
