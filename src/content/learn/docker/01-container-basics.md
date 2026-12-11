---
title: 第 1 章 · 容器不是虚拟机：先动手跑一个（手把手）
module: 入门篇
summary: 先用三条命令跑起容器、再回来讲镜像/容器/仓库与共享内核；把"容器=轻量虚拟机"的误解当场拆掉。
minutes: 45
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **Docker**：已按 [第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好，`docker version` 能同时看到 Client 与 Server
- **权限**：能执行 `docker`（在 `docker` 组，或用 `sudo`）
- **磁盘**：至少 10G 可用（镜像与卷会占空间）
- **网络**：能拉取镜像；若在内网，先按第 7 章配好私有仓库

**还没装 Docker？** 两条路：

- **Rocky/RHEL**：`sudo dnf install -y docker-ce` 前需先加 Docker 官方源；或直接用发行版自带 `podman-docker`。
- **Ubuntu**：`sudo apt install -y docker.io`（版本略旧但够用）。

装完执行 `sudo systemctl enable --now docker`，再用 `docker run --rm hello-world` 验证。

## 一、先动手：三条命令看见容器

> 先别急着背概念。打开一台装好 Docker 的 Linux（没装就照第 2 章装，装完再回来）。

```bash
docker run hello-world
# 预期：打印 "Hello from Docker!" 一段话，说明拉镜像、起容器、退出全流程通了
docker ps -a
# 预期：看到一行 hello-world，STATUS 是 Exited (0)
docker run -it alpine sh
# 预期：提示符变成 / # —— 你已经在容器里了
```

在容器里敲几条：

```bash
cat /etc/os-release      # 预期：Alpine Linux
ps aux                   # 预期：只有两三个进程，1 号进程是 sh
ls /                     # 预期：一个很小的根目录，不是你的宿主机
exit                     # 退出，容器随之停止
```

**体会一下**：它启动只用了不到一秒、只占几 MB，但它有自己独立的文件系统、自己的进程表。这就是容器。

## 二、再讲清：它和虚拟机差在哪

**一句话**：虚拟机是"整套房子带独立水电"，容器是"同一栋楼里隔出的一间房"——共用大楼的水电（宿主内核），只隔开自己的家具（文件系统、进程、网络）。

| 对比项 | 虚拟机 | 容器 |
| --- | --- | --- |
| 隔离的是 | 硬件（虚拟 CPU、内存、磁盘） | 进程、文件系统、网络命名空间 |
| 有没有自己的内核 | 有，完整一套 | 没有，共用宿主内核 |
| 启动时间 | 几十秒到几分钟 | 毫秒到秒 |
| 一台机器能跑几个 | 几个到几十个 | 几十到几百个 |
| 隔离强度 | 强（硬件级） | 较弱（内核级，所以安全要额外做） |
| 典型用途 | 跑不同内核、强隔离租户 | 打包应用、快速扩缩 |

**所以"容器里 `uname -r` 显示的是宿主内核版本"不是 bug**，是原理。你在容器里不能加载内核模块、不能改内核参数，也是这个原因。

**三个词的关系，用一个流程记住**：

```text
Dockerfile --build--> 镜像（image，只读模板）
镜像 --run--> 容器（container，镜像 + 一层可写层 + 运行时状态）
镜像 --push/pull--> 仓库（registry，存镜像的地方，如 Docker Hub / Harbor）
```

一个镜像可以起 10 个容器；容器删了镜像还在；镜像改了要重新 build，不会自动影响已运行的容器。

## 三、动手：把容器的生命周期走一遍

### 第 1 步：起一个能长期跑的服务容器

```bash
docker run -d --name web -p 8080:80 nginx:alpine
# 预期：打印一长串容器 ID
docker ps
# 预期：web 一行，STATUS 为 Up，PORTS 显示 0.0.0.0:8080->80/tcp
curl -I http://127.0.0.1:8080
# 预期：HTTP/1.1 200 OK，Server: nginx
```

`-d` 后台、`--name` 起名、`-p 宿主端口:容器端口`。**端口映射写反**（8080:80 写成 80:8080）是新手第一个跟头。

### 第 2 步：进容器看看，改点东西

```bash
docker exec -it web sh
# 预期：进入容器 shell，提示符类似 / #
echo "hello container" > /usr/share/nginx/html/index.html
exit
curl -s http://127.0.0.1:8080
# 预期：hello container
```

`docker exec` 是"进正在运行的容器"；`docker run -it` 是"新建一个容器再进"。两者别混。

### 第 3 步：确认改动只在这一个容器里

```bash
docker rm -f web
docker run -d --name web2 -p 8080:80 nginx:alpine
curl -s http://127.0.0.1:8080 | head -4
# 预期：又回到 nginx 默认欢迎页 —— 你的改动随容器一起没了
```

**这条最该记住**：容器里的修改默认不持久。要保留就挂卷（第 4 章），要固化就改 Dockerfile 重新构建（第 3 章）。

### 第 4 步：看清"共享内核"

```bash
uname -r                    # 宿主机内核版本
docker run --rm alpine uname -r
# 预期：两个版本号完全一样
docker run --rm alpine cat /proc/1/cgroup | head -2
# 预期：能看到 docker/ 或 kubepods 之类的 cgroup 路径，说明隔离靠 cgroup + namespace
```

### 第 5 步：清理，养成好习惯

```bash
docker rm -f web2
docker ps -a
# 预期：只剩 hello-world 那条已退出的记录
docker rm $(docker ps -aq) 2>/dev/null || true
docker image prune -f
# 预期：清理无用镜像层，释放磁盘
```

`docker ps -a` 里一堆 Exited 容器是磁盘涨得快的常见原因，定期清。

## 四、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `docker: command not found` | 没装或服务没起 | 第 2 章安装步骤、`systemctl status docker` |
| `Cannot connect to the Docker daemon` | docker 服务没起 / 当前用户没权限 | `systemctl status docker`、`groups` 是否有 docker 组 |
| 容器 `Up` 但访问不到 | 端口映射写反或没映射 | `docker ps` 的 PORTS、`ss -ltnp \| grep 8080` |
| 容器起来就退出 | 主进程执行完就结束（如 `sh -c echo`） | `docker logs 容器名`，容器需要一个前台常驻进程 |
| 重启机器后配置全丢 | 改动写在容器可写层 | 用卷或 Dockerfile，别在容器里改 |
| 磁盘被吃满 | 未清理的容器/镜像/构建缓存 | `docker system df`、`docker system prune` |
| 容器里 `uname -r` 与宿主一致 | 正常，共用内核 | 不需要"修"，这是原理 |

## 五、五个坑

1. **把容器当虚拟机，进去装一堆软件**
   现象：容器重启后"装的东西全没了"。
   原因：改动在可写层，容器删了就没。
   怎么避免：所有安装写进 Dockerfile，持久数据挂卷。

2. **在容器里跑 systemd**
   现象：起不来或报一堆错。
   原因：容器默认 1 号进程是你指定的程序，不是 init。
   怎么避免：一个容器一个前台进程；要 init 行为用 `--init`。

3. **端口映射写成 `-p 80:8080`**
   现象：访问 8080 没反应，访问 80 反而通了。
   怎么避免：记牢"宿主在前，容器在后"。

4. **容器名随手起**
   现象：脚本里 `docker rm web` 删错东西。
   怎么避免：名字带业务与角色，如 `prod-web-01`。

5. **不清理 Exited 容器**
   现象：几个月后磁盘满，`/var/lib/docker` 几十 G。
   怎么避免：`docker system df` 定期看，`docker container prune`。

## 六、本章要点与练习

**要点**

- 容器共用宿主内核，隔离靠 namespace + cgroup，所以又轻又"隔离不如虚拟机强"。
- 镜像只读、容器多一层可写层、仓库存镜像。
- `run` 新建并启动，`exec` 进已有容器，`rm -f` 强删。
- 容器内改动默认不持久；持久靠卷，固化靠 Dockerfile。
- 定期清容器与镜像，磁盘才不会被吃满。

**练习**

1. 用 `alpine` 起一个容器，在里面 `touch /tmp/a.txt`，退出删除容器后重建，确认文件不存在并说明原因。
2. 起两个 nginx 容器分别映射 8080、8081，同时访问，确认互不干扰。
3. 用 `docker system df` 记录清理前后占用，写出你机器上最大的三项是什么。
