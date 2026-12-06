# TVBox Hub

> 面向 TVBox / 影视仓 / OK影视 等客户端的高可用配置源聚合服务：把多个公开接口聚合成一个长期稳定、可自更新、可故障转移的订阅地址。

TVBox 类客户端的配置本质上是一个 JSON「接口」：单仓配置包含 `sites` / `parses` / `lives`，多仓配置包含一组 `urls` 子配置。公共源经常出现域名失效、返回 403、配置带 BOM/注释、子仓部分挂掉、spider jar 不匹配等问题。**TVBox Hub** 把这些脏活集中到一个零依赖的 Node.js 服务里，对外只暴露稳定的 `/tvbox.json` 与 `/multi.json`。

```text
上游 A ─┐
上游 B ─┼─ 拉取/校验/合并/缓存 ─→ dist/tvbox.json ─→ TVBox 客户端
上游 C ─┘         │                    │
                  └─ 失败时回退 LKG     └─ /multi.json 按源切换
```

![TVBox Hub 状态页](docs/dashboard.png)

![TVBox Hub 聚合树](docs/tree.png)

![TVBox Hub 配置控制台](docs/console.png)

## 特性

| 能力 | 说明 |
| --- | --- |
| 多源聚合 | 单仓、多仓（多仓可嵌套）统一展开；默认单仓直出，也可切换为跨源合并 |
| 镜像故障转移 | 每个逻辑源可配置多个 `urls`，按顺序尝试，记录当前可用镜像 |
| 条件请求 | 缓存 ETag / Last-Modified，上游返回 304 时不重复下载 |
| 最后可用缓存（LKG） | 源全挂时继续使用 `staleTtlHours` 内的最后一次成功配置，状态标记为 `degraded` |
| 熔断退避 | 连续失败后指数退避，避免每轮都打挂掉的源；`--force` 可绕过 |
| spider 安全 | 单仓直出时每个配置保留自己的 jar；合并模式才做 spider 分组，避免“站点能看见但点开就崩” |
| 宽松解析 | 支持 BOM、`//` 与 `/* */` 注释、尾逗号、字符串内裸换行、GBK 编码 |
| 加密源解码 | 支持图片/文本前缀 + Base64、`2423` AES-CBC、`;pk;` AES-ECB 三类 TVBox 加密接口 |
| 原子发布 | 每个文件先写临时文件再 rename；`tvbox.json` 最后写，客户端不会读到半成品 |
| 版本化 | `index/<buildId>.json` 永久版本、`history/` 最近 N 版、`manifest.json` 带 sha256 |
| 内容不变不重写 | 内容与 `_meta` 都不变时保持相同 `buildId` / `generatedAt` / ETag，git 发布不产生噪音 |
| 自更新 | 进程内定时器 + GitHub Actions 两种模式；失败自动缩短重试间隔 |
| 可观测 | 状态页、聚合树、`/healthz`、`/readyz`、`/metrics`（Prometheus）、结构化日志 |
| 安全 | 仅允许 http/https、限制响应大小、递归子仓默认拒绝内网地址、管理接口 Bearer Token |
| 零依赖 | 只用 Node.js 标准库，不需要 `npm install`，减少供应链与升级风险 |

## 快速开始

要求 **Node.js >= 20.11**（推荐 22 LTS）。

```bash
git clone <this-repo> tvbox-hub
cd tvbox-hub

# 1. 试运行：在临时目录完整跑一遍，不写 data/ 和 dist/
node src/cli.js check

# 2. 正式构建：写入 dist/ 与 data/
node src/cli.js build

# 3. 启动 HTTP 服务 + 定时自更新
node src/cli.js serve
```

打开 <http://127.0.0.1:8080/> 可以看到状态页；把以下地址填入客户端的「配置地址」：

- `http://127.0.0.1:8080/tvbox.json` — 单仓直出（默认选优先级最高的一个完整配置）
- `http://127.0.0.1:8080/multi.json` — 多仓订阅（所有单仓叶子，需要多源切换时用）
- `http://127.0.0.1:8080/console` — 配置控制台：选单仓/组合、测试源、生成配置地址
- `http://127.0.0.1:8080/home.json` — 主页接口（只含首页板块引用的站点）
- `http://127.0.0.1:8080/tree` — 聚合树，查看源 → 多仓 → 单仓 → 站点结构

想先看效果、又不想访问外网？运行本地演示（内置 3 个 mock 源，含镜像故障转移与多仓）：

```bash
npm run demo
# 状态页 http://127.0.0.1:8090/
```

> 开发时如果要把服务暴露到 Tailscale 子网，用：
>
> ```bash
> npm run serve:tailscale
> # 等价于 node src/cli.js serve --host tailscale
> ```
>
> 它会执行 `tailscale ip -4` 并绑定该地址；此时 `127.0.0.1:8080` 不再监听，请用
> `http://<tailscale-ip>:8080/` 访问。也可以设置 `TVBOXHUB_HOST=tailscale`。
>
> 没有 `npm install` 步骤。项目没有运行时依赖，`package.json` 只用于脚本与元数据。

### 常用命令

```bash
node src/cli.js serve                 # 启动服务（默认命令）
node src/cli.js serve --host tailscale # 只监听 Tailscale IPv4
npm run serve:tailscale               # 同上，自动解析 Tailscale IP
node src/cli.js build                 # 单次聚合 + 发布
node src/cli.js build --force         # 忽略熔断器
node src/cli.js check                 # 临时目录试跑，不污染数据
node src/cli.js validate <url|file>   # 解析并诊断单个配置
node src/cli.js discover juwanhezi    # 从聚玩盒子 jsonlist 发现新源
node src/cli.js discover juwanhezi --write  # 把新地址写入 config/sources.json
node src/cli.js sources               # 查看源与最近状态
node src/cli.js doctor                # 环境/目录/配置自检
node src/cli.js selftest              # 构建 + 临时 HTTP 服务的端到端自测
node src/cli.js init                  # 从示例生成 config/sources.json
npm run selftest                      # 本地端到端自测（mock 源，不访问外网）
npm test                              # 81 个单元/集成测试
```

## 配置

主配置是 `config/sources.json`，支持 JSONC（注释、尾逗号）。完整字段见 [`config/sources.schema.json`](config/sources.schema.json)。

```jsonc
{
  "settings": {
    "refreshIntervalMinutes": 4320,
    "publicBaseUrl": "https://tvbox.example.com",
    "aggregationMode": "single",
    "multiMode": "leaves",
    "server": {
      "host": "127.0.0.1",
      "port": 8080,
      "adminToken": "change-me"
    }
  },
  "sources": [
    {
      "id": "feimao",
      "name": "肥猫",
      "priority": 100,
      "enabled": true,
      "tags": ["综合"],
      "urls": [
        "https://6296.kstore.vip/facat.json",
        "https://backup.example.com/facat.json"
      ]
    },
    {
      "id": "multi-a",
      "name": "某多仓",
      "priority": 80,
      "urls": ["https://example.com/multi.json"]
    }
  ]
}
```

### 源发现（聚玩盒子 jsonlist）

`config/sources.json` 已经内置了一批来自 `https://www.juwanhezi.com/jsonlist` 的公开单仓/多仓地址。后续想补充新地址，可以直接运行发现命令：

```bash
# 只查看，不修改配置
node src/cli.js discover juwanhezi

# 把新地址追加到 config/sources.json（按 URL 去重，不会覆盖已有项）
node src/cli.js discover juwanhezi --write

# 只处理前 10 条
node src/cli.js discover juwanhezi --limit 10 --write
```

发现逻辑读取页面的 `one / many / local` 三个列表并跟随 AJAX 分页；新源默认 `priority: 10`、`enabled` 取决于页面状态（异常条目会关闭），写入后建议先跑 `node src/cli.js check` 验证。该页面结构可能变化，发现结果仅作为候选，最终以实际拉取/校验结果为准。

### sources[] 字段

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 唯一标识，`^[a-z0-9][a-z0-9_-]{0,48}$`，用于状态与 `/sources/<id>.json` |
| `name` | 是 | 展示名，会写进多仓订阅 |
| `urls` | 是 | 主地址 + 备用镜像，按顺序尝试；也兼容单个 `url` 字段 |
| `priority` | 否 | 合并优先级，越大越靠前，默认 50 |
| `enabled` | 否 | 默认 `true`；设为 `false` 可保留配置但不拉取 |
| `tags` | 否 | 仅展示/分类 |
| `headers` | 否 | 附加请求头，例如某些源需要特定 `Referer` |
| `allowCredentials` | 否 | 是否允许把共享网盘凭证注入该源的 `ext`，默认 `false` |
| `configKey` | 否 | AES-ECB 外部密钥；也可直接把 `;pk;密钥` 写在 URL 末尾，加载时会自动提取并去掉 |
| `note` | 否 | 备注，展示在状态页 |

### settings 字段

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `refreshIntervalMinutes` | `4320` | 自更新间隔（分钟，默认 3 天） |
| `fetchTimeoutMs` | `15000` | 单次 HTTP 超时 |
| `fetchRetries` | `1` | 单个 URL 的重试次数（5xx/429/网络错误） |
| `maxBytes` | `8388608` | 单个响应大小上限（8 MiB） |
| `concurrency` | `4` | 并发拉取的源数量 |
| `childConcurrency` | `6` | 多仓子配置并发数 |
| `maxNestedDepth` | `2` | 多仓嵌套层数上限（1 = 允许顶层多仓，不允许再嵌套） |
| `maxChildrenPerMulti` | `60` | 单个多仓每层最多展开的子配置数 |
| `maxChildrenPerSource` | `200` | 单个源（跨层级累计）最多拉取的子配置数 |
| `sourceTimeoutMs` | `120000` | 单个源（含所有子仓/镜像）的总预算 |
| `staleTtlHours` | `72` | LKG 缓存可用时长；超过后该源才真正失败 |
| `minSitesPerSource` | `1` | 有效站点少于此值视为该源失败 |
| `maxSites` | `800` | 聚合结果站点上限 |
| `maxSitesPerSource` | `500` | 单源站点上限 |
| `maxParses` | `40` | 聚合解析上限 |
| `maxLives` | `120` | 聚合直播源上限 |
| `aggregationMode` | `"single"` | `single`：`/tvbox.json` 为一个完整单仓；`merged`：跨源合并站点 |
| `multiMode` | `"leaves"` | `leaves`：多仓展开到每个单仓叶子；`sources`：每个源一条 |
| `homeSections.enabled` | `true` | 是否自动生成 `tvboxDesktop.home.sections` |
| `homeSections.max` | `6` | 首页板块数量上限 |
| `credentials.enabled` | `false` | 是否启用共享网盘凭证端点与注入 |
| `credentials.file` | `"config/credentials.json"` | 凭证文件，格式同常见 `token.json` |
| `credentials.path` | `"credential"` | 凭证 URL 前缀 |
| `credentials.token` | `""` | 凭证 URL 的随机路径段；留空则使用 `/credential/token.json` |
| `configCenter.enabled` | `false` | 是否在 `/tvbox.json` 注入“⚙ 聚合配置中心”线路 |
| `configCenter.name` | `"⚙ 聚合配置中心"` | 线路显示名 |
| `configCenter.jar` | `""` | 自定义 spider jar；留空用 `<publicBaseUrl>/hub.jar` |
| `configCenter.url` | `""` | WebView 地址；留空时本地模式用 `localToken.configUrl`，旧服务端模式用凭证页 |
| `localToken.enabled` | `false` | 把 token 引用重写到 app 本地端点，token 不经过服务端 |
| `localToken.url` | `"http://127.0.0.1:15978/token.json"` | 所有云盘 Spider 读取的本地 token 地址 |
| `localToken.configUrl` | `"http://127.0.0.1:15978/config"` | 配置中心线路打开的本地页面 |
| `spiderStrategy` | `"compatible"` | 仅合并模式使用：`compatible` 或 `all`，见下文 |
| `historyKeep` | `24` | 保留的历史版本数，`0` 关闭 |
| `publishDir` | `"dist"` | 发布目录，相对启动目录 |
| `dataDir` | `"data"` | 状态/缓存目录 |
| `publicBaseUrl` | `""` | 静态 `multi.json` 使用的公开地址；留空时服务端按请求 Host 动态生成 |
| `allowPrivateHosts` | `false` | 是否允许多仓子配置指向内网/回环地址（本地演示可开） |
| `logLevel` | `"info"` | `debug` / `info` / `warn` / `error` / `silent` |
| `server.host` | `"127.0.0.1"` | 监听地址；容器内用 `0.0.0.0` |
| `server.port` | `8080` | 监听端口 |
| `server.adminToken` | `""` | `/api/refresh` 的 Bearer Token；为空则禁用该接口 |
| `server.trustProxy` | `false` | 是否信任 `X-Forwarded-Proto`（反代后生成多仓地址用） |
| `breaker.failureThreshold` | `3` | 连续失败多少次后熔断 |
| `breaker.cooldownMinutes` | `10` | 首次熔断时长 |
| `breaker.maxCooldownMinutes` | `180` | 退避上限 |

### 环境变量

| 变量 | 覆盖 |
| --- | --- |
| `TVBOXHUB_CONFIG` | 配置文件路径 |
| `TVBOXHUB_HOST` / `TVBOXHUB_PORT` | 监听地址/端口 |
| `TVBOXHUB_TOKEN` | `server.adminToken` |
| `TVBOXHUB_PUBLIC_BASE_URL` | `publicBaseUrl` |
| `TVBOXHUB_LOG_LEVEL` | 日志级别 |
| `TVBOXHUB_REFRESH_MINUTES` | 刷新间隔 |

## 高可用是怎么做的

### 1. 源级故障转移

一个逻辑源可以配置多个镜像 URL。拉取顺序为 `urls[0] → urls[1] → …`，任何一个成功即停止；失败的 URL、HTTP 状态、错误原因都会进入该源的状态与日志。成功后记录 `activeUrl`，下一轮优先对这个地址做条件请求。

### 2. 条件请求与 LKG

每个源在 `data/cache/<id>.json` 保存最后一次成功的规范化结果，同时记录 `etag`、`lastModified`、`checkedAt`。

- 上游返回 `304`：复用缓存，源仍然算 `healthy`（证明上游活着）。
- 上游全部失败、缓存仍在 `staleTtlHours` 内：继续使用缓存，源标记 `degraded`，聚合结果不受影响。
- 多仓部分子仓失败：成功的子仓更新缓存，失败的子仓沿用上一次成功结果，缓存标记 `partial`，源保持 `degraded`；不会因为一次抖动丢掉整组子仓。
- 缓存也过期：该源标记 `failed`，但**其他源仍然正常发布**；只有所有源都失败时才进入全局失败路径。

全局失败时不会删除上一版 `dist/tvbox.json`，只更新 `status.json` 并把 `/healthz` 置为 503。客户端永远拿得到上一版可用配置。

### 3. 熔断退避

连续失败达到 `failureThreshold` 后，该源在 `cooldownMinutes` 内不再发起请求，直接使用缓存（若有）。之后每次继续失败，冷却时间翻倍，直到 `maxCooldownMinutes`。这避免了对已经挂掉的域名在每轮构建中反复重试。

`node src/cli.js build --force` 或 `POST /api/refresh?force=1` 可以跳过熔断，用于人工验证。

### 4. 自测机制

人工验证成本高时，先跑：

```bash
npm run selftest
```

它会在临时目录里：

1. 启动两个本地 mock 源；
2. 用真实 `Aggregator` 完成构建；
3. 启动临时 Hub HTTP 服务；
4. 检查单仓结构、配置中心线路、token 重写、`/multi.json`、`/p` 的 merged/multi/home 三种输出、`hub.jar`、`/console`。

输出示例：

```text
✔ 构建完成  2 站点
✔ /tvbox.json 单仓结构
✔ 配置中心线路
✔ token 重写到本地
✔ /p merged 单仓结构
✔ /p merged home
✔ /p multi 多仓结构
✔ /hub.jar 含 classes.dex

自测通过：16/16
```

整个自测不访问外网、不使用真实凭证，失败会退出非零；适合本地提交前和 CI。

Android 侧有 **Robolectric JVM 模拟测试**，不需要真机：

```bash
android-sim/gradlew -p android-sim test --no-daemon
```

它会在模拟 Android 运行时里执行 `Hub.init()`，启动本地 `15978`，真实 HTTP 检查 `/health`、`/config`、`/api/token`、`/token.json`、`/api/selftest`，并验证 `SharedPreferences` 持久化。JVM 不能直接加载 DEX；最终 `hub.jar` 的 DEX 契约由 `npm run selftest` 检查。

Android jar 内也保留了自检接口：

- `Hub.init()` 启动本地服务后自动跑一次；
- 配置中心页面有「运行自检」按钮；
- 也可以 `GET http://127.0.0.1:15978/api/selftest`；
- 检查 SharedPreferences 可写、本地服务/端口回环、Token JSON、配置页。

真机/模拟器可执行：

```bash
scripts/android-selftest.sh
```

它通过 `adb forward` 访问设备本机的 `15978`，要求影视仓已经打开过一次配置中心，让 `Hub.init()` 启动本地服务。Android 自检依赖设备，不进入 CI。

### 5. 配置控制台

`/console` 是给手机/电脑用的配置页，解决“TVBox 里只能选配置、不好改配置”的问题：

- 按源分组列出全部单仓叶子，显示源健康状态和站点数；
- 支持 **合并单仓 / 多仓切换 / 单仓直出 / 全源多仓** 四种模式：
  - **合并单仓**：把选中的多个仓合并成一个 `sites` 数组，输出真正的单仓配置，并额外给出 `/p/<token>/home.json`；
  - **多仓切换**：输出 `{urls:[...]}`，客户端在仓库列表里切换，不混合站点；
  - **单仓直出**：只选一个叶子；
  - **全源多仓**：不需要勾选，输出全部叶子；
- 每个源可以点“测试”，现场拉取并返回站点数、仓数、耗时，结果缓存 30 秒；
- 生成 **无状态** 配置地址：
  ```text
  /p/<base64url 选择>/tvbox.json
  ```
  选择内容形如 `{v:1,m:"merged",s:["sources/..."]}`；`m` 为 `merged` 时是真正的单仓合并，`m` 为 `multi` 时是多仓切换列表；不需要数据库；
- 预置 `/profiles/all.json`、`stable.json`、`4k.json`、`cloud.json`、`fast.json`，直接可当配置地址；
- 生成后粘贴到影视仓/TVBox 的“配置地址”，或在 `/multi.json` 里继续切换；
- 凭证管理页：`/config/<credentials.token>`，集中编辑 `config/credentials.json`（服务端版，纯 FaaS 目标下改用下面的本地模式）；
- 本地 token 模式：`localToken.enabled=true` + `configCenter.enabled=true` 时，所有标准 token URL 重写到 `http://127.0.0.1:15978/token.json`，token 只存在 app 内；同时把“⚙ 聚合配置中心”插入 `/tvbox.json` **以及每个 `/sources/<id>.json` 叶子**，所以 `/multi.json`、`/p/<token>` 切换任意仓库都能看到该站点。点开线路后站点页提供「网盘配置」「使用说明」两个 tab，点「打开网盘配置」用本地 WebView 打开 `http://127.0.0.1:15978/config`。需要站点级 jar 支持，属于实验性功能，见 [spider/README.md](tvbox-hub/spider/README.md)。

边界：TVBox 内要直接打开本地配置中心，依赖 `csp_Hub` 自定义 spider 和站点级 jar；当前已编译 `hub.jar`，但尚未真机验证，见 [docs/CONFIG_CENTER.md](tvbox-hub/docs/CONFIG_CENTER.md)。

排查“配置中心不显示”：

1. 设备直接打开 `http://<hub>/sources/<id>.json`，确认 `sites` 里有 `"key":"hub-config"`；
2. 确认 `configCenter.enabled=true`、`localToken.enabled=true`、`publicBaseUrl` 非空；
3. `/p/<token>/tvbox.json` 现在会给源 URL 加 `?v=<buildId>`，重新导入或重启客户端清缓存；
4. 如果站点能看到但点开报错，是站点级 jar/本地 server 初始化问题，不是配置注入问题；
5. 本地 token 模式开启后，云盘站点会读取 `127.0.0.1:15978/token.json`；如果 `csp_Hub` 没起来，播放会失败。

### 6. 加密接口解码

部分源不是明文 JSON，而是 TVBox 生态里的几种编码。加载时会自动解码，`validate` 也可以直接验证：

| 格式 | 特征 | 解码 |
| --- | --- | --- |
| 图片/文本前缀 + Base64 | 图片字节或短前缀后出现 `[A-Za-z0]{8}**`，之后是 Base64 | 跳过 marker，Base64 解码成 JSON |
| `2423` AES-CBC | 响应是 hex，以 `2423` 开头（`$#`） | hex → `$#key#$` + 密文 + 13 位 IV，AES-128-CBC/PKCS7 |
| AES-ECB 外部密钥 | 纯 hex 密文，密钥来自 URL `;pk;密钥` 或 `configKey` | AES-128-ECB/PKCS7 |

```bash
node src/cli.js validate 'https://example.com/encrypted.json;pk;secret'
```

实现见 [src/lib/decoder.js](tvbox-hub/src/lib/decoder.js)，算法对应 TVBox 的 `ApiConfig.FindResult()` 与 `AES.java`。目前仍不处理 LSB 隐写、损坏 JSON、需要登录/签名的接口；这类源会进入失败/降级状态而不是拖垮整轮构建。

### 7. 主页接口（首页内容位）

聚合器会为每个单仓补上 `tvboxDesktop.home.sections`（TVBox Desktop 的首页内容位），并把第一个板块对应的站点排到 `sites[0]`——Android TVBox 在 `HOME_API` 未设置时默认打开第一个站点，所以开箱就是内容页而不是搜索页。

- `/tvbox.json` 内含 `tvboxDesktop.home.sections`，同时保留源里已有的配置。
- `/home.json` 是一个只包含这些首页站点的轻量配置，可作为独立的「主页接口」地址。
- 合并单仓模式还会生成 `/p/<token>/home.json`：只包含该次合并选中的首页板块站点，适合客户端的“主页接口”字段。
- 源里已有 `tvboxDesktop` 时优先保留；引用了不存在站点的 section 会被过滤，过滤后为空则自动生成。
- 关闭：`"homeSections": { "enabled": false }`；调整数量：`"max": 6`。

生成规则会跳过“搜索 / 配置 / 直播 / 网盘 / 音乐 / 工具”等站点，优先选择影视、电影、剧集、动漫、综艺类站点。

### 8. 网盘配置能不能跨源共用？

**TVBox 本身不能。** 每个 Spider 只读自己的 `ext`，没有全局 cookie/token 存储；`token.json` 派源也是各自引用各自的 `token.json`。

聚合器有两种做法，推荐第一种。

#### 7.1 本地 token（纯 FaaS 推荐）

token 留在影视仓 app 内，聚合服务不接触凭证：

```json
"publicBaseUrl": "https://hub.example.com",
"localToken": {
  "enabled": true,
  "url": "http://127.0.0.1:15978/token.json",
  "configUrl": "http://127.0.0.1:15978/config"
},
"configCenter": {
  "enabled": true
}
```

构建时：

- 所有标准 `token.json` 引用重写到 `http://127.0.0.1:15978/token.json`；
- `/tvbox.json` 注入“⚙ 聚合配置中心”线路；
- `csp_Hub` 在 app 内起本地 server，用户在 WebView 里维护一份 token；
- token 存 app 私有存储，不上传聚合服务。

这是 [纯 FaaS 重构计划](docs/FAAS_REFACTOR_PLAN.md) 的目标形态；`csp_Hub` 已编译但尚未真机验证，见 [spider/README.md](tvbox-hub/spider/README.md)。

#### 7.2 服务端凭证（旧动态部署/开发调试）

仅在仍运行常驻 Node 时使用：

1. `cp config/credentials.example.json config/credentials.json`，填入 `quark_cookie`、`token`、`pan115_cookie` 等字段（该文件已加入 `.gitignore`）。
2. 配置里开启：
   ```json
   "credentials": {
     "enabled": true,
     "file": "config/credentials.json",
     "path": "credential",
     "token": "换成随机字符串"
   }
   ```
3. 对信任的源打开注入：
   ```json
   { "id": "gaotian", "allowCredentials": true }
   ```
4. `ext` 中的 `token.json` 段会被替换为：
   ```text
   https://<publicBaseUrl>/credential/<token>/token.json
   ```

安全边界：

- 默认关闭；`allowCredentials` 默认 `false`。
- 凭证 URL 是 bearer secret；不要公开 demo。
- `token.json` 派源可能把 cookie 转发给作者服务器，只给可信源开启。
- 该机制只覆盖“引用 token.json”的 Spider；内联 cookie 需要单独适配。

### 9. 单仓直出与 spider

TVBox 的 `spider` 是**全局**的一个 jar，站点 `api` 为 `csp_Xxx` 时，这个类必须存在于该 jar 中。把 A 源的 `csp_*` 站点塞进 B 源的 jar 下，通常表现为“能看到站点，点开播放就崩”。

因此默认 `aggregationMode: "single"`：**不做跨源站点合并**。`/tvbox.json` 直接选一个优先级最高、站点最多的完整单仓配置（保留它自己的 `spider` / `parses` / `lives`），其余源全部以单仓叶子形式进入 `/multi.json` 和聚合树。这样：

- 每个配置的 spider 一定匹配，不会出现跨 jar 的 `csp_*` 站点；
- 单个源挂掉只会让树里少一条，不会污染主配置；
- `/multi.json` 是真正的多仓聚合层，客户端可以按源/子仓切换。

想要“一个配置包含所有源”的旧行为，把 `aggregationMode` 改为 `"merged"`，再配合 `spiderStrategy`：

`spiderStrategy` 有两种：

- `compatible`（默认）：按 spider 分组，选“依赖 spider 站点最多”的组作为主 jar；合并时保留**所有源的 spider 无关站点**（XML、外链 JS、外链播放器）以及**主组的 `csp_*` 站点**，其他组的 `csp_*` 站点排除。`status.totals.excludedBySpider` 会给出数量。
- `all`：全部站点都合并，使用主组 jar。数量最大，但跨 jar 的 `csp_*` 站点可能不可用。

被排除的源并不是被丢弃：`/multi.json` 会为每个源提供独立的 `/sources/<id>.json`，客户端可以在多仓里单独切换。这是“聚合可用性”和“站点数量”之间的取舍。

### 10. 原子与版本化发布

发布顺序：子源文件 → `multi.json` → `tvbox.json` → `status.json` → `manifest.json`。每个文件先写临时文件再 `rename`，因此不会出现“多仓指向一个还没写出来的子文件”。

- 内容哈希不变：`buildId`、`generatedAt`、`tvbox.json` 字节完全不变，ETag 稳定，git 不产生空提交。
- 内容变化：生成新的 `buildId`，写 `index/<buildId>.json`（不可变）与 `history/<时间>-<buildId>.json`，按 `historyKeep` 清理旧版本。
- 大 JSON 同时生成 `.gz`，HTTP 层按 `Accept-Encoding` 返回。

### 11. 自更新与失败重试

`serve` 启动后按 `refreshIntervalMinutes` 链式调度（不会重叠执行）。某轮失败时，下一轮间隔缩短为 5/10/20… 分钟（上限为正常间隔），恢复后回到正常节奏。

GitHub Actions 模式见下文，适合没有常驻服务器的场景。

## 部署

### Docker Compose（推荐）

```bash
cp .env.example .env
# 编辑 .env：至少设置 TVBOXHUB_PUBLIC_BASE_URL 和 TVBOXHUB_TOKEN
docker compose up -d --build
docker compose logs -f
```

数据持久化在 `./data` 与 `./dist`，配置以只读方式挂载 `./config`。容器内监听 `0.0.0.0:8080`。

### systemd

```bash
sudo useradd --system --home /opt/tvbox-hub --shell /usr/sbin/nologin tvbox
sudo rsync -a --exclude data --exclude dist ./ /opt/tvbox-hub/
sudo mkdir -p /opt/tvbox-hub/{data,dist}
sudo chown -R tvbox:tvbox /opt/tvbox-hub
sudo cp deploy/tvbox-hub.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now tvbox-hub
```

环境变量放在 `/etc/tvbox-hub.env`（参考 `.env.example`）。

### 反向代理 / HTTPS

`deploy/Caddyfile` 是一个可直接改域名使用的示例，自动申请证书、压缩并设置缓存头。Nginx 等价配置的核心是：

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

使用反代时，建议设置 `publicBaseUrl`（或 `TVBOXHUB_PUBLIC_BASE_URL`），保证静态 `multi.json` 里的子地址是公网地址；若只通过服务端动态 `/multi.json` 访问，也可以开启 `server.trustProxy` 让服务端按 `X-Forwarded-Proto` 生成。

### GitHub Actions（无常驻服务器）

`.github/workflows/aggregate.yml` 每 3 天运行一次：

1. `npm test`
2. `node src/cli.js build`
3. 把 `dist/` 强制推送到 `publish` 分支

默认把 `publicBaseUrl` 设为：

```text
https://raw.githubusercontent.com/<owner>/<repo>/publish
```

客户端使用：

```text
https://raw.githubusercontent.com/<owner>/<repo>/publish/tvbox.json
https://raw.githubusercontent.com/<owner>/<repo>/publish/multi.json
```

也可以把 GitHub Pages 或 Netlify 指向 `publish` 分支。当前 Netlify 静态站：

```text
https://aio-source.netlify.app/tvbox.json
```

静态站只包含 `tvbox.json` / `multi.json` / `home.json` / `sources` / `profiles` / jar，不包含动态 `/p`、`/console`、`/api/probe`；这些需要 Netlify Functions，见 [docs/NETLIFY.md](docs/NETLIFY.md)。

> GitHub 的 cron 不保证准点，常见延迟 5–20 分钟；对“3 天级”更新足够。需要更实时请用常驻服务或手动触发 `workflow_dispatch`。

## 运维

### 状态含义

| 状态 | 含义 |
| --- | --- |
| `healthy` | 本轮成功拉取（含 304），所有子仓正常 |
| `degraded` | 使用了 LKG 缓存，或多仓只有部分子仓成功（缓存会保留上次成功的子仓） |
| `failed` | 没有可用数据（缓存过期/无缓存/熔断且无缓存） |
| `unknown` | 尚未跑过 |

`/tree` 是聚合树页面，`/api/tree` 返回树数据（源 → 多仓 → 单仓 → 站点样本）。`/healthz` 在“最近一次状态 ok 且未超过 3×刷新间隔”时返回 200，否则 503。`/readyz` 只检查 `dist/tvbox.json` 是否存在，适合容器启动探针。

### 关键指标

```text
tvboxhub_up
tvboxhub_status_ok
tvboxhub_publish_age_seconds
tvboxhub_status_age_seconds
tvboxhub_sites
tvboxhub_available_sites
tvboxhub_leaves
tvboxhub_home_sections
tvboxhub_sources_total / healthy / degraded / failed
tvboxhub_builds_total{result="success|failure"}
tvboxhub_source_up{id,name}
tvboxhub_source_sites{id,name}
tvboxhub_source_latency_ms{id,name}
tvboxhub_source_fail_streak{id,name}
```

建议告警：

- `tvboxhub_publish_age_seconds > 7200`：两小时没有成功发布。
- `tvboxhub_sources_healthy < 1`：所有源都不可用。
- `tvboxhub_builds_total{result="failure"}` 持续增长。
- `tvboxhub_sites < 50`：聚合结果异常缩水。

### 回滚

```bash
# 找到上一版
ls -lt dist/history | head
# 原子替换为指定版本（示例）
cp dist/history/20261202T145945Z-20b4a7446e.json dist/tvbox.json.tmp
mv dist/tvbox.json.tmp dist/tvbox.json
```

服务端按文件 mtime 生成 ETag，替换后客户端下一次请求即可拿到旧版。`manifest.json` 仍描述最新构建，回滚后建议记录操作并在下一轮构建后恢复。

### 清缓存 / 重置状态

```bash
# 只清某个源，让它重新全量拉取
rm -f data/cache/feimao.json
# 全部重置（会丢失熔断状态与 LKG）
rm -rf data/
```

状态文件损坏不会阻塞启动：`data/state.json` 解析失败会被重命名为 `state.json.corrupt-<时间戳>`，然后从空状态开始。

### 手动刷新

```bash
curl -X POST -H "Authorization: Bearer $TVBOXHUB_TOKEN" \
  "http://127.0.0.1:8080/api/refresh?force=1"
```

返回 `202` 表示已开始；已有构建在跑时返回 `409`。

## 产物说明

| 路径 | 说明 |
| --- | --- |
| `dist/tvbox.json` | 聚合单仓配置，稳定入口 |
| `dist/tvbox.pretty.json` | 同上，格式化版本，便于排查 |
| `dist/multi.json` | 多仓订阅：聚合全部 + 每个源 |
| `dist/sources/<id>.json` | 单源配置；多仓源则是其子仓索引 |
| `dist/sources/<id>/<part>.json` | 多仓源的子配置 |
| `dist/tree.json` | 聚合树（源 → 多仓 → 单仓 → 站点样本） |
| `dist/home.json` | 主页接口：只含首页板块引用的站点 |
| `dist/profiles/*.json` | 预置配置档：全源/稳定/4K/网盘/低延迟 |
| `dist/status.json` | 机器可读状态（源、计数、错误） |
| `dist/manifest.json` | 构建 ID、内容哈希、文件 sha256 |
| `dist/index/<buildId>.json` | 不可变版本，可固定引用 |
| `dist/history/<时间>-<buildId>.json` | 最近 N 版，回滚用 |
| `dist/badge.json` | shields.io endpoint 徽章数据 |

## 目录结构

```text
tvbox-hub/
├── config/                 # 源清单、示例、JSON Schema、credentials.example.json
├── spider/                 # Phase 0 csp_Hub 本地 token 服务（源 + hub.jar）
├── src/
│   ├── cli.js              # 命令行入口
│   ├── index.js            # 可编程 API
│   ├── version.js
│   ├── lib/
│   │   ├── aggregate.js    # 一轮聚合的编排
│   │   ├── source.js       # 镜像/多仓/缓存/条件请求
│   │   ├── normalize.js    # 配置规范化与 spider 识别
│   │   ├── merge.js        # 去重、spider 分组、确定性合并
│   │   ├── publish.js      # 原子发布、版本、gzip
│   │   ├── server.js       # HTTP 路由
│   │   ├── scheduler.js    # 自更新循环
│   │   ├── fetcher.js      # 超时/重试/大小限制/编码
│   │   ├── loose-json.js   # 宽松 JSON 解析
│   │   ├── breaker.js      # 熔断退避
│   │   ├── profiles.js     # 配置档、目录、无状态选择令牌
│   │   ├── decoder.js      # TVBox 加密接口解码
│   │   ├── home.js         # tvboxDesktop.home.sections
│   │   ├── credentials.js  # 共享 token.json 重写
│   │   ├── discovery.js    # 聚玩盒子源发现
│   │   ├── config.js       # 配置加载与校验
│   │   ├── state.js        # state.json
│   │   ├── metrics.js      # Prometheus 文本格式
│   │   ├── log.js
│   │   └── util.js
│   └── web/                # 状态页 dashboard、聚合树 tree、控制台 console
├── test/                   # node:test 单元/集成测试
├── deploy/                 # systemd、Caddy 示例
├── .github/workflows/      # 测试与定时聚合
├── Dockerfile
└── docker-compose.yml
```

## 常见问题

**为什么 `/tvbox.json` 只有一个源的站点？**

默认 `aggregationMode: "single"`，这是有意的：单仓直出才能保证 spider 匹配。所有源都在 `/multi.json` 和聚合树里，客户端需要多源时用多仓订阅。想要合并后的单配置，改成 `"merged"`。

**为什么合并模式站点比各源加起来少很多？**

`spiderStrategy: "compatible"` 会排除非主 jar 的 `csp_*` 站点，这是为了避免客户端崩溃。看 `status.totals.excludedBySpider`；需要最大数量可改成 `"all"`，但跨 jar 的站点可能不可用。

**为什么某个多仓只展开了 3 个子仓？**

上游多仓里很多子地址已经 403/404/返回 HTML。状态页和日志会列出每个失败子仓；成功的部分仍会发布，该源标记为 `degraded`。这是预期行为。

**上游需要代理/特定地区网络怎么办？**

本项目不内置代理。请把服务部署在能访问上游的网络（例如境外 VPS），或为源配置 `headers`、更换镜像。TVBox 客户端本身能访问的地址，服务端不一定能访问。

**`/multi.json` 里的地址是 127.0.0.1 怎么办？**

设置 `publicBaseUrl`（或环境变量 `TVBOXHUB_PUBLIC_BASE_URL`）。服务端动态 `/multi.json` 会按请求 Host 生成，静态文件只能用配置值。

**修改 `config/sources.json` 后要重启吗？**

源清单在进程启动时加载；修改后重启服务，或等下一轮（不会自动重读文件）。`data/` 与 `dist/` 不需要重启。

**能直接放在 GitHub Pages / jsDelivr 上吗？**

可以。GitHub Actions 会把 `dist/` 推到 `publish` 分支；`tvbox.json`、`multi.json`、`sources/*` 都是静态文件。jsDelivr 地址形如 `https://cdn.jsdelivr.net/gh/<owner>/<repo>@publish/tvbox.json`，注意 CDN 缓存。

**为什么 `npm test` 有时看起来卡住？**

测试会启动本地 HTTP 服务并使用 `fetch`，某些 Node 版本会保留 keep-alive 句柄。测试脚本已加 `--test-force-exit`，测试完成后立即退出，不影响结果。

## 安全与合规

- 本项目**只聚合公开分享的配置 URL**，不存储、不代理、不分发任何影视内容或盗版资源。
- 请遵守所在地法律、上游作者的使用条款与平台规则；不要用于商业转售。
- 多仓子地址来自上游，默认拒绝回环/内网/链路本地/CGNAT/组播以及 IPv4-mapped IPv6 地址（`allowPrivateHosts: false`），并对每次重定向重新校验，降低 SSRF 风险。DNS 重绑定不在应用层防护范围内，生产环境建议配合网络层出站策略。
- 单响应默认上限 8 MiB，多仓子配置数量/嵌套深度均有限制。
- `/api/refresh` 默认关闭；启用时必须设置强随机 Token，并建议只在内网或反代鉴权后暴露。
- 聚合结果中的 `spider`、`parses` 等 URL 来自第三方，客户端执行第三方 jar/JS 的风险由使用者自行承担。

## 深入阅读

- [架构说明](docs/ARCHITECTURE.md)：数据流、合并算法、发布协议、失败矩阵、不变量。
- [运维手册](docs/OPERATIONS.md)：告警、排障 Runbook、回滚、容量与安全事件处理。
- [纯 FaaS 重构计划](docs/FAAS_REFACTOR_PLAN.md)：定时构建 + 静态分发 + 客户端本地 token 配置中心。

## License

MIT。见 [LICENSE](LICENSE)。
