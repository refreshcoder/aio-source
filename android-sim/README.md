# Android 模拟环境测试

用 Robolectric 在 JVM 里模拟 Android 运行时，直接执行 `Hub`：

- `Hub.init(context, "")` 启动 `127.0.0.1:15978`；
- 通过真实 HTTP 访问 `/health`、`/config`、`/api/token`、`/token.json`、`/api/selftest`；
- 使用 Robolectric 的 `SharedPreferences` 验证 token 持久化；
- 调用 `homeContent` / `categoryContent` 验证返回结构。

## 运行

```bash
android-sim/gradlew -p android-sim test --no-daemon
```

第一次会下载 Gradle、Robolectric、`android-all`，需要网络。

## 说明

- 测试对象是 `spider/src` 里的 `Hub.java`，与打进 `hub.jar` 的代码同源；
- `npm run selftest` 会检查最终 `hub.jar` 的 DEX 是否包含 `classes.dex` 和 `/api/selftest`；
- JVM 不能直接加载 Android DEX，所以这里不是“加载 hub.jar 的 DEX”，而是编译同一份源码跑 Robolectric。真正的 DEX 加载需要 Android 模拟器/真机 instrumentation 测试。
- `libs/monitor.jar`、`libs/tracing.jar` 从 AndroidX AAR 中提取，供纯 Java Gradle 工程使用；正式 Android 工程应直接依赖 AAR。
