# dockeralias

基于 Cloudflare Workers 的 Docker Registry v2 只读别名代理 + 可视化配置面板。

- `/v2/<alias>/manifests/<tag|digest>`：Worker 代理上游 manifest/config 等元信息。
- `/v2/<alias>/blobs/<digest>`：Worker 只向上游 registry 查询真实 blob 地址；若上游返回跳转，则对 Docker 客户端返回 `307 Location: <真实地址>`，layer 数据不经过 Worker。
- `/admin`：可视化维护镜像别名，支持 D1 或 KV 存储。
- 支持 Docker Hub / GHCR / Quay 等标准 Registry v2 的公开镜像。

> 目标是让 `docker pull your-domain/alpine:latest` 实际读取 `docker.io/library/alpine:latest`，同时大层下载通过 `307` 直接跳到上游 CDN/对象存储，不消耗 Cloudflare Workers 代理流量。

## 快速开始

```bash
npm install
npm run dev
```

如果当前运行环境不允许监听端口，也可以运行不启端口的本地 smoke test：

```bash
npm run smoke
```

项目还提供一个 Node 本地适配器，方便在非 Wrangler 环境启动测试服务：

```bash
npm run local
# 默认 http://127.0.0.1:8787/admin，token 为 dev-token
```

部署：

```bash
npm run deploy
```

## 管理后台

访问：

```text
https://你的域名/admin
```

后台 API 需要 `ADMIN_TOKEN`。生产环境建议使用 Secret：

```bash
wrangler secret put ADMIN_TOKEN
```

本地开发也可以临时在 `wrangler.toml` 的 `[vars]` 里放：

```toml
ADMIN_TOKEN = "change-me"
```

打开 `/admin` 后输入同一个 token，即可查看、新增、更新、删除别名。

## 存储后端选择

`wrangler.toml`：

```toml
[vars]
CONFIG_BACKEND = "auto"
DEFAULT_REGISTRY = "docker.io"
ALIASES = "{}"
BLOB_PROXY_FALLBACK = "error"
```

`CONFIG_BACKEND` 可选：

- `auto`：优先 D1，其次 KV，最后 `ALIASES` 变量。
- `d1`：强制 D1；如果没有绑定则回退到只读 `ALIASES`。
- `kv`：强制 KV；如果没有绑定则回退到只读 `ALIASES`。
- `vars`：只使用 `ALIASES`，不可在后台编辑。

## 使用 D1 存储别名

创建 D1：

```bash
wrangler d1 create dockeralias
```

把输出的 `database_id` 填入 `wrangler.toml`：

```toml
[[d1_databases]]
binding = "ALIASES_DB"
database_name = "dockeralias"
database_id = "你的 database_id"
migrations_dir = "migrations"
```

执行迁移：

```bash
# 本地
wrangler d1 migrations apply dockeralias --local

# 远程
wrangler d1 migrations apply dockeralias --remote
```

迁移文件在：

```text
migrations/0001_aliases.sql
```

D1 表结构：

```sql
aliases(alias TEXT PRIMARY KEY, target TEXT, created_at TEXT, updated_at TEXT)
```

## 使用 KV 存储别名

创建 KV namespace：

```bash
wrangler kv namespace create ALIASES_KV
```

把输出填入 `wrangler.toml`：

```toml
[[kv_namespaces]]
binding = "ALIASES_KV"
id = "你的 namespace id"
```

KV 中每条别名保存为：

```text
key:   alias:<alias>
value: <target image>
```

例如：

```text
alias:alpine = docker.io/library/alpine
```

## 配置别名示例

可在 `/admin` 添加：

```json
{
  "alpine": "docker.io/library/alpine",
  "nginx": "docker.io/library/nginx",
  "ghcr-demo": "ghcr.io/owner/image",
  "quay-demo": "quay.io/org/image"
}
```

映射规则：

- 精确或前缀匹配最长 alias。
- 未命中 alias 时，默认按 `DEFAULT_REGISTRY` 解析。
- `docker.io/nginx` 或 `nginx` 会自动补成 Docker Hub 官方镜像 `library/nginx`。

## 使用示例

假设 Worker 绑定域名为 `registry.example.com`：

```bash
docker pull registry.example.com/alpine:latest
docker pull registry.example.com/nginx:1.27
```

测试协议入口：

```bash
curl -i https://registry.example.com/v2/
curl -I -H 'Accept: application/vnd.oci.image.index.v1+json' \
  https://registry.example.com/v2/alpine/manifests/latest
```

测试后台 API：

```bash
curl -H "Authorization: Bearer $ADMIN_TOKEN" \
  https://registry.example.com/admin/api/config

curl -X PUT -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"target":"docker.io/library/alpine"}' \
  https://registry.example.com/admin/api/aliases/alpine
```


## Blob/layer 流量安全策略

生产默认策略是 **redirect-only**：

1. Worker 对 `/blobs/<digest>` 请求上游 registry。
2. 如果上游返回 `3xx Location`，Worker 返回 `307 Location` 给 Docker 客户端。
3. Docker 客户端随后直接访问上游 CDN/对象存储下载 layer。
4. 如果上游没有返回 `Location`，Worker 返回 `502 BLOB_REDIRECT_UNAVAILABLE`，不会把 layer 内容转发给客户端。

也就是说，大 layer 不会穿过 Cloudflare Worker。这样会牺牲少数不支持 blob 重定向的 registry 兼容性，但可以避免 Worker 变成大文件中转。

## 当前限制

- 只读 Registry：不支持 push、mount、upload、delete。
- 主要面向公开镜像；私有上游需要额外增加凭据注入。
- blob/layer 默认绝不走 Worker 流式代理：只有上游返回 `Location` 时才返回 `307`；如果上游不支持 blob 重定向，会返回 `502 BLOB_REDIRECT_UNAVAILABLE`，以避免消耗 Cloudflare 流量。
- KV 是最终一致；如果希望配置更新后强一致，建议用 D1。
- 仅调试时可设置 `BLOB_PROXY_FALLBACK = "stream"` 允许流式代理；生产环境不要开启。
- Cloudflare 的请求体/响应体、CPU、带宽和缓存行为受你的 Worker/账户限制约束。

## 文件结构

```text
src/index.ts              Worker 入口、Registry 代理、Admin UI/API
migrations/0001_aliases.sql  D1 初始化 SQL
wrangler.toml             Workers 配置与绑定示例
```
