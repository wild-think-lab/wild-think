---
title: 第 12 章 · 容器上线清单：资源、重启与可观测（手把手）
module: 进阶篇
summary: 上线前逐项配好内存/CPU 限额、重启策略、探针和日志上限，再用 stats、events、inspect 做一次上线验收。
minutes: 60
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

## 一、先弄懂：为什么要 "限额"，不限额会怎样

一个没限额的容器出问题时，会把**整台宿主机**拖死：内存涨到把系统 OOM 杀掉别的服务，CPU 打满让所有容器一起卡。

三道限制各管一件事：

| 参数 | 管什么 | 不配的后果 |
| --- | --- | --- |
| `--memory` | 内存硬上限 | 一个容器吃光内存，内核开始杀进程 |
| `--cpus` | CPU 配额（按核数算，可小数） | 单个容器抢满所有核 |
| `--pids-limit` | 进程/线程数上限 | fork 炸弹把 PID 耗尽 |

**内存超限的结局是容器被杀（OOMKilled），不是变慢**——这点必须先知道，否则会误判成"应用崩了"。

## 二、动手 A：配齐资源限额

### 第 1 步：先量出真实用量

```bash
docker run -d --name baseline nginx:alpine
sleep 30
docker stats --no-stream baseline
# 预期：MEM USAGE 大约几 MB，CPU 近 0
```

按实测设：内存 = 峰值 × 1.5，CPU = 峰值 × 1.5~2。

### 第 2 步：加上限额跑

```bash
docker rm -f baseline
docker run -d --name web-limited \
  --memory=256m --memory-swap=256m \
  --cpus=0.5 --pids-limit=100 \
  -p 8081:80 nginx:alpine
docker inspect web-limited --format '{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{.HostConfig.PidsLimit}}'
# 预期：268435456 500000000 100
```

`--memory-swap` 与 `--memory` 相等 = 禁用 swap，行为更可预测。

### 第 3 步：故意触发 OOM，看清现象

```bash
docker run -d --name oomtest --memory=32m alpine \
  sh -c 'dd if=/dev/zero of=/dev/null bs=1M count=100000'
sleep 20
docker ps -a --filter name=oomtest --format '{{.Status}}'
# 预期：Exited (137)
docker inspect oomtest --format '{{.State.OOMKilled}}'
# 预期：true
```

**137 = 128 + 9（SIGKILL）**，配合 `OOMKilled: true` 就能确定是内存超限，而不是应用自己退出。

## 三、动手 B：重启策略

| 策略 | 行为 | 适用 |
| --- | --- | --- |
| `no` | 不重启（默认） | 一次性任务 |
| `on-failure[:N]` | 非 0 退出才重启，可限次数 | 批处理 |
| `always` | 一直重启，含手动 stop 后守护进程重启 | 常驻服务（注意） |
| `unless-stopped` | 除手动 stop 外都重启 | **生产常驻首选** |

```bash
docker run -d --name web-rs --restart unless-stopped -p 8082:80 nginx:alpine
docker inspect web-rs --format '{{.HostConfig.RestartPolicy.Name}}'
# 预期：unless-stopped
docker kill web-rs; sleep 3
docker ps --filter name=web-rs --format '{{.Status}}'
# 预期：Up ...（已自动拉起）
```

**坑**：`always` 在 `docker stop` 后如果 dockerd 重启，容器还会被拉起；`unless-stopped` 不会。想要"手动停了就别再起"，选后者。

## 四、动手 C：可观测三件套

```bash
# 1 日志上限（第 9 章已讲，上线必须带）
--log-opt max-size=50m --log-opt max-file=3
# 2 健康检查
--health-cmd 'wget -qO- http://127.0.0.1/ || exit 1' --health-interval 15s --health-retries 3
# 3 时区与主机名（排障时很关键）
-e TZ=Asia/Shanghai --hostname web-1
```

## 五、动手 D：上线验收七条

```bash
# 1 状态与健康
docker ps --filter name=web- --format '{{.Names}}\t{{.Status}}'
# 2 资源实况
docker stats --no-stream --filter name=web-
# 3 限额是否生效
docker inspect web-limited --format '{{.HostConfig.Memory}}'
# 4 日志是否有错
docker logs --tail 50 web-limited 2>&1 | grep -iE 'error|fatal|panic' || echo "no error"
# 5 端口是否真通
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8081/
# 6 是否有重启/杀死事件
docker events --filter container=web-limited --since 10m --until 0s | head
# 7 OOM 计数
docker inspect web-limited --format '{{.State.OOMKilled}}'
```

七条全过，才算"这个容器可以留在生产机上"。

## 六、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 容器 `Exited (137)` | OOM 或 `docker kill` | 看 `OOMKilled`，调限额或查内存泄漏 |
| CPU 100% 卡死其他服务 | 没设 `--cpus` | 加配额并排查死循环 |
| 手动停了又自己起来 | 用了 `always` | 改 `unless-stopped` |
| 崩溃后不重启 | 默认 `no` | 按服务性质选策略 |
| 日志把磁盘写满 | 没设日志上限 | 加 `max-size/max-file` |
| 时间差 8 小时 | 容器默认 UTC | `-e TZ=Asia/Shanghai` |

## 七、五个坑

1. **不设限额就上线**
   现象：一台机器上一个服务拖垮全部。
   怎么避免：所有常驻容器必须有限额，并在验收里检查。

2. **把 `--memory` 设得比应用峰值还低**
   现象：频繁 OOM 重启，看起来像"随机崩"。
   怎么避免：按 stats 峰值 ×1.5 设，留余量。

3. **`always` + 配置错误 = 崩溃循环**
   现象：日志刷屏、CPU 打满。
   怎么避免：新版本先 `on-failure:3` 观察，稳定后再改常驻策略。

4. **只看 `docker ps` 就认为上线成功**
   现象：状态 Up 但 502。
   怎么避免：走"上线验收七条"，含 curl 与日志检查。

5. **忽略时区**
   现象：日志时间对不上，跨时区排查混乱。
   怎么避免：统一 `TZ`，宿主机也校时（见 Linux 第 30 章）。

## 八、本章要点与练习

**要点**

- 限额三件套：内存、CPU、PID；超内存是被杀不是变慢。
- 137 + OOMKilled=true 是内存超限的铁证。
- 生产常驻用 `unless-stopped`。
- 上线必须带日志上限与健康检查。
- 验收七条：状态、资源、限额、日志、端口、事件、OOM。

**练习**

1. 给一个服务按实测值配限额，并用 32m 场景验证 OOM 现象。
2. 对比 `always` 与 `unless-stopped` 在 `docker stop` 后的行为差异。
3. 写一份自己的"上线验收七条"脚本，一条命令输出全部结果。
