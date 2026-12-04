---
title: Docker 速查
summary: 镜像、容器、网络、卷、清理与排障命令，含精简镜像内查网络与进程的手法，附日志增长、匿名卷与构建缓存五个坑。
group: 容器与 K8s
order: 5
tags: [Docker, 容器, 镜像, 排障]
---

### 基础命令

```bash
docker pull nginx:1.27-alpine
docker images --format 'table {{.Repository}}\t{{.Tag}}\t{{.Size}}'
docker history --no-trunc nginx:1.27-alpine | head -20   # 每一层怎么来的
docker inspect -f '{{.Config.Entrypoint}} {{.Config.Cmd}}' nginx:1.27-alpine
docker tag local/app:dev registry.example.com/team/app:1.2.0
docker push registry.example.com/team/app:1.2.0
```

`docker history` 是排查"镜像为什么 2GB"的第一步：每一层的命令和大小都列出来，容易定位是哪条 `RUN` 或哪个目录把镜像撑大。`inspect` 看入口命令和默认参数，判断容器启动时到底跑了什么。

```bash
docker run -d --name api \
  -p 8080:8080 \
  -e TZ=Asia/Shanghai -e LOG_LEVEL=info \
  -v /data/app:/app/data \
  --restart unless-stopped \
  --memory 1g --cpus 2 \
  registry.example.com/team/app:1.2.0

docker ps -a --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'
docker exec -it api sh
docker logs -f --tail=200 api
docker stats --no-stream
docker inspect api -f '{{.State.ExitCode}} {{.State.OOMKilled}}'
```

### 常用组合

```bash
# ① 起一个带资源限制和重启策略的常驻容器
docker run -d --name api --restart unless-stopped \
  --memory 1g --cpus 2 -p 8080:8080 app:1.2.0

# ② 精简镜像里没有 ps/curl：用同网络临时容器或进宿主查
docker run --rm -it --network container:api nicolaka/netshoot
docker cp /usr/bin/curl api:/tmp/curl
nsenter -t $(docker inspect -f '{{.State.Pid}}' api) -n ss -lntp

# ③ 连不上另一个容器：核对网络与端口，再看容器名解析
docker network inspect bridge -f '{{json .Containers}}' | jq
docker run --rm --network app-net nicolaka/netshoot ss -lntp

# ④ 磁盘吃紧：先看占用，再按类型清理，不一把梭
docker system df -v
docker container prune
docker image prune -a
docker builder prune --keep-storage 10GB

# ⑤ 构建缓存不命中：看 .dockerignore 与复制顺序
docker build --no-cache --progress=plain -t app:dev .
docker history --no-trunc app:dev | head
```

### 输出怎么读

`inspect` 的 `State` 段是排障核心：`Status` 为 `running`/`exited`/`restarting`；`ExitCode` 是退出码，`OOMKilled` 为 `true` 表示被内存限制杀掉；`RestartPolicy.Name` 决定退出后是否自动拉起。退出码 137 加 `OOMKilled: true` 基本就是内存超限，而不是应用崩溃。

`docker stats --no-stream` 实时显示各容器 CPU、内存、网络与块 IO 占用；内存一列是当前使用量与上限，持续贴近上限要怀疑内存泄漏或 limit 给小了。`ps` 的 `Status` 列显示启动时长与重启次数，`Up 2 minutes` 反复出现说明容器在重启循环。

`history` 每层对应一条构建指令，`SIZE` 列累加出镜像体积；某一层异常大，通常是 `RUN` 里装了又删不干净、或复制了大目录。多阶段构建能把构建工具和源码留在编译阶段，运行镜像只带产物。

### 网络与卷

```bash
docker network ls
docker network create app-net
docker run -d --name db --network app-net postgres:16
docker volume ls
docker volume inspect app-data
docker run --rm -v app-data:/data -v $PWD:/backup alpine tar czf /backup/app.tar.gz -C /data .
```

自定义 bridge 网络里，容器之间可以用容器名当域名互访；默认 `bridge` 不行，这条能解释一大半"连不上另一个容器"的问题。卷数据独立于容器生命周期，容器删了卷还在；匿名卷（`docker run -v /data` 没起名）最容易被遗忘，久了积累成几十 GB 垃圾。

### 构建与日志配置

```bash
docker build -t app:dev -f Dockerfile.prod .
docker build --build-arg HTTP_PROXY=http://proxy:3128 -t app:dev .
```

多阶段构建的缓存关键在 `COPY go.mod go.sum` 放在依赖下载之前——复制顺序错了，每次代码小改都会重下依赖。`.dockerignore` 必须写，否则 `COPY . .` 会把 `node_modules`、`.git`、构建产物一起带进镜像，体积直接翻倍。

```json
// /etc/docker/daemon.json，改完重启 docker
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" }
}
```

默认 `json-file` 日志不设上限会无限增长，是容器主机磁盘被吃满的常见原因；给每个容器配 `max-size` 与 `max-file`，或在 `run` 时用 `--log-opt` 覆盖。日志驱动换成 journald 或 loki 时，对应采集配置要一起改。

```bash
docker inspect api -f '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}'
docker inspect -f '{{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} restart={{.HostConfig.RestartPolicy.Name}}' api
docker logs api 2>&1 | tail -50
```

排障时先把状态、退出码、OOM 标记、挂载来源一次性取出来，再看日志：挂载路径对不上会导致配置和数据读不到；重启策略为 `always` 时进程崩了会自动拉起，单看当前容器存活容易漏判反复崩溃。主机上容器进程通过命名空间隔离，`docker stats` 反映的是容器视角的资源占用，节点级瓶颈还要结合宿主 `top`、`iostat` 一起看。

### 五个坑

1. **日志无限增长**：默认 `json-file` 没有大小上限，刷屏型应用会把磁盘写满；配 `max-size`/`max-file`，并定期用 `system df -v` 看容器日志占用。
2. **匿名卷遗留**：只写容器内路径的卷没有名字，容器删除后卷仍留在本地；清理时用 `docker volume ls` 核对，`prune --volumes` 会连带删卷，先确认无重要数据。
3. **默认 bridge 用容器名不通**：默认网络不提供 DNS 解析，跨容器调用要走自定义网络并用容器名，或直接用 IP；连不上先 `network inspect` 核对所属网络。
4. **构建缓存被复制顺序击穿**：先复制源码再下依赖，任何代码改动都让依赖层失效；把锁文件先复制、装依赖、再复制源码，缓存才能复用。
5. **精简镜像里排障无工具**：distroless/alpine 没有 curl、ps、iproute；排障用同网络临时容器或 `nsenter` 进宿主侧查看，不要为了排查往生产镜像里塞调试工具。
