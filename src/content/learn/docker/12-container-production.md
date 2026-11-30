---
title: 容器生产实践：资源、重启与可观测
module: 进阶篇
summary: CPU/内存限制、重启策略、健康检查、日志驱动与 pid 模式，五个"本地能跑生产炸"的原因。
minutes: 45
---

## 一、先弄懂它是什么

**容器不是"轻量虚拟机"。它是"被 Linux 内核限制了视野和配额的普通进程"。**

```
namespace：让进程"看不见"别的进程/网络/文件（隔离视野）
cgroup ：给进程组设定 CPU/内存/IO 上限（限制用量）
capabilities：决定它能做哪些特权操作
seccomp：决定它能调哪些系统调用
```

**这解释了两件关键事实**：

```
① 容器共享宿主内核 → 内核漏洞即逃逸风险
② 容器里的 root 默认就是宿主 root（除非开 userns）
```

### 容器与虚拟机的本质差别

| 维度 | 容器 | 虚拟机 |
| --- | --- | --- |
| 隔离单位 | 进程（共享内核） | 完整操作系统 |
| 启动 | 毫秒级 | 秒到分钟 |
| 密度 | 高 | 低 |
| 安全边界 | 弱（内核共享） | 强（硬件虚拟化） |
| 适合 | 无状态服务、CI、微服务 | 强隔离、异构内核、Windows 负载 |

### cgroup 限额的真实行为

```
CPU 超限 → 被限流（进程变慢，但不死）
内存超限 → 被 OOMKill（进程直接死，退出码 137）
pids 超限 → fork 失败（防 fork 炸弹）
```

**判据**：

```
"容器无缘无故重启，退出码 137" → 内存 limits
"CPU 明明没跑满但很慢"         → cgroup 配额
```

### 进程、信号与 PID 1

```
容器里第一个进程是 PID 1：
① 它不处理 SIGTERM 的子进程 → 孤儿进程不会被回收（僵尸）
② 它必须负责转发信号、回收子进程（所以常用 tini/dumb-init）
```

**这解释了"docker stop 要等 10 秒才强杀"**：SIGTERM 没人接，只能等超时再 SIGKILL。

### 网络与存储的原理

```
网络：每个容器一个 netns + veth 对，桥接到 docker0（或 CNI 网桥）
     → 容器内 127.0.0.1 是自己，不是宿主
存储：容器可写层（overlay 上层）+ volume（绑定挂载/卷）
     → 可写层随容器删除而丢，卷不会
```

### 边界

```
容器能隔离：进程视图、网络、文件系统挂载、资源
容器不能隔离：内核、时钟、部分 /proc、硬件
所以"多租户强隔离"要用虚拟机或沙箱（gVisor/Kata）
```

### 资源限制（不加就是抢整机）

```bash
docker run -d \
  --cpus=2 \
  --memory=2g --memory-swap=2g \
  --pids-limit=200 \
  --ulimit nofile=65535:65535 \
  app:1.0
```

```
① --memory 不设 → 容器能吃光宿主机内存
② memory-swap 等于 memory → 禁用交换（避免慢死）
③ pids-limit → 防 fork 炸弹
```

**注意**：Java 容器要 `-XX:MaxRAMPercentage=75`（别用固定 -Xmx）。

### 重启策略

```bash
--restart=unless-stopped
```

```
no：不重启（默认）
on-failure：非 0 退出才重启
always：总是
unless-stopped：除非手动停
```

**"用 always + 启动就崩"** → 无限重启循环，要看 `RestartCount` 与日志。

### 健康检查

```dockerfile
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8080/healthz || exit 1
```

```
① start-period 给启动留时间（不然一上来就 unhealthy）
② 检查"就绪"而不是"端口通"
③ unhealthy 不等于自动重启（需要外部编排）
```

### 日志驱动

```bash
docker run --log-driver=json-file --log-opt max-size=50m --log-opt max-file=3
```

**"默认 json-file 不限大小"** → /var/lib/docker 涨满磁盘。

**更好**：日志走 stdout → 采集器（见可观测性篇）。

### 网络与隔离

```bash
docker network create app-net
docker run --network app-net --name db ...
docker run --network app-net --name api ...
# 只暴露需要的端口
docker run -p 127.0.0.1:8080:8080 app
```

**`-p 8080:8080`** 默认监听 0.0.0.0（公网可达）。

### 存储与数据

```bash
docker run -v /data/app:/app/data app
# 或用命名卷
docker run -v app-data:/app/data app
```

**"数据写在容器层"** → 删除容器就没了，且性能差。

### 五个"本地能跑生产炸"

**① 没限资源**

```
一台容器把宿主机拖垮
```

**② 用 root + 可写根**

```
风险放大，且容器层写满
```

**③ 时区/编码**

```
日志时间错、中文乱码
```

```bash
-e TZ=Asia/Shanghai -e LANG=C.UTF-8
```

**④ 依赖 localhost**

```
容器内 127.0.0.1 是自己，不是宿主机
```

**⑤ 没健康检查**

```
进程活着但服务不可用，流量还在打
```

### 检查清单

```
□ CPU/内存/pids/ulimit 都设了
□ JVM 用 MaxRAMPercentage
□ restart 策略明确
□ 健康检查分就绪/存活
□ 日志有大小限制或走采集
□ 只用必要端口且绑 127.0.0.1
□ 数据用卷/挂载
□ 非 root 运行
□ TZ/LANG 设置
□ 有 RestartCount 与 unhealthy 告警
```
