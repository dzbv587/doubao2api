# doubao2api

> **轻量 Node.js（ESM）多协议 AI 模型网关**：将**豆包工作（DoubaoWork）**内置的豆包模型及 DeepSeek、Kimi、GLM、Qwen 等第三方大模型，统一转换为标准的 **OpenAI** 与 **Anthropic** 接口对外提供服务，并自带网页管理台（用户鉴权、从本机豆包工作客户端读取登录态、多账号调度池与 API Key 配额管理）。

```text
客户端（Cherry Studio / Claude Code / OpenAI SDK）
   │  Bearer / x-api-key
   ▼
doubao2api（/v1/chat/completions · /v1/responses · /v1/messages）
   │  多账号池路由 + 并发信号量 + 故障自动切号
   ▼
豆包服务端（www.doubao.com）
```

---

## 项目用途

很多客户端与开发工具（如 Cherry Studio、ChatBox、LobeChat、Claude Code、OpenAI Agents SDK）仅支持标准 OpenAI 或 Anthropic 协议。`doubao2api` 的作用是：

1. **三套主流协议一站兼容**：一套服务同时暴露 `POST /v1/chat/completions`（OpenAI Chat）、`POST /v1/responses`（OpenAI Responses）、`POST /v1/messages`（Anthropic Messages）与 `GET /v1/models`，均支持流式（SSE）、非流式及 **Tools / Function Calling 协议适配**。
2. **仅一个原生依赖**：除图片缩放/转码使用的 `sharp`（预编译二进制）外，全部基于 Node.js（≥ 20）内置模块与原生 `fetch`；执行 `npm ci --omit=dev` 后即可运行。
3. **开箱即用的 Web 管理台**：纯静态 SPA 极简浅色界面，提供调用趋势图、从本机豆包工作客户端读取登录态、多账号积分/轮询调度、API Key 每日额度控制、多用户角色权限管理。
4. **生产可用特性**：单账号并发信号量防风控、账号风控/频控冷却状态机、单账号最小请求间隔+随机抖动、首字超时与中途停滞守卫、流截断检测、工具调用兜底重试、图片输入（OpenAI `image_url` / Anthropic `image` / Responses `input_image`，sharp 缩放后上传豆包附件）、轻量请求轨迹（`GET /api/admin/traces` 与管理台「请求轨迹」页：跨轮 diff、复用命中率、重建原因、可选脱敏抓包预览）、首字前指数退避重试与故障自动切号、实时积分探测、`SSE_REPLY_END` 提前收尾降延迟、三协议 Token 估算与 `stream_options.include_usage`、默认自动清理临时会话（不污染豆包工作历史记录）。

| 桌面端管理台（API Key 与接入指引） | 移动端自适应视图 |
|---|---|
| ![桌面端管理台](docs/screenshots/keys.png) | ![移动端视图](docs/screenshots/mobile.png) |

---

## 支持协议与可用模型

### 接口端点

| 协议 | 端点 | 典型客户端 |
|---|---|---|
| **OpenAI Chat Completions** | `POST /v1/chat/completions` | Cherry Studio、ChatBox、LobeChat、NextChat |
| **OpenAI Responses** | `POST /v1/responses` | 新版 OpenAI SDK / Agents SDK |
| **Anthropic Messages** | `POST /v1/messages` | Claude Code、Claude SDK、各类 Anthropic 客户端 |
| **模型列表 / 健康检查** | `GET /v1/models`、`GET /health` | 各类客户端与容器探针 |

### 模型列表（运行时自动从上游拉取，失败时回退内置表）

| `model` / `model_item_key` | 名称 | 推理档位 | 说明 |
|---|---|---|---|
| `person-kimi-k3-1-pro-highspeed-261111` | Kimi K3.1 Pro 高速 | 3/4/5/6/7 | 默认模型（当前部署白名单内） |
| `person-kimi-k3-1-pro-261111` | Kimi K3.1 Pro | 3/4/5/6/7 | 第三方模型（当前部署白名单内） |
| `person-deepseek-v4-1-flash-261017` | DeepSeek V4.1 Flash | 3/4/5/6/7 | 第三方模型（工作模式） |
| `person-deepseek-v4-pro-ga-260813` | DeepSeek V4 Pro | 3/4/5/6/7 | 第三方模型 |
| `person-kimi-k3-261111` | Kimi K3 | 3/4/5/6/7 | 第三方模型 |
| `person-kimi-k3-2-flash` | Kimi K3.2 Flash | 3/5/7 | 第三方模型 |
| `person-glm-5-3-261111` | GLM 5.3 | 3/5/7 | 第三方模型 |
| `person-glm-5-3-flash-261111` | GLM 5.3 Flash | 3/5/7 | 第三方模型 |
| `person-qwen4-max` / `person-qwen3-8-max` / `person-qwen3-8-flash` | Qwen 系列 | 3/5/6 | 第三方模型 |
| `person-mimo-v2-6-pro` / `person-mimo-v2-6-flash` | MiMo V2.6 Pro / Flash | 3/4/5 | 第三方模型 |
| `5` | 豆包 2.1 Pro | 3/4/5 | 豆包主力模型 |
| `seed-lite-7b` | 豆包 2.1 Lite | 3/4/5 | 轻量模型 |
| `9` | 自动 | 3/4/5 | 上游自动路由 |
| `doubao-fast` / `doubao-expert` | 豆包极速 / 豆包专家 | 0 | 普通对话模式（不注入办公人设） |

`model` 字段支持精确 key、显示名与别名（`deepseek` / `kimi` / `kimi-flash` / `glm` / `qwen` / `mimo` / `doubao` / `auto` / `fast` / `expert`）。

> **对外模型白名单（可选）**：在 `data/config.json` 配置 `allowedModels`（或环境变量 `DOB_ALLOWED_MODELS`）后，仅白名单内模型会出现在 `/v1/models` 中并可被调用；其余模型（含别名解析目标）会返回 `400 invalid_request_error`「模型不可用」。当前部署仅开放 Kimi K3.1 Pro、Kimi K3.1 Pro 高速两个模型。

> **思考强度映射（OpenAI `reasoning_effort`）**：`off/none` → `0`（关闭，不回落默认档）；`minimal` → `3`；`low` → `4`；`medium` → `5`；`high` → `6`；`xhigh` / `max` → `7`。随后按各模型实际合法档位对齐（例如 Qwen 为 `3/5/6`，`low(4)` 取较低档 `3`）。pi 客户端需在模型配置的 `thinkingLevelMap` 中加 `"off": "off"`，关闭思考时才会把 `off` 传给网关；不传 `reasoning_effort` 仍按模型默认档处理。

> **服务端会话复用（可选）**：在请求头携带 `x-doubao-conversation-id: new`（创建可复用会话）或传入响应头返回的 `x-doubao-conversation-id: <cid>` 即可在豆包服务端延续多轮上下文；复用模式下会自动跳过临时会话删除。
>
> **会话增量复用（S06，默认关闭）**：设置 `DOB_SESSION_REUSE=true` 后，网关会按会话键（优先 `x-session-affinity` / `session_id` 请求头，其次 body `prompt_cache_key`，最后按 `sha256(API Key + model + 首条 user + system)` 指纹）记录上游 `conversation_id` 与已发送消息哈希；后续轮只把新增的 user/tool 消息发给同一上游会话，避免每轮重复发送全部历史。前缀不一致、换模型、换账号或空闲超过 `DOB_SESSION_TTL_MS` 时自动全量重建并清理旧上游会话；轨迹里可看 `reuseHit` / `rebuildReason` / `sentPromptTokensApprox`。pi 侧在 `models.json` 各模型 `compat` 加 `{"sendSessionAffinityHeaders":true,"sessionAffinityFormat":"openai","promptCacheKeyMode":"enabled"}` 即可稳定发送会话标识。
>
> **工具调用（Tools / Function Calling）**：三套协议均已支持 `tools` / `tool_choice` 及多轮 `tool_calls` / `tool_use` / `function_call` 闭环（网关通过 Prompt 协议注入与防泄漏流式解析适配）。工具提示词明确禁止模型调用豆包内置工具/沙盒，并检测上游内置工具块（`file_operation_block` 等）自动中止纠偏重试；重试无效则快速失败，避免豆包沙盒越权代做文件/发布。推荐搭配 `doubao-fast`、`doubao-expert` 或下列实测可正常调用外部工具的模型（工作模式 `agent_mode=1` 下，2026-12-23 实测）：
- **直接输出外部 `tool_calls`**：`person-kimi-k3-1-pro-261111`、`person-kimi-k3-1-pro-highspeed-261111`、`person-kimi-k3-261111`、`person-glm-5-3-flash-261111`、`person-qwen3-8-max`、`person-mimo-v2-6-pro`；
- **首次调用内置工具、纠偏重试后恢复**：`person-deepseek-v4-pro-ga-260813`；
- **反复调用内置工具无法纠正（快速失败）**：`person-deepseek-v4-1-flash-261017`、`person-glm-5-3-261111`、`person-qwen4-max`、`person-kimi-k3-2-flash`、`person-qwen3-8-flash`、`person-mimo-v2-6-flash`。

---

## 部署流程

### 环境要求

- **运行环境**（二选一）：Node.js **>= 20**（推荐 Node.js 22 LTS）或 **Docker + Docker Compose**
- **网络环境**：服务器需能正常访问 `https://www.doubao.com` 与 `https://accounts.doubao.com`（建议使用中国大陆网络环境）
- **单实例约束**：内部采用 `data/*.json` + 进程内缓存存储，**仅运行单个进程实例**（请勿使用 PM2 cluster 多进程模式）

### 方式一：本地 / 服务器直接运行（最简）

```bash
# 1. 拉取代码
git clone https://github.com/3412941994/doubao2api.git
cd doubao2api

# 2. 安装依赖（仅 sharp，用于图片缩放）并启动服务
npm ci --omit=dev
node src/index.js
# 如需局域网/公网监听：DOB_HOST=0.0.0.0 DOB_PORT=8787 node src/index.js
```

### 方式二：Docker Compose 部署（推荐生产使用）

仓库自带 [Dockerfile](Dockerfile) 与 [docker-compose.yml](docker-compose.yml)，数据通过 `./data:/app/data` 卷持久化：

```bash
# 1. 拉取代码
git clone https://github.com/3412941994/doubao2api.git
cd doubao2api

# 2. 构建并后台启动
docker compose up -d --build

# 3. 查看首次启动日志（获取随机生成的 admin 初始密码与默认 API Key）
docker compose logs -f
```

### 方式三：Linux `systemd` 常驻 + Nginx 反向代理 HTTPS

仓库提供现成模板：[deploy/doubao2api.service](deploy/doubao2api.service) 与 [deploy/nginx.conf.example](deploy/nginx.conf.example)：

```bash
# 1. 部署到 /opt/doubao2api
git clone https://github.com/3412941994/doubao2api.git /opt/doubao2api

# 2. 注册并启动 systemd 服务
cp /opt/doubao2api/deploy/doubao2api.service /etc/systemd/system/doubao2api.service
systemctl daemon-reload
systemctl enable --now doubao2api

# 3. 查看首次启动日志（获取 admin 初始密码）
journalctl -u doubao2api -n 50 --no-pager

# 4. 可选：配置 Nginx 反代（已关闭 proxy_buffering 以保证 SSE 流式响应不卡顿）
cp /opt/doubao2api/deploy/nginx.conf.example /etc/nginx/conf.d/doubao2api.conf
# 编辑 server_name 为你的域名后执行：
nginx -t && systemctl reload nginx
```

> 更多细节（权限加固、防火墙、无损升级、备份与故障排查）见完整部署文档 **[docs/DEPLOY.md](docs/DEPLOY.md)**。

---

## 初始化与使用步骤

### 1. 保存管理员初始密码
首次启动会自动创建 `admin` 账号和默认 API Key，并在终端打印一次性随机密码：

```text
  ┌──────────────────────────────────────────────┐
  │  已创建管理员账号（仅显示这一次，请立即保存） │
  ├──────────────────────────────────────────────┤
  │  用户名: admin                              │
  │  密  码: <首次启动打印的14位随机密码>         │
  └──────────────────────────────────────────────┘
```

### 2. 登录管理台并从客户端读取豆包账号
1. 浏览器访问 `http://<服务器地址>:8787/`，使用 `admin` 登录。
2. 先在本机 **豆包工作客户端** 登录目标账号（打开一次对话页，确保登录态已落到本地）。
3. 进入管理台 **「账号」** 页面 → 点击 **「从客户端读取」**，自动导入客户端 Cookie 与设备标识（`device_id` / `web_id` / `install_id` 等）。
   - 若提示 Cookies 文件被占用，先完全退出豆包工作客户端（任务栏右键 → 退出）再重试。
4. 可导入多个豆包账号，并在「账号」页切换调度策略（**积分优先** / **轮询调度** / **手动指定**）、刷新实时积分或恢复失效账号。

### 3. 生成 API Key 并运行自检
1. 在 **「API Key」** 页面点击 **「生成新 Key」**（可配置每日请求额度，明文仅显示一次）。
2. 在服务器终端运行自检确认一切就绪：
   ```bash
   node cli/dob.js doctor
   # Docker 部署可执行：docker exec -it doubao2api node cli/dob.js doctor
   ```

### 4. 客户端接入示例

**OpenAI Chat（流式 + usage）**：
```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer sk-dob-YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"person-kimi-k3-1-pro-highspeed-261111","messages":[{"role":"user","content":"你好"}],"stream":true,"stream_options":{"include_usage":true}}'
```

**Anthropic Messages（Claude Code / SDK）**：
```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:8787"
export ANTHROPIC_AUTH_TOKEN="sk-dob-YOUR_API_KEY"
```

**OpenAI Responses**：
```bash
curl http://127.0.0.1:8787/v1/responses \
  -H "Authorization: Bearer sk-dob-YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"person-kimi-k3-1-pro-highspeed-261111","input":"你好"}'
```

---

## 环境变量配置

优先级：**环境变量 > `data/config.json` > 默认值**

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `DOB_HOST` | `127.0.0.1` | 监听地址；容器或局域网/公网直接访问改 `0.0.0.0` |
| `DOB_PORT` | `8787` | 监听端口 |
| `DOB_DATA_DIR` | `./data` | 运行期数据目录（含账号、用户、Key、模型缓存） |
| `DOB_DEFAULT_MODEL` | `person-kimi-k3-1-pro-highspeed-261111` | 未指定 `model` 时的默认模型 |
| `DOB_ALLOWED_MODELS` / `allowedModels` | 空（不限制） | 模型白名单（数组或逗号分隔 key）：`/v1/models` 只返回白名单内模型，请求白名单外模型直接返回 400「模型不可用」 |
| `DOB_REASONING` | `5` | 默认推理档位（自动对齐模型支持档位） |
| `DOB_THIRD_PARTY_NORMAL_CHAT` | `true` | `person-*` 第三方模型走普通对话模式（避免被豆包工作内置插件带偏工具调用），设 `0` 回退工作模式 |
| `DOB_AUTO_DELETE_CONVERSATION` | `true` | 对话结束后自动清理豆包侧临时会话 |
| `DOB_MAX_CONCURRENCY` | `1` | 单账号最大并发数（按账号粒度信号量限流，防风控） |
| `DOB_MAX_RETRIES` | `2` | 频控/网络抖动在首字前的最大指数退避重试次数 |
| `DOB_RISK_COOLDOWN_MS` | `600000` | 触发风控（710022004）后账号冷却时长，期间不再请求上游 |
| `DOB_RATE_COOLDOWN_MS` | `30000` | 触发频控（710022002 / HTTP 429）后账号冷却时长 |
| `DOB_MIN_REQUEST_INTERVAL_MS` | `1200` | 单账号最小请求间隔（`0` 关闭），避免工具循环连续高速请求 |
| `DOB_REQUEST_JITTER_MS` | `800` | 叠加在请求间隔上的随机抖动上限 |
| `DOB_FIRST_TOKEN_TIMEOUT_MS` | `120000` | 等待上游首个有效输出的超时时间（`0` 关闭） |
| `DOB_STALL_TIMEOUT_MS` | `60000` | 已有输出后中途停滞的超时时间（`0` 关闭） |
| `DOB_TOOL_NUDGE_RETRY` | `true` | 工具调用兜底重试一次：模型首段正文声称工具接口异常/格式错误时抑制并按纠偏提示重试；`<tool_call>` 标签内 JSON 非法时按格式纠错提示重试，仍失败才回退正文；工具模式下检测到豆包内置工具块（`file_operation_block` / `generic_tool_block` / `gui_tool_block` / `file_block` / `link_block`）立即中止并按禁用内置工具提示重试一次，重试后仍调用则快速失败（`BUILTIN_TOOL_BLOCKED`） |
| `DOB_TOOL_PROMPT_BUDGET_CHARS` | `50000` | 工具定义提示词字符预算：超出后按 full → compact（压缩嵌套描述/去噪声字段）→ minimal（仅参数名+类型+必填）→ namesOnly（仅工具名）降级，始终保留全部工具名；`0` 不限制。参数会按声明的 JSON Schema 做 required/type 轻量校验（无歧义的类型转换自动修正），同一轮回复内重复调用按 name+规范化参数去重 |
| `DOB_TRACE_SIZE` | `50` | 内存中保留的最近请求轨迹条数（仅摘要与哈希，默认不含正文与凭据；`0` 关闭） |
| `DOB_TRACE_PAYLOAD` | `false` | 可选脱敏抓包预览：在轨迹里保留截断+脱敏后的发送/全量 prompt 预览，供管理台「请求轨迹」详情查看 |
| `DOB_TRACE_PAYLOAD_TTL_MS` | `600000` | 抓包预览保留期（毫秒，`0` 跟随内存缓冲生命周期）；过期后读取轨迹时自动丢弃 |
| `DOB_SESSION_REUSE` | `false` | 会话增量复用：同会话后续轮只发新增 user/tool 消息（需客户端稳定携带会话标识；默认关闭，验证后再开） |
| `DOB_SESSION_TTL_MS` | `1800000` | 会话复用记录空闲过期时长（毫秒，`0` 关闭过期）；过期后下一轮全量重建并删旧上游会话 |
| `DOB_SESSION_MAX` | `20` | 最多保留的会话复用记录条数，超出后淘汰最久未用的会话并清理其上游会话 |
| `DOB_IMAGE_INPUT` | `false` | 图片输入开关：开启后支持 OpenAI Chat `image_url`、Anthropic `image` 块、Responses `input_image`（http(s) URL 或 data URL）；关闭时图片仍退化为 `[图片]` 文本，不产生上传请求 |
| `DOB_IMAGE_MAX_COUNT` | `8` | 单次请求最多图片张数；仅附加最后一条 user 消息中的图片，历史图片保留 `[图片]` 占位 |
| `DOB_IMAGE_MAX_BYTES` | `20971520` | 单张原始输入字节上限（20MB），超限返回 `IMAGE_TOO_LARGE` |
| `DOB_IMAGE_MAX_EDGE` | `1568` | sharp 缩放后最长边像素（小图不放大，EXIF 方向自动纠正） |
| `DOB_IMAGE_TARGET_BYTES` | `1258291` | 缩放/重编码后的目标体积上限（约 1.2MB），透明 PNG 保留透明，其余转 JPEG |
| `DOB_IMAGE_FETCH_TIMEOUT_MS` | `15000` | 拉取远程图片超时（仅允许 http/https，拒绝内网与回环地址） |
| `DOB_IMAGE_CACHE_MAX` | `32` | 图片 URI 缓存条数（按账号 + 归一化内容哈希，30 分钟过期） |
| `DOB_TIMEOUT_MS` | `300000` | 单次上游请求超时（毫秒） |
| `DOB_KEEPALIVE_MS` | `1800000` | 豆包登录态保活探测间隔（毫秒，`0` 关闭） |
| `DOB_LOG_LEVEL` | `info` | 日志级别：`debug` / `info` / `warn` / `error` |

---

## 常用命令与测试

```bash
npm start                 # 启动服务（node src/index.js）
npm run dev               # 开发模式热重启（node --watch src/index.js）
npm run doctor            # 自检：账号 / 登录态 / 积分 / 模型 / API Key / 用户
npm run models            # 列出当前可用模型与推理档位
npm run key               # 命令行快速生成一个 API Key
npm test                  # 运行全部单元测试与离线 HTTP 回归（node --test）
node cli/dob.js import-client # 从本机豆包工作客户端读取登录态（推荐，需先退出客户端释放 Cookies 锁）
node cli/dob.js login     # 旧版：从本机豆包客户端 CDP 调试端口导入凭证（备用）
```

---

## 目录结构

```text
doubao2api/
├── src/
│   ├── index.js              服务入口、首次初始化与账号保活
│   ├── server.js             HTTP 路由、鉴权与静态托管
│   ├── config.js             环境变量与运行配置加载
│   ├── trace.js              请求轨迹（环形缓冲 / 跨轮 diff / 脱敏预览）
│   ├── util.js               通用小工具（可取消 sleep、AbortError、Cookie 头拼接）
│   ├── auth/                 管理台会话、客户端登录态导入、CookieJar
│   ├── store/                原子 JSON 存储（用户、账号池、API Key、会话复用状态）
│   ├── protocols/            OpenAI Chat / Responses / Anthropic 协议适配（tool-retry.js 统一工具纠偏重试）
│   ├── upstream/             上游客户端、错误分类、并发信号量、SSE 解析与模型路由
│   └── translate/            请求拍平、响应/Token 估算、工具协议与图片抽取
├── public/                   纯原生静态管理台（HTML / CSS / ESM JS）
├── cli/dob.js                CLI 自检、模型查看、生 Key 与客户端登录态导入
├── deploy/                   systemd 服务单元与 Nginx 反代配置模板
├── docs/                     部署指南与界面截图
├── test/                     node:test 单元测试套件
├── Dockerfile                Node 22（bookworm-slim，glibc）容器镜像定义
└── docker-compose.yml        Compose 编排配置
```

---

## 文档导航

- 部署运维手册：[docs/DEPLOY.md](docs/DEPLOY.md)
- 图片输入设计：[docs/image-input-design.md](docs/image-input-design.md)

---

## 更新日志

### 2026-12-24（代码重构与清理）

- 抽取 `src/protocols/tool-retry.js`：统一三套协议的工具纠偏重试、内置工具拦截与非流式重试循环，删除各协议中逐份复制的状态机与提示词构造。
- 抽取 `src/util.js`：统一可取消 sleep、AbortError 构造与 Cookie 请求头拼接。
- 清理无引用的模块、导出与配置项（`magpie/cookie-import.mjs`、`adminPassword`、`legacyCookies`、`updateAccountCookies`、`todayUsage`、`describeImagesForPlan`、`session.js` 冗余导出、`loadConfigFile` / `saveConfigFile` 等），移除未使用的 import 与过时过程文档。
- 全量测试 169/169 通过，行为与接口保持不变。

### 2026-12-07（v0.4.x · 三协议 Tools / Function Calling 适配）
- **新增通用工具调用适配层**（`src/translate/tools.js`）：
  - 支持 OpenAI Chat（`tools` / `functions` / `tool_choice` → `tool_calls` + `finish_reason: "tool_calls"`）、Anthropic Messages（`tools` / `tool_choice` → `tool_use` + `stop_reason: "tool_use"`）与 OpenAI Responses（`tools` → `function_call` 输出项）三套协议的流式与非流式工具调用。
  - 实现流式 `<tool_call>` 前缀暂存状态机，避免标签碎片泄漏到正文，并支持多工具并行调用与多轮工具结果回传（`role: "tool"`、`tool_result`、`function_call_output`）。
  - 新增 `test/tools.test.js` 单元测试与离线 HTTP 回归（全部 78 个用例通过）。

### 2026-12-06（v0.4.x · 网关可靠性与多账号调度）
- **流式网关稳定性与缓存优化（PR #1）**：
  - 修复静态资源路由中的变量遮蔽问题，完善静态文件与 SPA 路由访问。
  - 改用 `res.once("close")` 精准检测客户端提前断开，并在会话预读与流转发阶段及时取消上游请求、释放账号并发槽；新增 SSE 写入背压等待（`drain`）。
  - 按 SSE 规范优化分帧解析，保留纯文本增量空格并兼容跨块 CRLF/CR 换行。
  - 模型列表新增 10 分钟进程内内存缓存与并发刷新合并，降低重复读盘与上游请求。
  - 新增离线 HTTP 网关与模型缓存回归测试（全部 70 个用例通过）。
- **多账号调度池、错误分级与容错**：
  - 上游错误统一分级（`auth` / `risk` / `rate` / `exhausted` / `transport` / `upstream`），新增按账号粒度并发信号量（`DOB_MAX_CONCURRENCY`）与首字前指数退避重试（`DOB_MAX_RETRIES`）。
  - 支持「积分优先 / 轮询调度 / 手动指定」多账号策略、首字前故障自动切号、豆包实时积分探测与账号状态恢复，管理台「账号」页同步联动。
- **响应优化与协议补齐**：
  - 收到 `SSE_REPLY_END (end_type=1)` 提前收尾并主动关闭上游连接，显著降低尾延迟；提取思考标题并透出至 `reasoning_content`。
  - 三套协议全部补齐 Token 估算，OpenAI Chat 支持 `stream_options.include_usage`。
  - 新增不注入办公人设的普通对话模型（`doubao-fast` / `doubao-expert`），支持 `x-doubao-conversation-id` 服务端多轮会话复用，并默认自动清理临时会话（`DOB_AUTO_DELETE_CONVERSATION`）。
- **前端界面与生产部署**：
  - 管理台重构为极简浅色界面并适配移动端；完善 Docker / Docker Compose、systemd、Nginx 反代模板及部署指南。

### 2026-11-14（v0.4.0）
- 新增多用户与角色权限系统（`admin` / `user`，scrypt 加盐密码哈希，无自助注册，改密或删号即时踢下线）。
- 豆包 App 扫码改为登录管理台后在「账号」页绑定；修复按本地时区统计每日调用量。

### 2026-11-13（v0.1.0 – v0.3.0）
- 零第三方依赖实现 OpenAI Chat、OpenAI Responses、Anthropic Messages 三套协议网关与流式转发。
- 支持豆包 App 网页扫码绑定、API Key 签发与每日额度控制、定时登录态保活及单页管理台（SPA）。

---

## 注意事项

- 本项目通过豆包客户端同款接口访问模型，**非官方 API**，调用会消耗对应豆包账号额度，请勿用于高频商业滥用或绑定企业敏感账号。
- 所有登录 Cookie、用户密码哈希与 API Key 哈希均保存在本地 `data/` 目录（已在 `.gitignore` 中排除），**切勿提交到公开仓库或外发**。
- 代码层面发现**上游接口不校验 `a_bogus` 签名**且需在轮询扫码时剔除 `passport_csrf*`、建会话时将 `last_message_index` 设为 `null`，如未来上游接口升级，可先运行 `npm run doctor` 排查。
