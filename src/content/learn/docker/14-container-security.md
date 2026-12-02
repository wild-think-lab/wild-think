---
title: 第 14 章 · 容器安全：权限收缩与运行时加固
module: 进阶篇
summary: 在安全基线上加固：收敛能力、只读根、系统调用过滤、非 root 运行与镜像扫描。
minutes: 45
---

## 一、先弄懂它是什么

把容器想成租给外人的临时铺面：默认铺面钥匙和房东家钥匙是同一把，还能随便砸墙、挖暗道。加固就是换独立门锁、封死通往后院的暗道、只留必要的几扇门，并定期检查铺面里有没有藏违禁品。容器共享宿主内核，隔离不等于安全；容器里的 root 与宿主 root 只是被命名空间隔开，一旦命中逃逸或挂载漏洞，容器内 root 就等于拿到宿主一把钥匙。

一句话定义：本章在第 8 章安全基线之上，讲运行时加固细节：非 root 运行、收敛系统能力、只读根文件系统、系统调用与访问控制过滤、禁止提权，以及镜像漏洞扫描与供应链约定。边界：退出码与基础资源限额见第 8、12 章，本章不复述。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| capabilities | 拆分后的细粒度 root 权限，如绑定低端口、改网络，可逐项增减 |
| cap-drop | 运行时丢弃指定能力；`ALL` 表示先丢掉全部能力 |
| 只读根文件系统 | 容器根目录只读，应用只能写挂载进来的卷或临时目录 |
| tmpfs | 内存中的临时文件系统，容器停止后内容清空 |
| seccomp | 系统调用过滤策略，限制容器能发起的内核调用 |
| AppArmor | 基于路径与能力的访问控制模块，按策略约束进程行为 |
| no-new-privileges | 禁止进程通过 setuid 等方式提权的安全选项 |
| 镜像扫描 | 检查镜像内软件包的已知漏洞，按 CVE 分级给出风险清单 |
| CVE | 公开披露的漏洞编号，通常分严重、高危、中危、低危等级别 |

## 二、动手：逐层收缩权限并扫描镜像

**Step 1｜以非 root 用户运行**

为什么不用 root：容器内 root 虽被命名空间限制，但逃逸漏洞、挂载漏洞一旦命中，就直通宿主 root。在镜像里建普通用户并在 `USER` 指令切换；运行后核对实际用户，确认没有退回 root。

```dockerfile
# Dockerfile 片段
FROM alpine:3.20
RUN adduser -D -u 10001 app
COPY --chown=app:app /app /app
USER 10001
ENTRYPOINT ["/app/app"]
```

```bash
docker inspect app --format '{{.Config.User}}'
# 预期：输出 10001 或 app；为空或 root 说明未切换成功
```

`USER` 写在 `COPY` 之前会影响后续文件属主，注意顺序。应用若要写文件，目录属主要一并交给普通用户；非 root 无权绑定 1024 以下端口，要么加回对应能力，要么让应用监听高位端口。

**Step 2｜丢掉全部 capabilities，再按需加回**

为什么先全丢：默认带一批系统能力，业务用不到的能力留着就是多余入口。先 `--cap-drop=ALL` 丢掉全部，只把确实需要的能力逐项加回；加回前先确认用途，不为图省事整组放开。

```bash
docker run -d --name app \
  --cap-drop=ALL \
  --cap-add=NET_BIND_SERVICE \
  registry.example.com/app:1.4.2
# 预期：容器不带其他能力，仅保留绑定低端口所需的 NET_BIND_SERVICE
```

```yaml
# compose 片段
services:
  app:
    cap_drop:
      - ALL
    cap_add:
      - NET_BIND_SERVICE
```

业务不需要绑定低端口时，`cap_add` 留空即可。排查时若应用因缺某能力报错，先核对报错对应的能力名，再单独加回；不要用 `privileged` 绕过能力限制，那等于放开几乎全部隔离。

**Step 3｜只读根文件系统加临时目录**

为什么收紧文件系统：根目录只读后，被攻破的容器无法在系统目录落地后门工具；临时需要写的地方挂 tmpfs，持久写入走挂载卷。只读根配合 no-new-privileges，堵住容器内提权路径。

```bash
docker run -d --name app \
  --read-only \
  --tmpfs /tmp \
  --security-opt no-new-privileges:true \
  registry.example.com/app:1.4.2
```

```yaml
services:
  app:
    read_only: true
    tmpfs:
      - /tmp
    security_opt:
      - no-new-privileges:true
```

```bash
docker inspect app --format '{{.HostConfig.ReadonlyRootfs}} {{.HostConfig.SecurityOpt}}'
# 预期：核对只读根与 no-new-privileges 是否生效
```

应用必须写日志或缓存时，把对应目录挂卷或 tmpfs，不要为了方便把根目录重新放开。`no-new-privileges` 阻止 setuid 提权，对依赖提权的老程序要先验证兼容性。

**Step 4｜配置 seccomp 与 AppArmor 过滤**

为什么加系统调用过滤：seccomp 在内核调用层拦截危险操作，AppArmor 在进程访问路径与能力层面约束行为。默认 seccomp 策略覆盖常见风险调用；自定义策略前先确认应用用到的系统调用不在被拦之列。

```bash
# 使用默认 seccomp 策略（多数发行版默认即带）
docker run -d --name app --security-opt seccomp=default.json \
  registry.example.com/app:1.4.2
# 预期：容器以默认 seccomp 策略启动，危险系统调用被拦截
```

```yaml
services:
  app:
    security_opt:
      - seccomp=default.json
```

应用启动后报系统调用被拒绝，先从日志确认被拦的调用名，再判断是放开该调用还是调整应用实现。AppArmor 策略按宿主发行版配置，容器内进程受策略文件约束；不了解策略内容时不要随意加载自定义 profile。

**Step 5｜镜像扫描与供应链约定**

为什么要扫镜像：基础镜像过期会带入已知漏洞，构建参数也可能把密钥留在镜像历史里。上线前用扫描工具检查 CVE 分级，严重与高危原则上阻断；镜像固定 digest 部署，密钥走运行时注入，不通过 build-arg 传敏感值。

```bash
# 扫描概念示例：trivy 检查镜像漏洞并按级别输出清单
trivy image --severity HIGH,CRITICAL registry.example.com/app:1.4.2
# 预期：列出高危与严重漏洞及所在软件包；无输出表示该级别未发现问题
```

```dockerfile
# 反面写法：密钥经 build-arg 传入，会留在构建历史层
# ARG DB_PASSWORD
# 正确做法：密钥运行时从 secrets 或环境注入，不参与镜像构建
```

部署清单记录镜像 digest，回滚时按 digest 核对版本；只用可信来源的基础镜像，必要时做镜像签名与拉取校验。扫描通过不代表运行时安全，能力、特权、挂载这些运行时配置才是更大的风险面。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 容器内写文件报 Read-only file system | 根文件系统设为只读 | 把需要写的目录挂卷或 tmpfs，不要整体放开根目录 |
| 绑定 80 端口失败 | 丢掉 NET_BIND_SERVICE 后无权绑低端口 | 按需 `cap_add: NET_BIND_SERVICE`，或让应用监听高位端口 |
| 启动报系统调用被拒绝 | seccomp 策略拦了应用所需调用 | 从日志取被拦调用名，核对策略或调整应用实现 |
| 扫描出高危或严重 CVE | 基础镜像或依赖包过期 | 升级基础镜像与依赖，重新构建后再扫描确认 |
| 密钥出现在镜像构建历史 | 敏感值经 build-arg 传入并留在层里 | 改运行时注入，重建镜像并检查历史层 |
| 容器内进程可 setuid 提权 | 未开 no-new-privileges | 加 `--security-opt no-new-privileges:true` 并核对兼容性 |

## 四、五个坑

1. **容器内默认跑 root 还不换用户**：容器内 root 被命名空间限制，但逃逸或挂载漏洞一旦命中就直通宿主 root。后果是单点被攻破后整机失守；镜像内建普通用户并用 `USER` 切换，运行后核对用户字段。
2. **挂进 `/var/run/docker.sock` 图方便**：挂载宿主 Docker 套接字等于把宿主 Docker 控制权交给容器，容器内可以起特权容器、挂载宿主根目录。后果是完全失守；除明确的 Docker 管理类工具外，禁止挂这个套接字。
3. **把 privileged 模式当调试常态**：特权模式放开隔离与绝大部分能力，容器几乎等同于宿主进程。后果是隔离层形同虚设；只有临时调试才用，生产业务容器一律去掉特权模式。
4. **以为只读根就万事大吉**：根目录只读，应用仍可通过挂载卷、tmpfs 写入。后果是入侵者借可写目录落地工具；明确可写范围，卷与临时目录同样纳入权限与内容检查。
5. **镜像扫过就认为没问题**：扫描只覆盖镜像内软件包漏洞，运行时的能力、特权、挂载配置才是更大风险面。后果是镜像干净却被运行时配置攻破；加固要镜像层与运行时层一起做，不能只看扫描报告。

## 五、检查清单

```text
[ ] 镜像内建普通用户并用 USER 切换，inspect 核对运行用户不是 root
[ ] 会 cap_drop ALL 后按需 cap_add，能说出加回的每个能力用途
[ ] 配置只读根文件系统，临时写入走 tmpfs，持久写入走挂载卷
[ ] 开启 no-new-privileges，理解 seccomp 默认策略与 AppArmor 的约束位置
[ ] 上线前做镜像扫描，严重与高危 CVE 先修复再部署
[ ] 知道密钥不能经 build-arg 进镜像，改走运行时 secrets 或环境注入
[ ] 部署固定不可变 tag 或 digest，回滚时按 digest 核对版本
[ ] 练习目录独立，敢重建容器验证加固选项是否真正生效
```
