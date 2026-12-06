# 运维手册

面向部署 TVBox Hub 的人。命令默认在项目根目录执行，服务监听 `127.0.0.1:8080`。

## 1. 日常检查清单

| 频率 | 检查 |
| --- | --- |
| 每天 | 打开 `/` 状态页：`ok=true`、健康源数量、`publish_age` 是否正常；`/tree` 检查单仓叶子与失败子仓 |
| 每天 | 打开 `/home.json`：确认首页板块引用的站点存在、`tvboxDesktop.home.sections` 非空 |
| 按需 | 打开 `/console` 测试异常源、生成临时配置；预置档在 `/profiles/index.json` |
| 每天 | `curl -fsS localhost:8080/healthz` 返回 200 |
| 每周 | 看 `dist/status.json` 里 `failed/degraded` 的源，决定是否换镜像或禁用 |
| 每周 | 看 `data/` 与 `dist/` 磁盘占用（正常 < 50 MiB） |
| 每月 | 检查 Node.js 版本与依赖（无运行时依赖，主要是 Node 安全更新） |
| 变更后 | `node src/cli.js check` 再重启 |

## 2. 健康与指标

### 端点

| 端点 | 用途 |
| --- | --- |
| `/healthz` | 200 = 最近状态 ok 且未超过 `max(3×刷新间隔, 45 分钟)`；否则 503 |
| `/readyz` | 200 = `dist/tvbox.json` 存在（容器启动探针） |
| `/metrics` | Prometheus 文本格式 |
| `/api/status` | JSON 状态（含 `ageSeconds`） |
| `/api/sources` | 仅源数组 |
| `/api/version` | 版本、Node 版本、uptime |
| `/status.json` | 同 `/api/status`，静态路径兼容 |

### 建议告警

```promql
# 两小时没有成功发布（generatedAt 不再前进；失败时不会归零）
tvboxhub_publish_age_seconds > 7200

# 状态检查本身过期（进程卡死/调度未跑）
tvboxhub_status_age_seconds > 3600

# 所有源都不可用
tvboxhub_sources_healthy == 0

# 最近一小时失败构建超过 2 次
increase(tvboxhub_builds_total{result="failure"}[1h]) > 2

# 聚合结果异常缩水
tvboxhub_sites < 50

# 单源持续不可用（可选，按 id 过滤）
tvboxhub_source_up{id="feimao"} == 0
```

### 日志

默认 JSON lines（非 TTY）或人类可读（TTY）。关键事件：

- `开始聚合` / `聚合完成`：每轮摘要（sites、healthy/degraded/failed、buildId、耗时）。
- `源拉取失败，尝试下一个镜像`：镜像级失败。
- `子配置加载失败`：多仓子仓失败，带 URL 与原因。
- `已发布聚合配置`：changed、buildId、站点数。
- `聚合失败，继续提供上一版配置`：全局失败。
- `定时聚合异常`：调度器捕获的未预期异常。

生产建议：

```bash
journalctl -u tvbox-hub -f
# 或
docker compose logs -f --tail=200
```

日志不包含 token；源 URL 会完整打印，注意是否含私有 query token。

## 3. Runbook

### 3.0 提交前自测

```bash
npm run selftest
```

使用本地 mock 源和临时 HTTP 服务，检查单仓/合并/多仓/主页接口、配置中心线路、token 重写、`hub.jar` 和 `/console`。不访问外网、不使用真实凭证；失败退出非零。真机 jar/WebView 仍需单独验证。

Android 侧用 Robolectric 模拟运行时：

```bash
android-sim/gradlew -p android-sim test --no-daemon
```

它执行 `Hub.init()`、本地 `15978`、token 存储和 `/api/selftest`。JVM 不加载 DEX，最终 jar 的 DEX 契约由 `npm run selftest` 检查；完整 DEX 加载需要 Android instrumentation。

### 3.1 所有源失败（`ok=false`，healthz 503）

1. 看 `/status.json` 的 `error` 与每个源的 `error`。
2. 判断是网络问题还是源问题：
   ```bash
   curl -I -m 10 https://6296.kstore.vip/facat.json
   getent hosts raw.liucn.cc
   ```
3. 如果是本机 DNS/出口问题：修复网络后手动刷新。
   ```bash
   curl -X POST -H "Authorization: Bearer $TVBOXHUB_TOKEN" \
     "http://127.0.0.1:8080/api/refresh?force=1"
   ```
4. 如果多个源同时失效：先确认不是上游集中换域名；临时在 `config/sources.json` 增加可用镜像/新源，重启服务。
5. 如果只是所有缓存都过期：`data/cache/` 是否被清理？检查磁盘权限。
6. 客户端此时仍会拿到上一版 `tvbox.json`；不要删除 `dist/`。

### 3.2 单个源 failed

```bash
node src/cli.js sources
node src/cli.js validate <该源的 URL>
```

- `HTTP 403/401`：可能需要 `headers`（Referer/UA），或该源限制机房 IP。换镜像或禁用。
- `HTTP 404`：源迁移，找新地址。
- `无法解析 JSON：Unexpected token '<'`：返回了 HTML（防护页/错误页），通常是反爬或域名失效。
- 响应以 `2423` 开头、含 `[A-Za-z0]{8}**`、或为纯 hex：属于 TVBox 加密接口，正常应被 [decoder](../src/lib/decoder.js) 自动解码。仍失败时先用 `node src/cli.js validate <url>` 看原始响应；纯 hex 的外部密钥通过 URL `;pk;密钥` 或 `configKey` 提供。
- 图片源返回 `PNG`/`JPEG` 但无 marker：可能是 LSB 隐写或纯图片，当前不解码，保持失败即可。
- `请求超时`：网络不可达；确认 `fetchTimeoutMs` 是否过小。
- `有效站点数 0`：配置结构变了，用 `validate` 看实际字段。

临时禁用：

```jsonc
{ "id": "bad-source", "enabled": false, ... }
```

改完重启。缓存与状态保留，重新启用后可继续用 LKG。

### 3.3 源长期 degraded

`degraded` 有三种原因：

1. **使用 LKG 缓存**：上游一直失败但缓存未过期。看 `status.sources[].error` 与 `cacheAgeMs`（在 state 中）。
2. **多仓部分子仓失败**：看 `warnings` 与日志里的 `子配置加载失败`。成功的子仓会更新，失败的子仓沿用上次成功结果并保留在缓存中；只要站点数稳定就不用处理。
3. **缓存标记为 partial**：上次多仓没有完整展开，304 命中时会继续报 `degraded`，直到某一轮完整成功。

单仓直出模式下，`degraded` 源不会影响 `/tvbox.json`，除非它正好是当前选中的源；此时会优先使用它的 LKG，缓存过期才顺延到下一个叶子。

如果 `degraded` 且站点数持续下降，考虑把该源换成更稳定的镜像，或调低 `staleTtlHours` 让它尽快失败（不推荐，通常保留 72h 更稳）。

### 3.4 构建时间过长

默认单源预算 `sourceTimeoutMs=120s`，多仓子仓并发 `childConcurrency=6`。一个 30+ 子仓、其中多个超时的多仓可能耗时 50s 以上，这是正常的。

优化：

- 降低 `fetchTimeoutMs`（例如 8000），让坏地址更快失败。
- 提高 `childConcurrency`（例如 8–10），注意别把出口打满。
- 对长期只有少量子仓可用的多仓，直接改用其中可用的子仓地址作为单仓源。
- 把 `refreshIntervalMinutes` 调大（默认 4320，即 3 天），减少总请求量。

### 3.5 发布年龄过大（`publish_age_seconds` 持续增长）

1. 服务是否还在跑？`systemctl status tvbox-hub` / `docker compose ps`。
2. 是否有构建卡住？`/api/status` 的 `checkedAt` 不变，日志没有“聚合完成”。
3. 单源卡住会拖慢整轮，但 `sourceTimeoutMs` 会兜底；如果超过预算仍未结束，检查是否有大量子仓在排队。
4. 重启服务；启动时会立即跑一轮（没有 manifest 时）或等 scheduler 第一轮。
5. 检查磁盘是否满：`df -h`；发布失败会在日志里出现 `ENOSPC`。

### 3.6 磁盘/权限问题

正常占用：`data/` 约 200 KiB–2 MiB，`dist/` 约 1–5 MiB（含历史与 gzip）。如果远大于此，检查：

```bash
du -sh data/* dist/*
ls -la data/cache | head
```

- `EACCES`：运行用户对 `data/`、`dist/` 没有写权限。Docker 下注意宿主机目录属主。
- `ENOSPC`：清理 `dist/history`、`dist/index`，或调小 `historyKeep`。
- 只读文件系统：容器用了 `:ro` 挂载 `dist`/`data`，改为可写。

### 3.7 状态/缓存损坏

`state.json` 损坏会自动重命名并重建，不需要人工干预。缓存损坏时该源会当作无缓存处理，下一轮重新拉取。

强制重置：

```bash
systemctl stop tvbox-hub
rm -rf data/
systemctl start tvbox-hub
```

`dist/` 保留，客户端在重建期间仍能拿到上一版。

### 3.8 回滚到上一版

```bash
ls -lt dist/history | head
cp dist/history/20261202T145945Z-20b4a7446e.json dist/tvbox.json.tmp
mv dist/tvbox.json.tmp dist/tvbox.json
```

- 服务端按 mtime 生成 ETag，替换后立即生效。
- 若使用 GitHub Actions 静态发布，回滚需要把历史文件提交回 `publish` 分支，或直接 revert 对应提交。
- 回滚后建议在下一轮构建前修正上游/配置，否则新构建会再次覆盖。

### 3.9 轮换网盘凭证

网盘凭证：

1. 打开 `/config/<credentials.token>`（需要 `credentials.enabled=true`）在线编辑；或直接编辑 `config/credentials.json`（格式同 `token.json`，字段为空表示未登录）。在线保存会以 0600 原子写入，新请求立即生效。
2. 只对可信源保留 `"allowCredentials": true`；其余源保持关闭。
3. 触发一次构建；凭证 URL 形如 `/credential/<随机段>/token.json`。
4. 凭证 URL 是 bearer secret：不要发到公开群、日志或截图；建议在反代层再加 IP/鉴权限制。
5. 发现异常访问时，立即更换 `settings.credentials.token` 并重新构建，旧 URL 失效（服务端按新路径匹配）。

注意：`token.json` 派 Spider 可能把 cookie 转发到作者服务器（`proxy` 模式），只给可信源开启。`credentials.file` 已在 `.gitignore` 中，不要提交真实凭证。

### 3.10 轮换管理 Token

1. 生成新 token：`openssl rand -hex 24`。
2. 更新 `TVBOXHUB_TOKEN`（或 `config/sources.json` 的 `server.adminToken`）。
3. 重启服务。
4. 更新调用方（CI/监控/脚本）。

`/api/refresh` 未配置 token 时返回 403，这是有意的默认关闭。

### 3.11 升级

```bash
git pull
npm test
node src/cli.js check
systemctl restart tvbox-hub   # 或 docker compose up -d --build
```

无运行时依赖，不需要 `npm install`。升级后重点看：

- `status.json` 的 `schemaVersion` 是否变化；
- `dist/manifest.json` 的 `version`；
- 第一轮构建是否成功、站点数是否异常。

### 3.12 多实例部署

当前是**单写者**模型：state/cache/发布都假设只有一个进程在写。多实例时：

- 只让一个实例执行 `serve`（构建 + 发布）；
- 其他实例只读共享的 `dist/`（NFS/对象存储/只读卷），或直接由 CDN/静态服务器提供；
- 不要让两个实例共享 `data/` 并同时构建，否则会互相覆盖 `state.json` 与缓存。

需要真正水平扩展时，把“构建”和“服务”拆成两个部署：构建器写对象存储，服务层只读。

## 4. 容量与性能

| 指标 | 典型值 |
| --- | --- |
| 源数量 | 6–30 |
| 聚合站点 | 300–1500 |
| `tvbox.json` | 100–400 KiB |
| 一轮构建 | 5–60s（取决于多仓子仓数量与超时） |
| 内存 | < 100 MiB |
| 磁盘 | `data` < 5 MiB，`dist` < 20 MiB（24 版历史） |
| 请求 | 客户端拉取是低频只读；`/metrics` 建议 15–60s 一次 |

单轮构建的请求量约为：源数 × 镜像数 + 多仓子仓数。30 个源、每源 2 镜像、10 个子仓，大约 90 次 HTTP 请求/3 天，对出口压力很小。

## 5. 备份

需要备份的只有：

- `config/sources.json`（源清单与设置）
- `data/cache/`（可选；丢了会全量重拉，不影响正确性）
- `dist/history/`（可选；用于回滚）

`state.json` 不需要备份，它会自动重建；备份反而可能带回旧的熔断状态。

## 6. 安全事件处理

- 怀疑 token 泄露：立即轮换并重启；检查反代访问日志中的 `POST /api/refresh`。
- 怀疑上游投毒（配置里出现内网地址/异常 URL）：`allowPrivateHosts` 保持 `false`；检查 `dist/tvbox.json` 的 `spider`、`parses`、`sites[].api` 是否出现陌生域名；必要时禁用该源并清缓存。
- 客户端执行第三方 jar 的风险不在服务端控制范围内；只聚合可信来源。
