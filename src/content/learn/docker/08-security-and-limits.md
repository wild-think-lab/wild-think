---
title: 第 8 章 · 容器安全与资源限制：别让容器变成 root 后门
module: 熟练篇
summary: 看懂异常退出码含义，配置资源限额与重启策略，按非特权用户、只读根、收敛权限的基线收紧容器。
minutes: 45
---

## 一、先弄懂它是什么

把容器想成租给外人的临时铺面：默认铺面钥匙和房东家钥匙是同一把，还能随便砸墙；安全加固就是换独立门锁、封死通往后院的暗道、给铺面限定水电用量。容器隔离不等于安全，默认配置下容器内 root、可写根文件系统、一批系统能力都开放着，被攻破后可能波及宿主。本章在镜像与容器运行层做安全基线：以非 root 运行、收敛系统能力、只读根文件系统、限制资源用量，并读懂退出码判断容器是被正常停止还是被强制杀死。本章是单机容器加固基线，不替代宿主加固、镜像漏洞扫描与集群级准入策略。

### 退出码与 OOM 判读

退出码 137 是进程被 SIGKILL 强制杀死，常见于内存超限被 OOM 回收。退出码 143 是进程收到 SIGTERM 信号后正常退出，docker stop 默认走这条。OOM 是内存不足时内核回收进程，被回收的容器退出码为 137。排查容器为什么没了，第一步就是看退出码；137 先查内存与限额，不要直接当代码崩溃。OOMKilled 字段为 true 才是内核回收，为 false 的 137 可能是被手动强制删除或其他信号杀死。

### 内存与 CPU 限额

不设上限，一个内存泄漏的容器可以吃光宿主内存，拖垮整机。--memory 是内存硬上限，--memory-swap 控制换页额度，--cpus 限制可用 CPU 核数；超内存会被 OOM 回收，超 CPU 表现为被限流、延迟抖动。--memory-swap 设成与 --memory 相同表示禁用 swap；留得比内存大，容器可以把数据换出到磁盘，延迟上升。CPU 限额不保证性能，只做上限保护；要保障性能需结合调度预留。

### 重启策略

容器崩溃后是否自动拉起，取决于 restart 策略。on-failure 只在异常退出时重启；always 无论退出原因都重启；unless-stopped 自动拉起，但被手动停止后不会反复重启。测试阶段把策略设为 no，避免错误被自动重启掩盖，看不到真实退出日志。always 会把反复崩溃的容器藏在重启循环里，排障时先临时改成 no 观察。

### 非 root 用户与能力收敛

容器内 root 与宿主 root 只是被 namespace 隔开，一旦出现逃逸或挂载漏洞，容器内 root 就等于拿到宿主一把钥匙。在镜像里建普通用户并 USER 切换；运行时再丢掉全部 capabilities，只按需加回必要项。capabilities 是拆分后的细粒度 root 权限，如绑定低端口、改网络等，可逐项增减。privileged 特权模式放开几乎全部隔离与能力，等同把宿主交给容器，生产禁用。

### 只读根与系统调用过滤

只读根文件系统是容器根目录只读，应用只能写挂载进来的卷或临时目录。根目录只读后，攻击者无法在容器内落地工具；临时需要写的地方挂 tmpfs。no-new-privileges 阻止容器内提权；seccomp 是系统调用过滤策略，限制容器能发起的内核调用，默认策略覆盖常见风险调用。应用必须写日志或临时文件时，把对应目录挂卷或 tmpfs，不要为了方便把根目录重新放开。

### 敏感挂载与隔离边界

挂载宿主 Docker 套接字等于把宿主 Docker 控制权交给容器，容器内可以起特权容器、挂载宿主根目录。除非明确的 Docker 管理类工具，否则禁止挂这个套接字。挂载宿主敏感目录同理，默认禁止。容器安全基线要和宿主加固、镜像漏洞扫描、集群准入策略配合，单机加固不能替代整体防护。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 退出码 137 | 被 SIGKILL 强制杀死，常见 OOM 回收 |
| 退出码 143 | 收到 SIGTERM 正常退出 |
| OOM | 内存不足内核回收进程 |
| capabilities | 细粒度 root 权限，可逐项增减 |
| 只读根文件系统 | 根目录只读，只写挂载卷或临时目录 |
| seccomp | 系统调用过滤策略 |
| restart 策略 | 退出后是否自动重启 |
| privileged | 放开全部隔离能力，生产禁用 |
| tmpfs | 内存临时文件系统，重启即清空 |
| no-new-privileges | 阻止容器内提权 |

合格容器基线与默认裸跑的差别在退出码判读、资源限额、用户权限、文件系统、敏感挂载：

- 合格：非 root 运行，cap_drop ALL 按需加回，只读根加 tmpfs，配内存 CPU 限额，敏感挂载默认禁止。
- 不合格：默认跑 root，挂 docker.sock 图方便，用 privileged 跑业务，不设内存限额，根目录默认可写。

**底线：137 配合 OOMKilled 判断内存超限，143 是 SIGTERM 正常停止；每个服务配内存与 CPU 限额；重启策略测试期设 no；镜像内建普通用户 USER 切换；丢全部能力按需加回；只读根，临时写走 tmpfs；不挂 docker.sock 与宿主敏感目录。**

## 二、动手：读懂退出码，配上限额与安全基线

1. 看懂容器怎么退出：

```bash
docker inspect web --format '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}'
docker logs --tail 30 web
# 预期：打印状态、退出码与 OOM 标记；137 且 OOMKilled 为 true 指向内存超限
```

2. 配置内存与 CPU 限额：

```bash
docker run -d --name app --memory 512m --memory-swap 512m --cpus 1 app:v1
docker stats --no-stream
# 预期：内存上限 512m 不额外给 swap，最多 1 核；stats 看是否逼近限额
```

3. 选对重启策略：

```bash
docker run -d --name app --restart unless-stopped app:v1
# 预期：崩溃自动拉起；手动 docker stop 后不再自动重启
```

4. 以非 root 用户运行并收敛能力：

```dockerfile
FROM alpine:3.20
RUN adduser -D -u 10001 app
COPY --chown=app:app /app /app
USER 10001
ENTRYPOINT ["/app/app"]
```

```yaml
cap_drop:
  - ALL
cap_add:
  - NET_BIND_SERVICE
```

5. 只读根与系统调用过滤：

```yaml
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

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 退出码 137、OOMKilled 为 true | 内存超 --memory 限额被 OOM 回收 | stats 看内存占用，查泄漏或调大限额 |
| 退出码 137、OOMKilled 为 false | 被 SIGKILL 强制删除或其他信号杀死 | docker events 看事件，核对是否 rm -f |
| 退出码 143 | 收到 SIGTERM 正常停止 | 区分 docker stop 还是应用自行退出，查停止来源 |
| CPU 占用高响应抖动 | 被 --cpus 限流 | stats 看 CPU 百分比，核对限额与实际负载 |
| 容器内写文件报只读文件系统 | 根文件系统设为只读 | 需要写的目录挂卷或 tmpfs，不整体放开根 |
| 绑 80 端口失败 | 丢掉 NET_BIND_SERVICE 后无权绑低端口 | 按需加回该能力，或应用监听高位端口 |
| 容器内可提权到 root | 未设 no-new-privileges | 核对 security_opt 提权限制是否生效 |

## 四、五个坑

1. **容器内默认跑 root 还不换用户**
   现象：逃逸或挂载漏洞命中后直通宿主 root，整机失守。
   原因：容器内 root 虽被 namespace 限制，但隔离一旦被突破即等同宿主钥匙。
   怎么避免：镜像里建普通用户并 USER 切换，运行时再核对用户。

2. **挂进 docker.sock 图方便**
   现象：容器内可起特权容器、挂载宿主根目录，完全失守。
   原因：挂载宿主 Docker 套接字等于交出 Docker 控制权。
   怎么避免：除明确 Docker 管理类工具外，禁止挂这个套接字。

3. **用 privileged 模式跑业务**
   现象：隔离层形同虚设，容器几乎等同宿主进程。
   原因：特权模式放开隔离与绝大部分能力。
   怎么避免：只有临时调试才用，生产业务容器去掉特权模式。

4. **不设内存限额放任单个容器吃内存**
   现象：内存泄漏或流量尖峰吃光宿主内存，整机 OOM 连环重启。
   原因：没有 --memory 上限，连累同机其他服务。
   怎么避免：每个服务配内存与 CPU 限额，监控逼近限额的容器。

5. **把可写根文件系统当默认**
   现象：被攻破容器能落地后门工具、改写运行文件，痕迹难发现。
   原因：根目录可写，未做只读收紧。
   怎么避免：生产用只读根，只把明确需要写的目录挂卷或 tmpfs。

## 五、检查清单

```
[ ] 能区分退出码 137 与 143，137 配合 OOMKilled 判断内存超限
[ ] 会用 --memory、--memory-swap、--cpus 配置限额，stats 核对占用
[ ] 理解 on-failure、always、unless-stopped 差别，测试时先设 no
[ ] 镜像内建普通用户并用 USER 切换，不以 root 运行业务进程
[ ] 会 cap_drop ALL 后按需 cap_add，知道 privileged 生产禁用
[ ] 配置只读根文件系统，临时写走 tmpfs，持久写走挂载卷
[ ] 理解 no-new-privileges 与 seccomp 默认策略，先核对应用调用
[ ] 知道挂 docker.sock、挂载宿主敏感目录等于交出宿主权限，默认禁止
[ ] 能区分 OOM 回收与手动 rm -f 导致的 137
[ ] 有练习容器，敢改限额与安全基线对照 inspect 结果
```
