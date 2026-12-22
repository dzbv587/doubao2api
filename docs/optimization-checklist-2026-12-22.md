# doubao2api 优化计划清单（2026-12-22）

> 用法：按执行顺序逐项勾选 `- [ ]` → `- [x]`；每项的「实测观察记录」在验证后填写。
> 原则：每项独立可回滚（配置改回 / 环境变量关闭 / git revert）；先验证后放量；单账号低频实测（间隔 ≥2s，避免触发风控）。
> 范围：代码只改 doubao2api 网关；pi 侧仅允许改 `C:\Users\duan\.pi\agent\models.json` 配置；pi agent 本体与 pi-web 代码不改。

## 0. 基线（执行前快照）

- [x] B0 基线记录
  - git HEAD：`381ff8b feat: add account cooldown, request pacing and stream guards`
  - 未提交改动：`README.md src/config.js src/protocols/core.js src/protocols/openai-chat.js src/server.js src/translate/request.js src/translate/tools.js test/basic.test.js` + 新增 `src/trace.js test/nudge-trace.test.js test/resilience.test.js src/upstream/pacer.js`（含兜底/轨迹/普通对话模式/档位细化/流式预检前缀化）
  - 测试：103/103 通过
  - 运行中：网关后台 `a2FV7L`（127.0.0.1:8787）；pi-web 后台 `3vi8SP`（0.0.0.0:30141）
  - 账号：strategy=manual，activeId=用户0612610995，status=ok，无冷却
  - pi 配置现状：doubao provider compat=`{supportsDeveloperRole:false, supportsReasoningEffort:true}`；三个模型 compat=`{thinkingFormat:"openai", supportsReasoningEffort:true}`，thinkingLevelMap=`{off,xhigh,max}`，展示名 `(1M)`
  - 网关现有相关配置：`DOB_THIRD_PARTY_NORMAL_CHAT=true`、`DOB_TOOL_NUDGE_RETRY=true`、`DOB_TRACE_SIZE=50`、`DOB_MIN_REQUEST_INTERVAL_MS=1200`、`DOB_REQUEST_JITTER_MS=800`、`DOB_RISK_COOLDOWN_MS=600000`、`DOB_RATE_COOLDOWN_MS=30000`、`DOB_HOST=127.0.0.1`、`DOB_AUTO_DELETE_CONVERSATION=true`

## 执行顺序总览

| 序 | ID | 优先级 | 事项 | 类型 | 状态 |
|---|---|---|---|---|---|
| 1 | S01 | P0 | 提交当前未提交改动 | git | 已完成 |
| 2 | S02 | P0 | 复用多轮语义实测（零代码） | 实测 | 已完成 |
| 3 | S03 | P0 | pi 会话 ID 发射探针（配置） | pi 配置 | 已完成 |
| 4 | S04 | P0 | pi 思考档位配置（已完成） | pi 配置 | 已完成 |
| 5 | S05 | P0 | pi 展示名配置（已完成） | pi 配置 | 已完成 |
| 6 | S06 | P0 | 网关会话增量复用 | 代码+配置 | 已完成 |
| 7 | S07 | P0 | 轨迹 diff 与复用校验 | 代码+UI | 已完成 |
| 8 | S08 | P0 | 复用放量与 pi 实测观察 | 实测 | 观察中 |
| 9 | S09 | P1 | 确定性上下文裁剪 | 代码+配置 | 待办 |
| 10 | S10 | P2 | Host/Origin 安全闸门 | 代码+配置 | 待办 |
| 11 | S11 | P2 | 日志/轨迹脱敏审计 | 审查 | 待办 |
| 12 | S12 | P3 | tool_calls 分片损坏聚合重试 | 代码+配置 | 待办 |
| 13 | S13 | P3 | burst 平滑输出（可选，默认关） | 代码+配置 | 待办 |
| 14 | S14 | — | 明确不做清单 | 决策 | 已决策 |

---

## S01（P0）提交当前未提交改动

- [x] 完成
- 目标：让工作区干净，后续每项改动可独立 revert。
- 当前值：8 个修改文件 + 4 个新增文件未提交。
- 目标值：一个 commit（建议 `feat: tool nudge prefix preflight, traces, normal-chat routing and effort mapping`），push 到 origin/main。
- 影响范围：仅 git 历史；不改运行行为。
- 修改前后对比：`git status` 由 dirty → clean（除 `.workbuddy/`）。
- 验证方式：`git status --short`；`node --test` 103/103；`git log --oneline -2`。
- 回滚：`git revert <hash>`。
- 实测观察记录：
  - 测试条件：2026-12-22 15:36 本地全量测试（Node 22.23.4）；`git push origin main`。
  - 实际表现：commit `eba10ad feat: tool nudge prefix preflight, traces, normal-chat routing and effort mapping` 已推送（11 files changed, +1324/-109，含 README、config、core、openai-chat、server、request、tools、basic.test、trace.js、nudge-trace.test.js、checklist）；`git status --short` 仅剩未跟踪 `.workbuddy/`。
  - 指标变化：测试 103/103 通过、0 失败（883ms）。
  - 异常情况：仅 Git 换行符 LF→CRLF 警告，无功能影响。
  - 后续调整建议：后续每项单独 commit，保持可独立 revert；`.workbuddy/` 不提交。

## S02（P0）复用多轮语义实测（零代码，先决条件）

- [x] 完成
- 目标：确认豆包普通对话模式在 `need_create_conversation=false` + 固定 cid 时**真的保留服务端多轮上下文**；这是 S06 的先决条件。
- 当前值：网关已支持 `x-doubao-conversation-id: new` / 回传 cid 复用，但从未做多轮语义验证；默认每轮新建+自动删除。
- 目标值：得到明确结论（保留 / 不保留 / 部分保留），并记录 cid 生命周期。
- 影响范围：仅实测请求（3 轮短 prompt），不改代码/配置。
- 修改前后对比：无代码变化；产出结论写入本项观察记录。
- 验证方式：
  1. 轮 1：`POST /v1/chat/completions`，header `x-doubao-conversation-id: new`，内容「记住暗号：蓝色河马。只回复 OK」；记录响应头 cid。
  2. 轮 2：header 带该 cid，问「暗号是什么？」；期望答出「蓝色河马」。
  3. 轮 3：同 cid 追问「把暗号改成红色狐狸，只回复 OK」，轮 4 再问暗号；验证追加与覆盖语义。
  4. 间隔 ≥2s；结束后手动删除该测试会话（管理台或 batch_delete）。
- 回滚：无需（只读实测）；若触发风控立即停止并等待冷却。
- 实测观察记录：
  - 测试条件：2026-12-22 15:37，单账号 用户0612610995（strategy=manual），模型 `person-deepseek-v4-1-flash-261017`（普通对话模式），非流式，每轮仅发送当轮 1 条 user 消息（不携带历史）；轮间隔 4s（受上一轮耗时影响实际约 7~10s）。
  - 实际表现：**结论：保留**。轮 1（`new`）返回 cid `38461670367735298`，答 `OK`；轮 2 只发「暗号是什么？只回复暗号本身」→ 答「蓝色河马」；轮 3「把暗号改成红色狐狸」→ `OK`；轮 4 → 答「红色狐狸」；四轮响应头 `x-doubao-conversation-id` 完全一致。
  - 指标变化：耗时 5.85s / 3.25s / 4.50s / 3.72s；`finish_reason` 均为 `stop`；usage 为本地估算（13/1、13/4、13/1、15/4 tokens），不反映服务端真实上下文长度。
  - 异常情况：无 710022004 / 710022002 / 710012000；账号 status=ok、cooldownUntil=0、lastError=null；requests 15→19；测试会话已用同账号 `batch_delete` 删除成功。
  - 后续调整建议：S06 会话增量复用成立，可按计划实现；实现时保留 cid 需配合 `keepConversation=true`（避免自动删除临时会话），并处理过期/错配后的全量重建；测试脚本与结果留在 `.workbuddy/tmp/`（不提交）。

## S03（P0）pi 会话 ID 发射探针（pi 配置）

- [x] 完成
- 目标：让 pi 把稳定会话 ID 发给网关，作为 S06 的会话键首选来源。
- 当前值：`models.json` doubao 各模型 compat 无 `sendSessionAffinityHeaders` / `promptCacheKeyMode`（pi 源码默认：affinity 头仅 OpenRouter 开；prompt_cache_key 仅 api.openai.com 或 long retention 开）→ 当前请求**不带**会话标识。
- 目标值：每个 doubao 模型 compat 增加：
  ```json
  "sendSessionAffinityHeaders": true,
  "sessionAffinityFormat": "openai",
  "promptCacheKeyMode": "enabled"
  ```
  （provider 级 compat 不动；pi 会发 header `session_id`/`x-client-request-id`/`x-session-affinity` 与 body `prompt_cache_key`）
- 影响范围：pi 发出的请求多 3 个头 + 1 个 body 字段；网关当前忽略未知头/字段，**加配置本身无行为风险**；pi-web 需重启重读配置。
- 修改前后对比：抓包对比同一 pi 会话连续 2 轮：标识相同；新开 pi 会话：标识不同。
- 验证方式：临时本地日志代理（8788 转发 8787，复用既往做法）抓 2 轮 + 新会话 1 轮；确认字段存在且稳定性符合预期；验证后删除代理与临时配置目录。
- 回滚：删除这 3 个 compat 字段并重启 pi-web。
- 实测观察记录：
  - 测试条件：2026-12-22 15:40~15:41，pi CLI `pi -p`（`--no-tools --no-extensions --no-mcp --no-skills --no-context-files --no-prompt-templates --no-themes --thinking off`，临时 `--session-dir .workbuddy/tmp/s03-sessions`），模型 `doubao/person-deepseek-v4-1-flash-261017`，临时日志代理 `127.0.0.1:8788 → 127.0.0.1:8787`；三轮：`--session-id s03probeA`「只回复 OK」→ 同会话 `s03probeA`「只回复 OK2」→ 新会话 `s03probeB`「只回复 OK3」。
  - 实际表现：**字段全部生效**。同一会话两轮请求头 `session_id` / `x-client-request-id` / `x-session-affinity` 均为 `s03probeA`，body `prompt_cache_key="s03probeA"`；新会话三轮均为 `s03probeB`，与旧会话区分；`reasoning_effort="off"`；`prompt_cache_retention=null`；三轮 HTTP 200 `text/event-stream`，分别回复 OK / OK2 / OK3。
  - 指标变化：同会话第 1→2 轮 `messagesCount` 2→4，`bodyBytes` 2152→2255（+103B）；新会话第 3 轮 `messagesCount`=2、`bodyBytes`=2153；耗时约 7ms/请求（仅代理收响应头时间），三轮间隔约 10s。
  - 异常情况：无；注意 pi `clampOpenAIPromptCacheKey` 会把 `prompt_cache_key` 截到 64 字符，三个请求头不截断 → S06 会话键应优先取 `x-session-affinity`/`session_id`，body 字段兜底。代理日志已脱敏 Authorization；`models.json` 改前备份 `.workbuddy/tmp/models.json.bak-s03`。
  - 后续调整建议：S06 直接以 `x-session-affinity`（或 `session_id`）作为 sessionKey 首选；临时代理已停、临时会话目录已删、baseUrl 已还原 8787；pi-web 已重启（task `W0S0eV`，HTTP 307 正常），网关未动。

## S04（P0，已完成）pi 思考档位配置

- [x] 完成
- 目标：pi 的思考档位能真实控制上游档位，`off` 真关闭。
- 当前值→目标值（已改）：三个模型 `thinkingLevelMap` 由 `{xhigh,max}` → `{off:"off", xhigh:"xhigh", max:"max"}`。
- 影响范围：pi 选 off 时发 `reasoning_effort:"off"`；网关映射 off→0、minimal→3、low→4、medium→5、high→6、xhigh/max→7，并按模型合法档位夹取（Qwen [3,5,6]：low→3、xhigh/max→6）。
- 修改前后对比：off 从前「回落默认档 4/5」→ 现在 0；high 从 7 → 6。
- 验证方式：`node --test`（含档位用例）；网关实测 `reasoning_effort:"off"` 非流式。
- 回滚：删除 `off` 键；网关映射回退需 revert 对应 commit。
- 实测观察记录：
  - 测试条件：2026-12-22 13:43，账号用户0612610995，非流式「只回复：OK」。
  - 实际表现：HTTP 200，正文 `OK`，finish_reason=stop。
  - 指标变化：耗时 3.47s；账号 requests 7、无冷却、lastError=null；测试 100/100（后续增至 103）。
  - 异常情况：普通对话模式下上游不返回思考块，pi 看不到思考内容（模式取舍，见 S06 备注）。
  - 后续调整建议：日常用 low/medium；high 留给重任务；max 仅难题。

## S05（P0，已完成）pi 展示名配置

- [x] 完成
- 目标：去掉展示名里的思考档位后缀，避免误导。
- 当前值→目标值（已改）：`DeepSeek V4.1 Flash (1M · Max)`→`(1M)`；Kimi、Qwen 同改（Qwen 保留本名 Max）。
- 影响范围：仅 pi-web 下拉显示；pi-web 重启重读。
- 修改前后对比：显示名不含 `· Max`。
- 验证方式：pi-web HTTP 200；下拉显示新名。
- 回滚：改回名字并重启 pi-web。
- 实测观察记录：
  - 测试条件：13:40 重启 pi-web（任务 3vi8SP）。
  - 实际表现：HTTP 200；三个名字生效。
  - 指标变化：无性能影响。
  - 异常情况：无。
  - 后续调整建议：无。

## S06（P0）网关会话增量复用

- [x] 完成
- 目标：长对话 token O(n²)→O(n)；每轮少 2 次上游建/删会话请求。
- 当前值：每轮 `messagesToPrompt(全量)` + 新建临时会话 + 结束自动删除；无会话存储。
- 目标值：
  - 新增 `src/store/conversations.js` + `data/conversations.json`：`{sessionKey: {cid, accountId, modelKey, prefixHashes[], updatedAt}}`
  - 会话键优先级：`x-session-affinity`/`session_id` 头 → body `prompt_cache_key` → 回退 `sha256(apiKey+model+首条user+system哈希)`
  - 首轮全量+新建；后续最长公共前缀一致 → 只发尾部新增 user/tool 消息，`need_create_conversation=false`、`keepConversation=true`；不一致/换模型/换号/过期 → 新建全量重建
  - 会话级互斥锁；空闲 TTL 到期删上游会话；数量上限
  - 新配置：`DOB_SESSION_REUSE`（默认 false，验证后改 true）、`DOB_SESSION_TTL_MS=1800000`、`DOB_SESSION_MAX=20`
- 影响范围：`core.js`（normalize/run）、`openai-chat.js`（累积 assistant 文本写快照）、`server.js`（读会话头/字段）、`config.js`、新增 store、测试约 10 例；约 400~550 行。
- 修改前后对比：20 轮工具对话累计 prompt 由 ~n²/2 → ~n；trace 可见 `reuseHit/rebuildReason`。
- 验证方式：单测（前缀命中/错配重建/换模型重建/TTL/锁/非流式/工具轮增量）；S02 结论为前提；pi 实测 3 轮工具循环对比 trace 的 promptTokensApprox。
- 回滚：`DOB_SESSION_REUSE=0` 立即回退全量无状态；或删除 commit。
- 落地实现：新增 `src/store/conversations.js`（会话记录/键解析/锁/prune，含 `excludeKey` 防止当前会话被提前清理）；`src/translate/request.js` 新增 `buildPromptPlan` / `matchPromptPlan` / `buildIncrementalPrompt`（`messagesToPrompt` 输出保持不变）；`core.js` 实现会话托管、复用/重建决策、失败/中断失效清理、旧 cid 删除与 trace 字段；`openai-chat.js` 透传 `sessionKey`/`trace`，纠偏重试禁用复用；`anthropic.js`/`openai-responses.js` 透传；`server.js` 在无手动 `x-doubao-conversation-id` 时解析会话键；`config.js` 新增 3 个配置；README 补环境变量与用法；新增 `test/session-reuse.test.js` 13 例。
- 实测观察记录：
  - 测试条件：① 单测：新增 `test/session-reuse.test.js` 13 例 + 原有 103 例，全量 **116/116 通过**（连续多次）；② 真实上游：2026-12-22 15:57~15:59，独立测试网关 `127.0.0.1:8789`（`DOB_DATA_DIR` 指向临时副本、`DOB_SESSION_REUSE=1`、`DOB_KEEPALIVE_MS=0`），账号 用户0612610995，模型 `person-deepseek-v4-1-flash-261017`（普通对话模式），非流式 4 轮，请求头 `x-session-affinity: s06-live-1797926277774`，轮间隔 3s，`reasoning_effort=low`。
  - 实际表现：4 轮均 HTTP 200 且语义正确：`OK` →「青色蜻蜓」→ `OK` →「金色麋鹿」；trace 第 1 轮 `reuseHit=false/rebuildReason=no_session`，第 2~4 轮 `reuseHit=true/rebuildReason=null`、`reusedInputCount` 1→2→3、`deltaInputs=1`；四轮 `conversationId=38461506068875010` 不变；`conversations.json` 记录 `prefixCount=5`（system+4 输入）、`accountId` 绑定正确。
  - 指标变化：每轮 `sentPromptChars/fullPromptChars`：16/16 → 13/49 → 16/79 → 15/106；`sentPromptTokensApprox/fullPromptTokensApprox`：13/13 → 13/36 → 13/58 → 15/79；耗时 4.63s / 3.77s / 3.37s / 3.46s；维护成本按 O(n)→O(1) 增量走。
  - 异常情况：无 710022004/710022002，账号无冷却；注意：① pi 的 `prompt_cache_key` 会被截到 64 字符，会话键优先用请求头；② 工具纠偏重试强制 `allowSessionReuse=false` 全量重建并清理旧 cid，避免把全量 prompt 追加进旧会话；③ 流式纠偏重试后响应头 `x-doubao-conversation-id` 可能仍是首次尝试的 cid（自动复用客户端不依赖该头，pi 用 session_id）；④ 显式 `x-doubao-conversation-id` 手动复用路径保持旧行为，不启用自动复用；⑤ 复用中失败/中断会删除记录并清理上游 cid，避免脏上下文。
  - 后续调整建议：生产网关已重启加载代码但 `DOB_SESSION_REUSE` 保持默认 `false`（后台任务 `Szk4qL`，HTTP 200；账号 requests 保持 22、状态 ok）；测试网关已停、临时数据目录与会话已删除（上游测试会话 `batch_delete` 成功）；S07 可直接基于 trace 的 `sessionKey/reuseHit/rebuildReason/deltaInputs` 做跨轮 diff/UI；S08 观察 1~2 天无异常后再开启 `DOB_SESSION_REUSE=true`，并跑 pi 真实工具循环对照。

## S07（P0）轨迹 diff 与复用校验

- [x] 完成
- 目标：复用是否命中、是否误重建、风控原因一眼可见（替代手工抓包）。
- 当前值：`src/trace.js` 仅单请求元数据（模型/工具/耗时/错误/输出长度），无跨轮对比。
- 目标值：per-session 记录上一轮 `promptHash/消息数/工具清单/cid`；trace 增加 `reuseHit/rebuildReason/deltaMessages`；管理台或 `/api/admin/traces` 详情显示「本轮 vs 上一轮」；可选脱敏抓包开关 `DOB_TRACE_PAYLOAD`（默认 false，带保留期）。
- 影响范围：trace.js、server.js、public/app.js、测试；约 200~300 行。
- 修改前后对比：排障从「抓包+复现」变为「看 trace diff」。
- 验证方式：单测 diff 计算；HTTP 端到端确认正文不入轨迹（已有用例扩展）；管理台查看。
- 回滚：删除 commit；`DOB_TRACE_PAYLOAD=0`。
- 落地实现：
  - `src/trace.js`：新增每会话成功快照（`Map` 上限 200，失败/中断轮不推进）；`computeTraceDiff(prev, cur)` 计算 `turn/deltaMessages/deltaPayloadMessages/deltaPromptChars/promptHashChanged/cidChanged/modelChanged/accountChanged/systemChanged/toolsChanged/toolsAdded/toolsRemoved`；`finish()` 写入 `sessionDiff` 与顶层 `deltaMessages/turn`；新增 `summarizeTraces()`（总请求/成功失败中断、复用命中率、重建原因分布、估算发送/全量/节省 tokens）；`listTraces(limit,{sessionKey})` 支持会话过滤与过期抓包预览丢弃；`shortHash`/`redactTraceText`/`buildTracePayload`（sk-/Bearer/authorization/cookie/password/邮箱脱敏 + 截断 + TTL）。
  - `src/protocols/core.js`：run 开头统一写入 `modelKey/promptHash(16)/systemHash(12)/inputCount/promptChars/promptTokensApprox/full/sent/工具清单`（与是否开复用无关）；每轮写入 `accountId`；`finalCid` 统一写回 `conversationId`；开启 `DOB_TRACE_PAYLOAD` 时写入脱敏预览。
  - `src/config.js`：新增 `DOB_TRACE_PAYLOAD=false`、`DOB_TRACE_PAYLOAD_TTL_MS=600000`。
  - `src/server.js`：`/api/admin/traces` 支持 `?session=`（精确匹配会话键）与 `?limit=`，响应增加 `stats/payloadEnabled/payloadTtlMs/sessionKey`。
  - 管理台：新增管理员页「请求轨迹」（`/api/admin/traces` 5s 轮询、刷新按钮）：统计卡片（窗口请求、复用命中率、估算发送/全量 tokens、重建原因分布）、请求表格（时间/状态/协议/模型/会话与复用/发送·全量 tokens 与 deltaMessages/耗时）、会话筛选；点击行弹窗显示基础信息、会话复用详情、「本轮 vs 上一轮」diff 格、脱敏抓包预览（若有），并支持“筛选该会话”。
  - 新增 `test/trace-diff.test.js`（7 例：diff 计算、快照/失败不推进/新会话、过滤与 TTL 丢弃、汇总统计、run 集成、HTTP 端到端含会话过滤与正文不入轨迹、脱敏）与 `test/trace-payload.test.js`（2 例：开启时的 TTL 与脱敏预览、run 集成）；README 补环境变量与管理台说明。
- 实测观察记录：
  - 测试条件：① 单测：2026-12-22 全量 `node --test` **125/125 通过**（原 116 + 新增 9）；② 真实上游：2026-12-22 17:10，独立测试网关 `127.0.0.1:8790`（`DOB_DATA_DIR=.workbuddy/tmp/s07-data`、`DOB_SESSION_REUSE=1`、`DOB_TRACE_PAYLOAD=1`、`DOB_KEEPALIVE_MS=0`），账号 用户0612610995（副本），模型 `person-deepseek-v4-1-flash-261017`（普通对话模式），非流式 2 轮，请求头 `x-session-affinity: s07-live-1797930602019`，`reasoning_effort=low`，轮间隔 2.5s；③ 界面：无头 Chrome 1440×1000 登录临时管理员 `s07admin`，查看 `#/traces` 与详情弹窗。
  - 实际表现：**符合预期**。轮 1 `reuseHit=false/rebuildReason=no_session`，回复 `OK`；轮 2 `reuseHit=true`，回复 `灰色考拉`，上游 cid 两轮均为 `38461473588206594`；轮 2 `deltaMessages=1`、`deltaPayloadMessages=2`、`inputCount 1→2`、`promptChars 16→49`、cid/模型/账号/系统提示/工具清单均「一致」，`promptHash` 已更新并标记「新一轮」；`/api/admin/traces` 返回 `stats={total:2,ok:2,reuseHit:1,reuseMiss:1,reuseHitRate:0.5,rebuildReasons:{no_session:1},sentTokensApprox:26,fullTokensApprox:49,savedTokensApprox:23,savedRatio:0.469}`，`?session=hdr:...` 精确返回 2 条；界面渲染统计卡片、2 行请求、复用徽标与「本轮 vs 上一轮」弹窗，抓包预览显示已脱敏文本（本轮发送为轮 2 增量 13 字符）。
  - 指标变化：新增 9 个测试用例；轮 1/轮 2 耗时 3567ms / 3909ms；轮 2 估算省 23/49 tokens（46.9%，仅 2 轮演示口径，不代表长会话）；默认路径 `payloadEnabled=false`（HTTP 用例确认轨迹 JSON 不含用户正文）。
  - 异常情况：无 710022004/710022002，账号 status=ok 无冷却；测试会话已 `batch_delete` 删除、临时数据目录与 Chrome 配置已清理；生产网关已重启（后台任务 `HS7rQu`，HTTP 200）**仍保持复用关闭、抓包预览关闭**。顺手修复：非流式请求响应头此前不带 `x-doubao-conversation-id`（轨迹里仍能拿到 cid，不影响 diff）；弹窗原始 ISO 时间已改为本地时间显示。
  - 后续调整建议：S08 放量前先用本页观察 pi 日常请求的 `复用命中率` 与 `重建原因`（重点看 `prefix_mismatch`/`expired` 比例）；若需要临时看 prompt 内容可设 `DOB_TRACE_PAYLOAD=1` 并注意 TTL；后续可考虑把 `rebuildReasons` 分页或按会话展开。

## S08（P0）复用放量与 pi 实测观察

- [x] 启用完成（生产观察期进行中）
- 目标：在真实 pi 工作流确认收益与稳定性后再默认开启。
- 当前值：已开启——`data/config.json` 写入 `{"sessionReuse":true,"sessionTtlMs":1800000,"sessionMax":20}`（环境变量 `DOB_SESSION_REUSE` 未设，配置文件优先级兜底）；生产网关 17:20 重启（后台任务 `iAeK1a`，HTTP 200，账号登录态有效）。
- 目标值：观察 1~2 天无异常后改 true（或 data/config.json 写 `sessionReuse:true`）。
- 影响范围：所有 pi 请求走增量路径。
- 修改前后对比：同任务积分/耗时对照。
- 验证方式：pi 日常使用 + 每日看 trace 汇总（复用命中率、重建率、错误率）；积分余额前后对照。
- 回滚：配置改 false，立即生效（需重启网关）。
- 实测观察记录：
  - 测试条件：启用后两轮验证。① 首测非流式/流式短请求（脚本每轮只发单条当前消息、不带历史，非 pi 真实形态）；② 修正复测：模拟 pi 带全量历史（`[user, assistant, user]`），`x-session-affinity`、`reasoning_effort:off`、模型 `person-deepseek-v4-1-flash-261017`，账号 用户0612610995。
  - 实际表现：① 首测轮 1 创建会话 cid `38461672606642690`；轮 2 因只发单条新消息、输入条数与上轮相同，被判 `no_new_messages` → 全量重建、新 cid `38461524426664962`（截图为该轮），并未命中复用；回答正确仅说明上游该模型存在跨会话记忆，不能作为复用证据。② 修正复测轮 1 得 OK（cid `38461671871214594`，prefixHashes=2）；轮 2 带全量历史只产生 1 条新增输入，命中复用：cid 保持一致、prefixHashes 2→3、`createdAt` 不变而 `updatedAt` 更新，发送增量仅「暗号是什么？只回复暗号本身」，1.53s 答出「紫色大象」。
  - 指标变化：账号 requests 22→26；两次验证会话均已 `batch_delete` 删除，`data/conversations.json` 记录已清理（当前 0 条）。
  - 异常情况：账号状态 ok、无冷却、`lastError=null`，未出现 710022004/710022002。备注：① 流式响应不返回 `x-doubao-conversation-id` 头（仅非流式路径设置，既有行为）；② `matchPromptPlan` 先判断 `plan.hashes.length <= storedHashes.length` → 报 `no_new_messages`，同条数但内容被替换时也会落到该标签（本次首测即此情况），不代表历史前缀真的相同。
  - 后续调整建议：观察期内每天看「请求轨迹」页的复用命中率/重建原因（重点 `prefix_mismatch`、`expired`）与错误率；用同一任务对照开启前后的累计 prompt tokens 与积分消耗；若出现串上下文或风控，将 `data/config.json` 改 `sessionReuse:false` 并重启回滚。

## S09（P1）确定性上下文裁剪

- [ ] 完成
- 目标：首轮/重建/无复用场景控制 prompt 体积；不调模型做摘要。
- 当前值：`messagesToPrompt` 全量拼接，工具结果不截断。
- 目标值：工具结果 >`DOB_TOOL_RESULT_MAX_CHARS=4000` 保留头尾+省略标记；旧轮保留最近 `DOB_KEEP_LAST_TURNS=6` 轮全文、更早留确定性摘要行；开关 `DOB_CONTEXT_TRIM`（默认 false→验证后 true）。
- 影响范围：`translate/request.js`、config、测试；约 120~180 行。
- 修改前后对比：首轮与 compact 后重建的 promptChars 下降；模型可能重复读被截断文件（可接受）。
- 验证方式：单测截断/保留边界；pi 长会话对照 promptChars；观察是否出现「重复读文件」增多。
- 回滚：`DOB_CONTEXT_TRIM=0`。
- 实测观察记录：待填。

## S10（P2）Host/Origin 安全闸门

- [ ] 完成
- 目标：pi-web 已绑 0.0.0.0+蒲公英；防 CSRF/DNS rebinding 盗刷网关额度。
- 当前值：网关 `DOB_HOST=127.0.0.1`（仅回环），无 Host/Origin 校验。
- 目标值：新增 `DOB_ALLOWED_HOSTS`/`DOB_ALLOWED_ORIGINS`（默认回环+localhost）；对 `/v1/*` 与 `/api/*` 校验 Host/Origin；若未来改 `DOB_HOST=0.0.0.0` 则强制要求强 API Key（已有）+ 白名单。
- 影响范围：server.js 中间件约 60~100 行；pi/pi-web 本机调用不受影响（127.0.0.1）。
- 修改前后对比：非法 Host/Origin 请求 403；合法不变。
- 验证方式：单测 + curl 带伪造 Host/Origin 验证 403；pi 正常请求 200。
- 回滚：删除中间件 commit 或白名单置空（不建议）。
- 实测观察记录：待填。

## S11（P2）日志/轨迹脱敏审计

- [ ] 完成
- 目标：确认任何落盘/内存记录不含 Cookie、API Key、完整正文（默认）。
- 当前值：trace 只存元数据（已有用例断言正文不入轨迹）；日志不含 Cookie；抓包临时文件曾落 `.workbuddy/tmp`（已清理）。
- 目标值：审计清单签字确认；`DOB_TRACE_PAYLOAD` 若开启必须脱敏+保留期+默认关。
- 影响范围：审查为主，必要时补掩码代码 <50 行。
- 修改前后对比：审计表逐项 pass。
- 验证方式：grep 日志/trace/数据目录敏感字段；端到端用例。
- 回滚：不适用。
- 实测观察记录：待填。

## S12（P3）tool_calls 分片损坏聚合重试

- [ ] 完成
- 目标：上游流式 tool JSON 分片损坏时不让 agent 死循环（借 3304711297）。
- 当前值：`createToolStreamParser` 对非法 JSON 回退为正文（不重试）。
- 目标值：检测到「开启 tools + 出现残缺/非法 tool 标签 + 本轮无合法 tool_call」时聚合校验并同轮重试一次；配置 `DOB_TOOL_FRAGMENT_RETRY=true`；trace 标记 `toolFragmentRetry`。
- 影响范围：translate/tools.js + openai-chat.js + 测试约 100~150 行。
- 修改前后对比：损坏轮从「正文泄漏/agent 困惑」→「一次重试后正常 tool_calls」。
- 验证方式：单测构造损坏分片；pi 实测偶发场景观察 trace。
- 回滚：`DOB_TOOL_FRAGMENT_RETRY=0`。
- 实测观察记录：待填。

## S13（P3，可选）burst 平滑输出

- [ ] 完成（默认不做，仅观感需求时开启）
- 目标：把上游批量到达的大块在视觉上变成连续逐字（不降低真实延迟）。
- 当前值：上游按 ~10~15KB 批量 flush（实测：2815 字/121 delta 集中在 35.02/42.57/48.15s 三批；直连 curl 5 次读取/19.73s）；网关逐事件立即 write。
- 目标值：`DOB_STREAM_SMOOTH=false` 默认关；开启后仅对正文按 ~30~60 字/100ms 切片下发，**不动 tool_calls/reasoning**；尾延迟略增。
- 影响范围：openai-chat.js 约 60~100 行 + 测试。
- 修改前后对比：观感连续 vs 段状；总耗时 +0~2s。
- 验证方式：长文生成对照观感与总耗时；确认 tool 轮不受影响。
- 回滚：`DOB_STREAM_SMOOTH=0`。
- 实测观察记录（已有上游测量，平滑本身待填）：
  - 测试条件：15:07 网关长文 2815 字（无 tools）；15:08 curl 直连上游 800 字。
  - 实际表现：正文分 3 批到达；直连同样 5 次大块读取 → 瓶颈在上游/链路缓冲，非网关/pi-web。
  - 指标变化：解码峰值约 150~210 tok/s；端到端含思考约 40~60 tok/s；首字前 35s 为思考。
  - 异常情况：思考阶段无可见输出（普通对话模式不返回思考块）。
  - 后续调整建议：平滑仅 cosmetic；优先 S12；若追求首字快应降思考档而非平滑。

## S14 明确不做清单（已决策，不勾选执行）

- 多账号加权选号/在途租约/防惊群（单账号无收益）
- 多租户计费/分组 system 注入/邀请返利（合规与运营负担）
- 零宽脱敏/客户端指纹改写（对抗审核灰区）
- CLI/ACP 包装替代主链路（豆包 CLI 回合制、无 token 流、工具循环冲突）
- 语言重写（Go/Python/Rust）：JS 现状满足需求
- 自动签到（风控代价；积分靠客户端手动/自然恢复）
- UA 轮换（破坏已对齐的客户端指纹一致性）

## 推荐优先级与选择建议

- P0 = S01→S02→S03→S06→S07→S08（S04/S05 已完成）：先验证会话语义与 pi 会话 ID，再上增量复用+轨迹校验，最后放量。
- P1 = S09：复用之外的体积兜底，与 P0 叠加。
- P2 = S10→S11：暴露面安全债。
- P3 = S12→S13：健壮性优先于观感；S13 默认关。
- 选择建议：只想省积分 → P0；担心上游会话语义 → 先 S02+S07 观察再 S06；蒲公英/公网长期暴露 → S10 提前；观感问题最后考虑 S13。