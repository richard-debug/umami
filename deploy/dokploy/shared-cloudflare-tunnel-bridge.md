# 使用专用 bridge 网络接入 Cloudflare Tunnel

**适用条件**。连接器已经使用 Docker bridge 网络，应用与连接器位于同一台 Docker 主机。采用官方 `network_mode: host` 模板的项目请按回环端口方案部署。`network_mode: host` 与服务级 `networks` 互斥。如果要迁移现有连接器，先盘点所有使用宿主机回环地址的 Tunnel 路由，逐项安排新的可达地址。切换模式并重建连接器可能同时影响它承载的所有项目。[Compose 服务网络配置](https://docs.docker.com/reference/compose-file/services/#network_mode) · [Host 模板部署](./shared-cloudflare-tunnel.md#dokploy-官方模板的默认接法)

以下示例假设 Umami 已通过专用外部网络接入，现在要添加 Grafana。两个应用和连接器运行在同一台 Docker 主机上，使用普通 Docker Compose。示例域名需替换为自己的域名。

| 后台域名 | Docker 外部网络 | 连接器访问的回源地址 |
| --- | --- | --- |
| `admin-stats.example.com` | `umami-admin` | `http://umami-admin-origin:3000` |
| `grafana.example.com` | `grafana-admin` | `http://grafana-admin-origin:3000` |

每个外部网络只接入连接器和对应项目的 Web 服务。Docker 按网络提供服务发现，两个 Web 服务可以同时监听容器端口 3000。使用项目专属回源别名，避免加入多个网络的连接器将通用服务名解析到其他项目。PostgreSQL、Redis 等依赖留在各自项目的内部网络。Umami 的公网统计域名仍通过 Traefik 提供脚本和上报端点。[Docker Compose 网络](https://docs.docker.com/compose/how-tos/networking/) · [Umami 部署指南](./README.md)

## 接入应用项目

如果 Umami 是首个项目，按下文的 Grafana 示例操作，分别使用 `umami` 服务、`umami-admin` 网络和 `umami-admin-origin` 回源别名。连接器先追加对应的 `admin` 网络引用，再按表中的地址发布 Umami 后台路由。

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

## 验收与排查

- 用无痕窗口打开新域名，应先进入 Access 验证。获准的管理员应能看到 Grafana，未获准账号应被拒绝。
- 同时访问原 Umami 后台，并从业务网站产生一次访问，确认实时面板仍能收到事件。
- 若通过 Access 后出现 502，在部署主机运行 `docker network inspect grafana-admin`，确认连接器和 Grafana 容器均已接入。核对 Grafana 的回源别名、容器内监听端口及监听地址；只监听容器回环地址的服务无法接收其他容器的请求。
- 若需撤下 Grafana，先移除它的 Tunnel 路由并核对对应 DNS，再从两个项目移除 `grafana-admin` 网络引用。保留原 Tunnel、Umami 路由及其网络。

若新项目运行在另一台服务器，同名 bridge 网络也各自属于不同的 Docker 主机。配置可从连接器到达的私网回源地址，或在新主机部署独立 Tunnel。[Docker bridge 网络范围](https://docs.docker.com/engine/network/drivers/bridge/)
