---
title: 第 16 章 · 容器排障实战：进程、网络、文件系统三条线（手把手）
module: 进阶篇
summary: 从"容器起不来，日志还没输出"讲起，按三条线固定取证：进程线（为什么不退出、退出码多少）、网络线（端口映射、DNS、防火墙）、文件线（挂载、权限、磁盘满），每条线都给可复现的造故障步骤与一眼判据，最后整理成一张容器排障流程卡。
minutes: 115
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum` 装 Docker 需先配 `docker-ce.repo`（自带源里是 podman-docker 别名），CentOS 8+/Rocky 用 `dnf`，Ubuntu 22.04 用 `apt`；**CentOS 7 内核 3.10 对 cgroup v2 不支持**，Docker 只能跑 cgroup v1 模式。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 |
| --- | --- |
| Docker | 20.10+，能 `docker ps` |
| 权限 | 能 `docker`（在 docker 组或 root） |
| 镜像 | `alpine`、`nginx:alpine`、`busybox` |

```bash
docker version --format 'server={{.Server.Version}}'
docker info --format 'cgroup={{.CgroupVersion}} storage={{.Driver}}'
# 预期：server=2x.x，cgroup=2（CentOS 7 为 1），storage=overlay2
```

```bash
docker pull -q alpine:3.20 && docker pull -q nginx:alpine && docker pull -q busybox:1.36
docker images --format '{{.Repository}}:{{.Tag}}' | head -5
# 预期：三个镜像都在
```

## 一、先弄懂：容器排障与主机排障差在哪

| 维度 | 主机 | 容器 |
| --- | --- | --- |
| PID 1 | systemd | 你的进程（或 ENTRYPOINT） |
| 日志 | journald/文件 | stdout/stderr → `docker logs` |
| 隔离 | 无 | namespace + cgroup |
| 生命周期 | 长期 | 进程退出=容器死 |
| 文件 | 磁盘 | 分层 + 挂载卷 |

### 三条线，顺序固定

```
① 进程线：容器活了吗？为什么退出？退出码？
② 网络线：端口有没有映射？容器内能不能解析？宿主机防火墙放了吗？
③ 文件线：挂载成功吗？权限对吗？磁盘满了吗？
```

**最常见误判**：容器 `Exited (0)` 以为是"启动成功"，其实进程干完活就退出了——容器里没有"后台守护"这回事。

### 退出码速查

| 码 | 含义 | 常见原因 |
| --- | --- | --- |
| 0 | 正常退出 | 一次性任务干完；或 entrypoint 写错成 `echo` |
| 1 | 应用错误 | 配置错、端口占用 |
| 125 | docker 命令本身错 | 参数写错 |
| 126 | 命令不可执行 | 无执行权限 |
| 127 | 命令不存在 | entrypoint 写错、PATH 不对 |
| 137 | SIGKILL | OOM 或 `docker kill` |
| 143 | SIGTERM | `docker stop` 正常停止 |
| 139 | 段错误 | 二进制与架构/libc 不兼容 |

## 二、动手 A：进程线

### 第 1 步：造一个"秒退"的容器

```bash
docker run -d --name exit0 alpine:3.20 sh -c 'echo hello && exit 0'
sleep 2
docker ps -a --filter name=exit0 --format '{{.Names}} {{.Status}} {{.Image}}'
# 预期：exit0 Exited (0) 2 seconds ago alpine:3.20
```

```bash
docker logs exit0
# 预期：hello

docker inspect exit0 --format '{{.State.ExitCode}} {{.State.OOMKilled}} {{.State.Error}}'
# 预期：0 false
```

**判据**：`Exited (0)` 且 `logs` 有完整输出 → 进程自己结束了，不是崩溃。要长驻就得有前台进程。

### 第 2 步：造 127（命令不存在）

```bash
docker run --rm alpine:3.20 sh -c 'nosuchcmd' 2>&1 | tail -1
# 预期：sh: nosuchcmd: not found（容器内 127）

docker run --rm --entrypoint /bin/nosuch alpine:3.20 2>&1 | tail -2
# 预期：exec: "/bin/nosuch": stat /bin/nosuch: no such file or directory
```

**entrypoint 写错的典型报错**：`docker: Error response from daemon: failed to create task ... no such file or directory`——注意它报的是 daemon 层，不在容器日志里。

### 第 3 步：造 137（OOM）

```bash
docker run -d --name oomtest --memory=32m alpine:3.20 \
  sh -c 'dd if=/dev/zero of=/dev/null bs=1M count=0; python3 -c "x=bytearray(200*1024*1024)" 2>/dev/null || (head -c 200M /dev/zero | tail -c 1 >/dev/null)'
sleep 5
docker inspect oomtest --format 'ExitCode={{.State.ExitCode}} OOMKilled={{.State.OOMKilled}}'
# 预期：ExitCode=137 OOMKilled=true（可能为 false 而退出码 137，见下）
```

**`OOMKilled=false` 但退出码 137**：被宿主 OOM killer 杀了（不是 cgroup 限制），查 `dmesg | grep -i "killed process"`。

```bash
dmesg 2>/dev/null | grep -i "killed process" | tail -3 || sudo dmesg | grep -i "killed process" | tail -3
```

### 第 4 步：进程在但没响应

```bash
docker run -d --name stuck alpine:3.20 sleep 1000
docker top stuck
# 预期：PID 列 + COMMAND sleep 1000

docker exec stuck ps aux 2>/dev/null | head -3
# 预期：能看到 sleep 进程

docker stats --no-stream stuck
# 预期：CPU/MEM 很低 —— 说明它在"睡"，不是忙死
```

**`docker exec` 失败（`container is not running` / `OCI runtime exec failed`）**：容器已经死了，先 `docker ps -a` 看状态。

## 三、动手 B：网络线

### 第 1 步：端口映射三连

```bash
docker run -d --name web -p 18080:80 nginx:alpine
sleep 2
docker port web
# 预期：80/tcp -> 0.0.0.0:18080

curl -s -o /dev/null -w 'host=%{http_code}\n' http://127.0.0.1:18080/
# 预期：host=200

docker exec web wget -qO- http://127.0.0.1/ 2>/dev/null | head -1 || docker exec web curl -s http://127.0.0.1/ | head -1
# 预期：容器内 <!DOCTYPE html>
```

**宿主机 200 但外部 502**：检查宿主机防火墙与云安全组。

### 第 2 步：造"只在容器内通"的故障

```bash
docker run -d --name nonat nginx:alpine   # 不映射端口
curl -s -m 2 -o /dev/null -w 'no-map=%{http_code}\n' http://127.0.0.1:80/ || echo "no-map: 连不上（正常）"
docker inspect nonat --format '{{.NetworkSettings.IPAddress}}'
# 预期：172.17.0.x

docker run --rm --network container:nonat busybox:1.36 wget -qO- http://127.0.0.1/ 2>/dev/null | head -1
# 预期：能取到页面 —— 说明服务本身正常，只是宿主机没映射
```

**结论**：容器内能访问 ≠ 外部能访问，边界在端口映射。

### 第 3 步：DNS 解析

```bash
docker run --rm busybox:1.36 nslookup web 2>&1 | head -5
# 预期：正常返回 web 的容器 IP（同一自定义网络内）

docker network ls
# 预期：bridge host none

# 默认 bridge 上不能用名字互访，必须自定义网络
docker network create demo-net >/dev/null
docker network connect demo-net web
docker run --rm --network demo-net busybox:1.36 nslookup web 2>&1 | tail -3
# 预期：Name: web，Address: 172.x.x.x
```

**`nslookup` 失败**：默认 bridge 没有内嵌 DNS，这是新手最常踩的坑。

### 第 4 步：抓包定论

```bash
sudo timeout 5 tcpdump -ni any port 18080 -c 5 &
sleep 1
curl -s -o /dev/null http://127.0.0.1:18080/
wait
# 预期：看到 SYN → SYN-ACK → ACK 与后续 HTTP 包
```

**只看到 SYN 没有 SYN-ACK**：容器没监听或没映射；**宿主机都看不到 SYN**：请求没到本机（DNS/防火墙/客户端侧）。

## 四、动手 C：文件线

### 第 1 步：挂载与权限

```bash
mkdir -p ~/docklab/html && echo "<h1>mounted</h1>" > ~/docklab/html/index.html
docker run -d --name mnt -p 18081:80 -v ~/docklab/html:/usr/share/nginx/html:ro nginx:alpine
sleep 2
curl -s http://127.0.0.1:18081/ | head -1
# 预期：<h1>mounted</h1>

docker inspect mnt --format '{{range .Mounts}}{{.Source}} -> {{.Destination}} RW={{.RW}}{{println}}{{end}}'
# 预期：/home/.../docklab/html -> /usr/share/nginx/html RW=false
```

**`RW=false` 是 `:ro` 生效**；容器内写会报 `Read-only file system`。

### 第 2 步：造权限故障

```bash
mkdir -p ~/docklab/private && echo secret > ~/docklab/private/data.txt
chmod 700 ~/docklab/private
docker run --rm --user 1000:1000 -v ~/docklab/private:/mnt alpine:3.20 cat /mnt/data.txt 2>&1 | tail -1
# 预期：cat: can't open '/mnt/data.txt': Permission denied

docker run --rm -v ~/docklab/private:/mnt alpine:3.20 cat /mnt/data.txt
# 预期：secret（root 身份，绕过权限）
```

**容器里的 uid 与宿主 uid 是同一套**，不是"容器内 root 就无敌"。

### 第 3 步：造"数据没持久"

```bash
docker run -d --name lost alpine:3.20 sh -c 'echo data > /tmp/x; sleep 60'
docker exec lost cat /tmp/x
# 预期：data

docker rm -f lost >/dev/null
docker run --rm alpine:3.20 cat /tmp/x 2>&1 | tail -1
# 预期：No such file or directory —— 没挂卷，数据随容器消失
```

| 存储方式 | 删除容器后数据 | 适用 |
| --- | --- | --- |
| 容器层（可写层） | 丢失 | 临时 |
| volume | 保留 | 生产数据 |
| bind mount | 保留（宿主目录） | 配置、代码 |

### 第 4 步：磁盘满与日志撑爆

```bash
docker system df
# 预期：Images/Containers/Local Volumes/Build Cache 占用

docker ps -s --format '{{.Names}} {{.Size}}'
# 预期：每个容器的可写层大小，大的就是元凶
```

```bash
# 造一个日志很大的容器
docker run -d --name noisy alpine:3.20 sh -c 'while true; do echo "log line $(date +%s)"; sleep 0.01; done'
sleep 10
ls -lh $(docker inspect noisy --format '{{.LogPath}}')
# 预期：json.log 已明显变大

docker rm -f noisy >/dev/null
sudo du -sh /var/lib/docker/containers 2>/dev/null | tail -1
# 预期：容器日志目录占用（删除容器后释放）
```

**生产必须配日志轮转**：`/etc/docker/daemon.json`

```json
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "50m", "max-file": "3" }
}
```

改完 `sudo systemctl restart docker`（会重启所有容器，注意窗口）。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `Exited (0)` 秒退 | 无前台进程 | `docker logs` 最后一行 |
| `Exited (127)` | entrypoint/命令不存在 | `docker inspect --format '{{.Config.Cmd}}'` |
| `Exited (137)` | OOM 或被 kill | `State.OOMKilled`、`dmesg` |
| `Exited (143)` | 正常 stop | 无需处理 |
| `docker exec` 报 not running | 容器已死 | `docker ps -a` |
| 宿主 curl 不通、容器内通 | 没映射端口 | `docker port` |
| 容器间名字解析失败 | 用了默认 bridge | `docker network create` |
| `Read-only file system` | 挂了 `:ro` | `docker inspect .Mounts` |
| `Permission denied` | uid 不匹配 | `--user`、`chown` |
| 磁盘天天涨 | 日志/镜像/卷堆积 | `docker system df`、`docker ps -s` |

## 六、五个坑

1. **把 `docker run -d` 当"一定在跑"**
   现象：`-d` 也秒退。
   怎么避免：`docker ps` 才是真相，`-d` 只管后台启动。

2. **默认 bridge 上直接按容器名访问**
   现象：`unknown host`。
   怎么避免：自定义网络，或 `--link`（不推荐）。

3. **挂载路径写相对路径**
   现象：报 `invalid mount path` 或挂到奇怪位置。
   怎么避免：一律绝对路径，`$(pwd)` 拼全。

4. **容器内 root 就当宿主机 root 用**
   现象：文件属主变成 root，宿主改不动。
   怎么避免：`--user` 指定 uid，或 `userns-remap`。

5. **不看 `docker system df` 就删镜像**
   现象：删完还是满。
   怎么避免：先看是哪一类占用（镜像/容器层/卷/构建缓存）。

## 七、本章要点与练习

**要点**

- 三条线固定顺序：进程 → 网络 → 文件；
- 退出码 0 也可能是"任务干完"，127/137 各有专属含义；
- 端口映射是容器内外边界，默认 bridge 没有名字解析；
- 容器内 uid 与宿主同一套，`:ro` 会直接报只读；
- 日志必须配轮转，否则迟早撑爆磁盘。

**练习**

1. 造 `Exited (0)` 与 `Exited (127)` 各一次，用 `inspect` 读出退出码。
2. 造一次 OOM（`--memory=32m`），确认 `OOMKilled` 与 `dmesg` 证据。
3. 建两个容器放同一自定义网络，用名字互 ping，再换回默认 bridge 复现失败。
4. 挂 `:ro` 与 `:rw` 各一次，验证写入结果差异。
5. 用 `docker system df` 找出你机器上占用最大的一类并清理（保留有用镜像）。
