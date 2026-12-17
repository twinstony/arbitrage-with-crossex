# 上游 1.8.1 数据上报 / Ask AI 安全审计

审计对象：上游 `pendle-finance/arbitrage-with-crossex` Release 1.8.1
（`main @ 24d1b45491eb87f90a207fbb7b18cf63f73c5146`）新增的
“Share data with Pendle” 数据上报与 “Ask AI” 聊天功能，随 Fork 升级一并合入。

审计方式：纯代码审读 + 本地 mock 测试回放（`tests/server/sharing*.test.ts`、
`web/src/chat/chat.test.tsx`），未连接真实上报后端，未发送任何真实账户数据。

---

## 1. 结论摘要

**未发现私钥 / 助记词 / API key 外泄、未授权上传、Off 状态外发请求等高危问题。**
发现 3 个低/中低风险问题（见 §7）；owner 已决定**接受 F1–F3 按现状合入本 PR**
（F3 需报告上游，本地不修复、不算已修复）。合入后功能默认关闭，
升级不改变默认值，安全模型成立。

| 维度 | 结论 |
| --- | --- |
| 默认状态 | Off，升级后保持 Off（含兼容旧文件的显式降级路径） |
| Off 时外发请求 | 零（有测试证明，含 GET /api/sharing 路径） |
| 发送内容 | 持仓/余额/行动/成交/错误（自由文本经 mask）+ 版本/平台/终端 ID |
| 发送去向 | 仅 `api-boros.pendle.finance`（快照/事件）与 `api-v2.pendle.finance`（聊天/投票） |
| 第三方处理者 | 聊天问答（问题 + 持仓/余额上下文）经 `api-v2.pendle.finance` 由 Google AI 处理；Pendle 保留问答与评分（Consent 弹窗与 README 已披露） |
| 认证 | Boros agent key 的 EIP-712 签名（与交易代理同一套授权） |
| 本地持久化 | 队列文件 owner-only 权限；Off 时立即删除；无密钥落盘 |
| 跨钱包隔离 | 单钱包队列，换钱包即丢弃旧队列 |
| 聊天 XSS | react-markdown 无 raw HTML，图片禁用，链接仅 http(s) 且 `noopener` |

---

## 2. 默认关闭与 opt-in

代码证据：

- `src/server/sharing/store.ts` — `SharingSwitch` 构造：无文件时
  `{ salt: randomBytes(32), on: false, asked: false }`。**默认 Off**。
- 读取旧文件的兼容分支：`const on = r.on === true;` —— 只有磁盘上明确
  `on === true` 才是 On；旧版本遗留的任何其他形态一律读作 Off（注释明确
  “that consent covered one wallet only, so it reads as Off”）。
- Fork 仓库此前从未包含该文件（sharing 是 1.8.1 新增目录），升级即全新
  创建 → **升级后自动处于 Off，不存在“默认继承开启”路径**。
- Turn on 的门槛：`PUT /api/sharing`（on=true）中 `service.checkLogin()` 必须先通过，
  且 `lockOf()` 要求 Boros 已登录 + 该钱包的 Telegram 播报已同步
  （`telegramSyncs()`）；未登录或未同步时返回 409（`LOCKED_MESSAGE`）。
  **Off guard（本 Fork 修订新增）**：GET /api/sharing 仅在 `saved` 为 On 时
  才调用 `checkLogin()`；PUT 仅在 `on === true` 时调用。Off 时页面轮询
  不再触发 Boros agent-approval 读（回归测试见 §6 Off 段）。API 响应
  形状不变（`SharingState` 同字段）。
- 页面侧：`web/src/chat/ConsentModal.tsx` 显式列出全部发送字段组后才提供
  Turn on 按钮；`offersSharing()` 只在 `!saved && !asked && locked===null`
  时展示邀请卡；“Not now” 通过 `POST /api/sharing/asked` 永久记录
  （`asked: true`），页面不再再次询问。

consent 范围与实际发送一致：ConsentModal 的 `SENT_FIELDS` 列表与
`src/server/sharing/types.ts` 的 Snapshot/事件字段一一对应
（Modal 注释自述 “Every field group the snapshot and events carry”）。

## 3. 发送字段清单（逐项证据）

**快照**（`POST {base}/snapshots`，`src/server/sharing/types.ts`）：

- `app`：版本号、`process.platform`、`os.release()`、进程 uptime、更新可用性。
- `perps`：逐仓位的 symbol / venue / 方向 / 数量 / 名义值 / 开仓价 / 标记价 /
  杠杆 / 初始与维持保证金 / uPnL / 已实现部分 PnL / 累计资金费 / 手续费 /
  开仓时间。**无钱包地址**。
- `boros`：逐市场持仓（marketId、collateral、size、APR、保证金等）。
- `balances` / `borosAccounts` / `account`：现金、equity、保证金占用（仅数值）。
- `deals` / `liquidation` / `pnl`：聚合持仓视图与爆仓距离。

**事件**（`POST {base}/events`）：

- `action`：open/close/roll/twap/rebalance/realize/clear-debt/delever/transfer
  及其状态（`started/done/halted/…`），逐腿的 venue/symbol/notional/APR/成交
  数据（`EventLeg`，`types.ts`）。
- `execution-reconciled`（`reconcile.ts`）：真实成交、费用、PnL、maker 比例，
  Boros 腿附 **公开链上交易哈希**（`txHashes`，经 `TX_HASH` 正则校验，
  上限 20 条/腿 —— 链上数据本就公开）。
- `order-attempt`、`alert` / `error`：引擎告警与错误，自由文本一律先过
  `maskFreeText()`（`mask.ts`）：16 位以上 hex、24 位以上含字母数字长串、
  7 位以上纯数字、Gate client-order-id 格式串 → `[masked]`，并截断 300 字符。
- 页面上报（`POST /api/sharing/events`）：`opportunity-viewed`、`submit`
  （按下哪个按钮、显示过哪些数字）、`blocked`、`contact-clicked`，字段经
  `parsePageEvent` 白名单化（`events.ts`），不在白名单内的原样字段被丢弃。

**不含**：钱包地址（快照/事件 schema 均无 address 字段）、Gate API key、
Boros agent 私钥、助记词、Telegram chat id、原始请求体。events 的自由文本
由 terminal 侧唯一一层 mask 负责脱敏（注释明示 “The backend does not mask”）。

**标识符**：

- `terminalId`：`store.ts` — `sha256("terminal:" + salt)` 截 32 位，加 `arb_`
  前缀；salt 为本地随机 64 hex，**不可由 ID 反推 salt**。
- `sessionId`：每次进程启动新生成的 UUID（`service.ts`），区分重启。
- 每个事件标注 `appVersion`、`schemaVersion`。
- 聊天：`user_id = terminalId`（`chatUpstreamBody`），即聊天与上报后端
  共用同一终端标识。

## 4. 目的地、传输与认证

集中清单（V1 外部访问点）：

| 用途 | URL | 代码 |
| --- | --- | --- |
| 快照 + 事件 | `https://api-boros.pendle.finance/apis/v1/crossex-sharing/{snapshots,events}` | `service.ts SHARING_BASE_URL`（`BOROS_NETWORK.apiBase`） |
| 聊天流 | `https://api-v2.pendle.finance/bff/v1/proxy-external/chat-bot/arbitrage_tool/stream` | `chat.ts CHAT_STREAM_URL` |
| 聊天投票 | 同 base `/upvote-bot` | `chat.ts CHAT_VOTE_URL` |
| Boros 登录校验 | agent approval 读取（复用既有 Boros API） | `index.ts checkLogin`（仅在 On / Turn on 时触发；Off guard 见 §2） |

- 传输：全部 https。无第三方 SDK（直接 `fetch`），无遥测 SDK，无 CDN 脚本。
- 认证：每次快照/事件发送带 `signAgentAuth()` 的 EIP-712 `AgentMessage`
  签名（`rebateApi.ts`）：`account`（打包的 root+accountId）、`agent` 地址、
  `signature`、`timestamp`，再加 `terminalId`。**签名密钥是 Boros agent
  key —— 即用户已授权给本终端的交易代理密钥**，上报后端据此识别“这是
  该钱包本人的终端”。签名仅覆盖时间戳（`message: { timestamp }`），
  **不覆盖请求体** → 后端无法验证 payload 完整性，但也意味着签名不含
  业务数据、无重放窗口扩大的新面（见 §7-F3）。
- 授权边界：聊天路由不读取登录态以外任何东西；回答只回传文本，
  路由注释明示 “nothing in an answer is read as an action”，本地
  never 自动执行任何交易指令。
- **第三方处理者（聊天）**：聊天问题连同 `renderSnapshotForChat` 生成的
  持仓/余额上下文一起发到 `api-v2.pendle.finance` 的 chat-bot 代理，
  由 **Google AI** 处理生成回答（ConsentModal 的 `chat.consent.chatGoogle`
  即此披露，README 同步说明）。Pendle 侧保留问题、回答与投票
  （upvote/downvote/regenerate/copy）记录（`chat.consent.chatKept`）。

## 5. 本地持久化与密钥暴露

- `store.ts SharingQueue`：队列写 `sharing-queue.json`，经
  `writeOwnerOnlyJson`（`secretFile.ts`：POSIX 0600/0700，Windows icacls
  显式去继承、仅授当前用户）。
- 开关文件 `sharing.json`（salt + on/asked）：同样 owner-only。
- **Off 时**：`setOn(false)` → `queue.clear()` → `fs.rmSync(queueFile)`
  立即删除队列文件（注释 “Off must not leave events on disk”）；开关文件
  只留 salt/on/asked 三个字段。
- 队列文件内容只有 SharingEvent JSON，不含任何密钥；`agentPrivateKey`
  只存在于内存 `SharingLogin` 与既有 Boros agent 配置文件（非 sharing 新增面）。
- 日志：仅两处 `console.warn`（读记录失败/写队列失败），内容是异常消息，
  经 `maskFreeText` 的只有发送出去的错误文本；本地日志无账户数据新增。

## 6. 关闭 / 暂停 / 退出登录行为

- **Off**：`setOn(false)` 立即 `abortAll('off')` 中止所有在途发送与聊天流、
  清 pending 事件与队列文件。`tick()` 首行 `read().ctx` 为 null 直接返回，
  不做 tick 登录检查、不发任何请求。聊天路由 403 “Turn on data sharing first.”。
- **Off guard（本 Fork 修订）**：GET /api/sharing 在 Off 时不再触发
  `checkLogin()` → Boros agent-approval 读；PUT 关闭（on=false）同样跳过。
  回归测试：`tests/server/sharing.test.ts` “GET /sharing while Off asks
  Boros nothing, and the answer shape stays” 与 “turning Off through PUT
  asks Boros nothing; turning On still does”（mock `checkLogin` 计数为 0/1）。
  既有 “asks Boros nothing while Off”（service.tick 路径）保留。
- **登录变化 / key 失效**：`noticeLogin` 比对 `sha256(wallet|agentPrivateKey)`
  —— 任一变化 `abortAll('login')`；Boros 拒绝 agent key 时 `haltedFor`
  停止发送直至重新登录。聊天流 `runChat` 每帧后检查 `isLive()`。
- **暂停（locked）**：已保存 On 但登出时页面显示 On(paused)，不发送
  （ctx 为 null）；Off 仍可操作，无需网络。
- **cursor rebase**：Off/未登录期间产生的记录被游标基线跳过
  （`rebase` + `baselineCursor`），恢复 On 后**不会补发**积压历史。

## 7. 发现（按严重级别）

### F1 — 低中风险（接受）：`/sharing/events` 在 On 时接受页面自由提交的 `submit` 事件

- **证据**：`src/server/routes/sharing.ts` `POST /sharing/events` 只校验
  sharing 为 On，字段白名单在 `parsePageEvent`/`parseSubmit`（`events.ts`）。
  数值字段 `finite(raw.x)` 接受任意有限数；`options` 的字符串值仅要求
  `[A-Za-z0-9_.:-]{1,64}`。
- **利用条件**：本地页面被 XSS（本审计未发现 XSS 面，见下）或本机其他
  进程持 token 调本地 API，可注入伪造的“用户按下过某按钮”事件。
- **影响**：污染 Pendle 侧行为统计（遥测投毒），不影响交易与资金。
- **建议**：事件仅由页面真实交互产生，可保留；若要收紧，可对 `submit`
  事件加与 send 同一 `x-sharing-submit` 的关联校验（已有该 header 机制）。
- **处置**：owner 决定按现状接受，本 PR 不修复、不加固。

### F2 — 低风险（接受）：`alerts` 事件以“每钱包每 id”幂等上报告警文本

- **证据**：`events.ts` `al-${alert.ts}-${alert.id}`；`maskOrNull` 已截断
  300 字符并脱敏长 hex/长串/数字。正则 `LONG_RUN` 要求“同时含字母和数字”
  才掩码，纯字母或纯数字以外的口令样式字符串（如 `gk_live_…` 含下划线
  会命中 LONG_RUN）基本覆盖，但**小于 7 位且含语义的账户号**不会掩码。
- **利用条件**：venue 错误文本包含短账号片段。
- **影响**：极小概率泄露短账户标识到 Pendle 后端。
- **建议**：维持现状可接受（本地已尽力脱敏 + 文本截断）；如要加固，
  在 `mask.ts` 增加已知账号后缀列表。回归测试：向 `maskFreeText`
  传入含已知 Gate 账户号的文本断言被掩码。
- **处置**：owner 决定按现状接受，本 PR 不修复。

### F3 — 低风险（接受，待报上游）：agent 签名不覆盖请求体（EIP-712 只签时间戳）

- **证据**：`rebateApi.ts` `signAgentAuth` 的 `AGENT_MESSAGE_TYPES` 仅含
  `timestamp`；body 与签名分开发送。
- **利用条件**：能改写本机到 Boros 后端流量的中间人（需同时破坏 TLS，
  除非后端侧另有校验）。
- **影响**：在 TLS 被破坏的前提下，可篡改上报内容而签名仍有效；不新增
  私钥暴露。此为上游 API 契约，本地无法单方面收紧。
- **建议**：报告上游；本地无法单方面收紧，本 PR 不修复。
- **处置**：owner 决定按现状接受合入，**F3 报告上游**（未报，未修复）。

### 已验证无问题的面

- **Off 零外发**：`tests/server/sharing.test.ts` “is Off by default and Off
  sends, queues and records nothing”（`api.calls` 为 0、无队列文件）、
  “asks Boros nothing while Off”（登录校验也不发）、“refuses while Off”
  （聊天 403、投票 403、上游 fetch 0 次）。全部基于 mock 后端
  （`backend()` 捕获 fetch），不触网。
- **XSS/注入**：`AnswerMarkdown` 无 rehype-raw（HTML 按文本渲染）、图片
  禁用；`useChat.ts` 的 citations 仅接受 `^https?://` 的 URL，
  `ChatPanel` 链接一律 `target=_blank rel="noopener noreferrer"`；
  事件 id/venue/symbol/coin 均有格式正则。
- **CSRF**：本地 API 使用 Bearer `authToken`（`authHeader()`）；
  `fetchJson/postJson` 不依赖 cookie 凭据。
- **跨钱包隔离**：`SharingQueue.for(wallet)` 换钱包即整队列丢弃；
  事件 id 幂等按钱包；`loginKey` 含 wallet，换钱包即中止在途流。
- **重放**：事件 id 由记录内容派生，重复发送后端幂等存储一次。

## 8. 本 Fork 合入时的附带修复与已知问题

- **UserGuideHint role=note（接受）**：`web/src/components/UserGuideHint.tsx`
  原用 `role="dialog"`，与 1.8.1 的 consent/settings 弹窗并存时 App 级测试
  出现两个 dialog。已改为 `role="note"`（非模态提示本就不该占用 dialog
  角色），owner 确认接受。
- **App.setupOnce “opens settings once” 失败**：该用例在**纯 upstream
  1.8.1 上同样失败**（/tmp 内 pristine upstream/main 复现），属上游自带
  问题，非合并回归；本 Fork 按已知上游问题处理，不在此修复。
- **满载超时（环境）**：本机满载下 `tests/unit/engine-dst.test.ts` 与
  `tests/unit/rebalance-realize.test.ts` 部分用例超出默认 5s 超时；
  以 `--testTimeout=30000` 复跑全部通过，且同样复现于 pristine upstream。

## 9. 回归测试建议

1. Off→On→Off 循环后断言队列文件不存在且 mock 后端调用数为 0（已存在）。
2. Off 期间产生记录、On 后发送，断言 Off 期间的记录被 cursor 跳过（已存在）。
3. Off 时 GET /api/sharing 与 PUT 关闭不触发 Boros agent-approval 读（已存在，本修订新增）。
4. `maskFreeText` 增加“短账户号”用例（若采纳 F2 加固）。
5. 聊天回答中带 `<img src=x onerror=…>`、`javascript:` 链接，断言不渲染、
   不请求（`chat.test.tsx` 已含部分用例）。
