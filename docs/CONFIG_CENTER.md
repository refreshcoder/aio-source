# 配置控制台与 TVBox 内配置中心

## 已实现：网页控制台（方案 A）

入口：`/console`

能力：

- 按源分组展示全部单仓叶子，显示健康状态、站点数、优先级；
- 模式：合并单仓 / 多仓切换 / 单仓直出 / 全源多仓；
- 每个源“测试”按钮 → `GET /api/probe?source=<id>`，现场拉取并返回站点数、仓数、耗时，30 秒缓存；
- 生成无状态选择地址：
  ```text
  /p/<base64url({"v":1,"m":"merged","s":["sources/..."]})>/tvbox.json
  ```
  `merged` 返回单仓 `sites` 数组，并额外提供 `/p/<token>/home.json` 作为该选择的主页接口；`multi` 返回 `urls` 仓库列表；
  选择只存在 URL 中，不落库；可复制、收藏、转二维码；
- 预置配置档：
  - `/profiles/all.json`
  - `/profiles/stable.json`
  - `/profiles/4k.json`
  - `/profiles/cloud.json`
  - `/profiles/fast.json`
- 所有配置档和选择地址都是 TVBox 多仓 `urls` 文档，可直接填入“配置地址”。

### 工作流

1. 手机/电脑打开 `https://hub/console`；
2. 勾选单仓（或选“全源”）；
3. 点“生成地址”，复制；
4. 影视仓/TVBox → 设置 → 配置地址，粘贴；
5. 需要改配置时回控制台重新生成，或直接用 `/multi.json` 在客户端里切换。

控制台不写入服务器状态，因此不需要登录；它只能读取公开的源目录和触发有限次数的探活。

## 已实现（实验性）：`csp_Hub` 本地 token 服务

`spider/hub.jar` 是一个已编译但**尚未真机验证**的本地配置中心：

- 在 app 内启动 `127.0.0.1:15978`；
- `/config` 是本地 token 管理页；
- `/token.json` 返回 app 私有存储中的统一 token；
- token 不上传聚合服务。

开启方式见 [spider/README.md](../spider/README.md)：

```json
"localToken": {
  "enabled": true,
  "url": "http://127.0.0.1:15978/token.json",
  "configUrl": "http://127.0.0.1:15978/config"
},
"configCenter": {
  "enabled": true
}
```

## 下一阶段：真机验证 `csp_Hub`

目标：在影视仓/TVBox 的站点列表里出现“⚙ 聚合配置中心”，点开后用 WebView 打开 `/console`，让用户不离开 TVBox 就能改配置。

### 形态

```json
{
  "key": "hub-config",
  "name": "⚙ 聚合配置中心",
  "type": 3,
  "api": "csp_Hub",
  "jar": "https://hub.example.com/hub.jar"
}
```

`com.github.catvod.spider.Hub` 继承 TVBox 的 `Spider`：

- `homeContent`：返回一个“打开聚合配置中心”的条目；
- `detailContent` 或 `playerContent`：在 `Init.getActivity()` 上用 `WebView` 打开：
  ```text
  http://127.0.0.1:15978/config
  ```
- 页面内完成选源、测试、生成配置地址；
- 保存后提示“回到设置，重新选择配置/重启 TVBox”；
- 不在 spider 里保存用户密码或网盘凭证。

### 需要验证的兼容点

1. **站点级 jar**：单仓直出时全局 `spider` 是选中源的 jar；`csp_Hub` 必须通过站点级 `jar` 加载，需验证影视仓/FongMi 是否支持多 jar 共存。
2. **WebView**：不同壳的 WebView、JS bridge、弹窗、返回键行为不同。
3. **配置生效**：TVBox 配置在启动/重载时读取，spider 无法即时替换全局配置，只能提示用户重载。
4. **TV 遥控器**：WebView 表单在电视上操作困难，建议手机扫码打开同一页面；TV 端只做入口。

### 构建链

1. 用 Java 写 `Hub`，依赖 catvod spider 接口；
2. `javac` 编译；
3. Android `d8` 转 dex；
4. 打包 `classes.dex` 为 jar；
5. 托管 `hub.jar`，在配置里加站点；
6. 在影视仓真机验证；再回归 TVBox/FongMi。

当前环境已用 Android `android.jar` + R8/d8 编译出 `spider/hub.jar`，但没有影视仓/FongMi 真机，尚未验证站点级 jar 加载和 WebView 行为；先按实验性功能提供，不要当作稳定能力。

## API 约定

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/console` | 控制台页面 |
| GET | `/api/catalog` | 源目录、叶子、配置档、状态 |
| GET | `/api/probe?source=<id>` | 现场测试一个源 |
| GET | `/p/<token>/tvbox.json` | 无状态选择配置 |
| GET | `/profiles/<id>.json` | 预置配置档 |
| GET | `/profiles/index.json` | 配置档索引 |

## 安全边界

- 控制台公开只读 + 探活；不提供写入、删除、凭证查看。
- 选择 token 只包含源路径，不含密钥；服务端会按当前目录校验，未知路径返回 400。
- `/api/probe` 单源并发 1、全局并发 2，30 秒缓存，避免被当作扫描器。
- 纯 FaaS 目标下使用 `settings.localToken`，token 只在 app 内；服务端 `settings.credentials` 仅保留给旧的动态部署/开发调试。
