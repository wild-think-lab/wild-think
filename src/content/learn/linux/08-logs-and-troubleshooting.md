---
title: 第 8 章 · 日志与排错：从"打不开"到定位原因（手把手五步）
module: 入门篇
summary: 先弄清日志存在哪，再练 journalctl 的四种过滤，最后用固定五步把"网站打不开"拆成能验证的小问题。
minutes: 70
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **系统**：Rocky Linux 9 / Ubuntu 22.04 及以上，能 `sudo`
- **网络**：能访问软件源（内网源也行）
- **前置章节**：第 2 章（弄一台能随便折腾的机器）、第 6 章（软件包管理）

**两条路线，任选一条**：

- **路线 A（推荐，本章按这条写）**：裸机或虚拟机，用 `dnf`/`apt` 直接装服务，`systemctl` 管理。
- **路线 B（用容器练）**：先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker，用 `docker run` 起同样的服务。**注意：容器里没有 systemd**，凡是 `systemctl` 的步骤要改成 `docker run`/`docker restart`，本章会逐处标注。

> 不会 Docker 不影响学习：路线 A 是主线，路线 B 只是给已有 Docker 的人省事。

## 一、先弄懂：日志都在哪

Linux 的日志有两个时代，**必须都认识**：

| 来源 | 位置 | 谁写 | 现状 |
| --- | --- | --- | --- |
| systemd journal | 二进制，`journalctl` 读 | journald | 主流，集中、可过滤 |
| 传统文本日志 | `/var/log/messages`、`/var/log/syslog`、`/var/log/nginx/` | rsyslog / 应用 | 仍然常见，尤其应用日志 |

**关键区分**：`journalctl` 看的是 systemd 收集的 stdout/stderr 与内核消息；nginx 的访问日志默认仍写 `/var/log/nginx/access.log`。**排障时两个都要看。**

日志文件被删了还能读吗？journal 是按文件滚动存的，`journalctl --vacuum-time=7d` 控制保留；文本日志靠 logrotate 切分（Linux 第 19 章）。

## 二、动手 A：journalctl 四种过滤

### 第 1 步：看最近与本次启动

```bash
journalctl -n 20 --no-pager
# 预期：最近 20 行，带时间与主机名
journalctl -b --no-pager | head -5
# 预期：本次开机以来的日志
journalctl --list-boots
# 预期：-1、0 等启动编号与时间范围
```

### 第 2 步：按服务过滤

```bash
journalctl -u sshd -n 10 --no-pager
# 预期：sshd 相关日志
journalctl -u nginx --since "10 min ago" --no-pager
# 预期：近 10 分钟 nginx 日志
```

### 第 3 步：按时间与级别

```bash
journalctl --since "2026-12-11 09:00" --until "2026-12-11 10:00" --no-pager | tail
journalctl -p err -b --no-pager | tail -20
# 预期：本次开机以来的 error 及以上级别
```

级别从高到低：`emerg(0) alert(1) crit(2) err(3) warning(4) notice(5) info(6) debug(7)`。排障先看 `-p err`，能过滤掉大量噪音。

### 第 4 步：跟日志

```bash
journalctl -u nginx -f
# 预期：持续输出，Ctrl+C 退出
```

## 三、动手 B：五步排错法（固定顺序，别跳）

以"浏览器打不开 `http://服务器IP`"为例。

### 第 1 步：确认服务本身在跑

```bash
systemctl is-active nginx
systemctl status nginx --no-pager | head -8
# 预期：active (running)；若不是，先解决启动失败
```

### 第 2 步：确认端口在监听

```bash
sudo ss -ltnp | grep -E ':80|:443'
# 预期：0.0.0.0:80 由 nginx 监听
```

只看到 `127.0.0.1:80` 就是只监听本地，外部访问不到；什么都没看到就是配置没生效或服务没起。

### 第 3 步：确认本机能不能访问

```bash
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1/
# 预期：200
curl -sS -o /dev/null -w '%{http_code}\n' -H 'Host: your.domain' http://127.0.0.1/
```

本机 200、外部不行 → 问题在网络/防火墙；本机也不行 → 问题在 nginx 配置或后端。

### 第 4 步：确认防火墙放行

```bash
sudo firewall-cmd --list-all        # RHEL 系
sudo ufw status verbose             # Debian 系
```

### 第 5 步：看应用与系统两处日志

```bash
journalctl -u nginx -n 50 --no-pager
sudo tail -20 /var/log/nginx/error.log
journalctl -p err -b --no-pager | tail -10
```

**五步的价值**：每步都有"可验证的结论"，不会出现"改了半天不知道变没变"。

## 四、动手 C：故意造三个故障并定位

### 故障 1：端口被占用

```bash
sudo python3 -m http.server 80
# 预期：OSError: [Errno 98] Address already in use
sudo ss -ltnp | grep :80
# 预期：能看到占用者 PID
```

### 故障 2：配置语法错

```bash
sudo nginx -t
# 预期：syntax is ok / test is successful
echo 'bad_directive;' | sudo tee /etc/nginx/conf.d/bad.conf
sudo nginx -t
# 预期：unknown directive "bad_directive"
sudo rm /etc/nginx/conf.d/bad.conf && sudo nginx -t
```

**习惯**：改 nginx 配置后永远先 `nginx -t` 再 `reload`，否则 reload 失败但老进程还活着，你会以为改生效了。

### 故障 3：磁盘写满导致服务起不来

```bash
df -h /
# 预期：Use% 接近 100% 时，很多服务会报 "No space left on device"
```

## 五、判据表

| 现象 | 先查 | 结论 |
| --- | --- | --- |
| `status` 是 failed | `journalctl -u <svc> -n 50` | 看 ExecStart/权限/端口 |
| 服务 active 但访问超时 | `ss -ltnp` | 是否只监听 127.0.0.1 |
| 502 Bad Gateway | nginx error.log + 后端端口 | 后端没起或端口错 |
| 403 Forbidden | nginx 配置 root 目录与权限 | 目录缺 `x` 或 index 缺失 |
| 日志里 `No space left` | `df -h`、`du -sh /*` | 清日志或扩容 |
| 时间戳对不上 | `timedatectl` | 时区或 NTP 问题 |

## 六、五个坑

1. **只看 `/var/log/messages`，不看 journal**
   现象：systemd 服务失败原因找不到。
   怎么避免：先 `journalctl -u`，再看文本日志。

2. **`reload` 前不 `nginx -t`**
   现象：配置错但老进程还在服务，误以为生效。
   怎么避免：永远先测语法。

3. **日志不带时间范围**
   现象：翻几千行找不到出事那一刻。
   怎么避免：`--since/--until` 卡死时间窗。

4. **忽略 `-p err`**
   现象：被 info 噪音淹没。
   怎么避免：先按级别过滤，再按服务过滤。

5. **排错时同时改多项**
   现象：不知道是哪项起了作用。
   怎么避免：一次只改一项，改完立刻验证。

## 七、本章要点与练习

**要点**

- 日志两套：journal（`journalctl`）与文本（`/var/log/*`），都要看。
- journalctl 四过滤：服务 `-u`、时间 `--since`、级别 `-p`、跟随 `-f`。
- 五步排错：服务 → 端口 → 本机访问 → 防火墙 → 日志。
- 改配置先测语法，再 reload。
- 一次只改一个变量。

**练习**

1. 用 `journalctl` 分别按服务、时间、级别各查一次，记录命令与输出行数。
2. 制造端口占用与配置语法错两个故障，各用五步法定位到具体原因。
3. 把「网站打不开」的五步检查写成一个小脚本，输出每步的通过/失败。
