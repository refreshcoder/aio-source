# csp_Hub（Phase 0 原型）

一个在影视仓/TVBox app 内运行的本地配置中心：

- 启动 `127.0.0.1:15978` 本地 HTTP 服务；
- `GET /config`：本地 token 管理页；
- 影视仓站点页提供「网盘配置」「使用说明」两个 tab（`type_id` 用数字字符串，兼容 TVBox 的分类解析）；
- `GET /api/token` / `POST /api/token`：读写 app 私有存储；
- `GET /token.json`：所有云盘 Spider 读取的统一 token；
- token 只存在 app 的 `SharedPreferences`，不上传聚合服务。

## 配置

构建时开启本地 token 与配置中心线路：

```json
"publicBaseUrl": "https://hub.example.com",
"localToken": {
  "enabled": true,
  "url": "http://127.0.0.1:15978/token.json",
  "configUrl": "http://127.0.0.1:15978/config"
},
"configCenter": {
  "enabled": true,
  "name": "⚙ 聚合配置中心",
  "jar": "",
  "url": ""
}
```

构建后：

- `/tvbox.json` 和每个 `/sources/<id>.json` 的站点列表出现 `hub-config`；
- `/multi.json` / `/p` 指向的每个单仓都能看到该站点；
- 所有标准 `token.json` 引用变成 `http://127.0.0.1:15978/token.json$$$...`；
- `hub.jar` 发布到 `<publicBaseUrl>/hub.jar`。

也可以手工加线路：

```json
{
  "key": "hub-config",
  "name": "⚙ 聚合配置中心",
  "type": 3,
  "api": "csp_Hub",
  "jar": "https://your-hub.example.com/hub.jar",
  "ext": "http://127.0.0.1:15978/config",
  "searchable": 0,
  "quickSearch": 0,
  "changeable": 0,
  "filterable": 0
}
```

## 真机验证清单（尚未完成）

1. 站点级 `jar` 是否加载，是否允许多 jar 共存；
2. `csp_Hub` 是否在云盘站点第一次读 token 前初始化；
3. 15978 端口是否被其他功能占用；
4. WebView 是否能打开 `http://127.0.0.1:15978/config`；
5. 保存后 `/token.json` 是否立即返回新值；
6. 影视仓重载后多个源的云盘站点是否能播放。

**如果第 2 条不成立**，需要把 `csp_Hub` 改为全局 spider/首站点预加载，或明确要求用户先打开配置中心。

## 构建

需要 JDK、Android SDK 的 `android.jar`、R8/d8：

```bash
cd spider
javac -source 8 -target 8 -cp /path/to/android.jar -d out \
  src/com/github/catvod/crawler/Spider.java \
  src/com/github/catvod/spider/Init.java \
  stubs/org/json/JSONObject.java \
  src/com/github/catvod/spider/Hub.java
java -cp /path/to/r8.jar com.android.tools.r8.D8 \
  --release --min-api 21 --lib /path/to/android.jar --classpath out \
  --output dex \
  out/com/github/catvod/spider/Hub.class \
  'out/com/github/catvod/spider/Hub$1.class' \
  'out/com/github/catvod/spider/Hub$2.class' \
  'out/com/github/catvod/spider/Hub$3.class'
jar cf hub.jar -C dex classes.dex
```

`stubs/org/json/JSONObject.java` 只用于编译；运行时使用 Android 自带的 `org.json`，不会打进 jar。
