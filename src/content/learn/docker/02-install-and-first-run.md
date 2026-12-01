---
title: 第 2 章 · 装 Docker 与第一个自己的容器
module: 入门篇
summary: 装好运行环境并理解免提权代价，跑起静态页面容器，按状态、映射、自测三步定位访问不通。
minutes: 35
---

## 一、先弄懂它是什么

把装 Docker 想成给电脑装一个"容器管家"：管家自己住在宿主机上，负责收存图纸（镜像）、安排房间（容器）、登记出入；你敲的每条 `docker` 命令，都是先交给管家的守护进程执行，再把结果返回给你。

一句话定义：Docker 由守护进程（后台服务）、命令行客户端和一套镜像、容器、卷、网络的管理机制组成，本章目标是把环境装好并跑通第一个自己的服务容器。边界：本章不涉及镜像打包（第 3 章）和多容器编排（第 5 章），也不替代生产环境的安全加固（第 8 章）。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 守护进程 | 后台常驻的 Docker 服务，真正管理镜像和容器，客户端命令都发给它 |
| 官方源 | Docker 维护的软件仓库，版本新、更新及时，安装包为 docker-ce 系列 |
| 发行版自带包 | 操作系统源里打包的 Docker 相关包，装得快但版本通常偏旧 |
| docker 用户组 | 加入该组的用户免 sudo 执行 docker 命令；该组成员等价于拥有宿主 root 权限 |
| 容器生命周期 | 容器从创建（created）、运行（Up）到退出（Exited）的状态流转 |
| 端口映射 | 把宿主机端口转发到容器端口，外部访问容器服务靠这一步 |
| 只读挂载 | 挂载时加 `:ro`，容器只能读不能写宿主文件，防止写坏宿主数据 |

## 二、动手：装好环境并跑起第一个静态页面

**Step 1｜确认安装方式：官方源还是发行版自带包**

为什么先选安装渠道：官方源（Docker CE）版本新、补丁及时，适合长期使用；发行版自带包安装快但版本旧，只适合临时试用。下面分别给出两条路径，按你的发行版选一条。

```bash
# Debian/Ubuntu 系：先添加官方仓库后安装（包名 docker-ce 系列）
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin

# Rocky/RHEL 系：添加官方仓库后安装（包名 docker-ce 系列）
sudo dnf install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
```

```bash
sudo systemctl enable --now docker
# 预期：守护进程开机自启并立即启动；无报错输出
docker version
# 预期：Client 与 Server 两段版本号都能打印出来
```

装完只有 Client 段，先 `systemctl status docker` 看服务是否起来；包名装错成发行版旧包时，命令集和新版可能有差异，对照 `docker --help` 核对子命令。

**Step 2｜把当前用户加入 docker 组，理解免 sudo 的代价**

为什么：默认只有 root 能访问 Docker 套接字；把自己加入 docker 组后可以免 sudo 敲命令。代价必须讲清：docker 组成员可以通过挂载宿主目录等方式拿到宿主 root 权限，所以这个组的成员名单要严格控制，不能随便加人。

```bash
sudo usermod -aG docker "$USER"
# 预期：当前用户被追加到 docker 组；组变更不会立即作用于已登录会话
newgrp docker
# 预期：在当前会话重新加载组身份；不生效就退出重新登录一次
docker ps
# 预期：不再要求 sudo，能正常打印容器列表（空列表也算成功）
```

仍然报 `permission denied`，先 `id` 确认组里有没有自己；组没生效就重新登录。生产环境不要把普通开发账号长期留在 docker 组，需要时临时提权更稳妥。

**Step 3｜准备静态页面并启动第一个容器**

为什么：先用官方 nginx 镜像加挂载的方式跑一个静态页面，不写 Dockerfile，先把"镜像、挂载、端口映射"三件事跑通。

```bash
mkdir -p ~/lab/web && cd ~/lab/web
printf 'hello from container\n' > index.html
docker run -d --name hello -p 127.0.0.1:8080:80 \
  -v "$PWD/index.html:/usr/share/nginx/html/index.html:ro" \
  nginx:1.27
# 预期：打印容器 ID，容器后台运行
curl -s http://127.0.0.1:8080
# 预期：返回 index.html 里的 hello from container
```

`:ro` 是只读挂载，容器改不了宿主上的这个文件。改完宿主文件后刷新立即生效；如果页面还是旧内容，先确认挂载的目标路径和 nginx 实际读取路径一致。

**Step 4｜按三步定位"容器起来了但访问不到"**

为什么：访问不通最常见的不是容器崩了，而是状态、映射、监听三者之一没对上。按固定顺序查，先确认容器活着，再看端口，最后进容器自测。

```bash
docker ps -a | grep hello
# 预期：状态为 Up；若是 Exited，先 docker logs hello --tail 30 看退出原因
docker port hello
# 预期：打印 80/tcp -> 127.0.0.1:8080；没有映射说明 -p 没写对
docker exec hello sh -c 'cat /usr/share/nginx/html/index.html'
# 预期：容器内能读到挂载进去的页面内容；精简镜像不带 wget、curl，HTTP 自测可另起临时容器接入同一网络访问
```

容器内读得到文件但宿主仍不通，问题在端口映射或宿主防火墙；容器内文件都不对，先查挂载路径。若应用只监听容器自己的 loopback（127.0.0.1），其他容器和宿主都连不到，需要让应用监听 `0.0.0.0`。宿主防火墙挡 8080 时，从同机 `curl 127.0.0.1` 通常仍通，跨机访问才会暴露。

**Step 5｜观察容器生命周期与复用**

为什么：容器不是起一次就消失，created、Up、Exited 之间可以流转；`docker start` 复用旧容器，`docker rm` 才真正删除。

```bash
docker stop hello
# 预期：容器进入 Exited；退出码通常为 143
docker start hello
# 预期：旧容器重新进入 Up，未挂卷的临时改动保留在旧可写层
docker rm -f hello
# 预期：强制删除容器，可写层随之清除
docker images
# 预期：本地镜像列表仍保留 nginx:1.27，删容器不会删镜像
```

临时试跑一律用 `docker run --rm -it`，容器一退出就自动删除，不会在 `ps -a` 里留垃圾；`--rm` 与 `-d` 不要混用，后台容器退出即删会让你失去排查入口。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `docker ps` 报 permission denied | 当前用户不在 docker 组，或组身份未刷新 | `id` 核对组；`newgrp docker` 或重新登录 |
| `Cannot connect to the Docker daemon` | 守护进程未启动或套接字路径不对 | `systemctl status docker`，必要时 `systemctl start docker` |
| 容器是 Exited，页面打不开 | 主进程启动失败或退出 | `docker logs 容器名 --tail 30` 看最后报错 |
| 容器 Up 但 `docker port` 无输出 | 启动时没写 `-p` 端口映射 | 重新 `docker run` 并补 `-p 宿主端口:容器端口` |
| 容器内能访问、宿主访问不到 | 服务只监听 127.0.0.1，或宿主防火墙拦截 | 先 `docker port 容器名` 看映射，再在带工具的镜像里 `ss -tlnp` 核对监听地址 |
| 改了宿主文件页面没变 | 挂载路径与应用读取路径不一致 | `docker inspect 容器名 --format '{{json .Mounts}}'` 核对挂载 |

## 四、五个坑

1. **随手把人加进 docker 组**：docker 组成员可以挂载宿主根目录、通过容器拿到宿主 root，免 sudo 的便利等于交出一把钥匙。后果是普通账号被攻破后直接控制整机；生产环境要严格控制组员，尽量用临时提权代替常驻组身份。
2. **用发行版旧包当生产环境**：发行版源里的包更新滞后，安全补丁和新特性都拿不到。后果是跑起来能验证，上线后遇到问题才发现版本差一大截；长期使用应走官方源安装 docker-ce 系列。
3. **把 `docker run` 的参数记反端口顺序**：`-p 宿主端口:容器端口`，写反后容器内服务没受影响，宿主却映射到了错误端口。后果是反复排查应用代码都不通；先 `docker port 容器名` 看清两端口再判断。
4. **以为 `docker start` 会得到干净容器**：`start` 复用旧容器的可写层，上次留下的临时文件、改动都还在。后果是"重启后还是坏的"；需要干净环境应删旧容器重新 `run`，有状态数据放卷。
5. **日志不设上限写爆磁盘**：容器日志默认无大小限制，一个写日志频繁的服务可以写满整块磁盘。后果是整机服务连环报错；应在守护进程配置里限制日志大小与份数，这也是磁盘告警时最常先查的一项。

## 五、检查清单

```text
[ ] 能说出官方源包与发行版自带包在版本和维护上的差别，并选对了安装路径
[ ] docker version 能同时看到 Client 与 Server 两段版本号
[ ] 理解加入 docker 组等于获得宿主 root 权限，知道该严格控制组员
[ ] 会用 docker run -d 起后台容器，会用 -p 做端口映射、:ro 做只读挂载
[ ] 会用 docker ps -a、docker images、docker logs、docker port 查看状态
[ ] 能按容器状态、端口映射、容器内自测三步定位访问不通
[ ] 知道 created、Up、Exited 的流转，会用 docker start 复用、docker rm 删除
[ ] 临时试跑用 docker run --rm -it，知道它和 -d 不能混用的原因
[ ] 有自己的练习目录，敢停、敢删、敢重建容器
```
