# 纯 FaaS 重构计划

> 目标：把 TVBox Hub 从“常驻 Node 服务 + 服务端凭证”改成“定时构建 + 静态分发 + 客户端本地 token 配置中心”。
>
> 本文是重构计划。Phase 0 的本地 token 服务原型已经编译，但尚未真机验证。

## 1. 背景与纠正

之前的实现把网盘 token 放到了服务端：

```text
/config/<secret>         服务端 token 管理页
/api/credentials         服务端写 token
/credential/.../token.json  服务端返回 token
```

这个方向不适合纯 FaaS，也不是目标场景。

目标场景是：

```text
聚合源只提供“配置中心”线路和统一配置；
token 留在影视仓 app 内；
用户在 app 的配置中心里维护一份 token；
所有网盘站点从 app 本地端点读取同一份 token；
FaaS 不接触 token。
```

## 2. 目标与非目标

### 目标

- 纯 FaaS/静态部署：没有常驻 Node 进程、没有进程内 scheduler。
- 构建与分发分离：构建任务产出静态产物，CDN/对象存储负责分发。
- token 不离开影视仓 app：本地 HTTP 端点 + app 私有存储。
- 所有源共用一份 token，不在每个源里重复维护。
- 保留单仓/多仓/配置档能力；不要求动态 Host 重写。
- 兼容现有 TVBox/影视仓配置格式。

### 非目标

- 不在服务端保存网盘账号、cookie、refresh token。
- 不做多账号切换；一个 provider 一份统一 token。
- 不在本轮实现所有源的 token schema 适配；先覆盖标准 `token.json`。
- 不保证所有客户端都支持站点级 jar 和本地 HTTP 服务；需要真机验证。

## 3. 目标架构

```text
┌─────────────────────────────────────────────┐
│ 定时构建（Lambda / Cloud Run Job / Actions） │
│  fetch → normalize → rewrite → publish      │
└──────────────────┬──────────────────────────┘
                   │ 写对象存储
                   ▼
┌─────────────────────────────────────────────┐
│ 对象存储 + CDN / Pages                       │
│  tvbox.json / multi.json / profiles / jar   │
└──────────────────┬──────────────────────────┘
                   │ 静态读取
                   ▼
┌─────────────────────────────────────────────┐
│ 影视仓 / TVBox                               │
│  csp_Hub 本地 HTTP 服务 127.0.0.1:15978      │
│   /config 本地 token 管理页                  │
│   /token.json 统一 token                    │
│  所有云盘站点 ext → 本地 /token.json         │
└─────────────────────────────────────────────┘
```

### 关键原则

1. **构建函数不读 token，也不写 token。**
2. **所有云盘站点的 `ext` 在构建时重写到本地地址。**
3. **配置中心是 app 内的 jar，不是远端网页。**
4. **静态配置使用固定 `publicBaseUrl`，不做请求 Host 重写。**
5. **对象存储是唯一持久层；FaaS 本地磁盘只作临时目录。**

## 4. 客户端本地 token 服务

### 4.1 端点

固定端口，建议 `127.0.0.1:15978`（可配置常量）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/config` | 本地 token 管理页 |
| GET | `/api/token` | 读取当前 token（JSON） |
| POST | `/api/token` | 保存 token 到 app 私有存储 |
| GET | `/token.json` | 所有云盘 Spider 读取的统一 token |
| GET | `/health` | 本地服务存活检查 |

只绑定 `127.0.0.1`，不监听 `0.0.0.0`。

### 4.2 token 存储

优先 `SharedPreferences`（app 私有），或 app 私有文件：

```text
key: hub.cloud.token
value: JSON 字符串（标准 token.json）
```

可选：用 Android Keystore 加密后再存。第一版可以先明文存 app 私有目录，但必须在文档里标注风险。

### 4.3 配置中心 spider

`csp_Hub` 职责：

- `init()`：启动本地 HTTP 服务（幂等，端口占用要报错）；
- `homeContent()`：返回“⚙ 聚合配置中心”入口；
- `detailContent()` / `playerContent()`：打开 WebView 到 `http://127.0.0.1:15978/config`；
- WebView 内保存 token → 本地服务写 SharedPreferences；
- 所有云盘站点通过 `http://127.0.0.1:15978/token.json` 读取。

WebView 页面可以内置在 jar 的 assets 里，也可以由本地 server 直接返回 HTML；**不要依赖远端 `/config`**。

### 4.4 端口与生命周期

- 固定端口，构建时写死，避免配置里出现动态端口；
- 端口冲突：配置中心页面明确提示“15978 被占用”，不要静默换端口；
- 进程被杀后下次 `init()` 重新启动；
- 本地 server 只处理少量请求，不需要线程池很大。

**初始化时机是硬约束**：云盘站点第一次读取 `http://127.0.0.1:15978/token.json` 之前，本地 server 必须已经启动。如果 `csp_Hub` 作为站点级 jar 是懒加载的，用户先打开云盘站点就会失败。Phase 0 必须验证这一点；必要时把 `csp_Hub` 作为全局 spider/首站点预加载，或明确要求用户先打开配置中心。

## 5. 构建产物

### 5.1 静态产物

```text
dist/
  tvbox.json
  tvbox.pretty.json
  multi.json
  home.json
  tree.json
  status.json
  manifest.json
  badge.json
  profiles/
    index.json
    all.json
    stable.json
    4k.json
    cloud.json
    fast.json
  sources/
    <sourceId>.json
    <sourceId>/<leaf>.json
  hub.jar
  catalog.json          # 新增：静态目录，供静态 console 使用
```

### 5.2 构建时必须固定的内容

- `settings.publicBaseUrl` 必填，例如 `https://hub.example.com`；
- `multi.json`、`profiles/*.json`、`sources/*.json` 中所有 URL 使用该 base；
- 配置中心线路：

```json
{
  "key": "hub-config",
  "name": "⚙ 聚合配置中心",
  "type": 3,
  "api": "csp_Hub",
  "jar": "https://hub.example.com/hub.jar",
  "ext": "http://127.0.0.1:15978/config",
  "searchable": 0,
  "quickSearch": 0,
  "changeable": 0,
  "filterable": 0
}
```

- 所有云盘站点的 token 段：

```text
http://127.0.0.1:15978/token.json$$$...
```

### 5.3 不需要的产物

- `/config`、`/api/credentials`、`/credential/...` 不再由服务端提供；
- `/p/<token>/tvbox.json` 如果不是必须，改为预生成 profiles；
- `/api/probe` 不再作为常驻接口；需要时改为异步 FaaS + 队列。

## 6. 构建函数设计

### 6.1 入口

新增 `src/faas/build.js`（或 `handler.js`）：

```js
export async function handler(event, context) {
  // 1. 获取构建锁
  // 2. load config + state + cache（对象存储）
  // 3. aggregator.runOnce({ reason: 'cron' })
  // 4. 写入对象存储
  // 5. 更新 manifest / status
  // 6. 释放锁
}
```

### 6.2 存储抽象

不要直接 `fs`。新增接口：

```js
export class ArtifactStore {
  async put(key, body, { contentType, cacheControl } = {}) {}
  async get(key) {}
  async list(prefix) {}
  async copy(from, to) {}
}

export class StateStore {
  async get(key) {}
  async set(key, value) {}
  async lock(name, ttlSeconds) {}
  async unlock(name) {}
}
```

实现：

- `LocalArtifactStore`：现有 `dist/`，本地开发和测试；
- `S3ArtifactStore` / `R2ArtifactStore`；
- `DynamoStateStore` / `KVStateStore`；
- `MemoryStateStore`：单元测试。

### 6.3 发布原子性

对象存储没有真正的跨对象事务。建议：

1. 写 `builds/<buildId>/...` 完整产物；
2. 写 `builds/<buildId>/manifest.json`；
3. 最后写 `current/manifest.json` 指针；
4. CDN 读取 `current/...` 或由部署脚本把 `builds/<buildId>` 复制到稳定路径；
5. 失败时保留旧 `current`，实现 LKG。

如果 CDN 不支持指针解析，则：

1. 先写 `sources/`、`profiles/`、`multi.json`；
2. 再写 `tvbox.json`；
3. 最后写 `status.json` / `manifest.json`；
4. 依赖客户端重试和旧缓存兜底。

### 6.4 调度与锁

- EventBridge / Cloud Scheduler / Cron → 构建函数；
- 构建锁 key：`locks/build`，TTL 大于最大构建时间；
- 单次构建 42 源约 40–60 秒，锁 TTL 建议 15 分钟；
- 超时/失败要释放锁或等待 TTL 过期；
- 不允许两个构建同时写稳定路径。

### 6.5 超时与内存

- Lambda：15 分钟上限，建议 512–1024MB；
- Cloud Run Job：任务超时按需设置；
- 不建议把 42 源构建放进普通 Cloudflare Worker 请求；
- 构建函数只负责构建，不处理用户请求。

## 7. 静态读取与可选函数

### 7.1 必须静态化

- `/tvbox.json`
- `/multi.json`
- `/profiles/*.json`
- `/sources/*.json`
- `/home.json`
- `/tree.json`
- `/status.json`
- `/hub.jar`
- `/catalog.json`（新增，供静态 console）

### 7.2 可选 FaaS 函数

如果仍需要“任意勾选源生成配置”，保留一个无状态函数：

```text
GET /p/<base64url 选择>/tvbox.json
```

- 从对象存储读取 `catalog.json`；
- 校验选择；
- 生成 `{urls}`；
- 不写状态、不读 token。

`/api/probe` 如果要保留：

- 改为异步任务：POST 入队 → worker 拉取 → 写结果到 KV；
- 前端轮询结果；
- 不在 HTTP 请求里同步拉 25 秒。

### 7.3 静态 console

- `/console` 改为纯静态 HTML；
- 目录来自 `catalog.json`；
- 去掉“现场测试”按钮，或改为异步测试；
- 生成的选择 URL 仍可指向可选 `/p` 函数；
- 没有函数时，只提供预置 profiles。

## 8. 代码改造清单

### 8.1 保留

- `src/lib/fetcher.js`
- `src/lib/decoder.js`
- `src/lib/loose-json.js`
- `src/lib/normalize.js`
- `src/lib/merge.js`
- `src/lib/select.js`
- `src/lib/home.js`
- `src/lib/breaker.js`
- `src/lib/discovery.js`
- 大部分测试

### 8.2 抽象/改造

| 文件 | 改造 |
| --- | --- |
| `src/lib/aggregate.js` | 注入 `artifactStore` / `stateStore`；去掉本地路径假设 |
| `src/lib/source.js` | 缓存读写走 `CacheStore` |
| `src/lib/state.js` | 走 `StateStore` |
| `src/lib/publish.js` | 输出到 `ArtifactStore`；去掉 `fs` 原子写 |
| `src/lib/server.js` | 仅保留本地开发服务器；生产不部署 |
| `src/cli.js` | 增加 `build:faas` / `serve:local`；生产入口改为 handler |
| `src/lib/scheduler.js` | 仅本地开发使用；生产用 Cron |
| `src/lib/profiles.js` | 生成静态 `catalog.json`；`/p` 改为函数或预生成 |
| `src/lib/credentials.js` | 从生产路径移除；改为构建期本地 token URL 重写 |
| `src/web/config.html` | 移到 `csp_Hub` 本地页面；服务端版本删除或标记 dev-only |

### 8.3 新增

```text
src/faas/build.js          # 构建 handler
src/faas/read.js           # 可选 /p 函数
src/lib/stores/artifact.js # ArtifactStore 接口 + local/S3/R2
src/lib/stores/state.js    # StateStore + lock
src/lib/token-local.js     # 构建期本地 token URL 重写/审计
spider/                    # csp_Hub 本地 server + WebView
```

## 9. csp_Hub 本地服务实现

### 9.1 技术选择

- 轻量 HTTP server：`ServerSocket` 手写最小 HTTP/1.1，或 vendored NanoHTTPD；
- 页面：内置 HTML 字符串/asset，避免远端依赖；
- 存储：SharedPreferences；
- JSON：`org.json`（Android 内置）。

### 9.2 接口

```http
GET /config
  200 text/html

GET /api/token
  200 {"token": {...}}

POST /api/token
  body: {"token": {...}}
  200 {"ok": true}

GET /token.json
  200 application/json
```

### 9.3 安全

- 只绑定 `127.0.0.1`；
- 不把 token 写入日志；
- 配置中心页面 `no-store`；
- 可选：本地随机路径 + app 内保存，防止同设备其他 app 直接访问；
- 但配置是公开的，随机路径不能当作强安全边界。

## 10. 分阶段实施

### Phase 0：真机验证（1–2 天）

> 当前进度：`csp_Hub` 本地 HTTP server、`/config`、`/api/token`、`/token.json`、SharedPreferences 存储已实现并编译；构建侧 `localToken` + `configCenter` 线路已接入，单测覆盖 token URL 重写和线路注入。等待影视仓真机验证。


- 用现有 `spider/hub.jar` 改造一个最小本地 HTTP server；
- 在影视仓验证：
  - 站点级 `jar` 是否加载；
  - `csp_Hub` 是否能起 `127.0.0.1:15978`；
  - WebView 是否能打开本地 `/config`；
  - 保存后 `/token.json` 是否可读；
  - **先打开云盘站点、未打开配置中心时，本地 server 是否已启动**。
- 如果站点级 jar 不支持，整个方案需要改为“全局 jar + 内置配置中心”，影响更大。

**退出条件**：真机上能打开本地页面并读写 token。

### Phase 1：存储抽象（2–3 天）

- 引入 `ArtifactStore` / `StateStore` / `CacheStore`；
- `Local*` 实现保持现有测试通过；
- `Memory*` 实现用于单测；
- `publish`、`source`、`state` 去除直接 `fs`。

**退出条件**：同一套构建逻辑可写本地目录或内存 store。

### Phase 2：构建 FaaS（2–3 天）

- 新增 `src/faas/build.js`；
- S3/R2 + DynamoDB/KV 实现；
- 构建锁、超时、失败保留旧版本；
- Cron 触发；
- `publicBaseUrl` 必填校验。

**退出条件**：定时构建能把完整 `dist` 写到对象存储。

### Phase 3：静态读取（1–2 天）

- `multi.json`、profiles、sources 全部固定 base；
- 生成 `catalog.json`；
- 静态 console；
- 移除 Host 重写依赖；
- CDN 缓存策略与失效。

**退出条件**：不启动 Node，直接从 CDN 加载 `/tvbox.json`、`/multi.json`。

### Phase 4：本地 token 配置中心（3–5 天）

- `csp_Hub` 本地 HTTP server；
- token 存储；
- 构建期把所有标准 token URL 重写到 `127.0.0.1:15978/token.json`；
- 配置中心线路注入；
- 真机联调。

**退出条件**：在 app 内保存 token 后，多个源的云盘站点都能播放。

### Phase 5：移除服务端凭证（1 天）

- 删除/禁用生产 `/config`、`/api/credentials`、`/credential`；
- 删除服务端 `config/credentials.json` 依赖；
- 文档改为“本地 token”；
- 保留 dev-only 开关（可选）。

**退出条件**：生产产物和日志中不出现 token。

### Phase 6：可选函数与观测（2–4 天）

- `/p` 函数（如需要）；
- 异步 probe（如需要）；
- 构建指标、失败告警、status 页面；
- CDN 缓存与回滚演练。

### Phase 7：迁移与收尾（2–3 天）

- 双跑旧动态服务与新静态站点；
- 对比配置；
- 切换客户端；
- 回滚方案；
- 删除旧部署。

## 11. 测试矩阵

| 层级 | 测试 |
| --- | --- |
| 单元 | store 接口、token URL 重写、catalog 生成、profiles |
| 集成 | 构建函数 → 内存/本地 store → 产物完整 |
| 契约 | `/tvbox.json`、`/multi.json`、`/p` 结构 |
| 客户端 | 影视仓/FongMi/TVBox 真机：jar 加载、WebView、本地端口、保存、重载 |
| 故障 | 端口占用、token 为空、源 403、构建超时、对象存储失败 |
| 安全 | 无 token 日志、无 token 产物、localhost 绑定、路径遍历 |

## 12. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 站点级 jar 不生效 | 配置中心线路不可用 | Phase 0 真机先验证；备选全局 jar |
| spider 懒加载，本地 server 未启动 | 云盘站点读 token 失败 | 验证初始化时机；全局 jar/首站点预加载；或明确操作顺序 |
| 本地端口冲突 | token 读取失败 | 固定端口 + 明确报错；文档提示 |
| WebView 兼容性 | 页面打不开 | 内置简单 HTML；避免现代 JS；真机矩阵 |
| token URL 硬编码 | 无法统一 | 构建审计，排除/适配 |
| 不同 token schema | 部分源不认 | 先标准 token.json；后续 adapter |
| 构建超时 | 产物不更新 | 15 分钟上限内；分片/增量；告警 |
| 对象存储非原子 | 半新半旧 | 构建前缀 + manifest 指针；LKG |
| CDN 缓存 | 客户端拿旧配置 | 版本化路径/短 TTL/主动失效 |
| 本地 token 被同设备 app 读取 | 凭证泄漏 | 仅 loopback；随机路径；Keystore 加密 |
| 单账号并发 | 限流/掉登录 | 限制并发；canonical 云盘站点 |

## 13. 验收标准

- [ ] 生产环境无常驻 Node 进程。
- [ ] 构建由 Cron/FaaS 触发，产物写入对象存储。
- [ ] `/tvbox.json`、`/multi.json`、profiles 从 CDN 可读。
- [ ] `/tvbox.json` 包含“⚙ 聚合配置中心”线路。
- [ ] 所有标准 `token.json` 引用重写到 `http://127.0.0.1:15978/token.json`。
- [ ] 影视仓真机：打开配置中心、保存 token、多个源云盘站点可播放。
- [ ] 服务端产物、日志、对象存储中不存在网盘 token。
- [ ] 构建失败保留上一版配置。
- [ ] 测试通过；有回滚步骤。

## 14. 待决策

1. 构建运行在 AWS Lambda、Cloud Run Job，还是 GitHub Actions？
2. 对象存储选 S3、R2 还是其他 S3 兼容服务？
3. 本地端口固定 15978 是否与其他功能冲突？
4. token 是否要 Keystore 加密？
5. `/p` 和 `/api/probe` 是否保留为可选 FaaS？
6. 是否接受配置中心线路依赖站点级 jar？
7. 如果站点级 jar 懒加载，是否把 `csp_Hub` 改为全局 spider，云盘站点改用站点级 jar？
8. 本地 server 的端口固定 15978，还是允许安装时生成并写入配置？

## 15. 建议的第一步

先做 **Phase 0**，不要先改构建：

1. 把 `csp_Hub` 改成启动 `127.0.0.1:15978` 的本地 server；
2. 在影视仓真机验证站点级 jar、WebView、本地 token 读写；
3. 验证通过后，再进入存储抽象和 FaaS 构建。

如果 Phase 0 失败，纯 FaaS + 本地 token 的方案需要重新评估，避免在错误的客户端假设上重构整个构建链。
