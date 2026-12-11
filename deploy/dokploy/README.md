# 在 Dokploy 用 Cloudflare Access 管理 Umami

[compose.yaml](./compose.yaml) 可粘贴到已有 Dokploy 项目的 **Raw Compose**。示例使用普通 **Docker Compose**、同项目的 PostgreSQL，以及现有命名卷 `db-data`。数据库和应用账号均为 `umami`。已有的 `cloudflared` 位于同一 Linux 主机上的另一个 Dokploy 项目，使用官方模板的 `network_mode: host`。**这套接法无需手动创建 Docker 网络。**

| 入口 | 请求路径 |
| --- | --- |
| `stats.example.com` | Traefik 只转发 `GET/HEAD /script.js` 和 `POST/OPTIONS /api/send` |
| `admin-stats.example.com` | Cloudflare Access 验证身份，Tunnel 转发后台页面和 API 到 `http://127.0.0.1:13000` |
| SSH 备用入口 | SSH 本地转发至服务端 `127.0.0.1:13000` |

后续接入其他项目时，可沿用同一个连接器和 Tunnel。[多个 Dokploy 项目共用一条 Cloudflare Tunnel](./shared-cloudflare-tunnel.md)

## 部署前

保存当前 Raw Compose、Environment 和 Domains，备份 PostgreSQL 并确认备份可恢复。记录 Preview Compose 中的数据库卷、HTTPS 入口和证书解析器。本示例使用 `websecure` 和 `letsencrypt`。确认服务器运行 Docker Engine 28 或更高版本，早期版本在同一二层网络上存在回环端口可被其他主机访问的问题。[Docker 端口发布](https://docs.docker.com/engine/network/port-publishing/)

不同 Compose 项目可以各自声明 `db-data:`。Docker 默认给实际卷名加上项目名前缀。同一项目升级时，在修改设置前记录 PostgreSQL 实际挂载的卷名。下面的命令只读取容器信息，执行前将最后一项换成当前的数据库容器名。[Compose 数据卷命名](https://docs.docker.com/reference/compose-file/volumes/)

```bash
docker inspect --type container \
  --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Name}}{{end}}{{end}}' \
  umami-db-container
```

开启网络隔离时沿用当前的卷隔离设置。Dokploy 的卷隔离可以给卷名追加后缀，切换这个选项可能让 PostgreSQL 挂载一个新卷。部署前在 **Preview Compose** 核对挂载，部署后再次执行上面的命令，确认仍是原卷。[Dokploy 卷隔离源码](https://github.com/Dokploy/dokploy/blob/canary/packages/server/src/utils/docker/collision.ts)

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
| `UMAMI_TRAEFIK_NETWORK` | 第二次部署启用 `umami.labels` 时必填。填写 Traefik 和 Umami 共同接入的项目隔离网络的实际名称 |
| `DB_PASSWORD` | 库内 `umami` 角色当前使用的密码。示例将其插入 URL，适用于现有配置中的字母数字密码 |
| `UMAMI_DB_HOST` | 留空即使用项目私网别名 `umami-db`。如已配置旧的 `db` 覆盖值，请清除或改为 `umami-db` |
| `APP_SECRET` | 当前应用使用的签名密钥 |
| `CLIENT_IP_HEADER`、`DEBUG_SESSION_IP` | 沿用现有代理设置，调试日志默认关闭 |
| `TRUSTED_PROXY_SECRET`、`TWO_FACTOR_ENCRYPTION_KEY` | 已配置代理校验或双因素认证时，沿用各自的值 |

已有数据卷上的密码轮换需同步更新 PostgreSQL 角色和应用连接凭据。单改 `POSTGRES_PASSWORD` 只影响以后初始化的新库。若现用默认弱密码，安排单独轮换。[PostgreSQL 镜像初始化说明](https://hub.docker.com/_/postgres)

如只需解决连接名冲突，使用示例中的网络别名 `umami-db` 即可。若还要把 Compose 服务本身改名，需在维护窗口先备份数据库，停止使用同一卷的旧 PostgreSQL 容器，再改 `services.db` 的键和 `depends_on` 对应键。启动前确认新服务挂载原卷，避免两个 PostgreSQL 实例同时打开同一数据目录。

## 1. 准备后台域名和 Access

1. 在 Cloudflare Zero Trust 的 **Access controls → Applications** 创建一个自托管应用。选择你控制的独立后台域名，例如 `admin-stats.example.com`，路径留空以覆盖整个域名。添加 `Allow` 策略，只包含管理员的邮箱或身份组，按需在身份提供商或 Access 上启用 MFA。记下 Zero Trust 的 **Team Name** 和此应用的 **Application Audience (AUD)**。[Access 自托管应用](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)
2. 打开已有连接器项目的 Raw Compose，核对 `cloudflared` 服务使用 `network_mode: host`，并在 Cloudflare 面板确认该 Tunnel 在线。官方模板从 Dokploy 的 `CLOUDFLARE_TUNNEL_TOKEN` 读取凭据。连接器和 Umami 在同一 Linux 主机时，Tunnel 可直接访问下文的回环端口。若现有连接器已定制为 bridge 模式，请按独立指南配置应用和连接器的跨项目网络。[官方模板](https://github.com/Dokploy/templates/tree/c3de62fb834ed91d56f437651f4d935ab1a6742d/blueprints/cloudflared) · [bridge 接入指南](./shared-cloudflare-tunnel-bridge.md)

## 2. 第一次部署并验证后台

1. 在**现有 Dokploy 项目**中保留 Domains，粘贴本目录的 Compose，暂时省略 `umami.labels` 整块。先开启 **Isolated Deployments**，让 Dokploy 将 Traefik 接入本项目网络。在 **Preview Compose** 确认 Umami 与数据库通过项目网络通信，Umami 未加入共享的 `dokploy-network`，数据库挂载原卷，Umami 仅发布 `127.0.0.1:13000`，`db` 在项目默认网络上拥有别名 `umami-db`，然后部署。检查容器健康和 Tunnel 的连接状态。
2. 在个人电脑验证 SSH 备用入口。先在部署主机执行 `curl -fsS http://127.0.0.1:13000/api/heartbeat`，预期得到 `{"ok":true}`。再将 `user@server` 换成部署主机的 SSH 地址，转发后打开个人电脑上的 `http://127.0.0.1:13001`。实际登录并确认能看到原网站和历史数据。

   ```bash
   ssh -o ExitOnForwardFailure=yes -N -L 127.0.0.1:13001:127.0.0.1:13000 user@server
   ```

3. 在原连接器所属 Tunnel 的 **Routes** 添加 `admin-stats.example.com` 的 **Published application route**，路径留空，服务类型选 **HTTP**，回源地址使用 `http://127.0.0.1:13000`（若 HTTP 已单独选定，地址栏填 `127.0.0.1:13000`）。每个活动连接器的这个地址都应提供同一应用。在 **Additional application settings** 打开 **Protect with Access**，选择正确的 Team Name 和上一步记录的应用 AUD，再保存。连接器会在转发前验证 Access JWT。后台域名由 Tunnel 发布并管理 DNS。[Cloudflare 推荐配置顺序](https://developers.cloudflare.com/reference-architecture/design-guides/identity-gated-edge/#remotely-managed-tunnel)
4. 用无痕窗口访问后台域名，确认先进入 Access 验证。用获准的身份通过 Access 和 Umami 两层登录，确认网站、报表等页面正常。若 Access 能登录但随后出现 502，先在连接器宿主机检查回环端口和应用健康状态，再核对 Tunnel 的回源地址。

## 3. 第二次部署并收紧公网入口

1. 在第一次部署成功后，从 **Preview Compose** 中原 Domains 生成的 `traefik.docker.network` 标签读取实际网络名；也可在服务器用 `docker inspect` 查看 Umami 与 `dokploy-traefik` 共同接入的项目隔离网络。在 Dokploy **Environment** 先填 `UMAMI_TRAEFIK_NETWORK`。手写路由用它固定回源网络，避免 Traefik 在 Umami 加入多个网络时选错。[Traefik Docker 网络标签](https://doc.traefik.io/traefik/reference/routing-configuration/other-providers/docker/#traefikdockernetwork)
2. 保留旧 Domains，先按下文的「切换前核对公开路径」检查现有埋点和集成，记录需要继续对外开放的请求。
3. 从同一项目的 Domains 移除所有指向 Umami 的整站规则，包括旧别名，保留统计域名的 DNS 记录。后台域名只在 Cloudflare Tunnel 中配置。恢复 `umami.labels` 整块，并按刚才记录的公开路径和方法调整规则。
4. 在 **Preview Compose** 核对统计域名、原数据库卷、回环端口、项目网络、Traefik 的 HTTPS 入口及证书解析器后部署。确认 `traefik.docker.network` 展开为 Dokploy 的项目隔离网络名。若预览报 `required variable UMAMI_TRAEFIK_NETWORK is missing a value`，确认值已经保存在 **Umami 项目的 Environment**。第一次部署保留 Domains 时，省略 `umami.labels` 整块即可预览。[Dokploy Compose 域名](https://docs.dokploy.com/docs/core/docker-compose/domains) · [项目网络隔离](https://docs.dokploy.com/docs/core/docker-compose/utilities)

### 切换前核对公开路径

1. 用无痕窗口打开**被统计的业务页面**。在开发者工具 **Network** 勾选 **Preserve log** 和 **Disable cache**，刷新页面，再触发一次实际埋点。记下脚本和采集请求的 **Request URL、Request Method、Status Code**，并在 Umami 实时面板确认访问。脚本和上报可能使用不同域名，配置了 `data-host-url` 时以采集请求的实际域名为准。[Chrome Network 面板](https://developer.chrome.com/docs/devtools/network/reference/) · [Umami 的 data-host-url](https://docs.umami.is/docs/tracker-configuration#data-host-url)
2. 逐项验证在用的功能。浏览器里看不到的服务端集成、报表脚本或自动化任务，从对应调用方跑一次。下表为默认路径。使用自定义脚本、上报地址、`BASE_PATH` 或代理改写时，以进入 Traefik 时的实际路径为准。用 `Path()` 匹配路径部分，再用 `Method()` 限定方法。[Traefik 路由匹配](https://doc.traefik.io/traefik/reference/routing-configuration/http/routing/rules-and-priority/)

   | 功能 | 需要核对的请求 |
   | --- | --- |
   | 普通访问统计与自定义事件 | `GET/HEAD /script.js`，`POST/OPTIONS /api/send`。默认标签已覆盖 |
   | 回放或热力图 | `GET/HEAD /recorder.js`，`GET/OPTIONS /api/websites/<Website ID>/recorder`，`POST/OPTIONS /api/record`。先确认对应站点的录制配置请求成功，再核对上报。录制有采样，单次访问可能没有产生上报 |
   | 短链接与追踪像素 | 用现有链接和像素分别测试 `GET /q/<slug>` 的跳转和 `GET /p/<slug>` 的图片响应，再核对各自的统计 |
   | 公开分享 | 用无痕窗口打开一个现有分享链接，检查页面、资源和数据请求。仍需公开时，先确定该分享所需的入口和规则 |
   | 外部管理 API | 确认调用方、认证方式和实际使用的路径。统计域名启用默认白名单后，管理 API 应走已授权的管理入口 |

   录制器先读取站点配置，再根据启用状态和采样决定是否上报。为在用的站点放行具体的 `/api/websites/<Website ID>/recorder` 路径即可。[录制器请求源码](https://github.com/richard-debug/umami/blob/38d0fa5328d8524fbb9eb25dafce7a4f135421ee/src/recorder/index.js#L32-L36) · [录制配置接口](https://github.com/richard-debug/umami/blob/38d0fa5328d8524fbb9eb25dafce7a4f135421ee/src/app/api/websites/%5BwebsiteId%5D/recorder/route.ts)
3. 部署白名单后，用同样的页面和操作重测，核对返回码、响应类型及 Umami 里的实际数据。跨域请求如果出现 `OPTIONS`，检查预检响应和随后是否发出了 `POST`。统计脚本应返回 JavaScript，采集接口也应能被浏览器正常读取。任何步骤出现 404 或 Access 登录页，先对照切换前的请求记录排查。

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

- **回环端口显示 Dokploy。** 先在部署主机检查 Umami 容器的 `3000/tcp` 映射和 `/api/heartbeat`。如果部署主机的 13000 已被 Dokploy 占用，给 Umami 选一个空闲的回环端口，再同步更新 SSH 命令的远端端口和 Tunnel 的回源端口。如果部署主机返回正确的 heartbeat，检查浏览器地址和 SSH 命令左侧的本地端口。[SSH 端口转发](https://man.openbsd.org/ssh#L)
- **Umami 日志报 `28P01`。** 确认本项目 PostgreSQL 挂载原数据卷，在其容器内用 `psql -h "$(hostname)" -U umami -d umami -W -c 'SELECT current_database(), current_user;'` 交互输入应用密码，验证 TCP 登录。若能登录，检查 Umami 加入的所有 Docker 网络。默认连接名 `umami-db` 是 `db` 服务的网络别名；该别名与 `depends_on.db` 和现有数据卷可一起使用。核对 Preview Compose 中连接 URL 的主机名，以及数据库在项目默认网络上的别名。如果目标唯一，再核对应用收到的连接 URL，含 URL 保留字符的密码需要百分号编码。[Dokploy 网络隔离](https://docs.dokploy.com/docs/core/docker-compose/utilities) · [PostgreSQL 错误码](https://www.postgresql.org/docs/15/errcodes-appendix.html) · [连接 URI](https://www.postgresql.org/docs/15/libpq-connect.html#LIBPQ-CONNSTRING-URIS)
