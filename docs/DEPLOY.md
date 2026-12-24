# doubao2api 服务器部署指南

本部署包为**纯净生产版本**，**不包含任何本地运行期数据（`data/`）与个人凭证**。运行时仅有一个第三方依赖 `sharp`（用于图片输入缩放/转码，提供预编译二进制），首次启动前需执行 `npm ci --omit=dev` 安装依赖（Docker 方式已在镜像构建阶段自动完成）。

---

## 1. 环境要求

- **操作系统**：Linux（Ubuntu / Debian 等带 glibc 的发行版，或自带 `libc6-compat` 的 Alpine）或 Windows Server
- **运行环境**（二选一）：
  - **直接运行**：Node.js **>= 20**（推荐 **Node.js 22 LTS**）
  - **容器运行**：Docker + Docker Compose
- **网络要求**：服务器需能正常访问 `https://www.doubao.com` 与 `https://accounts.doubao.com`（建议使用中国大陆网络环境）
- **单实例约束**：内部采用 JSON 文件 + 进程内缓存存储，**请仅运行单个进程实例**，勿使用 PM2 cluster 多进程模式。

---

## 2. 获取代码或上传部署包

### 方式 1：直接在服务器上 `git clone`（推荐）
```bash
git clone https://github.com/3412941994/doubao2api.git /opt/doubao2api
cd /opt/doubao2api
```

### 方式 2：使用打包归档上传（离线/无 Git 环境）

#### Linux 服务器（`.tar.gz`）
```bash
# 1. 本地上传到服务器（示例）
scp doubao2api-v0.4.0-deploy.tar.gz root@你的服务器IP:/opt/

# 2. 登录服务器并解压
ssh root@你的服务器IP
cd /opt
tar -xzf doubao2api-v0.4.0-deploy.tar.gz
cd /opt/doubao2api
```

#### Windows 服务器（`.zip`）
直接解压 `doubao2api-v0.4.0-deploy.zip` 到任意目录（例如 `C:\Services\doubao2api`）。

> 以上两种打包方式解压后，都需要在项目目录执行 `npm ci --omit=dev` 安装依赖（`sharp`）。若服务器离线，请在打包时把已安装好的 `node_modules` 一并带入。

---

## 3. 启动服务（三种方式任选其一）

### 方式 A：Docker Compose（推荐）

```bash
cd /opt/doubao2api

# 构建并后台启动
docker compose up -d --build

# 查看首次启动日志（获取自动生成的 admin 初始密码与默认 API Key）
docker compose logs -f
```

> 运行期数据会自动持久化到当前目录的 `./data` 中，重建容器不会丢失账号与 Key。

### 方式 B：Linux `systemd` 常驻托管（最轻量）

1. 确认服务器已安装 Node.js >= 20，并安装依赖：
   ```bash
   node -v
   which node   # 如不是 /usr/bin/node，请修改 service 文件中的 ExecStart 路径
   cd /opt/doubao2api && npm ci --omit=dev
   ```
2. 安装并启动服务：
   ```bash
   cp /opt/doubao2api/deploy/doubao2api.service /etc/systemd/system/doubao2api.service
   systemctl daemon-reload
   systemctl enable --now doubao2api
   ```
3. 查看首次启动日志（获取 `admin` 初始密码）：
   ```bash
   journalctl -u doubao2api -n 50 --no-pager
   ```
4. 常用管理命令：
   ```bash
   systemctl status doubao2api    # 查看状态
   systemctl restart doubao2api   # 重启服务
   journalctl -u doubao2api -f    # 实时查看日志
   ```

> 默认 `doubao2api.service` 监听 `127.0.0.1:8787`（推荐配合 Nginx/Caddy 反代提供 HTTPS）。如想直接用 `IP:8787` 访问，将 service 文件中的 `DOB_HOST=127.0.0.1` 改为 `DOB_HOST=0.0.0.0` 并放行防火墙 8787 端口，然后 `systemctl daemon-reload && systemctl restart doubao2api`。

### 方式 C：直接命令行运行（快速测试 / Windows 服务器）

```bash
# 首次需先安装依赖
npm ci --omit=dev

# Linux / macOS
DOB_HOST=0.0.0.0 DOB_PORT=8787 node src/index.js
```

```powershell
# Windows PowerShell
$env:DOB_HOST="0.0.0.0"; $env:DOB_PORT="8787"; node src/index.js
```

---

## 4. 首次初始化配置

### 第一步：保存初始管理员密码
首次启动时，服务会自动创建 `data/` 目录与 `admin` 管理员账号，并在终端日志打印一次性密码：

```text
  ┌──────────────────────────────────────────────┐
  │  已创建管理员账号（仅显示这一次，请立即保存） │
  ├──────────────────────────────────────────────┤
  │  用户名: admin                              │
  │  密  码: xxxxxxxxxxxxxx                     │
  └──────────────────────────────────────────────┘
```

### 第二步：登录管理台并扫码绑定豆包账号
1. 浏览器访问 `http://你的域名或IP:8787/`，使用 `admin` 和上一步的密码登录。
2. 进入左侧 **「账号」** 页面 → 点击右上角 **「扫码绑定」**。
3. 打开手机 **豆包 App** → 对话 → 右下角 **+** → **扫一扫** → 确认登录。
4. 绑定成功后，凭证会自动保存到服务器 `data/accounts.json`。

### 第三步：生成 API Key 并自检
1. 进入 **「API Key」** 页面 → 点击 **「生成新 Key」**，立即复制保存（明文仅显示一次）。
2. 在服务器上运行自检，确认全部 `[ok]`：
   ```bash
   # 直接部署
   node cli/dob.js doctor

   # Docker 部署
   docker exec -it doubao2api node cli/dob.js doctor
   ```
3. 健康检查接口：
   ```bash
   curl -s http://127.0.0.1:8787/health
   # 返回: {"ok":true,"service":"doubao2api","version":"0.4.0"}
   ```

### 第四步：测试调用
```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer 你的API_Key" \
  -H "Content-Type: application/json" \
  -d '{"model":"person-deepseek-v4-1-flash-261017","messages":[{"role":"user","content":"你好"}],"stream":true}'
```

---

## 5. Nginx 反向代理与 HTTPS（公网部署强烈推荐）

公网访问强烈建议通过 Nginx 或 Caddy 套一层 HTTPS，**切记关闭代理缓冲（`proxy_buffering off`）并拉长超时（`300s`）**，否则流式输出会卡顿或中断。

部署包已附带完整配置模板：[deploy/nginx.conf.example](../deploy/nginx.conf.example)：

```bash
cp /opt/doubao2api/deploy/nginx.conf.example /etc/nginx/conf.d/doubao2api.conf
# 编辑修改 server_name 为你的真实域名
nginx -t && systemctl reload nginx

# 如使用 Let's Encrypt 免费证书
certbot --nginx -d api.example.com
```

---

## 6. 环境变量配置速查

优先级：**环境变量 > `data/config.json` > 默认值**

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `DOB_HOST` | `127.0.0.1` | 监听地址；容器或直接公网访问设为 `0.0.0.0` |
| `DOB_PORT` | `8787` | 监听端口 |
| `DOB_DATA_DIR` | `./data` | 运行期数据目录路径 |
| `DOB_DEFAULT_MODEL` | `person-deepseek-v4-1-flash-261017` | 请求未指定模型时的默认模型 |
| `DOB_REASONING` | `5` | 默认推理档位（自动对齐模型合法档位） |
| `DOB_AUTO_DELETE_CONVERSATION` | `true` | 对话结束后自动清理豆包侧临时会话，避免污染豆包工作记录 |
| `DOB_MAX_CONCURRENCY` | `1` | 单账号最大并发数（按账号粒度限流，避免触发风控） |
| `DOB_MAX_RETRIES` | `2` | 频控/网络抖动在首字前的最大指数退避重试次数 |
| `DOB_TIMEOUT_MS` | `300000` | 单次上游请求超时（毫秒） |
| `DOB_KEEPALIVE_MS` | `1800000` | 豆包登录态保活检测间隔（毫秒，`0` 关闭） |
| `DOB_LOG_LEVEL` | `info` | 日志级别：`debug` / `info` / `warn` / `error` |

---

## 7. 备份、升级与常见问题

### 数据备份与升级
- 所有状态全部在 `data/` 目录下（`users.json`、`accounts.json`、`apikeys.json`、`config.json`）。
- **无损升级**：保留原有的 `data/` 目录，替换 `src/`、`public/`、`cli/`、`package.json` 后重启服务即可。
- **权限加固**（Linux）：建议限制数据目录仅属主可读写：
  ```bash
  chmod 700 /opt/doubao2api/data
  ```

### 常见问题
1. **忘记管理员密码**：删除 `data/users.json` 并重启服务，终端会重新创建 `admin` 并打印新密码（已绑定的豆包账号和 API Key 不受影响）。
2. **重启后网页需要重新登录**：管理台登录会话存放在内存中，重启服务后重新输入用户名密码登录即可；已生成的 API Key 和豆包绑定态持久化在磁盘，不受重启影响。
3. **流式回复卡顿或 504 超时**：检查反代配置是否开启了 `proxy_buffering off;` 以及 `proxy_read_timeout 300s;`。
4. **豆包登录态失效**：管理台「账号」页会提示异常，重新用豆包 App 扫码绑定一次即可恢复。
5. **海外服务器访问异常**：豆包接口对国内网络最稳定，如海外机房出现连接超时或风控，建议部署在国内节点。
