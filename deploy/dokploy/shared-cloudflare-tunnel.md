# 多个 Dokploy 项目共用一条 Cloudflare Tunnel

把 `cloudflared` 放在独立的 Dokploy 项目中，每接入一个后台，就给现有 Tunnel 增加一条域名到服务的路由。连接器项目统一保管 Tunnel Token，各后台的管理员由对应的 Cloudflare Access 应用授权。[Cloudflare Tunnel 路由](https://developers.cloudflare.com/tunnel/concepts/routing/)

> **用 Dokploy 官方模板且应用在同一台 Linux 主机上，按本页部署。** 连接器保留 `network_mode: host`，Tunnel 回源到应用的宿主机回环端口。该方案无需执行 `docker network create`，连接器也无需添加 `networks:`。已经改用 bridge 的连接器请看专用网络指南。[bridge 接入指南](./shared-cloudflare-tunnel-bridge.md)

## 请求路径

```mermaid
flowchart LR
    Admin["管理员"] --> Access["Cloudflare Access 和 Tunnel"]
    Tracker["业务网站的统计请求"] --> Traefik
    Access --> Connector

    subgraph Host["同一台 Linux 主机"]
        Connector["cloudflared，host 网络"]
        Loopback["宿主机回环端口 127.0.0.1:13000"]
        Traefik["Traefik，仅转发统计路径"]
        Umami["Umami，容器端口 3000"]
        DB["PostgreSQL，项目内别名 umami-db"]

        Connector --> Loopback --> Umami
        Traefik --> Umami
        Umami --> DB
    end
```

完整的 Umami Compose、数据库和公网采集配置见部署指南。[Umami 部署指南](./README.md)

## Dokploy 官方模板的默认接法

先在连接器项目的 Raw Compose 确认 `network_mode: host`，或在宿主机执行下面的命令查看 `NETWORKS` 列。实际显示 `host` 时，连接器可以访问同一主机的回环端口。

```bash
docker ps --filter label=com.docker.compose.service=cloudflared --format 'table {{.Names}}\t{{.Networks}}'
```

| 配置位置 | 使用的值 |
| --- | --- |
| `cloudflared` 项目的 Raw Compose | `network_mode: host` |
| `cloudflared` 项目的 Environment | `CLOUDFLARE_TUNNEL_TOKEN`，模板会传给容器的 `TUNNEL_TOKEN` |
| 项目隔离 | 连接器沿用模板的 `isolated = false`。Umami 单独开启 **Isolated Deployments** |
| 连接器镜像和启动参数 | `cloudflare/cloudflared:latest`、`tunnel --no-autoupdate run`、`restart: unless-stopped`。重新拉取 `latest` 时版本可能变化 |

官方模板的 Domains 和 mounts 列表为空。管理域名、Access 和回源地址在 Cloudflare 设置。[模板 Compose](https://github.com/Dokploy/templates/blob/c3de62fb834ed91d56f437651f4d935ab1a6742d/blueprints/cloudflared/docker-compose.yml) · [初始化设置](https://github.com/Dokploy/templates/blob/c3de62fb834ed91d56f437651f4d935ab1a6742d/blueprints/cloudflared/template.toml) · [Docker host 网络](https://docs.docker.com/engine/network/drivers/host/)

### 为同一条 Tunnel 增加应用

每个 Web 应用选一个空闲的宿主机回环端口。下表的域名和 Grafana 端口为示例。

| 后台域名 | 应用项目的 `ports` 条目 | Cloudflare Tunnel 的 HTTP 回源 |
| --- | --- | --- |
| `admin-stats.example.com` | `127.0.0.1:13000:3000` | `http://127.0.0.1:13000` |
| `grafana.example.com` | `127.0.0.1:13002:3000` | `http://127.0.0.1:13002` |

1. **在 Dokploy 部署应用。** 把端口映射放在应用的 Compose 服务下。在连接器宿主机访问回环端口，确认应用已响应。Umami 的检查命令是 `curl -fsS http://127.0.0.1:13000/api/heartbeat`，预期返回 `{"ok":true}`。
2. **在 Cloudflare 先授权，再发布路由。** 创建覆盖整个后台域名的 Access 应用，Allow 策略只包含管理员。在现有 Tunnel 的 **Routes** 新增 **Published application route**，服务类型选 **HTTP**，地址栏填 `127.0.0.1:13000` 或上表对应端口。开启 **Protect with Access**，选择对应应用的 AUD。[回源身份验证](https://developers.cloudflare.com/tunnel/reference/origin-parameters/)
3. **验证新旧入口。** 用无痕窗口访问新域名，确认 Access 验证、获准账号登录和未获准账号拒绝都符合预期。复查原有后台，并打开一次真实业务页面，确认 Umami 实时面板收到访问。Access 后遇到 502 时，先在连接器宿主机重测回环地址，再核对 Tunnel 的服务类型和端口。

连接器能访问宿主机上的其他监听服务，Tunnel 路由和 Access 管理权限应交给受信任的管理员。多主机部署时，各连接器的 `127.0.0.1` 指向自身宿主机。每个活动连接器的回源都应能访问预期应用。

## 已定制为 bridge 网络的连接器

优先使用各项目独立的入口网络和唯一回源别名。在专用指南中查看建网命令、连接器增量 YAML 和多项目验收步骤。[bridge 接入指南](./shared-cloudflare-tunnel-bridge.md)

## 方案选择与社区案例

- **沿用官方模板和回环端口。** 适合同机已有少量管理后台。Reddit 有用户在连接器无法访问宿主机回环地址时改用 host 模式，解决了 502。[r/CloudFlare 的 502 排查](https://www.reddit.com/r/CloudFlare/comments/vbwm76/502_error_with_cloudflare_zero_trust_tunnel/)
- **采用专用 bridge 和服务别名。** 适合需要缩小连接器可达范围的项目。Reddit 有用户让一个连接器加入多个应用网络，以服务名回源，应用容器重建后仍可用同一个名称。[r/CloudFlare 的多网络案例](https://www.reddit.com/r/CloudFlare/comments/1mdhrl0/)
- **Tunnel → Traefik → 应用。** 适合集中管理大量域名和转发规则。Unraid 有连接器已能访问 Traefik、后台仍报 502 的案例。验收时也要验证代理按预期域名路由。[r/selfhosted 的反向代理案例](https://www.reddit.com/r/selfhosted/comments/1jnt02i/is_there_an_easier_way_to_use_cloudflared_tunnels/) · [Unraid 排查案例](https://forums.unraid.net/topic/193537-unraid-714-502-bad-gateway-with-cloudflare-tunnel-traefik-all-configs-seem-correct/) · [Dokploy 路由指南](https://docs.dokploy.com/docs/core/guides/cloudflare-tunnels#understanding-traefik-routing-vs-direct-access)
