# 架构说明

本文描述 TVBox Hub 的内部数据流、关键算法、持久化格式与不变量。面向需要改代码或排查线上问题的维护者。

## 1. 目标与不变量

设计目标按优先级排序：

1. **客户端永远有可用配置**：任何上游故障都不能让 `/tvbox.json` 变成 404/半成品。
2. **输出确定**：相同输入必须得到字节相同的聚合结果，这样 ETag、内容哈希、git 发布才有意义。
3. **单源故障可隔离**：一个源挂掉只影响它自己的站点，不阻塞其他源。
4. **可解释**：每个源为什么 healthy/degraded/failed、哪些站点因 spider 被排除，都能在 `status.json` 与日志里看到。
5. **零运行时依赖**：只使用 Node.js 标准库，降低长期维护成本。

由此得到五条硬性不变量：

- **不变量 A**：全局失败时只写 `status.json`，绝不覆盖上一版 `tvbox.json`。
- **不变量 B**：发布顺序保证 `multi.json` 引用的子文件一定已经落盘。
- **不变量 C**：合并结果只依赖输入内容与配置，不依赖请求完成顺序、系统 locale 或时间。
- **不变量 D**：缓存内容只在“通过校验”后写入；坏 JSON 不会污染 LKG。
- **不变量 E**：同一进程内同时最多只有一个构建在跑。

## 2. 组件

```text
┌────────────┐   ┌────────────┐   ┌────────────┐
│  CLI       │   │ Scheduler  │   │ HTTP API   │
│ build/check│   │ 定时/退避   │   │ refresh    │
└─────┬──────┘   └─────┬──────┘   └─────┬──────┘
      └────────────────┼────────────────┘
                       ▼
                ┌─────────────┐
                │ Aggregator  │  单飞（single-flight）
                └──┬───┬───┬──┘
        ┌──────────┘   │   └────────────┐
        ▼              ▼                ▼
  ┌──────────┐   ┌──────────┐    ┌──────────┐
  │ Source   │   │ Merge    │    │ Publish  │
  │ loader   │   │ spider   │    │ atomic   │
  │ mirrors  │   │ dedupe   │    │ version  │
  │ multi    │   │ priority │    │ gzip     │
  │ cache    │   └──────────┘    └────┬─────┘
  └────┬─────┘                       │
       ▼                             ▼
  ┌──────────┐                 ┌──────────┐
  │ Fetcher  │                 │ dist/    │
  │ timeout  │                 │ data/    │
  │ retry    │                 └──────────┘
  │ 304      │
  └──────────┘
```

| 模块 | 职责 | 不负责 |
| --- | --- | --- |
| `fetcher.js` | HTTP、超时、重试、条件请求、大小限制、编码 | 业务校验 |
| `loose-json.js` | 容忍 BOM/注释/尾逗号/裸控制字符 | 结构校验 |
| `normalize.js` | 单仓规范化、多仓识别、spider 解析、站点清洗 | 跨源合并 |
| `source.js` | 镜像顺序、多仓递归、缓存读写、LKG 回退 | 全局决策 |
| `merge.js` | 优先级、去重、spider 分组、确定性输出 | IO |
| `publish.js` | 原子写、版本、gzip、历史清理 | 网络 |
| `aggregate.js` | 编排一轮构建、状态机、指标 | HTTP |
| `server.js` | 只读服务、动态多仓、探针、管理接口 | 构建 |
| `scheduler.js` | 链式定时、失败退避 | 并发控制（由 Aggregator 保证） |

## 3. 一轮构建的生命周期

`Aggregator.runOnce({reason, force})`：

1. **单飞检查**：若 `this.running` 存在，立即返回 `{skipped:true}`。
2. **加载状态**：读取 `data/state.json`；损坏则重命名后从空状态开始。
3. **遍历启用的源**（`concurrency` 限制）：
   a. 取该源的状态；若熔断未到期且 `!force`，直接读 LKG 缓存，不发起请求。
   b. 否则调用 `loadSource`：按 `urls` 顺序尝试镜像；每个镜像可带条件请求头。
   c. 成功后解析 JSON、递归展开多仓、规范化、校验站点数；写缓存。
   d. 全部镜像失败时，若缓存仍在 TTL 内，返回 `stale: true`；否则返回失败。
4. **更新源状态**：成功重置 `failStreak`；stale 或失败累加并可能打开熔断。
5. **收集 parts**：每个 part 带 `sourceId/sourceName/priority/stale/spiderKey`。
6. **合并**：`mergeParts` 选 spider 组、去重、截断、生成 `_meta` 与内容哈希。
7. **发布**：`publishArtifacts` 计算 `changed`，决定是否复用旧 `buildId/generatedAt`，按顺序写文件。
8. **持久化**：写 `state.json`；更新指标；记录摘要日志。

失败分支（第 5 步没有任何 part，或 merge 抛错）：构造 `ok:false` 状态 → `publishFailure` 只写 `status.json` → 写 state → 指标 `up=0`。

## 4. 拉取与多仓展开

### 镜像与条件请求

- `state.activeUrl` 记录上次成功的镜像；只有当前 URL 等于它时才发送 `If-None-Match` / `If-Modified-Since`，避免把 A 镜像的 ETag 发给 B 镜像。
- 收到 `304`：复用缓存，更新 `checkedAt`（证明上游存活），状态 healthy。
- 缓存对象同时保存 `etag`，即使 `state.json` 丢失也能在重启后继续条件请求。

### 多仓递归

`expandConfig(raw, ctx)`：

- `isMultiConfig`：有非空 `urls` 且没有非空 `sites`。
- 子地址相对父配置 URL 解析；只接受 http/https。
- 子地址来自上游，默认用 `isPrivateHostname` 拒绝回环/内网/链路本地/CGNAT/组播地址，除非 `allowPrivateHosts: true`。
- `visited` 集合防止 A→B→A 循环；`depth` 限制嵌套层数。
- 子配置并发拉取（`childConcurrency`），单个子仓失败只记 warning，不拖垮整个源。
- 子仓全部失败 → 整个源失败；部分失败 → `partial: true`，源状态 `degraded`。
- 部分失败时，缓存写入会把“本轮成功子仓”和“上次成功但本轮失败的子仓”合并，标记 `partial: true`；304 路径会把这个标记继续上报为 `degraded`，不会伪装成 healthy。
- 父级 `lives` 不参与子仓合并（TVBox 多仓语义不明确），只保留子仓自己的 `lives`。
- `maxChildrenPerSource` 限制一个源跨层级累计拉取的子仓总数；`sourceTimeoutMs` 触发后不再发起新子仓，`fetch` 也不会在父 signal 已取消时重试。

### 控制台与配置档

`/console` 读取 `/api/catalog`，按源分组展示叶子。选择结果编码进 URL：

```text
/p/<base64url({v,m,s})>/tvbox.json
```

服务端用当前 `multi.json` 校验每个路径，生成 `{urls:[...]}`。因此不需要数据库，也没有用户写入面。`/profiles/*.json` 是构建时按全量/健康/4K/网盘/延迟生成的同构文档；未设置 `publicBaseUrl` 时由服务端按请求 Host 重写 URL。

### 编码/加密解码

`fetcher` 同时返回解码后的文本和原始 `Buffer`。`source.js` 在 `JSON.parse` 之前调用 `decodeConfigBuffer(buffer, text, source.configKey)`：

1. 明文 JSON/JSONC 直接透传。
2. 图片/文本前缀：在 Latin-1 视图里找最后一个 `[A-Za-z0]{8}**`，取后面的 Base64 解码。
3. `2423`：hex → `$#key#$` + AES-CBC 密文 + 13 位 IV；key/IV 右补 `0` 到 16 字节。
4. 纯 hex + `configKey`（或 URL `;pk;`）→ AES-ECB。

解码结果仍走 `parseLooseJson`，所以注释、尾逗号等容错继续生效。算法对应 TVBox `ApiConfig.FindResult()` 和 `AES.java`。

### 缓存格式

`data/cache/<id>.json`：

```json
{
  "version": 4,
  "sourceId": "feimao",
  "fetchedAt": "2026-12-02T14:59:45.417Z",
  "checkedAt": "2026-12-02T15:29:45.417Z",
  "url": "https://6296.kstore.vip/facat.json",
  "kind": "single",
  "etag": "\"abc\"",
  "lastModified": null,
  "parts": [
    {
      "name": "肥猫",
      "url": "https://6296.kstore.vip/facat.json",
      "config": { "spider": "...", "sites": [], "parses": [] },
      "spiderKey": "raw.liucn.cc/box/fty.jar",
      "spiderUrl": "https://raw.liucn.cc/box/fty.jar"
    }
  ]
}
```

`kind` 区分 `single` / `multi`，决定 `sources/<id>.json` 是单配置还是子仓索引。

## 5. 聚合模式

### 5.1 单仓直出 `aggregationMode: "single"`（默认）

不做跨源站点合并。`buildSingleAggregate` 把所有 part 按 `priority` 降序、站点数降序、`sourceId` 字典序排序，取第一个完整配置作为 `/tvbox.json`：

- 保留该 part 的 `spider`、`sites`、`parses`、`lives`，不做任何跨 jar 拼接。
- `_meta.mode = "single"`，`_meta.selected` 记录 `sourceId / partName / url / sites / spider`。
- `_meta` 只描述选中源；完整 spider 分组在 `status.json` / `tree.json`，因此**非选中源的变化不会改变 `/tvbox.json` 的 buildId**。
- `status.totals.sites` 是当前直出的站点数；`availableSites` 是所有叶子合计；`leaves` 是叶子数。
- `multiMode: "leaves"` 时，`/multi.json` 列出**每个单仓叶子**（多仓的子仓也展开），客户端可以逐仓切换；`"sources"` 则退化为每个源一条。
- `homeSections` 为每个单仓生成 `tvboxDesktop.home.sections`（TVBox Desktop 首页内容位），并把第一个板块对应的站点排到 `sites[0]`（Android TVBox 在 `HOME_API` 未设置时默认打开第一个站点）。源里已有的 sections 会保留并过滤掉不存在的站点。

这样 spider 永远匹配，代价是 `/tvbox.json` 只包含一个源。需要“一个配置包含所有源”时显式设置 `aggregationMode: "merged"`。

### 5.2 跨源合并 `aggregationMode: "merged"`

#### 输入

```js
{
  sourceId, sourceName, priority, stale,
  name, url, config,
  spiderKey, spiderUrl
}
```

#### 排序

按 `priority` 降序 → `sourceId` 字典序 → `name` 字典序。**只用码点比较，不用 `localeCompare`**，保证不同机器/locale 输出一致。

#### spider 分组

对每个 part 计算 `spiderKey`（host + pathname，忽略协议与 query）。按 key 分组后，组的排序键：

1. `dependentSites`（`type === 3 && api` 不是 http(s) 的站点数）降序
2. 总站点数降序
3. 优先级和降序
4. key 字典序

第一组为主组。这样“依赖 jar 的站点最多”的源获得主 jar，最大化可用站点。

#### 站点准入

`compatible`：

```text
if (!isSpiderDependent(site)) include
else if (part.spiderKey === primary.key) include
else exclude (计入 excludedBySpider)
```

`all`：全部 include。

#### 去重

按顺序遍历 part 与 site：

1. `key` 完全相同 → 保留先出现的（高优先级）。
2. 指纹 `lower(name)|lower(api)|ext(前 200 字符)` 相同 → 视为重复。
3. 两者都不命中才加入，直到 `maxSites`。

保留先出现者，意味着“高优先级源的定义优先”。这是有意的：高优先级源通常维护更及时。

#### 全局字段

- `spider`：主组 jar；主组没有 jar 时取排序后第一个非空 `spider`。
- `parses`：按 `${type}|${url}` 去重，先到先得。
- `lives`：按 `url` 或 `group|name` 去重。
- `flags` / `doh`：并集去重。
- `headers`：浅合并，先到先得。
- `wallpaper/logo/ads/rules/ijk/danmaku/proxy/hosts`：取第一个非空值。
- `_meta`：生成器版本、构建 ID、模式、spider 分组、选中源、统计、内容哈希。客户端会忽略未知字段。
- `tree.json`：每个源保留展开树（`kind: multi` 的节点带 `children`，`kind: single` 的叶子带 `sites/spider/sample`），失败子仓以 `kind: error` 保留在树里。

#### 确定性

- 输入 part 的遍历顺序固定。
- 站点对象字段顺序由规范化阶段固定（`key,name,type,api` + 原始字段顺序）。
- 不使用时间、随机数、locale 参与内容生成。
- `contentHash = sha256(stableStringify(config))`，`_meta` 不参与哈希。

## 6. 发布协议

### 文件顺序

```text
sources/<id>/<part>.json      （多仓子配置）
sources/<id>.json             （单配置或子仓索引）
multi.json                    （multiMode=leaves 时列出全部单仓叶子）
tree.json                     （聚合树）
home.json                     （只含首页板块引用站点的轻量配置）
tvbox.json
tvbox.pretty.json
status.json
badge.json
index/<buildId>.json          （仅内容变化时）
history/<stamp>-<buildId>.json
manifest.json                 （最后）
```

每个文件通过 `atomicWrite`：同目录临时文件 → `rename`。同文件系统 rename 是原子的，读端不会看到半个 JSON。

### buildId 与 changed

```text
contentHash = hash(aggregate.config)          // 不含 _meta
changed     = previous?.contentHash !== contentHash
buildId     = changed ? shortHash(contentHash + now) : previous.buildId
generatedAt = changed ? now : previous.generatedAt
```

`changed` 使用 **完整发布载荷** 的哈希（`config` + `_meta`），而不是只哈希 `config`。因为 `_meta` 包含源 staleness/摘要，如果只哈希 config，源状态变化时 `buildId` 不变但 `tvbox.json` 字节变化，`index/<buildId>.json` 会与线上文件不一致。`payloadHash` 同时写入 `_meta` 与 `manifest.json`。

`changed=false` 时 `tvbox.json` 字节不变，`writeIfChanged` 跳过写入；`status.json` 因 `checkedAt` 会更新，`manifest.json` 可能因健康计数变化而更新。

### gzip

JSON 产物大于 512 字节时生成 `.gz`。服务端优先返回 `.gz`（带 `Content-Encoding: gzip` 与 `Vary`），ETag 加 `-gz` 后缀区分表示。

### 历史清理

`history/` 保留 `historyKeep` 个；`index/` 保留 `max(historyKeep*2, 20)` 个。按文件名排序删除最旧。

## 7. 失败矩阵

| 故障 | 行为 | 客户端影响 |
| --- | --- | --- |
| 某镜像 5xx/超时 | 尝试同源下一个镜像 | 无 |
| 某源全部镜像失败，缓存未过期 | 使用 LKG，`degraded` | 无（可能略旧） |
| 单仓直出源故障 | 有缓存则继续直出，无缓存则顺延到下一优先级叶子 | `/tvbox.json` 可能切换源 |
| 某源缓存过期 | `failed`，其余源继续发布 | 该源站点消失 |
| 多仓部分子仓失败 | 使用成功子仓，`degraded` | 少部分站点 |
| 所有源失败 | 不覆盖 `tvbox.json`，`status.ok=false`，healthz 503 | 继续拿上一版 |
| 进程崩溃 | 重启后读 state/cache，条件请求 | 短暂 5xx（若同时重启） |
| 磁盘满 | 发布抛错，旧文件保留 | 继续拿上一版 |
| `state.json` 损坏 | 重命名为 `.corrupt-*`，从空状态开始 | 可能全量重拉，无内容损失 |
| 缓存 JSON 损坏 | `readJsonSafe` 返回 null，视为无缓存 | 该源可能 failed |

## 8. 并发与进程模型

- 单进程、单事件循环；所有 IO 异步。
- `mapLimit` 控制源级/子仓级并发，避免瞬间打开上百个 socket。
- `Aggregator.running` 保证同一时刻只有一个构建；`/api/refresh` 与 scheduler 共享该锁。
- Scheduler 用 `setTimeout` 链而不是 `setInterval`，慢构建不会叠加。
- 进程退出：CLI 捕获 SIGINT/SIGTERM，停止 scheduler，`server.close()` + `closeAllConnections()`，最多等 5 秒。

## 9. 安全边界

| 面 | 措施 |
| --- | --- |
| 上游 URL | 仅 http/https；`fetch` 不跟随非 http 重定向 |
| 子仓 SSRF | 默认拒绝私有/回环/链路本地/CGNAT/组播/IPv4-mapped IPv6；重定向逐跳复检 |
| 响应体 | 流式读取，超过 `maxBytes` 立即取消；`Content-Length` 仅作快速预检 |
| 加密配置 | 解码在内存中完成，不执行上游代码；AES 仅使用 Node `crypto` 的 CBC/ECB 解密 |
| 递归 | `maxNestedDepth`、`maxChildrenPerMulti`、`maxChildrenPerSource`、`visited` |
| 管理接口 | Bearer Token + `timingSafeEqual`；未配置 token 时 403 |
| 配置控制台 | `/console` 只读目录 + `/api/probe` 探活；选择令牌只含源路径，无凭证；探活单源并发 1、全局 2、30 秒缓存 |
| 凭证管理 | `/config/<secret>` 页面 + `/api/credentials`；写接口需要同一 secret，文件 0600，`no-store`；`configCenter` 可注入 `csp_Hub` WebView 线路 |
| 网盘凭证 | 默认关闭；仅 `allowCredentials: true` 的源会被重写；凭证 URL 带随机路径段且 `no-store`；`config/credentials.json` 已 gitignore |
| 静态文件 | 解码后拒绝 `..`/NUL；解析后必须位于 `distDir` 内；只允许 `.json`/`.txt` |
| 日志 | 不打印 token；错误信息截断 |
| 第三方代码 | 不执行上游 jar/JS；只透传 URL |

DNS 重绑定不在应用层防护范围内；对不可信上游，建议配合容器网络策略/出站防火墙。

## 10. 扩展点

- **新增全局字段**：在 `normalize.js` 的 `GLOBAL_*` 列表与 `merge.js` 的 `GLOBAL_SINGLE_FIELDS` 增加；注意确定性。
- **共享网盘凭证**：`src/lib/credentials.js` 只重写 `ext` 中 `token.json` 段；新增 Spider 类型时补充对应注入规则，保持默认关闭 + 源级 opt-in。
- **新增源级选项**：`config.js` 校验 → `sources[]` 保留字段 → `source.js` 使用。
- **站点级健康探测**：可在 merge 前增加 probe 阶段，输出 `siteHealth` 并从站点列表过滤；需要独立缓存与“至少保留 N 个”策略，当前未实现。
- **新发布目标**：`publishArtifacts` 之后增加 S3/WebDAV 上传；保持“先子后主”的顺序。
- **多实例**：当前是单写者模型。多实例部署应只让一个实例构建，其余只读 `dist/`（共享卷或对象存储），否则会互相覆盖 state/cache。
