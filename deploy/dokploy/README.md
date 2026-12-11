# 在 Dokploy 用 Cloudflare Access 管理 Umami

[compose.yaml](./compose.yaml) 可粘贴到已有 Dokploy 项目的 **Raw Compose**。示例使用普通 **Docker Compose**、同项目的 PostgreSQL，以及现有命名卷 `db-data`。数据库和应用账号均为 `umami`。

| 入口 | 请求路径 |
| --- | --- |
| `stats.example.com` | Traefik 只转发 `GET/HEAD /script.js` 和 `POST/OPTIONS /api/send` |
| `admin-stats.example.com` | Cloudflare Access 验证身份，Tunnel 转发后台页面和 API 到 `http://umami:3000` |
| SSH 备用入口 | SSH 本地转发至服务端 `127.0.0.1:13000` |

## 部署前

保存当前 Raw Compose、Environment 和 Domains，备份 PostgreSQL 并确认备份可恢复。记录 Preview Compose 中的数据库卷、HTTPS 入口和证书解析器。本示例使用 `websecure` 和 `letsencrypt`。确认服务器运行 Docker Engine 28 或更高版本，早期版本在同一二层网络上存在回环端口可被其他主机访问的问题。[Docker 端口发布](https://docs.docker.com/engine/network/port-publishing/)

在部署服务器查当前运行镜像，避免从 `latest` 重新拉取时同时触发应用升级。若有多个 Umami 实例，按项目选择容器。

```bash
docker ps --filter label=com.docker.compose.service=umami --format 'table {{.ID}}\t{{.Names}}\t{{.Image}}'
read -rp 'Umami 容器 ID: ' umami_container
docker image inspect "$(docker inspect --format '{{.Image}}' "$umami_container")" \
  --format '{{range .RepoDigests}}{{println .}}{{end}}'
```

在 Dokploy 的 **Environment** 中填写这些值。

| 变量 | 值 |
| --- | --- |
| `UMAMI_IMAGE` | 上一步输出的完整 `ghcr.io/richard-debug/umami@sha256:…` |
| `UMAMI_HOST` | 业务网站正在使用的统计域名，只填主机名 |
| `UMAMI_TUNNEL_TOKEN` | 下文创建的 Umami 后台专用 Tunnel 的连接器 Token，保存在 Dokploy 中 |
| `DB_PASSWORD` | 库内 `umami` 角色当前使用的密码。示例将其插入 URL，适用于现有配置中的字母数字密码 |
| `UMAMI_DB_HOST` | 项目网络隔离时留空，使用服务名 `db`。必须接入共享网络且出现重名时，可暂填本项目数据库的唯一 DNS 别名 |
| `APP_SECRET` | 当前应用使用的签名密钥 |
| `CLIENT_IP_HEADER`、`DEBUG_SESSION_IP` | 沿用现有代理设置，调试日志默认关闭 |
| `TRUSTED_PROXY_SECRET`、`TWO_FACTOR_ENCRYPTION_KEY` | 已配置代理校验或双因素认证时，沿用各自的值 |

已有数据卷上的密码轮换需同步更新 PostgreSQL 角色和应用连接凭据。单改 `POSTGRES_PASSWORD` 只影响以后初始化的新库。若现用默认弱密码，安排单独轮换。[PostgreSQL 镜像初始化说明](https://hub.docker.com/_/postgres)

## 1. 准备后台域名和 Access

1. 在 Cloudflare Zero Trust 的 **Access controls → Applications** 创建一个自托管应用。选择你控制的独立后台域名，例如 `admin-stats.example.com`，路径留空以覆盖整个域名。添加 `Allow` 策略，只包含管理员的邮箱或身份组，按需在身份提供商或 Access 上启用 MFA。记下 Zero Trust 的 **Team Name** 和此应用的 **Application Audience (AUD)**。[Access 自托管应用](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)
2. 在 **Networking → Tunnels** 创建一个由 Cloudflare 管理的专用 Tunnel。选 Docker 连接器，找到安装命令中 `--token` 后的值，将它填入 Dokploy 的 `UMAMI_TUNNEL_TOKEN`。Compose 会把它以 `TUNNEL_TOKEN` 环境变量交给连接器。后台域名的路由在连接器上线后添加。[Tunnel 配置](https://developers.cloudflare.com/tunnel/configuration/) · [Tunnel Token](https://developers.cloudflare.com/tunnel/reference/tunnel-tokens/)

已在同一台宿主机运行系统服务版 `cloudflared` 时，也可以复用现有连接器。采用这种方式时，省略 Compose 中的 `cloudflared` 服务及其 Token，回源地址改为 `http://127.0.0.1:13000`。复用另一个容器时，连接器需要接入 Umami 所在的项目网络，并用服务名 `umami` 回源。同一 Tunnel 的每个副本都需要能访问所配置的回源地址。[Compose 服务发现](https://docs.docker.com/compose/how-tos/networking/) · [Tunnel 副本](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-availability/deploy-replicas/)

## 2. 第一次部署并验证后台

1. 在**现有 Dokploy 项目**中保留 Domains，粘贴本目录的 Compose，暂时省略 `umami.labels` 整块。先开启 **Isolated Deployments**，让 Dokploy 将 Traefik 接入本项目网络。在 **Preview Compose** 确认 Umami 与数据库通过项目网络通信，Umami 未加入共享的 `dokploy-network`，数据库挂载原卷，Umami 仅发布 `127.0.0.1:13000`，连接器与 Umami 在同一网络，然后部署。检查容器健康和 Tunnel 的连接状态。
2. 在个人电脑验证 SSH 备用入口。先在部署主机执行 `curl -fsS http://127.0.0.1:13000/api/heartbeat`，预期得到 `{"ok":true}`。再将 `user@server` 换成部署主机的 SSH 地址，转发后打开个人电脑上的 `http://127.0.0.1:13001`。实际登录并确认能看到原网站和历史数据。

   ```bash
   ssh -o ExitOnForwardFailure=yes -N -L 127.0.0.1:13001:127.0.0.1:13000 user@server
   ```

3. 在 Tunnel 的 **Routes** 添加 `admin-stats.example.com` 的 **Published application route**，路径留空，服务类型选 **HTTP**，同项目连接器的回源 URL 填 `http://umami:3000`。在 **Additional application settings** 打开 **Protect with Access**，选择正确的 Team Name 和上一步记录的应用 AUD，再保存。连接器会在转发前验证 Access JWT。后台域名由 Tunnel 发布并管理 DNS。[Cloudflare 推荐配置顺序](https://developers.cloudflare.com/reference-architecture/design-guides/identity-gated-edge/#remotely-managed-tunnel)
4. 用无痕窗口访问后台域名，确认先进入 Access 验证。用获准的身份通过 Access 和 Umami 两层登录，确认网站、报表等页面正常。若 Access 能登录但随后出现 502，检查 Tunnel 连接器与 Umami 是否同网，以及回源地址、端口和应用健康状态。

## 3. 第二次部署并收紧公网入口

1. 从同一项目的 Domains 移除所有指向 Umami 的整站规则，包括旧别名，保留统计域名的 DNS 记录。后台域名只在 Cloudflare Tunnel 中配置。
2. 恢复 `umami.labels` 整块。若网站使用自定义脚本路径、上报路径或 `BASE_PATH`，按浏览器实际请求修改规则。使用会话回放或热力图时还需放行 `GET/HEAD /recorder.js` 和 `POST/OPTIONS /api/record`。已在用的公开分享、短链接及外部管理 API 也需要分别确认。
3. 在 **Preview Compose** 核对统计域名、原数据库卷、回环端口、项目网络、Traefik 的 HTTPS 入口及证书解析器后部署。如果 Umami 加入了多个网络，核对 Traefik 选择的后端网络，必要时用 `traefik.docker.network` 指定双方共享的实际网络名。[Dokploy Compose 域名](https://docs.dokploy.com/docs/core/docker-compose/domains) · [项目网络隔离](https://docs.dokploy.com/docs/core/docker-compose/utilities) · [Traefik Docker 网络标签](https://doc.traefik.io/traefik/reference/routing-configuration/other-providers/docker/#traefikdockernetwork)

## 验收和回退

| 从哪里访问 | 预期结果 |
| --- | --- |
| 公网统计域名 | GET `/script.js` 返回 JavaScript。访问真实业务网站，确认 POST `/api/send` 成功，实时面板出现该次访问 |
| 公网统计域名及旧别名 | GET `/login`、GET `/api/websites`、POST `/api/auth/login` 均无法到达后台。在仅有示例路由的 Traefik 上应返回 404 |
| Tunnel 后台域名 | 未登录的浏览器先进入 Access，未授权账号被拒绝。授权账号通过 Access 后仍需登录 Umami |
| 宿主机公网地址 | 从外部无法连接管理端口 13000 |
| SSH 隧道 | 能登录并查看历史数据。如果依赖 IP 信誉功能，核对一条新会话的 IP |

从 Tunnel 或 SSH 后台复制新埋点时，把脚本 URL 换成公网统计域名。若后台 Tunnel 有故障，通过 SSH 管理。若公网采集有故障，优先检查 Traefik 路由、网络和实际脚本路径。必须撤销第二次发布时，恢复第一次发布的 Compose 和 Domains，并沿用已固定的应用镜像和原数据库卷。恢复整站域名会重新公开后台。后续镜像升级单独部署。

## 常见部署故障

- **回环端口显示 Dokploy。** 先在部署主机检查 Umami 容器的 `3000/tcp` 映射和 `/api/heartbeat`。如果部署主机的 13000 已被 Dokploy 占用，给 Umami 选一个空闲的回环端口，再同步更新 SSH 命令的远端端口。使用宿主机版 `cloudflared` 时，也要更新它的回源端口。如果部署主机返回正确的 heartbeat，检查浏览器地址和 SSH 命令左侧的本地端口。[SSH 端口转发](https://man.openbsd.org/ssh#L)
- **Umami 日志报 `28P01`。** 确认本项目 PostgreSQL 挂载原数据卷，在其容器内用 `psql -h "$(hostname)" -U umami -d umami -W -c 'SELECT current_database(), current_user;'` 交互输入应用密码，验证 TCP 登录。若能登录，检查 Umami 加入的所有 Docker 网络。如果共享网络中也有名为 `db` 的服务，按第一次部署的步骤启用项目隔离，清除旧的 `UMAMI_DB_HOST` 覆盖值，核对 Preview Compose 后重新部署。在 Umami 容器内解析 `db`，应指向本项目 PostgreSQL 当前的地址。如果目标唯一，再核对应用收到的连接 URL，含 URL 保留字符的密码需要百分号编码。[Dokploy 网络隔离](https://docs.dokploy.com/docs/core/docker-compose/utilities) · [PostgreSQL 错误码](https://www.postgresql.org/docs/15/errcodes-appendix.html) · [连接 URI](https://www.postgresql.org/docs/15/libpq-connect.html#LIBPQ-CONNSTRING-URIS)
