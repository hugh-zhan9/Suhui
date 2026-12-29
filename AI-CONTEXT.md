# AI-CONTEXT.md

> 单一事实源（Single Source of Truth）
> 最后更新时间：2026-12-29（iOS 翻译后台续跑与断点恢复；此前 2026-12-28：X `For You` 与同账号 `Following`/`Bookmarks`/`List` 及公开 `@博主` 双向去重、iOS 汇总视图 X 同推文折叠与本地跨源已读联动，以及桌面端与 iOS 端视频下载保存支持）

## 上下文委派策略

本仓库所有 AI 规则统一维护在 `AI-CONTEXT.md`。  
`AGENTS.md`、`GEMINI.md`、`CLAUDE.md` 仅作为指针文件，不维护独立规则。

## 当前仓库真实状态（代码层）

### 1) 端与工作区

- Desktop：`apps/desktop`（Electron 桌面端）
- Server：`apps/server`（`@suhui/server`，纯 Node.js 无界面独立后台服务器，Docker / macOS `launchd` 部署）
- iOS：`apps/ios`（原生 SwiftUI iOS 17+ App + `SuhuiCore` Swift Package，由 `project.yml` + `xcodegen` 维护 `Suhui.xcodeproj`）
- CLI：`apps/cli`
- 已移除：`apps/mobile`、`apps/ssr`
- `pnpm-workspace.yaml` 包含 `apps/cli`、`apps/desktop`、`apps/server`、`packages/**/*`、`apps/desktop/layer/*`

### 2) 产品目标

- 目标：**Desktop 端完全本地 RSS 阅读器（溯洄 / Suhui）**
- 当前已扩展：运行中的 Desktop app 可对外托管远程浏览器访问入口（LAN / VPN 内 `IP + 端口`）
- 已明确剔除：会员/计费、登录强依赖、在线 AI 主链路依赖

### 3) 本地数据面

- 主数据面：主进程**双方言** Postgres / SQLite（`pg` / `better-sqlite3` + Drizzle）
  - 入口：`apps/desktop/layer/main/src/manager/db.ts`
  - 初始化：`apps/desktop/layer/main/src/manager/bootstrap.ts`
  - 方言解析：`manager/db-config.ts` 的 `resolveDbType`——`DB_TYPE` 显式优先，
    否则**只要存在 `DB_CONN` 就按 Postgres**（既有安装不被静默切库），全新安装默认 SQLite
  - SQLite 默认库文件：`app.getPath("userData")/suhui.db`
- **表对象随方言重绑**（关键约束）：`packages/internal/database/src/schemas/index.ts`
  用 `export let` + `onRuntimeDbTypeChange` 实时绑定切换 28 张表。
  drizzle 的值编解码（boolean ↔ 0/1、JSON ↔ 文本）挂在**列对象**上，
  拿 Postgres 的表去查 SQLite 会报
  `SQLite3 can only bind numbers, strings, bigints, buffers, and null`。
  唯一切换点是 `setRuntimeDbType`；主进程在 `runInit` 首个 await 前设定，渲染层在
  `db.desktop.ts` 解析方言后设定。**不要用 Proxy 转发**——drizzle 的 `is()` 判定会失败并无限递归
- 迁移：Postgres 用 `db.main.ts` 内硬编码 DDL 数组；SQLite 用
  `src/drizzle/sqlite-baseline.ts`（由 `scripts/generate-sqlite-baseline.mjs` 从单一基线编译，
  打包后 `.sql` 不可读）＋ `__suhui_migrations` 账本保证幂等
- `schemas/sqlite.ts` 由 `scripts/generate-sqlite-schema.mjs` 从 `postgres.ts` 机械生成，
  不要手改；两套 schema 逐列产出相同 JS 类型（`dialect-type-parity.test-d.ts` 钉住）
- 双向转换：`application/db-conversion/service.ts`，走 `.suhui-backup` 格式
  （导出 → 切库 → replace 恢复），非破坏性，源库始终保留；
  UI 在 设置 → 数据 → 数据库，转换期间该区块阻塞
- 原生模块：只有 `better-sqlite3` 惰性 `createRequire`；**drizzle 的 sqlite 驱动必须静态导入**
  （打包后 asar 里没有 `node_modules/drizzle-orm`）
- 渲染层 DB：`packages/internal/database/src/db.desktop.ts`
  - IPC SQL 代理（`db.executeRawSql`），按 `db.getDialect()` 选 `sqlite-proxy` 或 `pg-proxy`
- 兼容迁移：保留 `migrateFromIndexedDB()`，用于历史 IndexedDB -> 主库

### 4) 启动与构建（当前可用）

- 开发启动：`pnpm --filter suhui dev:electron`
- 预览启动：`pnpm --filter suhui start`
- 打包：`pnpm --filter suhui build:electron`  
  无签名打包：`pnpm --filter suhui build:electron:unsigned`
- 无签名产物根目录：`/tmp/suhui-forge-out`  
  定义在 `apps/desktop/scripts/forge-ignore.ts` 的 `unsignedForgeOutputRoot`，仅在 `FOLO_NO_SIGN=1` 时作为 forge `outDir` 生效
  - `make` 流程产物：`/tmp/suhui-forge-out/make`（darwin makers 为 `MakerZIP` + `MakerDMG`）
  - `package` 流程产物：`/tmp/suhui-forge-out/溯洄-darwin-<arch>/溯洄.app`

#### 本机安装（macOS，日常验证用这个）

- 一条命令：`pnpm install:macos-local`（等价于 `bash scripts/install-macos-local.sh`）
- 脚本按序执行，任一步失败会打印 `step:` 与产物诊断：
  1. 退出正在运行的 `溯洄`（AppleScript quit -> TERM -> 15s 后 `kill -9`）
  2. `pnpm --filter suhui build:electron-vite`
  3. `FOLO_NO_SIGN=1` 下跑 forge `package`（只 package，不出 DMG）
  4. `ditto` 到临时路径 -> `codesign --force --deep --sign -` -> `xattr -dr com.apple.quarantine`
  5. 原子替换 `/Applications/溯洄.app`；替换失败会把旧 bundle 移回原位
  6. 构建 `@suhui/cli` 并把 `suhui` 软链到 `~/.local/bin`
  7. `open` 新安装的 app
- 可用环境变量：
  - `SUHUI_INSTALL_ARCH`：`arm64` / `x64`，默认取 `uname -m`
  - `SUHUI_CLI_BIN_DIR`：CLI 软链目录，默认 `~/.local/bin`
- macOS 上的 Ad-hoc 签名已自动化，不需要手动补签：
  - forge `postPackage` 钩子在 `platform === "darwin" && FOLO_NO_SIGN=1` 时签名产物（`apps/desktop/scripts/packaging/adhoc-sign.ts`）
  - `install-macos-local.sh` 在 `ditto` 之后再签一次，确保安装到 `/Applications` 的 bundle 自身有效

### 5) 远程浏览器访问（当前已落地）

- 形态：不是独立 web 产品，而是 Electron main 内嵌 remote HTTP server + renderer remote entry
- 访问方式：运行中的 app 通过 `IP + 端口` 对 LAN / VPN 暴露浏览器访问入口
- 单一真相源：
  - 持久化真相：本地 Postgres
  - 写入协调者：Electron main process
  - 桌面端与远程浏览器端都是客户端，不允许远程端直接写库
- 当前主进程 remote 能力：
  - 健康与状态：`/health`、`/status`
  - 事件流：`/events`（SSE）
  - 订阅：`GET/POST/PATCH/DELETE /api/subscriptions`
  - 条目：`GET /api/entries`、`GET /api/entries/:id`
  - 未读：`GET /api/unread`
  - 读状态：`POST /api/entries/read`（支持 `read=true/false`）
  - 刷新：`POST /api/feeds/:feedId/refresh`、`POST /api/feeds/refresh-all`
- 当前远程浏览器端能力：
  - 订阅列表与未读数
  - 条目列表与详情阅读
  - `Unread only`
  - `Mark read / Mark unread`
  - `Prev / Next`
  - 读完自动前进
  - 作者、原文链接、时间等基础元信息展示
  - 列表排序：`Newest / Oldest / Unread First`
  - 订阅新增、删除、编辑（`title / category / view`）
  - 断线提示、重试同步、最近同步时间、当前阅读上下文显示
- 当前边界：
  - 远程端已适合“阅读 + 轻量订阅管理”
  - 设置页、导入导出、批量管理与更多 Electron 专属能力映射仍未完成
  - 远程端仍是独立轻量实现，不是桌面 renderer 的完全等价复用层

### 5.1) 独立纯后台服务器模式与原生 iOS 端（2026-12-16 已落地）

- **零 Electron 运行时解耦**：`apps/desktop/layer/main/src/runtime/` 抽象 `MainRuntime`（路径、配置、AES-256-GCM 密钥加密、抓源与翻译 fetch、日志、事件广播、PDF 导出）；核心 `application/*`、`remote/*`、`manager/db.ts`、`manager/feed-refresh.ts`、`ipc/services/feed-fetch.ts`、`lib/store.ts`、`logger.ts` 均已零 `electron` 依赖，由 `server-no-electron.test.ts` 与 `apps/server/build.mjs` `forbid-electron` 门禁双重守住。
- **纯后台服务器（`apps/server`）**：通过 `pnpm build:server` 打包为自包含纯 Node ESM 单文件 `apps/server/dist/index.mjs`（仅 external `better-sqlite3`、`pg`）；默认单文件 SQLite，配置 `DB_CONN` 切 Postgres；内置定时自动刷新、数据目录互斥锁（`.suhui-server.lock`，防止桌面端与后台服务双写同一 SQLite）、`SIGINT`/`SIGTERM` 优雅退出；配套 `Dockerfile.server`、`docker-compose.server.yaml` 与 macOS `launchd` 模板。
- **单用户鉴权、扫码配对、Bonjour 与全量远程 API（`remote/auth.ts` + `remote/qr.ts` + `remote/bonjour.ts` + `remote/manager.ts`）**：
  - 同时支持 `SUHUI_PASSWORD`（`POST /api/auth/login` 签发 90 天 `shs_` Bearer 会话，仅持久化 SHA-256 hash，带防爆破限流与 `POST /api/auth/logout`）、`SUHUI_AUTH_TOKEN` 静态 Token、一次性 60s SSE Ticket（`POST /api/auth/sse-ticket`），以及一次性 120s 配对码（`POST /api/auth/pair/create`、`POST /api/auth/pair/claim`、仅限本机回环访问的 `GET /pair` 二维码页与 CLI 终端二维码，支持 `SUHUI_PUBLIC_URL` 与 `--no-qr`）；自动广播局域网 Bonjour/mDNS 服务 `_suhui._tcp`（`SUHUI_BONJOUR=0` 可关闭）；未配置鉴权时保持向后兼容，但翻译路由强制要求鉴权或本机直连。
  - 新增远程接口：`GET /api/search`（双方言全文搜索）、`GET /api/annotations`（笔记高亮汇总）、`POST /api/feeds/:feedId/history`（历史补全）、`GET/PUT /api/translation/config`、`POST /api/translation/test|selection`、`GET/POST /api/entries/:id/translation`（含 SSE `translation.progress` 逐段推送与 `getPersistedTranslation` 只读恢复）、`GET /api/sync/delta`、`POST /api/sync/read-states`、`POST /api/sync/batch-content`（零 DDL 离线增量同步），并将 `PATCH /api/notes/:id` 乐观锁冲突规范映射为 HTTP `409 NOTE_CONFLICT`。
- **原生 SwiftUI iOS App（`apps/ios`）**：零第三方 SPM 依赖（iOS 17+，支持 iPhone & iPad，应用图标复用桌面端 `apps/desktop/resources/icon.icns`）。
  - `apps/ios/SuhuiCore`：Swift Package，含全量 `SuhuiAPIClient`（含 `PairingPayload` 解析与 `claimPairingCode`）、`LocalServerBrowser`（`NWBrowser` 局域网 `_suhui._tcp` 自动发现）、流式 `SSEClient`、`KeychainCredentialsStore`、原生 `SQLite3` 离线库与 Outbox 队列、`ImageDiskCache`、与桌面端同口径的 `HighlightAnchor` 及 `SyncEngine`；配套 `apps/ios/scripts/test-live-server.sh` 真实跨进程联调。
  - `apps/ios/SuhuiApp`：通过 `apps/ios/project.yml` + `xcodegen` 生成 `Suhui.xcodeproj`；涵盖扫码一键配对（`AVFoundation` + 系统相机 `suhui://pair` 唤起）、局域网服务器自动发现与手动鉴权、订阅分类管理、文章列表手势、定制混合原生阅读器（桌面同款深色清洗、原生编辑菜单划词高亮/划词翻译/记笔记、渐进式双语/仅译文无抖动插入、离线图片 `suhui-image://` 协议加载、图片放大与 Safari 原文）、稍后读队列、笔记高亮汇总、在线/离线双模搜索、离线缓存与翻译配置管理及 `BGAppRefreshTask`。
- 部署与运行指南见：[docs/server-and-ios-guide.md](docs/server-and-ios-guide.md)。

### 5.2) 双机 Hub / Replica 跨方言异步同步与 iOS 局域网无感切换（2026-12-26 已落地）

- **星型双机异步同步（SQLite Hub ↔ Postgres Replica）**：支持在设置 →「多设备同步」配置本机角色为 `standalone` / `hub` / `replica`（`apps/desktop/layer/main/src/application/sync/{replica-config,sync-entities,sync-journal,sync-bridge,replica-push-applier,replica-coordinator,sync-events}.ts`，零 `electron` 依赖）。
  - **双方言底座**：新增 `sync_change_log`（变更指针日志）、`replica_outbox`（副本持久化 FIFO 队列）、`sync_peer_state`（集群 ID / `hubEpoch` / 序号水位），并补齐 `entries.read_updated_at` / `local_synced_at`、`collections/subscriptions/lists/entry_tags/content_cluster_exclusions` 的 `updated_at` 与 `reading_queue/entry_tags/content_cluster_exclusions` 的软删 `deleted_at` 墓碑（SQLite 迁移 `0004_sync_foundation.sql` + Postgres `db.main.ts` 同步更新）；已移除旧版 Git 同步原型（`manager/sync*.ts`、`git-runner.ts`、`sync-proxy.ts`）。
  - **全写路径收口与防回声**：渲染层残留的直连 SQL 写操作统一经 Main IPC 收口，数据库写服务通过 `packages/internal/database/src/services/internal/write.ts` 的 `writeRows` 统一录制（`standalone` 零开销直通，`hub` 事务内记 `sync_change_log`，`replica` 事务内写 `replica_outbox`，同步回放走 `runWithoutSyncRecording` 防回声）；定时刷新与批量已读跳过未变更记录减少带宽消耗。
  - **全表冲突语义**：复用现有 Remote HTTP + 共享静态 Token（支持环境变量 `SUHUI_AUTH_TOKEN` 或系统钥匙串加密保存）新增 `/api/replica/handshake|push|changes` 与 SSE `replica.changed`；支持已读 ↔ 未读 LWW、并发改笔记生成 `[同步冲突副本]`（多次离线修改合并防多副本）、生词按 `(lang, lemma)` 归一与 FSRS 幂等复习事件重放、译文与 `readabilityContent` 联合同步、术语表按条目合并、X 推文与 `x_entry_replies` 同步及 `.suhui-backup` 基准备份跨方言导出/恢复（`replace` 继承 `syncBaseline`，`hub` 恢复递增 `hubEpoch`，`replica` 拒绝 `merge`）。副本禁用本地定时抓源，手动刷源/补历史/抓 X 热评与引用文/翻译默认在线代理至主机（本机配了翻译 Key 时离线亦可本地翻译并回传缓存）。
- **iOS 局域网无感切换防呆**：A/B 共用同一个集群 `serverId` 与静态 Token，`/api/capabilities` 新增物理节点 `nodeId` 与 `replicaLagMs`，`/api/sync/delta` 覆盖 `localSyncedAt >= since` 并携带 `readUpdatedAt`，`/api/sync/read-states` 返回 `readUpdatedAt`，副本追赶期缺失条目返回 HTTP `503 REPLICA_CATCHING_UP` 自动重试；`SuhuiCore`（`SQLiteStore` / `SyncEngine` / `AppState`）按 `nodeId` 维护增量游标并用 `read_updated_at` 防止短暂断联时的旧副本回退已读状态。
- **多节点自动选主容灾与无损回切（2026-12-27 已落地）**：`StoredReplicaSyncConfig` 支持 `failoverEnabled` 与按优先级排序的 `hubCandidates`（`application/sync/failover-elector.ts`），新增 `GET /api/cluster/status` 与 `POST /api/replica/handover`；Replica 镜像 `sync_change_log` 并在 `sync_peer_state` 记录 `epoch:<N>` 精确分叉水位（零 DDL），主失联超时后按 `(hubEpoch, seq, rank)` 全序确定性晋升（含 3+ 候选单机断网孤岛保护与系统休眠时钟跳变保护），所有副本免重导 `.suhui-backup` 自动按分叉点回卷续接，旧主恢复后先高世代围栏降级追平再通过 `handover` 零丢数据优雅回切。

### 6) Release 规则（Desktop）

- 当前仓库已移除 GitHub Actions 自动构建/发布 workflow（`.github/workflows` 为空）
- 发布与安装验证以本地构建流程为准：
  - 出安装包：`pnpm --filter suhui build:electron:unsigned`
  - 装到本机验证：`pnpm install:macos-local`
- 历史 CI 发布规则与 release 编排保留在 `docs/AI_CHANGELOG.md` 作为演进记录，不再作为当前执行基线

## 本地 RSS 主链路（已落地）

### 1) 订阅

- 新增订阅优先走 IPC：`db.addFeed`
- 主进程抓取：Electron `session.defaultSession.fetch`（`ipc/services/feed-fetch.ts`，手动跟随重定向）
- 解析：本地 XML 解析（`rss-parser.ts` 保持零依赖，不引入 `linkedom`）
- 去重：先按归一 feed URL 精确判定（`rsshub://` 保留 query、`sitescrape:` 保留前缀），未命中时仅对同站点同目录下的标准订阅源别名（如 `/atom.xml` 与 `/rss.xml`）复用身份；不同 `rsshub://` 路由、`sitescrape:` 源以及同站不同子目录/分类源互不覆盖（`rss-dedup.ts`）
- 入库：`feeds/subscriptions/entries`（本地）
- 重新添加命中已有订阅时，也要先验证本次地址，再用解析后的订阅源地址去重；保留旧 feed ID，更新为验证通过的 URL，并补入预览中的缺失文章。写入与刷新共用 feed 串行协调器，已有文章（含软删除）不覆盖。修复 `senjianlu.com/rss.xml` 被旧 `atom.xml` 替换，以及 CodeSky 正常 `/feed` 被旧的 404 `/feed/` 替换、添加返回 0 篇文章的问题（2026-09-15，尚未安装）。
- 报错订阅的错误图标与右键菜单提供「重新查找订阅源」，通过 `db.repairFeed` 显式执行。先检查站点地址再尝试站点根路径，保留博客子域与子目录；只接受验证过且有文章的 RSS/Atom，不回退网页抓取。成功后保留 feed ID，事务更新地址、清除错误并补入缺失文章，按 GUID/ID 和文章 URL 保留已读与软删除记录；失败保持原订阅。RSSHub 使用地址编辑/外部实例设置修复，普通刷新仍禁止自动发现（2026-09-15，尚未安装）。

#### 网页地址订阅（自动发现 + 页面生成）

- 入口不变：仍是 `db.previewFeed` / `db.addFeed`，用户可直接填网页地址
- 判定顺序在 `ipc/services/feed-source-resolver.ts`：
  1. 先按订阅源文档解析；成功即 `source=direct`，存库地址保持用户输入（`rsshub://` 因此不会被写成实例地址）
  2. 解析失败且响应是 HTML 时做自动发现（`feed-discovery.ts`）：`link rel=alternate` -> 平台硬规则 -> 页面内订阅链接 -> generator 默认路径 -> 通用路径兜底；候选必须真实抓取并解析出条目才算命中，命中后存库地址改为发现到的订阅源地址
  3. 仍无订阅源时按文章列表抓取页面（`site-scrape.ts`），存库地址为 `sitescrape:<页面地址>`
  4. 以上都不成立时抛 `FEED_DISCOVERY_FAILED`，renderer 映射为「该网页没有可用的订阅源」

#### 陈旧订阅源与订阅前选择

- 发现到订阅源后会用同一份已抓取的 HTML 做一次陈旧判定（`feed-staleness.ts`，不额外发请求）
- 判定为陈旧需同时满足：页面最新文章比订阅源最新条目新 30 天以上，且页面最近 3 篇都不在订阅源里（按路径比对，忽略 host 与 query，兼容换域名与 `?utm_source=rss`）
- 陈旧且页面可抓取时，默认来源改为页面抓取，并把停更的订阅源作为备选项放进 `sourceOptions`
- `previewFeed` 返回 `sourceOptions = { active, alternatives, staleLagDays? }`；`alternatives` 非空时 `FeedSourcePicker` 才出现，用户可在订阅前切换
- 切换的实现是重新预览另一个地址；`followMutation` 始终提交 `feed.url`，因此预览与落库不会不一致

#### 边界与约束

- 候选探测有上限：最多 8 个候选、每个 8s 超时、最多 3 次跳转，整个探测阶段另有 20s 总预算（`DISCOVERY_BUDGET_MS`）
- 候选地址必须是公网地址，或与页面同 host；页面不得把主进程请求指向 loopback / 内网 / 链路本地地址（`isPrivateNetworkHost`）
- 发现与抓取只用于订阅流程。刷新既有订阅时 `allowDiscovery: false`，订阅源地址开始返回网页时必须继续报错，不得改用网页内容
- 输入被改写过的地址（`rsshub://` 解析成实例地址）不做发现，避免把实例地址或 `sitescrape:` 落库
- 发现与抓取以 `fetchResult.finalUrl` 为基准，相对链接和抓取目标都按跳转后的地址解析
- HTML 解析统一用 canvas-free 的 `linkedom/worker`（与 OPML、readability 一致），由 `feed-discovery-no-canvas.test.ts` 约束
- 页面抓取是全自动的，但设有置信度门槛（条目数、日期覆盖率、路径一致性、标题质量）；不达标时明确失败，不把导航链接当文章入库
- 被同一组多个链接共用的容器不提供日期与摘要：列表容器上的单个日期不得分给整组链接
- 日期只接受明确到某一天的写法；`2026`、`2026-05`、`1.2.2026` 一律拒绝。纯日期统一归一到 UTC 零点，带时间的时间戳保留原始偏移
- 抓取不给缺失发布时间兜底，`publishedAt` 缺失即为 0，与「不使用 `Date.now()` 伪装最新发布」口径一致
- `sitescrape:` 源刷新时重新抓取页面；去重键按抓取目标归一（`rss-dedup.ts`），不与站点真实订阅源冲突
- `sitescrape:` 源只有本应用能消费，导出 OPML 后其他阅读器无法订阅

### 2) 条目读取与刷新

- 列表/详情：`entrySyncServices.fetchEntries/fetchEntryDetail` 本地化
- 刷新：`db.refreshFeed` 本地拉取并写库
- 刷新去重：稳定条目 ID（`feedId + guid/url/title+publishedAt`）
- 刷新保留读状态：同身份条目继承既有 `read`
- RSS 日期支持站点本地化的 `7 月 15 日，2026` 写法，纯日期归一到 UTC 零点并拒绝日历溢出；旧版本将这类日期保存为 0，更新后刷新订阅会沿原 GUID/ID 修正，避免最新 RSS 文章排到历史文章之后。

#### 订阅历史文章自动补全（2026-09-15）

- Desktop 单个 Articles 订阅在本地分页耗尽后，用户继续向下滚动会自动补入网站历史文章；短列表支持向下滚轮触发，初次进入不自动抓取。每批最多 10 篇正文、4 个列表页。
- 入口 `db.loadFeedHistory`，归属 `application/feed/history-service.ts`，复用 `site-scrape` 与 Readability。只沿站点实际提供的同源分页/归档链接，公网 DNS 与连接地址绑定，逐跳校验，无浏览器 Cookie；每页 15 秒、2 MiB、最多 3 次跳转。
- 原 RSS 地址不变；历史分支只插入缺失 URL，包含软删除在内的已有行不覆盖。历史 ID 带 `local_history_` 前缀，后续 RSS 仅对此类条目增加 URL 身份复用，普通不同 GUID 的 RSS 条目不因此合并。两个 RSS 刷新路径与历史写入共用 feed 串行协调器。
- 成功后重查列表并保留滚动位置；失败停止自动请求、显示可复制原因和显式重试。切换订阅忽略旧响应；切回后即使零新增也同步已提交文章。
- 临时扫描进度只在主进程内存中保存，最多 32 个订阅、每订阅 100 个列表页；重启/切库后重扫并按已有 URL 跳过。没有新增表、迁移或 Remote HTTP 路由。不保证静态列表不可识别的站点全量补齐。
- 设计与验证：[订阅历史文章补全](docs/loopx/design/2026-09-15-feed-history/概要设计.md)。代码已实现，未替换本机安装应用。

### 3) 已读/未读

- 已读事件统一：点击/滚动/激活统一走 `markRead(entryId)`
- 订阅右键动作双态：
  - 有未读 -> 全部已读
  - 全已读 -> 全部未读
- 批量读状态后会失效 `queryKey=["entries"]`，保证 `仅显示未读` 立即刷新

### 4) 未读计数口径

- `All/Articles` 未读数按“当前有效订阅来源”聚合统计
- 不再直接依赖 `entryIdByView[All]`，避免陈旧来源导致虚高
- Desktop 的 `UnreadService.getUnreadAll` 直接从数据库文章按来源聚合，统计未删除且 `read IS NOT TRUE` 的记录，过滤失效订阅并补齐零计数；列表成员按文章去重。侧栏、分类与视图徽章读取 unread store，不依赖已加载文章，避免必须点开订阅才显示。启动、刷新完成及批量读状态变更后校准，查询期间的会话读状态变更保留（2026-09-15，尚未安装）。

### 5) 深色正文可读性（2026-09-15）

- HTML 阅读区在深色模式下使用副本清理源站内联文字/背景颜色与低透明度效果，再通过阅读区局部 CSS 统一正文和链接颜色；切回浅色恢复原树，缓存内容不改写。
- 代码、SVG、数学与媒体子树保留自身样式；覆盖黑字、白底块及 `!important`。已通过明暗切换回归和隔离 Electron 实际渲染验证，尚未安装到本机应用。

## 外部 RSSHub 模式（当前）

### 1) 已完成

- 已移除内嵌 RSSHub 运行时与 Lite/Official 模式
- `rsshub://` 与 `https://rsshub.app/...` 订阅统一改写为外部 RSSHub 实例地址
- 未配置外部 RSSHub 时抛 `RSSHUB_EXTERNAL_UNCONFIGURED`，前端弹出配置引导
- 可选择使用官方默认 `https://rsshub.app` 作为外部实例地址
- 设置页与 RSSHub 子页面统一为“外部 RSSHub 配置”

### 2) 当前边界

- 依赖外部 RSSHub 实例可用性；`rsshub.app` 公共实例可能限流/403
- 无内置运行时，不再提供 Lite 白名单/本地控制台/运行状态

## 最近关键修复（issue 27-34）

- Tab 切换空列表：清空路由残留 + 归一化 pending feedId
- 新增订阅后重复（9 -> 18）：多层去重（参数/查询结果/最终 IDs）
- 刷新后读状态回退：刷新链路保留 `read`
- All 样式与 Articles 对齐
- 标题未读数与 Tab 未读数口径统一
- 右键“全部已读/全部未读”双态动作
- 批量改读状态后 `unreadOnly` 列表自动刷新
- All 未读虚高修复（按有效来源聚合）
- 移除设置中无关的“列表”菜单及其相关模块（发行前精简）
- 无签名构建后增加 Ad-hoc 自签名步骤，修复 macOS 26（M5）上 `SIGKILL (Code Signature Invalid)` 崩溃（现已自动化，见「本机安装」）
- 主进程已加入 renderer console 防回声过滤（忽略 `electron-log.js` 与重复 `[Renderer Error]` 消息），缓解日志风暴
- 内置 RSSHub 健康检查已改为短时轮询探测（默认 20 次 \* 250ms），避免子进程冷启动瞬时 `ECONNREFUSED` 造成误判启动失败

## 最近补充修复（issue 35-41）

- 添加订阅弹窗（`SimpleDiscoverModal`）仅保留 `RSS/RSSHub` 两类输入，已移除 `Search` 模式与 “Or go to Discover...” 引导文案
- 设置页已删除 `feeds/list/notifications` 三个页面入口，并增加本地隐藏规则，防止后续被重新暴露
- 设置页进一步精简：
  - 外观移除“隐藏徽章”开关
  - 通用移除 `TTS` 与“网络/代理”配置块
- 通用“标记已读”默认策略已切换为“单项内容进入视图时”（`render=true`、`scroll=false`），并对未改过设置的旧默认用户执行一次性迁移
- 头像菜单已移除“登出”入口
- 内置 RSSHub 在打包环境的路径识别已增强：当缺少 `electron app` 上下文和 `ELECTRON_IS_PACKAGED` 时，按路径特征兜底识别，避免误走开发路径导致启动失败
- Discover 首页趋势模块默认拉取数量已调整为 `50`（`DiscoveryContent -> Trending limit=50`）
- issue 第 39 条已按产品决策直接删除，不纳入修复范围

## 最近补充修复（2026-04-01）

- 远程浏览器端同步链路已补齐：
  - remote entry 注入 `queryClientContext`
  - 当前选中 feed 会真实拉取条目
  - `entries.updated` 失效后可重新取数
  - 订阅刷新改为全量替换，避免删除订阅后残留旧项
  - 远程详情在缓存仅含摘要时会补拉完整正文
- 订阅列表按未读排序时已去掉 onboarding 插队逻辑，当前应严格按未读数排序
- 文章发布时间写入已移除 `Date.now()` 兜底，避免缺失发布时间时伪装成“最新发布”
- 已新增 `apps/desktop/scripts/repair-published-at.ts`，用于在真实数据库环境下诊断和修复历史 `publishedAt` 脏数据
- 已新增文档：
  - `docs/README.md`
  - `apps/desktop/scripts/README.repair-published-at.md`

## 最近补充修复（2026-04-03）

- 本地批量刷新链路已补齐 renderer 同步：
  - 手动全局刷新会把刷新成功的 feed 条目同步回本地 store
  - 自动刷新完成后会广播成功 feed 列表，renderer 侧按需回拉条目，避免 UI 长时间停留在旧数据
- 已新增批量刷新审计日志：
  - `refresh.log` 写入 `app.getPath("logs")`
  - 当前覆盖 `manual-batch`、`startup-auto`、`interval-auto`
  - 当前记录 `batch.start`、`batch.no_subscriptions`、`batch.feed_failed`、`batch.completed`、`runner.skipped`、`runner.failed`
- 已补充排查文档：
  - `docs/local-refresh-observability.md`

## 最近补充修复（2026-08-19）

- 添加订阅预览失败提示已改为用户可读口径：
  - 新增 `apps/desktop/layer/renderer/src/lib/feed-preview-error.ts`，识别 `本地预览订阅失败 -> db.previewFeed -> HTTP/网络/解析` 这条错误链并翻译成原因 + 下一步动作
  - 覆盖 404/410、401/403、429、5xx、其他 4xx、DNS、连接、超时、证书、跳转异常、非订阅源内容
  - `FeedForm` 错误态改为「原因标题 + 处理建议 + 弱化的原始技术细节（含实际请求地址）」，不再把 IPC 方法名当作主要提示
  - 未命中该链路的错误保持原样透传，RSSHub 专用提示仍优先生效

## 远端接口：已清零（2026-08-21）

`api()` 与 `followClient.api` 都指向 `https://api.suhui.io`，没有服务在跑，
所以任何残留调用都是必然失败的死路。现已全部清除，并由
`apps/desktop/layer/renderer/src/lib/no-remote-api.test.ts` 三条零容忍约束守住：

1. 任何 store 模块不得出现 `api().`
2. 渲染层除 `lib/api-client.ts` 自身外不得出现 `followClient.api`
3. 渲染层只能通过 `~/lib/toast` 使用 toast（否则错误 toast 丢掉复制按钮）

处理原则：本地能忠实实现的就本地化，本质是云服务的就连 UI 一起删。

- 本地化：订阅源刷新（`db.refreshFeed`）、OPML 解析与导入
  （`localReading.previewOpml`/`importOpml`）、列表增删改（本地 `lists` 表）、
  收件箱改名、用户订阅与列表（本地 store，本地只有一个用户）
- 明确报错：discover 关键词搜索——本地没有全网索引，提示改为「粘贴网页/订阅源地址或 rsshub:// 路由」
- 已删除：Power 钱包经济与 `/power` 页面、云端 action 自动化与 `/action` 页面
  （本地规则引擎在 设置 → 阅读工作流，提供 markRead/star/队列/tags/hide）、
  认领订阅源、云端 RSSHub 实例市场、`useResetFeed`
- 保留：`lib/api-client.ts`（登录会话仍需其类型与拦截器）、
  `modules/rsshub/LocalRsshubConsole` 与 `external-config-modal`（外部 RSSHub 配置）
- 第 22 条（TTS 本地化）目前仍为“评估完成、暂不实现”状态

## 错误提示可复制（2026-08-21）

`styles/base.css` 的 `body, #root { select-none }` 会让所有报错都选不中。

- toast 的 title/description/容器单独放开 `select-text`
- `apps/desktop/layer/renderer/src/lib/toast.ts` 是唯一 toast 入口：
  错误 toast 自动挂「复制」按钮、停留 10 秒；调用方自带 `action` 时不抢占，
  message 是 React 节点（拿不到纯文本）时不硬加
- 报错文案约定：标题给结论，`description` 放可复制的原文

## 阅读模式诊断与 Mermaid（2026-09-21）

- 阅读模式 reader IPC 在既有 `main.log` 记录 `[readability]`：文章 ID、诊断 ID、请求/响应体/解码/正文提取阶段、耗时、HTTP 状态及底层网络错误码。失败提示可复制诊断信息；日志不写正文、URL、凭据或原始异常链，不增加重试或改变超时。原先偶发失败因异常被吞掉，历史根因仍无法确认。
- Desktop HTML 正文支持 `pre.mermaid`、`pre.language-mermaid` 和 `pre > code.language-mermaid`。Mermaid 12.0.0 按需本地加载，锁定 strict 与站点配置，输出静态 SVG 图片并跟随明暗主题；普通代码块不变，`noMedia` 预览保留源码而不绘图。
- 图表源码保存在原正文；解析失败只影响该图表并提供源码查看。50,000 字符/500 条边限制；布局前按解析后的节点拒绝图片节点，避免网络图片阻塞串行绘制。切换文章忽略迟到结果，不执行原站脚本、图表回调，不调用外部绘图服务。
- 设计见 [阅读模式诊断与 Mermaid](docs/loopx/design/2026-09-21-reader-mermaid/概要设计.md)。本轮未替换本机安装应用。

## 渐进式文章与选区翻译（2026-09-04）

- Desktop 可在设置中选择 DeepL 官方接口或 OpenAI-compatible 在线 AI；后者由用户配置 Base URL、API Key、模型及 `Chat Completions` / `Responses` 协议。历史配置缺少协议字段时继续使用 Chat；协议记入生成来源指纹，切换协议保留已有数据库译文，不做跨协议自动重试
- API Key 只在 Electron main 使用 `safeStorage` 加密后持久化；renderer 只能读取 `hasApiKey`，不得取得明文或密文
- 文章头部常驻翻译按钮控制当前文章，状态区分未开启、翻译中/批次进度、完成和失败；当前文章可覆盖全局自动开关，导航后恢复跟随全局
- 正文按段落、标题、列表项、表格单元格、换行和空行分批，普通段落独立请求；超过 2,000 UTF-16 code units 的大段落优先沿句子边界拆分，超长单句沿空白边界或安全字符边界继续拆分。同段行内文本节点放入同批，译文按原节点和片段位置重建。阅读区请求只翻译标题与指定正文，共享最多五个请求槽位，正文无需等待标题完成；列表请求按需翻译标题与摘要。每批完成后通过仅发给调用 renderer 的 IPC 事件更新会话内部分结果；乱序结果按原槽位合并，每批成功先写 `translation_batches` 表再发布进度；当前范围全部成功后写 `translations` 完整字段，并在数据库原子 upsert 中保留同源其他范围的当前字段（2026-09-15 用户要求调整）
- 阅读区与列表通过 `withContent` 分开：`true` 为标题与指定正文，空正文也不转摘要；`false` 或省略为列表标题与摘要。常规生成按文章/语言串行；不同失败批次的手动重试并发执行，同文章/语言最多五个 provider 请求，同批在途去重；后续常规生成等待已受理重试，前一个任务失败不会传递；renderer 独立记录两种范围进度，只合并各自字段，列表请求不清除正文部分结果。源内容版本改变时同时清除两类旧请求状态，拒绝迟到结果。日志 `scope=reader/list` 区分范围；本次范围分离尚未安装。
- 批次失败继续与手动重试沿用 [D-009](docs/loopx/design/2026-09-04-progressive-translation/设计提案.md#D-009)：正文失败处保留原文并显示重试，标题失败在状态区操作；首次运行期间按钮禁用，结束后不同失败批次可同时重试，成功槽位复用。部分失败不得显示完成，所有错误可复制；重试结束后仍等待其他在途请求。快照 revision 防止迟到结果回退。
- 2026-09-16 用户明确要求数据库长期保存，并裁定切换 AI 服务/模型继续使用，只有主动重新翻译才覆盖。`translation_batches` 保存成功标题/正文批次，原文指纹与分批版本校验后复用；无时间过期、不因配置变化删除。打开/重启先显示已存段落，只补缺失批次；数据库保存失败在本会话保留译文，重试只补写。完整译文优先读取，凭据仅在需要新请求时读取一次，失败也保留已恢复的阅读内容。标题及当前正文可通过头部“重新翻译全文”主动重做，其他正文/摘要保留；同时使同文章/语言旧会话失效，避免旧标题写回。主进程只保留最近 16 个会话对象，但淘汰不删除已存批次；失效会话通过“继续翻译”读库恢复。设计见 [D-010](docs/loopx/design/2026-09-04-progressive-translation/设计提案.md#D-010)，代码已验证，尚未安装。
- 双方言新增成功批次表与唯一键，文章删除级联；完整备份写 v2、兼容读取 v1/v2，包含成功批次，数据库转换保留译文。merge 按完整译文 created_at / 批次 updated_at 保留较新数据；replace 使用确认快照。翻译任务纳入 DBManager 维护屏障，转换从导出前暂停新增翻译，等在途保存完成后进行；切库/恢复清内存会话，避免旧结果写回。没有自动重试、超时调整或 Remote 翻译接口。

- 在线 AI 单次请求超时为 120 秒（原 90 秒），DeepL 保持 60 秒；不增加自动重试。文章按钮和阅读区状态栏按当前正文 Query 判断完成；阅读区“翻译完成”提示在 3 秒后自动收起，翻译中与错误原因持续可见，错误可复制。
- HTML 分批前合并相邻文本节点，避免 `&rsquo;` 等字符实体把普通段落拆成多条翻译输入；实体解码后的标点随正文发送，链接、加粗等真实元素边界保留。已用失败文章验证第 3 批从 3 条恢复为 1 条完整段落（413 字符），此修复尚未安装。
- 渐进式译文更新时，HTML 在同一文章与源正文范围内保留已解析内容，等待新解析完成后再更新；切换文章或源正文不沿用旧树。渲染组件类型与双语原文/译文的 React key 保持稳定，避免后续段落和媒体重建；更新前记录可见段落位置，更新后补偿上方插入内容造成的位移（跨 Shadow DOM 查找阅读滚动容器）。新增的 `data-suhui-translation=true` 仅作为展示标记通过既有 HTML 清洗，其他安全规则不变。代码与隔离 Electron 布局验证已完成，尚未安装到本机应用。
- 在线 AI 单条输入直接请求纯文本译文并在 provider 内包装为单元素数组；多条行内片段仍请求并严格校验 JSON 数组。段落分批、并发、IPC、缓存结构不变，不额外请求、不自动重试、不修补不合法 JSON。单条非空原文收到空译文，以及服务明确拒绝、失败或尚未完成时均报错，不写完整缓存；协议未提供完成状态时保持兼容。日志用 `outputFormat=text/json_array/provider_json` 区分格式。
- 多条 JSON 结果先按完整字符串解析，避免译文内部代码围栏被误当作响应包装；解析失败区分 HTTP 响应体与模型译文 JSON，只记录阶段、字符数和服务完成状态。诊断 ID `5f694db3-0b8f-408a-acc4-2a66b53d66bc` 证实原 JSON 路径在正文第 6/178 批（1 条、363 字符）于 HTTP 200 后失败：输出 173 字符，服务报告完成，本地译文 JSON 无效。此次单条纯文本调整移除了该批次不必要的 JSON 生成约束；未捕获响应原文，不能判断具体哪一个字符出错。本轮调整未安装，真实接口复现因隔离进程无法读取系统钥匙串而停止。
- 翻译日志复用轮转的 `main.log`，以 `[translation]` 和诊断 ID 串联排队、配置等待、源内容读取、缓存、请求响应及批次进度；只记阶段、数量、耗时和 HTTP 状态，不记密钥、原文、译文、服务 URL 或原始错误体。超时提示带具体目标/批次和诊断 ID。状态栏排除窗口拖动区域，复制成功显示“已复制”，失败提示手动选取。日志已在本机安装版验证，可记录完整翻译过程；排查方式见 `docs/local-translation-diagnostics.md`。
- 在线 AI 提示词按本批实际条目数明确要求逐项返回，段落内的行内片段不得合并、拆分或遗漏。结果仍严格校验，不补齐或猜测槽位；字段格式、数量和条目类型错误分别报告，日志增加 `validationIssue`、`expectedCount` 与可确定时的 `receivedCount`。这部分修改尚未安装；旧版“数量不匹配”也可能表示字段或类型错误，不能仅凭旧日志推断实际返回数量。
- 只有全局自动、文章按钮或文章 action 启用时才发送标题、摘要或正文；数据库译文按原文版本复用；更换服务配置等待在途生成和所有重试完成，只切换后续缺失批次使用的服务，不清除已有译文
- 展示模式为“双语对照”（原文段落下紧跟译文）或“仅译文”；正文只发送可翻译文本节点，标签、属性、URL、媒体与代码保留在本地，代码块不发送翻译
- 选择文章文字后可点击“翻译”；选区在 main 再次校验非空与 20,000 字符上限，加载状态和结果默认在选区下方就地显示（底部空间不足时在选区上方避让），不打开居中模态窗、不进入文章缓存；切换选区或文章后忽略旧请求结果。HTTP 错误仅显示 allowlist 原因，清理密钥并截断
- 翻译 IPC 仅供 Desktop renderer 使用；Remote 尚无鉴权时不增加可消耗用户额度或泄露服务配置的 HTTP 路由

## 高亮锚定投影与渲染层对齐（2026-09-03）

- 2026-09-23 修复阅读模式高亮报 `Entry readability content is empty`：手动与后台 RSS 刷新通过 `EntryService.upsertMany` 的 `preserveReadability` 选项，在冲突更新中排除 `readabilityContent` / `readabilityUpdatedAt`，避免预览的空值清掉本地全文；插入新文章与迁移等普通 upsert 保持原行为。正文更新等待数据库写入后才发布到 renderer store。真实 SQLite 回归覆盖两条刷新路径、旧高亮重定位与新增高亮；此修复尚未安装到本机应用。
- 主进程 `application/annotations/anchor.ts` 的 `articleText` 是高亮锚定所用的纯文本投影，必须与渲染层
  `lib/highlight-range.ts` 从 DOM 文本节点重建的投影一致：行内标签（`<code>`/`<strong>`/`<a>`）不产生任何字符，
  块级标签边界算一个空格，所有空白折叠为单个空格。选区 quote 来自 `Selection.toString()`，跨块时带换行，折叠后同样是一个空格
- 旧实现把每个标签替换成空格，在中文正文里凭空插入空格；选区只要跨过行内标签或块级边界就抛
  `Highlight quote cannot be located`，即用户看到的「高亮失败」。`anchor.test.ts` 用真实条目的标记结构钉住这两类选区
- 渲染层 `buildTextIndex` 同步改为块级元素边界（含 `<br>`）补一个空格，源 HTML 块之间没有空白时跨块高亮也能画出来；
  `highlight-range.test.ts` 有一条用主进程 `createHighlightAnchor` 的结果直接喂给 `locateHighlightRanges` 的配对用例，两套投影不得再次漂移
- 旧投影下已存的高亮不需要迁移：打开文章时 `relocate` 先按旧偏移校验，失败后用 quote 重新定位；每个 active 结果都从当前文本
  重读 prefix/suffix，不再沿用陈旧上下文。上下文比对（`contextScore`）忽略空白，因为渲染层选区上下文、旧投影与当前投影只在空白上有分歧；
  渲染层传上来的 `startOffset/endOffset` 是 DOM 坐标，只在切片恰好等于 quote 时作为快速路径
- 高亮失败 toast 把原始错误放进 `description`（可复制），标题只给结论；Remote 端 `jsonRequest` 仍只抛 `HTTP <status>`，没有原因文本（既有限制）

## 远程访问当前边界

- 当前远程能力优先级已经调整为“阅读体验优先于后台管理能力”
- 已完成的主价值链路：
  - 远程阅读
  - 已读/未读切换
  - feed 刷新
  - 轻量订阅管理
  - 本地 OPML 预览、选择性导入与导出
  - 规则、文章标签/隐藏、笔记/高亮、重复来源与稍后读的共享应用服务和核心操作
- 当前未优先推进的能力：
  - 完整设置页
  - 批量订阅操作
  - 分类级管理
- 完整备份包含正文、笔记和本地设置，在 Remote 尚无鉴权时只允许 Desktop 文件选择器调用；Remote 不暴露备份下载或恢复接口
- 备份同时携带 renderer 的 `follow:general` 与 `follow:ui` 设置；可能包含凭据的 `follow:ai`、`follow:integration` 明确排除并记录在 manifest
- Remote 尚无鉴权时，规则、标签、隐藏、聚类人工决策、笔记、高亮和阅读队列 HTTP 路由仅允许 loopback peer；LAN/VPN Remote 不暴露这些私密读取和写操作
- 内容误聚类可持久拆分；拆分排除记录属于用户决定，参与备份且聚类重建不得覆盖
- 远程事件流断开时，前端必须显式显示连接断开，不得伪装为在线写入成功

## 本地阅读工作流（2026-08-12）

- `.suhui-backup` 写 v2、兼容读 v1/v2，使用流式 NDJSON、记录计数与 SHA-256 校验；支持 merge 与带安全快照、二次确认、事务回滚的 replace
- 恢复设置通过 Postgres 持久日志在 main/renderer 启动时补投影；replace 进入维护屏障，拒绝新本地阅读写入并等待已运行任务退出
- OPML 2.0 导入/导出完全本地执行，支持预览、选择订阅与分类保留
- 重复文章只聚类折叠，不删除原文或共享逐篇状态；代表项顺序为人工指定、用户投入、正文完整度、最早发布时间
- 历史聚类按 200 条分页并持久化 cursor/batch checkpoint；重建、自动聚类、人工代表与拆分共用串行操作边界，失败或重启不会覆盖用户决定
- 规则默认只处理新入库文章；历史应用必须预览确认，动作支持已读、收藏、稍后读、文章标签与隐藏
- 笔记、高亮、文章标签和稍后读都绑定具体 `entryId`；高亮可重定位并保留 orphan 状态
- 稍后读与已读、收藏独立，显式完成保留完成时间和统计
- 完整备份包含已应用同步操作的幂等账本；完整替换清除 pending 队列并恢复该账本，避免旧 pending 或历史操作在恢复后重复改写数据

## 模块定位（Desktop）

### 笔记与高亮汇总（2026-09-14）

- Desktop 左侧栏常驻「笔记与高亮」入口，打开 `/annotations`；汇总所有文章的有效笔记和高亮，支持全部 / 笔记 / 高亮筛选与打开所属文章。
- 按记录最近更新时间倒序展示，每页 50 条，通过更新时间、记录 ID 和类型组成的游标继续加载；已删除的记录不展示，原文不可用或锚点失效的记录仍保留内容并标示状态。
- 沿用 `EntryAnnotationService` → `AnnotationApplicationService` → `localReading.listAnnotationLibrary`，单条查询合并笔记、高亮及文章来源信息，兼容 SQLite / Postgres；不新增表、持久化副本或 Remote HTTP 路由。
- 页面位于 `apps/desktop/layer/renderer/src/modules/annotations`，既有文章底部编辑入口保持不变；返回汇总页时重新查询，页面也提供手动刷新。

### 本地搜索性能（2026-09-15）

- 打开搜索只加载订阅元数据和文章计数；首次输入文章关键词后才按 ID 游标每批读取 200 篇搜索字段，笔记、高亮、标签同批读取，避免全库正文与超长 IN 参数同时进入 renderer。
- 独立 Web Worker 保存会话索引：标题、正文、摘要、笔记、高亮和标签统一使用不区分大小写的连续关键词匹配；不截断正文。避免对长正文逐字符做模糊匹配。
- 搜索文章计数和分页通过有效订阅与有效 feed 的 SQL EXISTS 过滤，取消订阅后保留的历史文章不参与搜索；订阅源结果也只包含有效订阅，每次查询重新校验来源，并在结果上限之前排除已取消来源。
- 文章搜索提供「标题与内容 / 仅标题」范围选择并记住选择，切换立即重搜当前关键词。命中的标题及正文/摘要/笔记/高亮/标签上下文以纯文本高亮展示，正文先去除 HTML 标记和脚本样式内容；Worker 只返回命中附近约 160 字符的片段与位置，不返回全文。标题不再追加 Fuse 模糊结果，避免搜索 `cursor` 时把 Chrome、focus 等无关标题纳入并高亮零散字母；内部文章 ID 不参与关键词匹配。底部两个选择器使用内容宽度并横向排列。
- 输入防抖 200ms，过期请求不再发布结果，关闭窗口终止 worker 并释放索引。每类最多返回 100 个轻量结果（ID、标题、feedId），达到上限提示细化关键词。
- 本轮代码尚未替换本机应用；没有数据库迁移或持久化搜索索引。

### X（Twitter）平权多账号只读客户端与 iOS 隐藏模式（2026-12-27）

- 加密会话存储由单槽位 `xSession` 扩展为 `xAccounts`（`version: 1`，每账号独立 `accountId`、加密 `auth_token` / `ct0`、限流与失效状态及临时 ID 升级别名 `aliases`），自动迁移旧 `xSession` 并回写镜像兼容槽位；所有绑定账号在产品层完全平权（无主/副账号层级开关）。
- 个人时间线与列表支持按账号绑定（`x://timeline/following?account=<accountId>`、`x://timeline/for-you?account=<accountId>`、`x://bookmarks?account=<accountId>`、`x://list/<listId>?account=<accountId>`），未带 `?account=` 的历史个人订阅兼容回退到默认首账号；公开 `@博主`（`x://user/<handle>`）以及未绑定账号的推文回复与长文读取，由所有可用 `connected` 账号按 Round-Robin 平权轮询分担并自动跳过限流/失效账号；绑定账号的订阅严格使用对应账号抓取与取关，绝不静默降级到其他账号；浏览公开源且存在多个已连接 X 账号时，桌面端取关确认弹窗支持选择执行取关的具体账号。
- Remote HTTP 提供 `GET /api/x/accounts`、`DELETE /api/x/accounts/:accountId`（保留 `POST /api/x/accounts/primary` 与 `isPrimary` 协议字段向后兼容），既有 `/api/x/status`、`/api/x/session`、`/api/x/lists`、`/api/x/unfollow` 与新增手动拉黑 `POST /api/x/block`（调用 X `blocks/create.json` 并在本地软删该博主所有未收藏且无笔记/高亮的推文，`EntryService.upsertMany` 通过 `preserveDeleted` 防止后续刷新复活）均支持可选 `accountId`；Desktop（`modules/x`）与 iOS（`SuhuiCore` + `SuhuiApp`）均支持平权多账号添加、按账号重登、移除、选号一键订阅与二次确认拉黑清理。
- iOS「设置 → 关于」连击 5 次「溯洄版本」临时解锁隐藏控制面板（离开设置页或退后台自动重锁），支持分别独立勾选隐藏全部 6 种内容类型（`文章`、`社交`、`图片`、`视频`、`音频`、`通知`，平滑迁移旧 `reader.hideNotificationsView`）以及任意已绑定 X 账号；开启隐藏后在订阅列表、视图标签栏、概览计数、文章流、收藏、稍后读、在线/离线搜索、笔记高亮汇总以及 X 账号管理与告警入口全链路零泄漏过滤（`SQLiteStore` 支持 `excludedViews` + `excludedFeedIDs` 联合过滤）。
- **X `For You` 推文去重与 iOS 汇总折叠（2026-12-28）**：
  - 主库入库与自愈去重（`application/x/for-you-dedup.ts`）：`x://timeline/for-you` 在订阅与刷新时自动跳过同 X 账号（含临时 ID 别名映射）下有效 `Following` / `Bookmarks` / `List` 订阅或任意有效公开 `x://user/<handle>` 订阅中已存在的推文（`guid = x:tweet:<id>`），不同 X 账号互不抑制以保障 iOS 按账号隐藏隔离；反向在非 `For You` 源入库及 Desktop/Server 主节点启动时（`reconcileXForYouDuplicates`，`replica` 跳过），自动软删已被覆盖且无收藏/笔记/高亮/稍后读保护的 `For You` 冗余副本，并将被删 `For You` 副本上的已读状态继承至存活兄弟记录、重算未读数并广播。
  - iOS 本地汇总折叠与秒级跨源已读联动（`SQLiteStore.swift`）：注册 `suhui_x_tweet_id` / `suhui_entry_dedup_key` SQLite 确定性函数，在多源汇总视图与概览未读计数中按标准推文状态 ID 折叠重复项（优先保留已收藏及非 `For You` 来源），单订阅源视图保持直出；本地 `markEntriesRead` 同步更新同推文兄弟条目读状态、各源 `unread` 计数及离线 `outbox` 覆盖集。
- **双端视频下载与保存（2026-12-28）**：
  - Desktop：文章头部批量下载（`DownloadEntryImagesButton` + `entry-images.ts` `extractEntryVideoUrls` + `batch-image-download.ts` `.mp4`/`.mov`/`.webm`/`.m4v`/`.ogv` 识别与 120s 视频超时）支持纯视频与图文视频混排条目一键批量下载并打开文件夹；内联 `VideoPreview`（`Media.tsx`）新增悬浮下载按钮，`VideoPlayer.tsx` 控制栏下载按钮在 Electron 内统一走主进程 `ipcServices.app.download`。
  - iOS：阅读器内联视频下方新增 `↓ 保存视频` 胶囊按钮（`reader-template.html`，采用 `data-suhui-ui="true"` 与伪元素文案确保零正文偏移、不影响高亮锚定与翻译段落）并在底栏 `...` 更多菜单提供「保存视频」入口（`EntryReaderView.swift`），流式下载至临时文件后弹出系统分享面板（支持一键「存储视频」到系统相册、`Info.plist` 已配置 `NSPhotoLibraryAddUsageDescription`）。
- **iOS 翻译后台续跑与断点恢复（2026-12-29，代码与单测/无签名编译已验证，真机行为待验证）**：
  - 后台执行（`TranslationBackgroundExecution.swift`，由 `AppState` 持有）：翻译期间关闭自动熄屏并申请 `beginBackgroundTask`；iOS 26+ 本机模式由用户主动发起时另提交 `BGContinuedProcessingTask`（标识 `io.suhui.ios.translation.*`，`UIBackgroundModes` 不需要 `processing`），只上报真实批次进度。系统收回与用户在实时活动中取消无法区分，两者都暂停并等待用户点「继续翻译」。
  - 本机检查点：SQLite `local_translation_batches` 按实际送翻文本的 SHA-256 逐批保存，续翻只请求缺失批次；换模型/线路/术语表不失效（沿用 D-010），强制重翻、清缓存会清除，切换到不同服务器随文章级联删除。未译完时不写 `translations`，全部完成才在同一事务归档并删除检查点。整篇译完后的 `.blocks` 局部重译不建检查点。
  - 自动恢复：仅当本次运行进过后台且全部失败均为断网/超时，回前台后自动补一轮；鉴权、HTTP、格式错误及纯前台超时不自动重试（`TranslationRecovery`）。
  - 服务端模式不自动重发 POST（服务端写库失败时重发会重复消耗 token）：请求断开后等待 SSE，并在回前台与 SSE 重连时 GET 补查；强制重翻与局部重译须与发起前译文比较，避免把旧的完整译文当成新结果。

### 代码入口

- 订阅流：`apps/desktop/layer/renderer/src/modules/subscription-column`
- 阅读列表：`apps/desktop/layer/renderer/src/modules/entry-column`
- 详情阅读：`apps/desktop/layer/renderer/src/modules/entry-content`
- 发现与订阅：`apps/desktop/layer/renderer/src/modules/discover`
- 本地 store：`packages/internal/store/src`
- 主进程 DB/IPC：`apps/desktop/layer/main/src/ipc/services/db.ts`
- 主进程远程服务：`apps/desktop/layer/main/src/remote`
- 主进程共享应用服务：`apps/desktop/layer/main/src/application`
- 远程浏览器入口：`apps/desktop/layer/renderer/remote.html`
- 远程浏览器端：`apps/desktop/layer/renderer/src/remote`

## 执行优先级（当前）

后续产品迭代方向见：`docs/iteration-direction.md`（2026-07-30 起为现行方向）。

1. 保持“完全本地 RSS 可用性”稳定（订阅、刷新、阅读、已读计数）
2. 稳定并扩展远程浏览器访问的日常可用性（阅读优先，逐步补齐设置/导入导出/批量与分类管理）
3. 继续收敛残留在线能力入口（按业务优先级逐步本地化；正文 readability 优先本地化）
4. 如需 TTS，优先系统离线方案（第 22 条）
5. 近期待办优先序：坏源/刷新可视化与正文全文索引深化 → 本地全文缓存 + 远程最小鉴权
6. 不优先：Redis/换库换栈、会员登录与在线 AI 主链路、Remote 完整第二套 Desktop、内嵌 RSSHub 运行时

## 约束

- 任何上下文同步请求：先改本文件，再同步指针文件
- 若与其他文档冲突，以本文件为准
