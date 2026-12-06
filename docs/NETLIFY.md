# Netlify 静态部署

## 当前站点

```text
https://aio-source.netlify.app
```

可用：

- `/tvbox.json`
- `/multi.json`
- `/home.json`
- `/sources/*`
- `/profiles/*`
- `/hub-*.jar`

不可用（需要 Netlify Functions）：

- `/p/<token>`
- `/console`
- `/api/catalog`
- `/api/probe`
- `/api/refresh`

## 自动更新

当前 GitHub Actions 每 3 天构建并推送到 `publish` 分支。推荐在 Netlify 里把站点连接到：

```text
仓库: refreshcoder/aio-source
分支: publish
构建命令: 留空
发布目录: .
```

这样 `publish` 分支每次更新都会自动部署。

workflow 的 `TVBOXHUB_PUBLIC_BASE_URL` 已指向：

```text
https://aio-source.netlify.app
```

以后换自定义域名时同步修改该变量。

## 完整 FaaS 还缺什么

- `/p` 选择器改为 Netlify Function；
- `/console` 静态页；
- `/api/catalog`、`/api/probe` Function；
- `/api/refresh` 改为触发 GitHub Actions；
- 构建产物存储/版本与 Netlify 部署衔接。

静态版不包含这些动态接口。
