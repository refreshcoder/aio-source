# Netlify Functions 部署

## 当前站点

```text
https://aio-source.netlify.app
```

## 可用接口

静态：

- `/tvbox.json`
- `/multi.json`
- `/home.json`
- `/sources/*`
- `/profiles/*`
- `/hub-*.jar`
- `/console`
- `/api/catalog`（重写到静态 `/api/catalog.json`）

Netlify Functions：

- `/p/<token>/tvbox.json`：multi / single / all / merged
- `/p/<token>/home.json`：merged 的主页接口
- `/api/probe?source=<id>`：上游探测
- `/api/refresh`：返回 501，静态部署不能本地重建

## 构建

`netlify.toml` 的构建命令是：

```bash
TVBOXHUB_PUBLIC_BASE_URL=${URL:-https://aio-source.netlify.app} node src/cli.js build
```

发布目录：

```text
dist
```

函数目录：

```text
netlify/functions
```

构建会自动生成：

- `dist/api/catalog.json`
- `dist/api/runtime.json`
- `dist/console.html`
- `dist/index.html`
- `dist/_redirects`
- 静态聚合产物

## 自动更新的两种方式

### 方式 A：Netlify 连接 GitHub（推荐）

Netlify Site configuration → Build & deploy → Link repository：

```text
仓库: refreshcoder/aio-source
分支: main
构建命令: 由 netlify.toml 提供
发布目录: dist
```

之后每次 `main` 更新都会重新构建。定时抓取仍由 GitHub Actions 每 3 天构建；如果要让 Netlify 也在 3 天周期自动重建，需要创建一个 Netlify Build Hook，并让 GitHub Actions 调用它（把 hook URL 放进仓库 Secret）。

### 方式 B：GitHub Actions 直接部署

在 GitHub Actions 增加 Netlify 部署步骤，需要仓库 Secret：

- `NETLIFY_AUTH_TOKEN`
- `NETLIFY_SITE_ID`

然后执行：

```bash
netlify deploy --prod --dir=dist --functions=netlify/functions
```

## 说明

- `/api/catalog` 是静态文件重写，不消耗 Function；
- `/p` 和 `/api/probe` 在 Function 中运行时从同一站点的静态文件读取数据，不依赖本地磁盘；
- 配置中心 token 仍只存在客户端 `127.0.0.1:15978`，函数不会接触 token；
- `/api/refresh` 已禁用，避免静态部署误以为能重建本地状态。
