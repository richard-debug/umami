# 多个 Dokploy 项目共用一条 Cloudflare Tunnel

把 `cloudflared` 放在独立的 Dokploy 项目中，每接入一个后台，就给现有 Tunnel 增加一条域名到服务的路由。连接器项目统一保管 Tunnel Token，各后台的管理员由对应的 Cloudflare Access 应用授权。[Cloudflare Tunnel 路由](https://developers.cloudflare.com/tunnel/concepts/routing/)

## 方案选择与社区案例

当前部署采用 Dokploy 官方模板的 **host 网络 + 回环回源**。连接器和 Umami 在同一台 Linux 主机上时，管理域名通过 Access 回源到 `http://127.0.0.1:13000`，公网统计由 Traefik 转发脚本和上报端点。后续接入少量同机后台时，每个后台分配独立的回环端口、域名和 Access 策略即可。[Umami 部署指南](./README.md)

- **host 网络 + 回环端口。** Reddit 有用户在连接器无法访问宿主机回环地址时改用 host 模式，解决了 502。这个模式沿用宿主机网络，连接器也能访问宿主机上的其他监听服务。[r/CloudFlare 的 502 排查](https://www.reddit.com/r/CloudFlare/comments/vbwm76/502_error_with_cloudflare_zero_trust_tunnel/) · [Docker host 网络](https://docs.docker.com/engine/network/drivers/host/)
- **专用 bridge + 服务别名。** Reddit 有用户让同一个连接器加入多个应用网络，以服务名回源，容器重建导致的 IP 变化无需同步到 Tunnel 配置。需要缩小连接器可达范围时，可为每个应用保留单独的入口网络，只接入其 Web 服务和连接器，数据库留在项目网络内。[r/CloudFlare 的多网络案例](https://www.reddit.com/r/CloudFlare/comments/1mdhrl0/)
- **Tunnel → Traefik → 应用。** 需要统一在 Dokploy 管理域名和转发规则时，可让连接器与反向代理共用入口网络，由代理按主机名分发。Unraid 有连接器已能访问 Traefik、后台仍报 502 的案例。验收时应从连接器所在网络验证正确的回源端口和域名路由，并从外部验证 Access 登录和应用响应。[r/selfhosted 的反向代理案例](https://www.reddit.com/r/selfhosted/comments/1jnt02i/is_there_an_easier_way_to_use_cloudflared_tunnels/) · [Unraid 排查案例](https://forums.unraid.net/topic/193537-unraid-714-502-bad-gateway-with-cloudflare-tunnel-traefik-all-configs-seem-correct/) · [Dokploy 路由指南](https://docs.dokploy.com/docs/core/guides/cloudflare-tunnels#understanding-traefik-routing-vs-direct-access)

## Dokploy 官方模板的默认接法

官方模板将 `cloudflared` 配置为 `network_mode: host`，在 Linux 上与宿主机共享网络。模板初始化设定为 `isolated = false`，Domains 和 mounts 列表均为空。运维人员在现有连接器项目中填写 `CLOUDFLARE_TUNNEL_TOKEN`，Compose 将它传入容器的 `TUNNEL_TOKEN`。模板使用 `cloudflare/cloudflared:latest`、`tunnel --no-autoupdate run` 和 `restart: unless-stopped`。重新拉取 `latest` 时镜像版本可能改变。[模板 Compose](https://github.com/Dokploy/templates/blob/c3de62fb834ed91d56f437651f4d935ab1a6742d/blueprints/cloudflared/docker-compose.yml) · [初始化设置](https://github.com/Dokploy/templates/blob/c3de62fb834ed91d56f437651f4d935ab1a6742d/blueprints/cloudflared/template.toml) · [Docker host 网络](https://docs.docker.com/engine/network/drivers/host/)

连接器项目沿用模板的隔离设置。Umami 项目可单独开启 Isolated Deployments，使数据库别名只在项目网络内解析。

先看实际连接器的 Raw Compose，或在连接器的宿主机上执行以下只读命令。官方模板对应的 Networks 列应为 `host`。

```bash
docker ps --filter label=com.docker.compose.service=cloudflared --format 'table {{.Names}}\t{{.Networks}}'
```

同一 Linux 主机上，每个应用使用一个独立的宿主机回环端口。下表是可复用的示例，Grafana 的 13002 应先确认为空闲端口。

| 后台域名 | 应用 Compose 的 `ports` 条目 | Tunnel 回源 |
| --- | --- | --- |
| `admin-stats.example.com` | `127.0.0.1:13000:3000` | `http://127.0.0.1:13000` |
| `grafana.example.com` | `127.0.0.1:13002:3000` | `http://127.0.0.1:13002` |

1. 在应用项目部署回环端口映射。先从连接器宿主机请求应用，例如 `curl -fsS http://127.0.0.1:13000/api/heartbeat` 应返回 Umami 的 `{"ok":true}`。
2. 创建保护整个后台域名的 Cloudflare Access 应用，限定允许登录的用户。在现有 Tunnel 上添加域名到上表 HTTP 地址的路由，开启 **Protect with Access** 并选择该应用的 AUD。用无痕窗口验证 Access 和后台登录，再复查先前的路由。[回源身份验证](https://developers.cloudflare.com/tunnel/reference/origin-parameters/)
3. 接入下一项目时为它分配新的回环端口和路由。连接器能访问宿主机上的其他监听服务，Tunnel 路由和 Access 的管理权限应只授予受信任的管理员。多主机部署时，每个活跃连接器的 `127.0.0.1` 指向各自宿主机；回源要在每个连接器上都可达并指向预期应用。

## 已定制为 bridge 网络的连接器

以下方案适用于已采用 Compose `networks` 的连接器。`network_mode: host` 与服务级 `networks` 互斥。如果要迁移现有连接器，先盘点所有使用宿主机回环地址的 Tunnel 路由，逐项安排新的可达地址。切换模式并重建连接器可能同时影响它承载的所有项目。[Compose 服务网络配置](https://docs.docker.com/reference/compose-file/services/#network_mode)


以下示例假设 Umami 已通过专用外部网络接入，现在要添加 Grafana。两个应用和连接器运行在同一台 Docker 主机上，使用普通 Docker Compose。示例域名需替换为自己的域名。

| 后台域名 | Docker 外部网络 | 连接器访问的回源地址 |
| --- | --- | --- |
| `admin-stats.example.com` | `umami-admin` | `http://umami-admin-origin:3000` |
| `grafana.example.com` | `grafana-admin` | `http://grafana-admin-origin:3000` |

每个外部网络只接入连接器和对应项目的 Web 服务。Docker 按网络提供服务发现，两个 Web 服务可以同时监听容器端口 3000。使用项目专属回源别名，避免加入多个网络的连接器将通用服务名解析到其他项目。PostgreSQL、Redis 等依赖留在各自项目的内部网络。Umami 的公网统计域名仍通过 Traefik 提供脚本和上报端点。[Docker Compose 网络](https://docs.docker.com/compose/how-tos/networking/) · [Umami 部署指南](./README.md)

### 向 bridge 连接器接入第二个项目

**1. 在部署主机准备网络。** 首次接入 Grafana 时创建外部网络。两个 Compose 项目都按同一个 Docker 网络名称引用它。

```bash
docker network create grafana-admin
```

**2. 在 Grafana 项目中接入 Web 服务。** 将下面片段合并到现有 Raw Compose，按实际情况替换服务名和端口。保留应用当前使用的网络；示例里的 `default` 对应原项目的默认网络。在 Dokploy 预览后部署。

```yaml
services:
  grafana:
    networks:
      default: {}
      admin:
        aliases:
          - grafana-admin-origin

networks:
  admin:
    external: true
    name: grafana-admin
```

**3. 把新网络加入现有连接器。** 下面以连接器已通过 `admin` 网络访问 Umami 为例。在原网络列表中追加 `grafana_admin`，并添加对应的顶层声明。沿用原连接器的镜像、命令、Token 和其他网络。重新部署后，确认 Tunnel 已连接、原 Umami 后台可以访问。只有一个连接器时，重建它会短暂影响这条 Tunnel 上的所有路由。

```yaml
services:
  cloudflared:
    networks:
      - default
      - admin
      - grafana_admin

networks:
  admin:
    external: true
    name: umami-admin
  grafana_admin:
    external: true
    name: grafana-admin
```

**4. 先授权，再发布域名。** 在 Cloudflare Access 中创建覆盖整个 `grafana.example.com` 的自托管应用，用 Allow 策略指定 Grafana 管理员。在原 Tunnel 的 **Routes** 中添加该域名的 **Published application route**，服务选 HTTP，地址填 `grafana-admin-origin:3000`。打开 **Protect with Access**，选择该应用对应的团队和 AUD，再保存。若 Tunnel 运行多个连接器副本，每个副本都要能访问这条路由的回源。[Access 自托管应用](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) · [回源身份验证](https://developers.cloudflare.com/tunnel/reference/origin-parameters/)

### bridge 方案的验收与排查

- 用无痕窗口打开新域名，应先进入 Access 验证。获准的管理员应能看到 Grafana，未获准账号应被拒绝。
- 同时访问原 Umami 后台，并从业务网站产生一次访问，确认实时面板仍能收到事件。
- 若通过 Access 后出现 502，在部署主机运行 `docker network inspect grafana-admin`，确认连接器和 Grafana 容器均已接入。核对 Grafana 的回源别名、容器内监听端口及监听地址；只监听容器回环地址的服务无法接收其他容器的请求。
- 若需撤下 Grafana，先移除它的 Tunnel 路由并核对对应 DNS，再从两个项目移除 `grafana-admin` 网络引用。保留原 Tunnel、Umami 路由及其网络。

若新项目运行在另一台服务器，同名 bridge 网络也各自属于不同的 Docker 主机。配置可从连接器到达的私网回源地址，或在新主机部署独立 Tunnel。[Docker bridge 网络范围](https://docs.docker.com/engine/network/drivers/bridge/)
