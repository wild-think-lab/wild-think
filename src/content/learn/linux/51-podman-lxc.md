---
title: 第 51 章 · 不用 Docker 的容器：Podman 与 LXC（手把手）
module: 进阶篇
summary: 先讲清容器与虚拟机的边界、rootless 与"无守护进程"到底什么意思，再一步一步用 Podman 跑、管、封卷、做自启服务、写 Containerfile 构建镜像；然后换 LXC 起一个"系统容器"，用 lxc-attach 进去装软件，最后把两者与 Docker 的差异列清楚。
minutes: 105
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：本章主角就是 Podman 与 LXC；命令风格接近 docker，但你不需要装 docker，也不需要它的 daemon。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky / Alma / CentOS 8+） | `sudo dnf install -y podman lxc lxc-templates` | 推荐（LXC 在 EPEL） |
| yum（CentOS 7） | `sudo yum install -y podman`；`sudo yum install -y epel-release && sudo yum install -y lxc lxc-templates` | 已 EOL |
| apt（Ubuntu / Debian） | `sudo apt update && sudo apt install -y podman lxc` | 推荐 |
| 只学一个 | 只装 `podman` | 只想跑应用容器 |

```bash
podman --version 2>/dev/null; lxc-start --version 2>/dev/null
command -v podman lxc-create lxc-attach
# 预期：打印版本；LXC 未装时提示
```

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| Podman 版本 | 1.x（旧） | 4.x（推荐） | 3.4/4.x |
| LXC 包 | EPEL 的 `lxc` | EPEL 的 `lxc` | 主仓 `lxc` |
| cgroup | v1 | v2 | v2（22.04+） |
| rootless 依赖 | `podman` + `slirp4netns` | `podman` + `passt/slirp4netns` | 同左 |
| SELinux 卷 | 需要 `:z`/`:Z` | 同左 | 无（AppArmor） |
| 自启方式 | `podman generate systemd` | `podman generate systemd` / Quadlet | 同左 |

> **EOL 坑**：CentOS 7 的 Podman 1.x 没有 `podman generate systemd` 的完整能力，rootless 也常因 `slirp4netns` 缺失而无法联网；想学就先升级系统，别在 7 上死磕。Rocky 9 用 cgroup v2，`podman run --memory` 才真正生效；cgroup v1 上部分限制会被忽略。Ubuntu 的 LXC 默认用 `lxcbr0`（10.0.3.0/24）且自带 dnsmasq，起容器后若没网，先看 `lxc-net` 是否在跑。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台 Linux | 能 `sudo`，普通用户即可做 rootless |
| 一个普通用户 | 本章用 `mizuno`（化名） |
| 网络 | 能拉取镜像（或本地已导入） |

```bash
id; grep -E "$(id -un)" /etc/subuid /etc/subgid 2>/dev/null
podman info --format '{{.Host.CgroupVersion}} {{.Host.Security.Rootless}}' 2>/dev/null
# 预期：打印用户；subuid/subgid 有映射（rootless 必需）；cgroup 版本与是否 rootless
```

## 一、先弄懂：容器不是小虚拟机

### 边界

| 维度 | 虚拟机 | 容器 |
| --- | --- | --- |
| 隔离 | 硬件级（各自内核） | 内核级（namespace + cgroup） |
| 启动 | 数十秒 | 毫秒到秒 |
| 运行物 | qemu 进程 + 完整 OS | 普通进程，共享宿主内核 |
| 镜像 | 磁盘镜像（GB） | 分层镜像（MB） |

所以容器里**不能装内核、不能改内核参数**，这是初学者最容易犯的错。

### Podman 与 Docker 的差别

```text
Docker：docker CLI → dockerd（常驻守护进程，root）→ containerd → runc
Podman：podman CLI → 直接 fork/conmon → runc（无守护进程，可 rootless）
```

好处是"没有 daemon 就没有单点、不用给 daemon root"；代价是习惯要改（`podman generate systemd` 管自启，而不是 `restart=always`）。

### rootless 与端口

rootless 用户不能绑 <1024 端口（除非调 `net.ipv4.ip_unprivileged_port_start`）；网络走 `slirp4netns`/`pasta`，性能略低于 root 模式。

## 二、动手 A：Podman 跑通应用容器

### 第 1 步：跑第一个容器

```bash
podman run --rm docker.io/library/alpine:3.19 sh -c 'echo hello from podman; cat /etc/os-release | head -1'
podman ps -a
# 预期：输出 hello from podman 与 Alpine 版本；--rm 使容器退出后自动删除，ps 为空
```

### 第 2 步：起一个长期服务并映射端口

```bash
podman run -d --name watcher-web -p 8080:80 docker.io/library/nginx:alpine
podman ps
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/
podman logs --tail 3 watcher-web
# 预期：容器 running；HTTP 200；日志显示 nginx 启动
```

### 第 3 步：进容器看进程与文件

```bash
podman exec -it watcher-web sh -c 'ps aux | head -3; ls /usr/share/nginx/html'
podman inspect watcher-web --format '{{.State.Pid}} {{.NetworkSettings.IPAddress}}'
# 预期：容器内只有 nginx 相关进程（没有 systemd）；能看到 index.html；打印宿主 PID 与容器 IP
```

### 第 4 步：挂卷，并处理 SELinux 标签

```bash
mkdir -p ~/webroot && echo "from host" > ~/webroot/index.html
podman run -d --name watcher-web2 -p 8081:80 -v ~/webroot:/usr/share/nginx/html:Z docker.io/library/nginx:alpine
curl -s http://127.0.0.1:8081/
# 预期：返回 from host；RHEL 系必须带 :Z，否则 SELinux 拒绝读取导致 403
```

### 第 5 步：限制资源（cgroup v2 才准）

```bash
podman run -d --name watcher-limited --memory 128m --cpus 0.5 docker.io/library/nginx:alpine
podman stats --no-stream watcher-limited
cat /sys/fs/cgroup/system.slice/*/memory.max 2>/dev/null | head -2 || echo "rootless 下 cgroup 路径在 user.slice"
# 预期：stats 显示内存上限约 128MB；cgroup 文件里 memory.max 为 134217728
```

### 第 6 步：用 Containerfile 构建自己的镜像

```bash
mkdir -p ~/podman-build && cd ~/podman-build
cat > Containerfile <<'EOF'
FROM docker.io/library/alpine:3.19
RUN apk add --no-cache curl bash
COPY entry.sh /entry.sh
RUN chmod +x /entry.sh
CMD ["/entry.sh"]
EOF
printf '#!/bin/bash\necho "watcher image ok at $(date)"\n' > entry.sh
podman build -t watcher/demo:1.0 .
podman run --rm watcher/demo:1.0
podman images | grep watcher/demo
# 预期：构建成功；运行输出 watcher image ok；镜像列表出现 watcher/demo:1.0
```

### 第 7 步：做成开机自启（rootless 用 systemd --user）

```bash
mkdir -p ~/.config/systemd/user
podman generate systemd --new --name watcher-web --files --restart-policy=always 2>/dev/null | head -3
mv container-watcher-web.service ~/.config/systemd/user/ 2>/dev/null
systemctl --user daemon-reload
systemctl --user enable --now container-watcher-web.service
systemctl --user is-active container-watcher-web.service
loginctl enable-linger $(id -un) 2>/dev/null || sudo loginctl enable-linger $(id -un)
# 预期：unit 生成并 active；enable-linger 保证用户未登录时也运行
```

新版 Podman 推荐 Quadlet（`~/.config/containers/systemd/*.container`），语法更简洁，但 `generate systemd` 更通用，先把这条走通。

### 第 8 步：清理与磁盘回收

```bash
podman ps -a --format '{{.Names}} {{.Status}}'
podman rm -f watcher-web2 >/dev/null 2>&1
podman system df
podman system prune -f
podman system df
# 预期：prune 后镜像/容器占用下降（未使用的层被清掉）
```

## 三、动手 B：LXC 起一个"系统容器"

### 第 9 步：建一个 LXC 容器

```bash
sudo lxc-checkconfig 2>/dev/null | grep -E 'Namespaces|Cgroup' | head -4
sudo lxc-create -n watcher-lxc -t download -- -d ubuntu -r jammy -a amd64 2>&1 | tail -5
sudo lxc-ls -f
# 预期：配置检查通过；容器创建成功；lxc-ls 列出 watcher-lxc（STOPPED）
```

模板下载失败（常见于网络受限）时可换国内镜像或改用 `-t ubuntu` 本地模板；`lxc-create` 失败要先看 `/var/log/lxc/*.log`。

### 第 10 步：启动并进去装软件

```bash
sudo lxc-start -n watcher-lxc
sudo lxc-ls -f | grep watcher-lxc
sudo lxc-attach -n watcher-lxc -- bash -c 'hostname; cat /etc/os-release | head -1; ps -p 1 -o comm='
# 预期：状态 RUNNING；容器内是完整 Ubuntu 用户态，PID 1 是 systemd 或 init
```

### 第 11 步：给容器配静态 IP 并互通

```bash
ip -4 addr show lxcbr0 | grep inet
sudo lxc-attach -n watcher-lxc -- ip -4 addr show eth0 | grep inet
sudo lxc-attach -n watcher-lxc -- bash -c 'apt-get update -qq >/dev/null 2>&1; apt-get install -y -qq curl >/dev/null 2>&1; curl -s -o /dev/null -w "%{http_code}\n" http://archive.ubuntu.com/'
# 预期：lxcbr0 为 10.0.3.1/24；容器拿到 10.0.3.x；curl 返回 200（能上网）
```

### 第 12 步：限制资源与自启

```bash
sudo lxc-cgroup -n watcher-lxc memory.max 536870912 2>/dev/null || sudo lxc-cgroup -n watcher-lxc memory.limit_in_bytes 536870912
sudo lxc-attach -n watcher-lxc -- free -m | head -2
echo 'lxc.start.auto = 1' | sudo tee -a /var/lib/lxc/watcher-lxc/config >/dev/null
sudo grep 'start.auto' /var/lib/lxc/watcher-lxc/config
# 预期：容器内存上限约 512MB；配置里出现 start.auto = 1（开机自启）
```

## 四、判据表（做完逐条对）

| 判据 | 命令 | 通过标准 |
| --- | --- | --- |
| Podman 可用 | `podman info` | 正常输出 |
| 容器运行 | `podman ps` | 状态 Up |
| 端口映射 | `curl 127.0.0.1:8080` | 200 |
| 卷可写 | 宿主改文件后 `curl` | 内容变化 |
| 资源限制 | `podman stats --no-stream` | 内存接近设定值 |
| 自建镜像 | `podman run watcher/demo` | 输出预期文本 |
| 自启服务 | `systemctl --user is-active` | `active` |
| LXC 运行 | `lxc-ls -f` | RUNNING |
| LXC 联网 | 容器内 `curl` | 200 |

## 五、五个坑（现象 → 原因 → 处置）

1. **rootless 下 `-p 80:80` 报 permission denied**
   现象：绑定 80 失败。
   原因：非 root 不能绑 <1024。
   处置：用 8080 等高位端口 + 反代；或 `sudo sysctl -w net.ipv4.ip_unprivileged_port_start=80`（有安全含义，慎用）。

2. **挂载目录后容器内 403 / permission denied**
   现象：Nginx 读不到宿主文件。
   原因：SELinux 标签不匹配（RHEL 系）。
   处置：挂载加 `:z`（共享）或 `:Z`（独占）；用 `ls -Z` 对比宿主与容器的上下文。

3. **rootless 容器没网**
   现象：容器内 `ping`/`curl` 不通。
   原因：缺 `slirp4netns`/`pasta`，或 `/etc/subuid`、`subgid` 未配置。
   处置：装 `slirp4netns`；`usermod --add-subuids 100000-165535 --add-subgids …`；`podman info` 看 network backend。

4. **`systemctl --user` 服务登录后才跑，退出就停**
   现象：SSH 断开后容器没了。
   原因：没有 `enable-linger`。
   处置：`loginctl enable-linger 用户`；确认 `~/.config/systemd/user/` 下 unit 已 enable。

5. **LXC 里 `systemctl` 报 "System has not been booted with systemd"**
   现象：容器内无法用 systemctl。
   原因：模板未带 systemd，或启动时没给 `/sbin/init`。
   处置：换带 systemd 的模板（如 `ubuntu`/`debian` 官方模板）；`lxc-start -n 名字 -- /sbin/init`。

## 六、本章要点与练习

要点：

- 容器共享宿主内核，不能装内核、不能改 sysctl 的内核项。
- Podman 无守护进程、可 rootless；自启靠 systemd unit（或 Quadlet）。
- SELinux 挂载要 `:z`/`:Z`；rootless 绑不了低位端口。
- LXC 是"系统容器"，里面是完整用户态，能跑 systemd。

练习：

1. 用 `podman play kube` 跑一个 Pod（含两个容器共享网络），说明与 compose 的对应关系。
2. 给 `watcher/demo` 镜像做多阶段构建，把体积压到 10MB 以内。
3. 用 LXC 起一台 Debian 容器，装 nginx 并从宿主机访问。
4. 对比 Podman、LXC、KVM：隔离强度、启动时间、能否跑 systemd、适用场景各写 3 条。
