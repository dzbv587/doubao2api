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
- 单请求最多 8 张；原始输入单张字节上限（默认 20MB）与 URL 拉取大小上限可配；超限明确报错，不静默丢图。
- 网关内做图片缩放与重编码：最长边默认 1568px、目标体积默认 1.2MB（与同类客户端实测参数对齐）；小于阈值的图片不放大，只缩放/压缩超限图片。
- 图片按内容哈希缓存 TOS URI，多轮/重试不重复上传。
- 默认关闭（`DOB_IMAGE_INPUT=false`），关闭时行为与现在完全一致（`[图片]` 文本占位）。
- 允许新增一个图片处理依赖 `sharp`（仅用于缩放、旋转与转码），其余逻辑保持零依赖。

### 非目标（V1 不做）

- PDF / 文本文件附件（`attachment.type=3`）与音频、视频；
- 在网关内保存图片二进制或做 OCR；
- 改变现有工具调用协议与纯文本路径；
- 新增对外上传端点（`POST /v1/uploads` 列为后续可选项，不作为图片输入的依赖）；
- 动图保留动画（GIF/动态 WebP 只取首帧，转静态图后上传）。

## 3. 上游消息结构

在 `content_block` 中把附件块放在 `text_block` **之前**（2026-12-23 实测结构）：

```json
{
  "block_type": 10052,
  "content": {
    "attachment_block": {
      "attachments": [
        {
          "type": 1,
          "identifier": "<uuid>",
          "image": {
            "name": "image-1.png",
            "uri": "ocean-cloud-tos/pages_upload_image_<uuid>.png",
            "image_ori": {
              "url": "<get_file_url 返回的 CDN URL>",
              "width": 1568,
              "height": 1045,
              "format": "png",
              "url_formats": {}
            }
          },
          "parse_state": 0,
          "review_state": 0
        }
      ]
    },
    "pc_event_block": ""
  },
  "block_id": "<uuid>",
  "parent_id": "",
  "meta_info": [],
  "append_fields": [],
  "is_finish": true,
  "patch_type": 2
}
```

**实测确认的上传流程（两步）**：

1. `POST /samantha/pages/upload_image?<buildQuery>`（multipart：`data` 文件 + `file_type` 扩展名；请求头带账号 Cookie、`x-tt-passport-csrf-token`、`Origin/Referer=https://www.doubao.com`）→ 返回 `data.uri`（短名）与 `data.url`。
2. `POST /alice/message/get_file_url?<buildQuery>`，body `{"uris":[短uri],"type":"image","format":"png","expire_second":3600}` → 返回 `file_urls[0].uri`（`ocean-cloud-tos/...`，放入附件块 `image.uri`）与 `main_url`（放入 `image_ori.url`）。

实测：用账号「用户0612610995」上传一张 640×360 的测试图（蓝底白字 `RHINO-7391`），在 `agent_mode=1` 工作模式下以 `person-kimi-k3-1-pro-261111` 发送，模型正确读出 `RHINO-7391`。

说明：
- `image_ori.width/height` 取 `sharp` 读取原始尺寸、执行缩放/重编码后的最终宽高（含 EXIF 方向纠正后的宽高），避免上游拿到 0×0。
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
- `readImageMeta(bytes)` / `normalizeImage(bytes, { maxEdge, targetBytes })`：实现中放在 `src/upstream/image.js`，用 `sharp` 做归一化，见 4.2。
- `imageDigest(bytes)`：sha256 十六进制；**基于归一化后的输出字节**，用于缓存键与会话计划哈希。
- `describeImagesForPlan(images)`：返回用于 `buildPromptPlan` 哈希的稳定字符串（例如 `img:<digest>:<count>`），避免「纯文本相同、图片不同」的请求被误判为可复用前缀。

### 4.2 新增 `src/upstream/upload.js`（拉取、缩放、上传、缓存）

- `loadImageBytes(source, { maxBytes, timeoutMs, signal })`：
  - `data`：base64 解码，检查 `maxBytes`（默认 20MB 原始输入上限）；
  - `url`：仅允许 `http:` / `https:`，禁止 `file:`、`ftp:`；解析出主机后拒绝回环/内网地址（`127.0.0.0/8`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、`::1`、`fc00::/7`）与字面量 `localhost`，防 SSRF；用 `fetch` + `AbortSignal.timeout` 拉取，按 `content-length` 与流式累计字节双重限制。
- `normalizeImage(bytes, { maxEdge, targetBytes })`（新增依赖 `sharp`，仅此模块使用）：
  - `sharp(bytes, { failOn: "error" }).rotate()` 自动按 EXIF 纠正方向；
  - `resize({ width: maxEdge, height: maxEdge, fit: "inside", withoutEnlargement: true })`，最长边默认 1568px，小图不放大；
  - 带 alpha 的 PNG/WebP 保留 PNG（`compressionLevel` 9），其余转 JPEG（`quality` 默认 85）；GIF/动态 WebP 只取首帧；
  - 输出体积超过 `targetBytes`（默认 1258291 字节 ≈ 1.2MB）时：先降 JPEG quality（85→75→65→55），仍超出则按 0.85 比例继续缩小最长边重试，最多 4 轮；仍超限则报 `IMAGE_TOO_LARGE`（相对于缩放目标，原始输入超限则是 `IMAGE_TOO_LARGE` 的另一分支，见 4.6）；
  - 返回 `{ buffer, width, height, format, resized }`，`image_ori` 使用输出后的宽高与格式，上传与缓存均使用输出字节。
- `uploadImage(buffer, { account, filename, mediaType, width, height, format, signal })`：
  - 调用已实测确认的上传接口（见第 3 节两步流程），失败按 `IMAGE_UPLOAD_FAILED` / 上游风险/频控错误分类；
  - 统一走 `src/upstream/client.js` 的账号 Cookie、UA、错误分类，错误映射沿用 `classifyUpstreamError`（`710022004` 风控 / `710022002` 频控 / 登录失效）；
  - 返回 `{ uri, width, height, format }`。
- 缓存：模块内 LRU，键为 `sha256(归一化输出字节)`（若 URI 被证实与账号绑定，则键为 `account.id + digest`），容量默认 32、TTL 取 `config.sessionTtlMs`（默认 30 分钟）。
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
  - 在选定 `acc` 之后、调用 `_streamCompletion` 之前，调用 `prepareAttachments(images, acc, { signal })`（可注入依赖，便于单测）：拉取 → 格式校验 → 缩放/重编码 → 上传/取缓存；
  - 附件准备失败记为账号级前置失败：`risk`/`rate`/`auth` 走现有 failover 语义，其余（如单张过大、格式不支持）属于调用方错误，直接结束不切号；
  - 通过 `_streamCompletion({ ..., attachments })` 传入；
  - 写入 trace：`images: { requested, uploaded, cached, historySkipped, bytes, uris }`（URI 可截断）。

### 4.5 修改 `src/config.js` 与 `src/protocols/anthropic.js` / `openai-responses.js`

- 配置项（均可被 `data/config.json` 或环境变量覆盖）：

| 配置 / 环境变量 | 默认值 | 说明 |
|---|---|---|
| `imageInput` / `DOB_IMAGE_INPUT` | `false` | 图片输入总开关；关闭时保持 `[图片]` 行为 |
| `imageMaxCount` / `DOB_IMAGE_MAX_COUNT` | `8` | 单请求最多图片张数 |
| `imageMaxBytes` / `DOB_IMAGE_MAX_BYTES` | `20971520`（20MB） | 单张原始输入字节上限（data URL 解码后 / URL 拉取后），超限 `IMAGE_TOO_LARGE` |
| `imageMaxEdge` / `DOB_IMAGE_MAX_EDGE` | `1568` | 缩放后最长边（像素），小图不放大 |
| `imageTargetBytes` / `DOB_IMAGE_TARGET_BYTES` | `1258291`（≈1.2MB） | 缩放/重编码后的目标体积上限 |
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
| P0 实测探针 | 已确认：① 上传走 `/samantha/pages/upload_image` + `/alice/message/get_file_url` 两步；② `10052` 附件块在 `agent_mode=1` + Kimi K3.1 Pro 下模型正确读出 `RHINO-7391`；③ 普通对话模式未测（当前配置为 `false`）；④ 跨账号 URI 未测（缓存按账号隔离）；⑤ 实测 4 次请求账号状态正常（`status=ok`、无冷却） | ✅ 已完成（2026-12-23） | 无需 revert |
| P1 协议层抽取与校验、缩放 | 新增 `media.js`、`image.js`（sharp 归一化）、配置项、三协议抽取；`package.json` 增加 `sharp ^0.35.6`，`Dockerfile` 换 `node:22-bookworm-slim` + `npm ci --omit=dev` | ✅ 已完成（与 P2 合并为 PR #2） | revert 单个 PR |
| P2 上传与消息拼装 | 新增 `upload.js` 上传/缓存/并发复用/错误分类；`buildCompletionBody` / `streamCompletion` 接入 `attachments`；`run()` 在选号后准备附件 | ✅ 已完成（PR #2） | 可 revert，配置默认关 |
| P3 端到端与实测 | 三协议非流式 + OpenAI Chat 流式实测通过（详见第 6 节）；README 已补配置说明，本地 `data/config.json` 已设 `imageInput=true` 并重启网关 | ✅ 已完成（2026-12-23） | 可 revert |
| P4 可选增强 | 远程 URL 预上传端点 `POST /v1/uploads`；历史图片重传策略；PDF 附件；可配置输出格式 | 待定 | — |

依赖关系：P1/P2 实际合并为一个功能 PR（#2）；P4 不阻塞上线。

## 6. 测试计划

单测（`node:test`，mock 上传与 fetch）：

1. `media.js`：`data:image/png;base64,...` 解析；非法 base64；MIME 与 magic number 不一致；SVG 被拒；PNG/JPEG/WebP/GIF 识别；尾部用户消息多图抽取；历史图片计入 `historyImageCount` 且不上送；`sharp` 归一化：大图（如 3000×2000）缩到最长边 1568、小图（如 800×600）不放大、EXIF 方向纠正后宽高正确、透明 PNG 输出仍为 PNG、不透明大图转 JPEG、输出 ≤ `targetBytes`、GIF 取首帧、损坏图片报错。
2. `upload.js`：`maxBytes` 边界（等于上限通过、超 1 字节拒绝）；URL 指向 `127.0.0.1` / `localhost` / `169.254.169.254` / `[::1]` 被拒；`file://` 被拒；超时；缓存命中不二次上传；同 digest 并发只上传一次；上传返回风控码时抛 `UpstreamError(kind=risk)`。
3. `completion.js`：无附件时 body 与现有快照一致；有 2 个附件时产生 2 个 `10052` 块且 `block_id` 互不相同。
4. `core.js`：`buildPromptPlan` 在文本相同、图片 digest 不同时哈希不同；图片相同时哈希一致；`run()` 在候选账号 1 上传失败（风控）时切到账号 2 重新上传，在 `IMAGE_TOO_LARGE` 时不切号直接报错。
5. 协议层：三套协议解析点均能拿到图片；`DOB_IMAGE_INPUT=false` 时三套协议请求体与现在一致（回归测试）。

实测（2026-12-23，账号「用户0612610995」，模型 `person-kimi-k3-1-pro-261111`，工作模式）：

- 测试图：640×360 PNG，蓝底白字 `RHINO-7391`（脚本生成，1.7KB）。
- 三协议各 1 张 data URL / base64 图片：OpenAI Chat 7.6s、Anthropic 7.4s、Responses 4.9s，全部返回 `RHINO-7391`；OpenAI Chat 流式 6 chunks 输出 `RHINO-7391`。
- 错误路径：SVG data URL → `IMAGE_UNSUPPORTED_FORMAT`(415)；9 张图片 → `IMAGE_LIMIT_EXCEEDED`(400)；`file://` → `IMAGE_FETCH_FAILED`(400)。
- 单测：新增 `test/image-input.test.js` 13 个用例；全量 `node --test` **169/169 通过**。
- 尚未真实上游实测：多图同请求、原始超限（>20MB）、远程 URL 拉取、普通对话模式、跨账号 URI；这些由单测/mock 覆盖，待后续低频验证。

## 7. 风险与未决问题

| 风险 / 未决点 | 说明 | 缓解 |
|---|---|---|
| ~~上传接口未确认~~ | 已实测确认：`/samantha/pages/upload_image`（multipart）+ `/alice/message/get_file_url` 两步，使用网页端 `buildQuery` + 账号 Cookie + CSRF 头 | ✅ 已解决（2026-12-23），实现见 `src/upstream/upload.js` |
| 普通对话模式不识别图片 | `thirdPartyNormalChat` 当前为 `false`，但若之后切 `true`，`10052` 是否仍生效未知 | P0 两条路由都实测；不生效时仅在工作模式允许图片，或在普通对话模式下回退 `[图片]` 并 trace 标记 |
| URI 与账号绑定 / 过期 | 跨账号 failover 时账号 1 上传的 URI 在账号 2 请求里可能失效 | 默认按账号缓存；P0 验证跨账号；未验证前 failover 时按新账号重新上传（缓存 miss） |
| 触发风控 / 占额度 | 上传是额外上游请求，可能计入频控或积分 | 图片上限 8 张、缓存、请求限速沿用 `paceRequest`；实测低频并记录 |
| SSRF 与数据外泄 | 客户端可传任意 URL，网关代拉取 | 仅 http/https、拒绝内网与回环、限制大小/超时；远程 URL 失败不重试到其他账号 |
| 历史图片丢失 | 新建会话时历史图片只有 `[图片]` 占位 | 依赖 `sessionReuse` 保留历史；trace 记录 `historySkipped`；后续 P4 评估重传 |
| 消息体积与延迟 | 多张图上传增加请求前耗时 | 并行上传（限制并发 2~3）、缓存、缩放目标 1568px/1.2MB；在 P3 记录延迟增量 |
| ~~新增 `sharp` 依赖~~ | 已采用 `sharp ^0.35.6`（Windows 安装与缩放实测通过）；`Dockerfile` 换为 `node:22-bookworm-slim` 并 `npm ci --omit=dev`；未实际构建镜像（Docker daemon 未运行） | ✅ 已决策；镜像构建待 CI/本机 Docker 验证 |
| 协议差异 | Anthropic 用 `source.base64`，OpenAI 用 `image_url`，Responses 用 `input_image` | 统一由 `media.js` 抽取为内部 `{kind, url|data}`，协议层只做格式适配 |

## 8. 验收标准

- `DOB_IMAGE_INPUT=false`：全量 `node --test` 全部通过，三套协议纯文本与工具调用行为无任何变化。
- `DOB_IMAGE_INPUT=true`：
  - OpenAI Chat / Anthropic / Responses 各发送 1 张已知内容图片，模型正确读出图中文字；
  - 2 张图请求正常；第 9 张返回 `IMAGE_LIMIT_EXCEEDED`；原始字节超 20MB 返回 `IMAGE_TOO_LARGE`；SVG 返回 `IMAGE_UNSUPPORTED_FORMAT`；
  - 3000×2000 图片上传前被缩放到最长边 1568、输出 ≤ 1.2MB，`image_ori` 宽高与输出一致；800×600 小图不放大；
  - 同一图片重复请求命中缓存，上游上传请求数为 1；
  - 无图片请求的 body 与改动前一致（快照对比）。
- README 补充配置项与限制说明；P0 实测结论写入 `docs/` 或 PR 描述。

## 9. 实施状态

- 本设计稿更新了 2026-12-23 的 P0/P3 实测结论；实现见功能 PR #2（`feat/image-input`：`src/translate/media.js`、`src/upstream/image.js`、`src/upstream/upload.js` 及三协议/配置/README/Dockerfile 改动，15 个文件）。
- 最终选型：**`sharp` + 网页端两步上传 + `10052` 附件块前置**；舍弃 `jimp`、Alpine 基础镜像、界面「零依赖/不缩放」方案、桌面客户端 CDP `UploaderService` 路线。P4（`/v1/uploads` 端点、PDF、历史图片重传）仍待定。
