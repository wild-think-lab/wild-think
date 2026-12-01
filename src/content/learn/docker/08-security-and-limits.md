---
title: 第 8 章 · 容器安全与资源限制：别让容器变成 root 后门
module: 熟练篇
summary: 看懂异常退出码含义，配置资源限额与重启策略，按非特权用户、只读根、收敛权限的基线收紧容器。
minutes: 45
---

## 一、先弄懂它是什么

把容器想成租给外人的临时铺面：默认铺面钥匙和房东家钥匙是同一把，还能随便砸墙；安全加固就是换独立门锁、封死通往后院的暗道、给铺面限定水电用量。容器隔离不等于安全，默认配置下容器内 root、可写根文件系统、一批系统能力都开放着，被攻破后可能波及宿主。

一句话定义：本章在镜像与容器运行层做安全基线：以非 root 运行、收敛系统能力、只读根文件系统、限制资源用量，并读懂退出码判断容器是被正常停止还是被强制杀死。边界：本章是单机容器加固基线，不替代宿主加固、镜像漏洞扫描与集群级准入策略。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 退出码 137 | 进程被 SIGKILL 强制杀死，常见于内存超限被 OOM 回收 |
| 退出码 143 | 进程收到 SIGTERM 信号后正常退出，`docker stop` 默认走这条 |
| OOM | 内存不足时内核回收进程，被回收的容器退出码为 137 |
| capabilities | 拆分后的细粒度 root 权限，如绑定低端口、改网络等，可逐项增减 |
| 只读根文件系统 | 容器根目录只读，应用只能写挂载进来的卷或临时目录 |
| seccomp | 系统调用过滤策略，限制容器能发起的内核调用 |
| restart 策略 | 容器退出后是否自动重启，如 on-failure、always、unless-stopped |
| 特权模式（privileged） | 放开几乎全部隔离与能力，等同把宿主交给容器，生产禁用 |

## 二、动手：读懂退出码，配上限额与安全基线

**Step 1｜先看懂容器是怎么退出的**

为什么先读退出码：排查"容器为什么没了"第一步就是看退出码。143 是收到 SIGTERM 正常退出，137 是被 SIGKILL 强制杀死，常见于内存超限；两者成因和后续动作完全不同。

```bash
docker inspect web --format '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}'
# 预期：打印状态、退出码与 OOM 标记；137 且 OOMKilled 为 true 指向内存超限
docker logs --tail 30 web
# 预期：退出前的最后输出，辅助判断是程序报错还是被外部信号终止
```

退出码 1 多为程序自身报错；137 先查内存与限额，不要直接当代码崩溃。`OOMKilled` 字段为 true 才是内核回收，为 false 的 137 可能是被手动强制删除或其他信号杀死。

**Step 2｜配置内存与 CPU 限额**

为什么要限额：不设上限，一个内存泄漏的容器可以吃光宿主内存，拖垮整机。`--memory` 是内存硬上限，`--memory-swap` 控制换页额度，`--cpus` 限制可用 CPU 核数；超内存会被 OOM 回收，超 CPU 表现为被限流、延迟抖动。

```bash
docker run -d --name app --memory 512m --memory-swap 512m --cpus 1 \
  app:v1
# 预期：容器内存上限 512m，不额外给 swap，最多用 1 核 CPU
docker stats --no-stream
# 预期：查看各容器内存与 CPU 是否逼近限额
```

`--memory-swap` 设成与 `--memory` 相同表示禁用 swap；留得比内存大，容器可以把数据换出到磁盘，延迟上升。CPU 限额不保证性能，只做上限保护；要保障性能需结合调度预留。

**Step 3｜选对重启策略**

为什么要分清策略：容器崩溃后是否自动拉起，取决于 restart 策略。`on-failure` 只在异常退出时重启；`always` 无论退出原因都重启；`unless-stopped` 自动拉起，但被手动停止后不会反复重启。

```bash
docker run -d --name app --restart unless-stopped app:v1
# 预期：崩溃自动拉起；手动 docker stop 后不再自动重启
```

测试阶段把策略设为 `no`，避免错误被自动重启掩盖，看不到真实退出日志。`always` 会把反复崩溃的容器藏在重启循环里，排障时先临时改成 `no` 观察。

**Step 4｜以非 root 用户运行并收敛能力**

为什么不用 root：容器内 root 与宿主 root 只是被 namespace 隔开，一旦出现逃逸或挂载漏洞，容器内 root 就等于拿到宿主一把钥匙。在镜像里建普通用户并 `USER` 切换；运行时再丢掉全部 capabilities，只按需加回必要项。

```dockerfile
# Dockerfile 片段
FROM alpine:3.20
RUN adduser -D -u 10001 app
COPY --chown=app:app /app /app
USER 10001
ENTRYPOINT ["/app/app"]
```

```yaml
# compose 片段：丢全部能力，仅在需要绑 80 端口时加回 NET_BIND_SERVICE
cap_drop:
  - ALL
cap_add:
  - NET_BIND_SERVICE
```

`USER` 写在 `COPY` 之前会影响后续文件属主，注意顺序。`privileged: true` 放开几乎全部隔离，等于把宿主交给容器，除临时调试外绝不用于生产。

**Step 5｜只读根文件系统与系统调用过滤**

为什么收紧文件系统与调用：根目录只读后，攻击者无法在容器内落地工具；临时需要写的地方挂 tmpfs。`no-new-privileges` 阻止容器内提权，seccomp 用默认策略过滤危险系统调用。

```yaml
# compose 片段
read_only: true
tmpfs:
  - /tmp
security_opt:
  - no-new-privileges:true
  - seccomp:default.json
```

```bash
docker inspect app --format '{{.Config.User}} {{.HostConfig.ReadonlyRootfs}}'
# 预期：核对运行用户与只读根是否生效
```

应用必须写日志或临时文件时，把对应目录挂卷或 tmpfs，不要为了方便把根目录重新放开。seccomp 默认策略覆盖常见风险调用，自定义策略前先确认应用用到的系统调用不在被拦之列。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 退出码 137、OOMKilled 为 true | 内存超过 `--memory` 限额被 OOM 回收 | `docker stats --no-stream` 看内存占用，查泄漏或调大限额 |
| 退出码 137、OOMKilled 为 false | 被 SIGKILL 强制删除或其他信号杀死 | `docker events` 看事件，核对是否执行过 `docker rm -f` |
| 退出码 143 | 收到 SIGTERM 正常停止 | 区分是 `docker stop` 还是应用自行退出，查停止来源 |
| CPU 占用高、响应抖动 | 被 `--cpus` 限流 | `docker stats` 看 CPU 百分比，核对限额与实际负载 |
| 容器内写文件报 Read-only file system | 根文件系统设为只读 | 把需要写的目录挂卷或 tmpfs，不要整体放开根目录 |
| 绑 80 端口失败 | 丢掉 NET_BIND_SERVICE 能力后无权绑低端口 | 按需 `cap_add: NET_BIND_SERVICE`，或让应用监听高位端口 |

## 四、五个坑

1. **容器内默认跑 root 还不换用户**：容器内 root 虽被 namespace 限制，但逃逸漏洞、挂载漏洞一旦命中，就直通宿主 root。后果是单点被攻破后整机失守；镜像里建普通用户并 `USER` 切换，运行时再核对用户。
2. **挂进 `/var/run/docker.sock` 图方便**：挂载宿主 Docker 套接字等于把宿主 Docker 控制权交给容器，容器内可以起特权容器、挂载宿主根目录。后果是完全失守；除非明确的 Docker 管理类工具，否则禁止挂这个套接字。
3. **用 privileged 模式跑业务**：特权模式放开隔离与绝大部分能力，容器几乎等同于宿主进程。后果是隔离层形同虚设；只有临时调试才用，生产业务容器一律去掉特权模式。
4. **不设内存限额，放任单个容器吃内存**：没有 `--memory` 上限，内存泄漏或流量尖峰可以吃光宿主内存，连累同机其他服务。后果是整机 OOM、连环重启；必须给每个服务配内存与 CPU 限额，并监控逼近限额的容器。
5. **把可写根文件系统当默认**：根目录可写时，被攻破的容器能落地后门工具、改写运行文件。后果是入侵痕迹留在容器内且难以发现；生产用只读根，只把明确需要写的目录挂卷或 tmpfs。

## 五、检查清单

```text
[ ] 能区分退出码 137 与 143，知道 137 配合 OOMKilled 判断内存超限
[ ] 会用 --memory、--memory-swap、--cpus 配置限额，并用 stats 核对占用
[ ] 理解 on-failure、always、unless-stopped 三种重启策略的差别，测试时先设 no
[ ] 镜像内建普通用户并用 USER 切换，不以 root 运行业务进程
[ ] 会 cap_drop ALL 后按需 cap_add，知道 privileged 生产禁用
[ ] 配置只读根文件系统，临时写入走 tmpfs，持久写入走挂载卷
[ ] 理解 no-new-privileges 与 seccomp 默认策略的作用，知道先核对应用调用
[ ] 知道挂 docker.sock、挂载宿主敏感目录等于交出宿主权限，默认禁止
```
