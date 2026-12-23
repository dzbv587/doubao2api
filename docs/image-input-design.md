# 图片输入支持方案（设计稿）

> 状态：设计评审中，本 PR 只提交方案文档，不改运行行为。
> 适用范围：doubao2api 网关（OpenAI Chat / Anthropic Messages / OpenAI Responses 三套对外协议）。
> 原则：默认关闭、分阶段落地、每阶段可独立 revert、零第三方依赖、单账号低频实测。

## 1. 背景与现状

当前网关只支持纯文本输入，图片在协议转换阶段被直接丢弃：

| 位置 | 现状 | 影响 |
|---|---|---|
| `src/translate/request.js` `contentToText()` | `image_url` / `input_image` → 文本 `[图片]` | OpenAI Chat 与 Responses 路径丢失图片 |
| `src/protocols/core.js` `anthropicToMessages()` | `type: "image"` → 文本 `[图片]` | Anthropic Messages 路径丢失图片 |
| `src/protocols/core.js` `responsesToMessages()` | `input_image` → 文本 `[图片]` | Responses 路径丢失图片 |
| `src/upstream/completion.js` `buildCompletionBody()` | `messages[0].content_block` 只有一个 `block_type: 10000` 的 `text_block` | 无法把附件块送到上游 |

同类项目（fubai578 `dsh-doubao-client`、wangchuxiaoji-oss `doubao2api`、SeiShonagon520 等）的实测共识：

1. **豆包没有 base64 图片通道**，必须先上传图片拿到 TOS URI（形如 `tos-cn-i-.../<hash>.png`），再在消息里以附件块引用 URI。
2. 图片在消息中的载体是 `content_block` 中 `block_type: 10052` 的 `attachment_block`。
3. 普通对话（`agent_mode=2`）与工作模式（`agent_mode=1`）是否都识别 `10052` 需要实测；我们当前默认走工作模式（`thirdPartyNormalChat: false`），且白名单两个 Kimi K3.1 Pro 在同类项目实测中属于可读图模型。

## 2. 目标与非目标

### 目标

- 三套对外协议均支持图片输入：
  - OpenAI Chat：`content: [{ type: "image_url", image_url: { url } }]`，`url` 支持 `https://` 与 `data:image/...;base64,...`；
  - Anthropic Messages：`content: [{ type: "image", source: { type: "base64", media_type, data } }]`，可选 `{ type: "url", url }`；
  - OpenAI Responses：`input_image`（`image_url` 为 URL 或 data URL）。
- 单请求最多 8 张；单张原始字节上限、URL 拉取大小上限可配；超限明确报错，不静默丢图。
- 图片按内容哈希缓存 TOS URI，多轮/重试不重复上传。
- 默认关闭（`DOB_IMAGE_INPUT=false`），关闭时行为与现在完全一致（`[图片]` 文本占位）。
- 不引入 npm 依赖。

### 非目标（V1 不做）

- PDF / 文本文件附件（`attachment.type=3`）与音频、视频；
- 本地图片缩放/重编码（纯 Node 零依赖下代价过高；V1 采用大小与数量上限约束，超限直接拒绝）；
- 在网关内保存图片二进制或做 OCR；
- 改变现有工具调用协议与纯文本路径；
- 新增对外上传端点（`POST /v1/uploads` 列为后续可选项，不作为图片输入的依赖）。

## 3. 上游消息结构

在 `content_block` 的 `text_block` 之后追加附件块（字段以同类项目字段为参考，Phase 0 实测校准）：

```json
{
  "block_type": 10052,
  "content": {
    "attachment_block": {
      "type": 1,
      "identifier": "1",
      "image": {
        "uri": "tos-cn-i-a9rns2rl98/<hash>.png",
        "image_ori": { "width": 0, "height": 0, "format": "png" }
      },
      "parse_state": 0,
      "review_state": 1,
      "upload_status": 1,
      "progress": 100
    }
  },
  "block_id": "<uuid>",
  "parent_id": "",
  "meta_info": [],
  "extra_info": {},
  "append_fields": []
}
```

说明：
- `image_ori.width/height` 若难以在不解码图片的情况下取得，先填 `0` 并由 Phase 0 确认上游是否接受（同类实现中客户端会带真实宽高，理想做法是解析 PNG/JPEG 头取宽高，零依赖可做）。
- `block_id` 每次请求新生成 UUID，与文本块同级。
- 历史消息中的图片：V1 仅上传并附加**尾部用户消息**中的图片；历史轮图片在文本里保留 `[图片]` 占位。若开启 `sessionReuse`，历史附件已在同一上游会话中保留；会话重建时历史图片不会重传，需在 trace 中记录 `images.historySkipped`。

## 4. 模块划分与改动点

### 4.1 新增 `src/translate/media.js`（协议无关的图片抽取与校验）

- `extractImages(messages)`：扫描消息数组，返回 `{ images, historyImageCount }`：
  - 每项 `{ source: { kind: "url" | "data", url?, mediaType?, data? }, messageIndex, partIndex }`；
  - 只从**尾部连续用户输入**中抽取；system、assistant、tool 返回中的图片计入历史数量不抽取；
  - `contentToText` 保持现有输出（继续产出 `[图片]` 占位文本），不改变 prompt 文本哈希以外的现有行为。
- `parseDataUrl(url)`：解析 `data:image/png;base64,...`，校验 MIME 白名单与 base64 合法性。
- `sniffImage(bytes, mediaType)`：通过 magic number 判定 PNG/JPEG/WebP/GIF，校验与声明的 MIME 一致；拒绝 SVG（不作为位图上传）。
- `readImageDimensions(bytes, format)`：解析 PNG IHDR / JPEG SOF / WebP VP8X 头取宽高，失败返回 `0`（零依赖、尽力而为）。
- `imageDigest(bytes)`：sha256 十六进制，用于缓存键与会话计划哈希。
- `describeImagesForPlan(images)`：返回用于 `buildPromptPlan` 哈希的稳定字符串（例如 `img:<digest>:<count>`），避免「纯文本相同、图片不同」的请求被误判为可复用前缀。

### 4.2 新增 `src/upstream/upload.js`（拉取、上传、缓存）

- `loadImageBytes(source, { maxBytes, timeoutMs, signal })`：
  - `data`：base64 解码，检查 `maxBytes`；
  - `url`：仅允许 `http:` / `https:`，禁止 `file:`、`ftp:`；解析出主机后拒绝回环/内网地址（`127.0.0.0/8`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、`::1`、`fc00::/7`）与字面量 `localhost`，防 SSRF；用 `fetch` + `AbortSignal.timeout` 拉取，按 `content-length` 与流式累计字节双重限制。
- `uploadImage(bytes, { account, filename, mediaType, signal })`：
  - 调用上游图片上传接口（**路径、参数、请求头、返回字段待 Phase 0 抓包确认**）；
  - 统一走 `src/upstream/client.js` 的账号 Cookie、UA、错误分类，错误映射沿用 `classifyUpstreamError`（`710022004` 风控 / `710022002` 频控 / 登录失效）；
  - 返回 `{ uri, width, height, format }`。
- 缓存：模块内 LRU，键为 `sha256(bytes)`（若 URI 被证实与账号绑定，则键为 `account.id + digest`），容量默认 32、TTL 取 `config.sessionTtlMs`（默认 30 分钟）。
- 并发：同 digest 并发请求复用同一个进行中的 Promise，避免重复上传。

### 4.3 修改 `src/upstream/completion.js`

- `buildCompletionBody()` 新增参数 `attachments = []`（每项为 `{ uri, width, height, format }`），在 `messages[0].content_block` 的 `10000` 文本块之后追加 `10052` 附件块。无 `attachments` 时输出与现状逐字节一致。
- `streamCompletion()` 新增参数 `attachments`，透传给 `buildCompletionBody()`。

### 4.4 修改 `src/protocols/core.js`

- `normalize()`：
  - 从三套协议归一化后的 `messages` 中调用 `extractImages()`；
  - 配置关闭时：不抽取，不改变现有返回结构；
  - 配置开启时：返回 `images`（原始来源列表，未上传）与 `historyImageCount`。
- `buildPromptPlan()`：
  - 当请求含图片时，把 `describeImagesForPlan()` 混入对应用户输入的哈希，防止文本哈希相同但图片不同的请求命中旧会话。该改动只在有图片时生效，不影响现有纯文本会话复用的哈希。
- `run()`：
  - 在选定 `acc` 之后、调用 `_streamCompletion` 之前，调用 `prepareAttachments(images, acc, { signal })`（可注入依赖，便于单测）：拉取 → 校验 → 上传/取缓存；
  - 附件准备失败记为账号级前置失败：`risk`/`rate`/`auth` 走现有 failover 语义，其余（如单张过大、格式不支持）属于调用方错误，直接结束不切号；
  - 通过 `_streamCompletion({ ..., attachments })` 传入；
  - 写入 trace：`images: { requested, uploaded, cached, historySkipped, bytes, uris }`（URI 可截断）。

### 4.5 修改 `src/config.js` 与 `src/protocols/anthropic.js` / `openai-responses.js`

- 配置项（均可被 `data/config.json` 或环境变量覆盖）：

| 配置 / 环境变量 | 默认值 | 说明 |
|---|---|---|
| `imageInput` / `DOB_IMAGE_INPUT` | `false` | 图片输入总开关；关闭时保持 `[图片]` 行为 |
| `imageMaxCount` / `DOB_IMAGE_MAX_COUNT` | `8` | 单请求最多图片张数 |
| `imageMaxBytes` / `DOB_IMAGE_MAX_BYTES` | `10485760`（10MB） | 单张图片字节上限（data URL 解码后 / URL 拉取后） |
| `imageFetchTimeoutMs` / `DOB_IMAGE_FETCH_TIMEOUT_MS` | `15000` | 拉取远程图片超时 |
| `imageCacheMax` / `DOB_IMAGE_CACHE_MAX` | `32` | URI 缓存条数 |

- `anthropicToMessages()` 与 `responsesToMessages()`：在返回的中间消息上保留原始图片块（而不是提前压成 `[图片]` 字符串），或额外返回 `images` 列表；具体取哪一种在实现 PR 时按最小改动决定。

### 4.6 错误码（对外，HTTP 状态 + `error.code`）

| 场景 | HTTP | code |
|---|---|---|
| 未开启图片输入 | — | 不报错，保持 `[图片]` 占位（向后兼容） |
| 图片数量超限 | 400 | `IMAGE_LIMIT_EXCEEDED` |
| 单张超过字节上限 | 413 | `IMAGE_TOO_LARGE` |
| 格式不支持 / SVG / magic number 不符 | 415 | `IMAGE_UNSUPPORTED_FORMAT` |
| data URL 非法 / base64 损坏 | 400 | `IMAGE_INVALID_DATA` |
| 远程 URL 拉取失败、超时、被 SSRF 策略拒绝 | 502（SSRF 拒绝建议 400） | `IMAGE_FETCH_FAILED` |
| 上传接口失败（非风控/频控） | 502 | `IMAGE_UPLOAD_FAILED` |

## 5. 分阶段实施计划

| 阶段 | 内容 | 验证 | 是否可独立 revert |
|---|---|---|---|
| P0 实测探针（不改代码，脚本留 `.workbuddy/tmp/`） | 用当前账号抓取/验证：① 图片上传接口路径、参数、Cookie 与返回中的 URI 字段；② `10052` 附件块在 `agent_mode=1` 下被模型识别的效果；③ 普通对话模式（`agent_mode=2`）是否同样识别；④ URI 是否跨账号可用、有效期；⑤ 上传是否触发风控或计入额度 | 1 张已知内容图片（含文字），询问图中文字，模型正确读出；全程单账号、请求间隔 ≥5s；失败立即停 | 无需 revert |
| P1 协议层抽取与校验 | 新增 `media.js`、配置项、三协议抽取；只生成内部 `images`，**不调用上传、不改变上游请求体** | 单测：URL/data URL 解析、magic number、宽高解析、数量/大小上限、SSRF 拒绝、开关关闭时输出与原行为一致；全量 `node --test` 通过 | 单个 PR revert 即可 |
| P2 上传与消息拼装 | 新增 `upload.js`（按 P0 确认的接口实现、缓存、并发复用、错误分类）；`buildCompletionBody` / `streamCompletion` 接入 `attachments`；`run()` 在选号后准备附件 | 单测 mock 上传：`10052` 块结构、缓存命中、并发去重、失败不切号/切号语义、trace 字段；全量测试通过 | 可 revert，配置默认关 |
| P3 端到端与实测 | 三协议各跑一次真实图片请求（OpenAI Chat / Anthropic / Responses），记录延迟与 token 影响；补齐 README 配置说明 | 真实响应正确描述图片；关闭开关回归纯文本；与无图片请求对比 | 可 revert |
| P4 可选增强 | 远程 URL 预上传端点 `POST /v1/uploads`；历史图片重传策略；按需缩放；PDF 附件 | 视需求 | — |

依赖关系：P0 结论决定 P2 的上传实现细节；P1/P2 可分别提交、分别评审；P4 不阻塞上线。

## 6. 测试计划

单测（`node:test`，mock 上传与 fetch）：

1. `media.js`：`data:image/png;base64,...` 解析；非法 base64；MIME 与 magic number 不一致；SVG 被拒；PNG/JPEG/WebP/GIF 识别与宽高提取（含失败回退 `0`）；尾部用户消息多图抽取；历史图片计入 `historyImageCount` 且不上送。
2. `upload.js`：`maxBytes` 边界（等于上限通过、超 1 字节拒绝）；URL 指向 `127.0.0.1` / `localhost` / `169.254.169.254` / `[::1]` 被拒；`file://` 被拒；超时；缓存命中不二次上传；同 digest 并发只上传一次；上传返回风控码时抛 `UpstreamError(kind=risk)`。
3. `completion.js`：无附件时 body 与现有快照一致；有 2 个附件时产生 2 个 `10052` 块且 `block_id` 互不相同。
4. `core.js`：`buildPromptPlan` 在文本相同、图片 digest 不同时哈希不同；图片相同时哈希一致；`run()` 在候选账号 1 上传失败（风控）时切到账号 2 重新上传，在 `IMAGE_TOO_LARGE` 时不切号直接报错。
5. 协议层：三套协议解析点均能拿到图片；`DOB_IMAGE_INPUT=false` 时三套协议请求体与现在一致（回归测试）。

实测（P0 / P3）：

- 1 张 100KB 内 PNG，图片内已知文字「蓝色河马 42」；请求间隔 ≥5s；分别测 `agent_mode=1`（当前默认）与普通对话模式；
- 通过后测 2 张图、1 张 4MB 图、1 张超限图、1 个远程 URL 图、1 个 data URL 图；
- 观察：上传接口耗时、整体延迟增量、上游报错码、账号状态（`status`/`cooldownUntil`/`lastError`）、trace 的 `images` 字段。

## 7. 风险与未决问题

| 风险 / 未决点 | 说明 | 缓解 |
|---|---|---|
| 上传接口未确认 | 同类项目的上传接口来自抓包，可能随版本变化，是否需要额外签名/参数未知 | P0 先探针，失败则本方案停在 P1 协议层，不硬编码假接口 |
| 普通对话模式不识别图片 | `thirdPartyNormalChat` 当前为 `false`，但若之后切 `true`，`10052` 是否仍生效未知 | P0 两条路由都实测；不生效时仅在工作模式允许图片，或在普通对话模式下回退 `[图片]` 并 trace 标记 |
| URI 与账号绑定 / 过期 | 跨账号 failover 时账号 1 上传的 URI 在账号 2 请求里可能失效 | 默认按账号缓存；P0 验证跨账号；未验证前 failover 时按新账号重新上传（缓存 miss） |
| 触发风控 / 占额度 | 上传是额外上游请求，可能计入频控或积分 | 图片上限 8 张、缓存、请求限速沿用 `paceRequest`；实测低频并记录 |
| SSRF 与数据外泄 | 客户端可传任意 URL，网关代拉取 | 仅 http/https、拒绝内网与回环、限制大小/超时；远程 URL 失败不重试到其他账号 |
| 历史图片丢失 | 新建会话时历史图片只有 `[图片]` 占位 | 依赖 `sessionReuse` 保留历史；trace 记录 `historySkipped`；后续 P4 评估重传 |
| 消息体积与延迟 | 多张图上传增加请求前耗时 | 并行上传（限制并发 2~3）、缓存、单张上限；在 P3 记录延迟增量 |
| 图片尺寸信息缺失 | 不解码时 `image_ori` 宽高可能只能填 0 | 解析 PNG/JPEG/WebP 头；若上游要求真实宽高且头解析失败，明确报错或按 P0 结论处理 |
| 协议差异 | Anthropic 用 `source.base64`，OpenAI 用 `image_url`，Responses 用 `input_image` | 统一由 `media.js` 抽取为内部 `{kind, url|data}`，协议层只做格式适配 |

## 8. 验收标准

- `DOB_IMAGE_INPUT=false`：全量 `node --test` 全部通过，三套协议纯文本与工具调用行为无任何变化。
- `DOB_IMAGE_INPUT=true`：
  - OpenAI Chat / Anthropic / Responses 各发送 1 张已知内容图片，模型正确读出图中文字；
  - 2 张图请求正常；第 9 张返回 `IMAGE_LIMIT_EXCEEDED`；超限字节返回 `IMAGE_TOO_LARGE`；SVG 返回 `IMAGE_UNSUPPORTED_FORMAT`；
  - 同一图片重复请求命中缓存，上游上传请求数为 1；
  - 无图片请求的 body 与改动前一致（快照对比）。
- README 补充配置项与限制说明；P0 实测结论写入 `docs/` 或 PR 描述。

## 9. 对本 PR 的说明

本 PR 仅新增 `docs/image-input-design.md`，不修改任何源码、配置或测试；后续每个阶段单独开 PR，按 P1 → P2 → P3 顺序推进，P4 视实际需求再定。
