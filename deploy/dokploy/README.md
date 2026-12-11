# Dokploy 上的 Umami 私有后台

[compose.yaml](./compose.yaml) 用于已有的 Dokploy **Docker Compose** 项目。统计网站继续通过原域名加载脚本、上报事件，管理员通过 SSH 隧道打开完整后台。以下步骤假设 PostgreSQL 与 Umami 在同一项目，现有命名卷为 `db-data`，数据库和应用账号均为 `umami`。

## 部署前

保存当前 Raw Compose、Environment 和 Domains，备份 PostgreSQL 并确认备份可恢复。记录 Preview Compose 中的数据库卷、HTTPS 入口和证书解析器。本示例使用 `websecure` 和 `letsencrypt`。确认服务器运行 Docker Engine 28 或更高版本，早期版本在同一二层网络上存在回环端口可被其他主机访问的问题。[Docker 端口发布](https://docs.docker.com/engine/network/port-publishing/)

在部署服务器查当前运行镜像，避免从 `latest` 重新拉取时同时触发应用升级。若有多个 Umami 实例，按项目选择容器。

```bash
docker ps --filter label=com.docker.compose.service=umami --format 'table {{.ID}}\t{{.Names}}\t{{.Image}}'
read -rp 'Umami 容器 ID: ' umami_container
docker image inspect "$(docker inspect --format '{{.Image}}' "$umami_container")" \
  --format '{{range .RepoDigests}}{{println .}}{{end}}'
```

在 Dokploy Environment 中填写：

| 变量 | 值 |
| --- | --- |
| `UMAMI_IMAGE` | 上一步输出的完整 `ghcr.io/richard-debug/umami@sha256:…` |
| `UMAMI_HOST` | 业务网站正在使用的统计域名，只填主机名 |
| `DB_PASSWORD` | 库内 `umami` 角色当前使用的密码。示例将其插入 URL，适用于现有配置中的字母数字密码 |
| `APP_SECRET` | 当前应用使用的签名密钥 |
| `CLIENT_IP_HEADER`、`DEBUG_SESSION_IP` | 沿用现有代理设置，调试日志默认关闭 |
| `TRUSTED_PROXY_SECRET`、`TWO_FACTOR_ENCRYPTION_KEY` | 已配置代理校验或双因素认证时，沿用各自的值 |

已有数据卷上的密码轮换需同步更新 PostgreSQL 角色和应用连接凭据。单改 `POSTGRES_PASSWORD` 只影响以后初始化的新库。若现用默认弱密码，安排单独轮换。[PostgreSQL 镜像初始化说明](https://hub.docker.com/_/postgres)

## 分两次部署

1. 在**现有项目**中保留 Domains，粘贴本目录的 Compose，首次部署时省略 `umami.labels` 整块。在 Preview Compose 中核对卷和端口。部署后，在个人电脑运行下面的命令，将 `user@server` 换成部署主机的 SSH 登录地址。打开 `http://127.0.0.1:13000`，确认能登录并看到原网站和历史数据。

   ```bash
   ssh -o ExitOnForwardFailure=yes -N -L 127.0.0.1:13000:127.0.0.1:13000 user@server
   ```

2. 在同一项目中移除所有指向 Umami 的整站域名规则，包括旧别名，保留统计域名的 DNS 记录。恢复完整 `labels` 块，确认 Isolated Deployments 已开启。再次预览，核对实际域名、HTTPS 设置和项目网络。Umami 应仅发布 `127.0.0.1:13000`，数据库应无宿主机端口，然后部署。[Dokploy Compose 域名](https://docs.dokploy.com/docs/core/docker-compose/domains) · [项目网络隔离](https://docs.dokploy.com/docs/core/docker-compose/utilities)

若网站使用自定义脚本路径、上报路径或 `BASE_PATH`，部署前按浏览器实际请求修改规则。使用录制功能时还需放行脚本 `/recorder.js` 的 GET/HEAD 和接口 `/api/record` 的 POST/OPTIONS。公开分享、短链接及外部管理 API 会随整站路由关闭。

## 验收和回退

| 从哪里访问 | 预期结果 |
| --- | --- |
| 公网统计域名 | GET `/script.js` 返回 JavaScript。访问真实业务网站，确认 POST `/api/send` 成功，实时面板出现该次访问 |
| 公网统计域名及旧别名 | GET `/login`、GET `/api/websites`、POST `/api/auth/login` 均无法到达后台。在仅有示例路由的 Traefik 上应返回 404 |
| 宿主机公网地址 | 从外部无法连接管理端口 13000 |
| SSH 隧道 | 能登录并查看历史数据。如果依赖 IP 信誉功能，核对一条新会话的 IP |

从 SSH 后台复制新埋点时，确认脚本 URL 使用公网统计域名。若采集异常，可通过隧道检查应用，并在 Dokploy 核对路由、网络和实际脚本路径。必要时用备份的 Compose 和 Domains 恢复原路由；恢复整站域名会重新公开后台。本次路由变更保持同一应用镜像和数据库卷，后续镜像升级单独部署。
