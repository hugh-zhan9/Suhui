# 溯洄服务器模式部署与 iOS 原生 App 使用指南

> 适用范围：纯后台服务器（`apps/server`）、Mac 桌面与后台双模式、原生 SwiftUI iOS App（`apps/ios`）

---

## 一、服务器模式部署（零 Electron、无桌面界面）

溯洄的独立服务器模式通过共享运行时核心运行，不依赖 Electron 或图形界面，默认使用单文件 **SQLite**（位于 `<data-dir>/suhui.db`），配置 `DB_CONN` 时自动切换 **Postgres**。

### 1. 常用环境变量

| 环境变量                    | 默认值               | 说明                                                                                 |
| :-------------------------- | :------------------- | :----------------------------------------------------------------------------------- |
| `SUHUI_HOST`                | `0.0.0.0`            | 监听地址                                                                             |
| `SUHUI_PORT`                | `41595`              | 监听端口                                                                             |
| `SUHUI_DATA_DIR`            | `./data`             | 数据目录（存放 `suhui.db`、`config.json`、`.secret-key` 与目录锁）                   |
| `SUHUI_LOG_DIR`             | `<data-dir>/logs`    | 日志目录（`main.log`、`refresh.log`）                                                |
| `SUHUI_PASSWORD`            | 空                   | 主登录密码（推荐配置，供 iOS 扫码或登录换取 90 天长期会话 Token）                    |
| `SUHUI_AUTH_TOKEN`          | 空                   | 静态 API Token（可选，供脚本/CLI/直连）                                              |
| `SUHUI_PUBLIC_URL`          | 自动探测局域网 IP    | 生成配对二维码时使用的对外访问地址（如 `https://rss.example.com` 或 Tailscale 地址） |
| `SUHUI_BONJOUR`             | `1`（开启）          | 是否广播局域网 Bonjour/mDNS 服务 `_suhui._tcp`（设为 `0` 关闭）                      |
| `SUHUI_REFRESH_INTERVAL_MS` | `1800000`（30 分钟） | 后台自动刷新周期；设为 `0` 关闭自动刷新                                              |
| `SUHUI_SECRET_KEY`          | 自动生成             | 翻译 API Key 加密主密钥（不填时自动在数据目录生成 `0600` 权限的 `.secret-key`）      |
| `DB_TYPE` / `DB_CONN`       | `sqlite`             | 留空默认 SQLite；填写 `DB_CONN`（与可选 `DB_USER`/`DB_PASSWORD`）即走 Postgres       |

> 建议部署到公网或局域网外访问时，务必配置 `SUHUI_PASSWORD`（和/或 `SUHUI_AUTH_TOKEN`），并在服务器前方使用 Caddy、Nginx 或 Tailscale Serve 提供 HTTPS。

### 2. 方式 A：纯 Node.js 直接运行（Linux / macOS 通用）

先构建零 Electron 的单文件服务端产物：

```bash
pnpm build:server
```

直接启动（示例开启密码鉴权）：

```bash
SUHUI_PASSWORD="your-strong-password" \
SUHUI_DATA_DIR="/path/to/suhui-data" \
node apps/server/dist/index.mjs --host 0.0.0.0 --port 41595
```

也支持直接运行 `pnpm start:server` 或查看参数说明：

```bash
node apps/server/dist/index.mjs --help
```

### 3. 方式 B：Docker Compose 部署（VPS / NAS 推荐）

仓库根目录已提供 [Dockerfile.server](../Dockerfile.server) 与 [docker-compose.server.yaml](../docker-compose.server.yaml)（镜像仅包含 Node 22 与 `better-sqlite3`/`pg`，不包含 Electron）。

在 `docker-compose.server.yaml` 中为 `suhui-server` 添加 `environment`（如 `SUHUI_PASSWORD`）后直接启动：

```bash
docker compose -f docker-compose.server.yaml up -d --build
```

验证健康检查：

```bash
curl http://127.0.0.1:41595/health
# {"ok":true}
```

### 4. 方式 C：把自己的 Mac 当作服务器（纯后台 / 桌面按需切换）

你有两种同样兼容 iOS 客户端的用法：

1. **Mac 纯后台常驻（不开桌面窗口）**：
   - 先执行 `pnpm build:server`
   - 复制并修改 [com.suhui.server.plist.example](../apps/server/deploy/com.suhui.server.plist.example) 到 `~/Library/LaunchAgents/com.suhui.server.plist`（填入本机路径及 `SUHUI_PASSWORD`）
   - 加载开机后台自启：
     ```bash
     launchctl load -w ~/Library/LaunchAgents/com.suhui.server.plist
     ```
2. **Mac 桌面客户端兼作服务器（随时开关窗口，服务不断线）**：
   - 正常打开 `溯洄.app`（与 `apps/server` 跑同一套 HTTP/SSE/鉴权协议），在桌面端开启「关闭窗口时最小化到菜单栏托盘」即可在关窗后继续为 iOS 提供服务。
   - **安全互斥提示**：若同一数据目录已被后台 `suhui-server` 占用，启动桌面端时会通过目录锁（`.suhui-server.lock`）自动拦截并弹窗提醒，防止 SQLite 双进程并发写入损库。

---

## 二、原生 SwiftUI iOS App 编译与真机运行

工程位于 `apps/ios/`，零第三方 SPM 依赖，支持 iOS 17+（iPhone & iPad）。

### 1. 在 Xcode 中打开并安装到真机

1. 如果本机此前将 `xcode-select` 指向了 CommandLineTools，先切回完整 Xcode（只需执行一次）：
   ```bash
   sudo xcode-select -s /Applications/Xcode.app/Contents/Developer
   ```
2. 打开 Xcode 工程：
   ```bash
   open apps/ios/Suhui.xcodeproj
   ```
   _(若修改了 `apps/ios/project.yml`，可用 `xcodegen generate --spec apps/ios/project.yml` 重新生成工程。)_
3. 在 Xcode 左侧选择 `Suhui` Target → **Signing & Capabilities** → 在 **Team** 下拉中选择你的 Apple ID 个人或开发者团队（如 Bundle Identifier 冲突，可将 `io.suhui.ios` 改成你的专属标识）。
4. 用数据线或无线调试连上 iPhone，顶部选择你的真机，点击 **Run (`⌘R`)** 即可安装。

### 2. 手机端连接服务器（支持免手打）

打开手机上的 **溯洄** App，提供三种连接方式：

1. **扫码一键配对（最推荐，零手打）**：
   - 终端直接启动 `suhui-server` 时会自动打印配对二维码（加 `--no-qr` 可关闭）；
   - 若服务端以 Docker / `launchd` 后台运行或使用桌面端托管，可在服务器本机浏览器打开 `http://127.0.0.1:41595/pair` 查看实时配对二维码（仅允许本机回环打开，一次性配对码 120 秒有效，扫码即失效并换取 90 天会话 Token）；
   - 点击 App 顶部的 **扫码一键连接**，或直接用 **iPhone 系统相机** 扫描二维码即可唤起溯洄并自动完成连接（部署在公网/反向代理后建议配置 `SUHUI_PUBLIC_URL`）。
2. **局域网自动发现（Bonjour / mDNS）**：
   - 手机与 Mac/NAS 在同一局域网时，连接页会自动列出 **附近的服务器（局域网）**；
   - 点击列表项自动填入地址：未开鉴权的内网服务直接一键连上，开了鉴权的服务只需输入密码即可。
3. **手动输入地址**：
   - 局域网 Mac/NAS：`http://<局域网IP>:41595`（已配置 `NSAllowsLocalNetworking`，支持局域网 HTTP）
   - 公网/Tailscale：`https://your-domain.example`
   - 点击 **检测服务器**，输入主密码（或切换 API Token）即可连接，会话 Token 安全保存在 iOS Keychain。

### 3. 日常自动化验收命令

- 运行纯 Swift 核心层单测（`SuhuiCore`）：
  ```bash
  DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer swift test --package-path apps/ios/SuhuiCore
  ```
- 运行 **Swift `SuhuiCore` 直连真实本地 `apps/server`** 跨进程端到端联调测试：
  ```bash
  bash apps/ios/scripts/test-live-server.sh
  ```
- 命令行验证 iOS Simulator 与真机 `arm64` 构建：
  ```bash
  DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer xcodebuild \
    -project apps/ios/Suhui.xcodeproj -scheme Suhui \
    -sdk iphoneos -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO build
  ```
