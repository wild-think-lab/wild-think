---
title: 第 46 章 · 内核参数与资源限制：sysctl、ulimit 与 systemd 的三角关系（手把手）
module: 进阶篇
summary: 先讲清 /proc/sys、sysctl.d、ulimit、limits.conf、systemd Limit* 这五套东西谁管谁，再一步一步改 TCP 队列、文件句柄与 swappiness 并验证生效；最后复现"Too many open files"，把"改了 ulimit 却不生效"的三种真实原因逐个拆开。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：全部是内核与 systemd 自带能力；`sysctl` 随 `procps`，无需额外安装。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky / Alma / CentOS 8+） | `sudo dnf install -y procps-ng util-linux` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y procps-ng util-linux` | 已 EOL，源要换 vault |
| apt（Ubuntu / Debian） | `sudo apt update && sudo apt install -y procps util-linux` | 推荐 |
| 已预装 | `command -v sysctl ulimit prlimit` | 都在就不用装 |

```bash
sysctl -n net.core.somaxconn; sysctl -n net.ipv4.ip_local_port_range; sysctl -n vm.swappiness
ulimit -n; ulimit -Hn; cat /proc/sys/fs/file-max
# 预期：打印六个当前值（句柄软/硬限制、系统总量），作为改动前的基线
```

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| sysctl 持久化 | `/etc/sysctl.conf` + `/etc/sysctl.d/*.conf` | 只推荐 `/etc/sysctl.d/*.conf` | 同 Rocky |
| 生效命令 | `sysctl -p` / `sysctl --system` | `sysctl --system` | `sysctl --system` |
| 用户限制 | `/etc/security/limits.conf` + `limits.d/` | 同左，但 systemd 服务不读 | 同左 |
| 服务句柄 | 在 unit 写 `LimitNOFILE=` | 同左 | 同左 |
| 默认 `LimitNOFILE` | 4096（7.6+） | 1024 或 524288（视版本） | 1024 |
| 会话级 | PAM `pam_limits.so` | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 `/etc/security/limits.conf` 对 systemd 启动的服务**完全无效**——这是最常见的误解。必须在该服务的 unit 里写 `LimitNOFILE=`，或写 drop-in。另外 CentOS 7 的 `fs.file-max` 是"系统级上限"，`ulimit -n` 是"单进程上限"，两者不能互相替代；把 `fs.file-max` 调大而 `LimitNOFILE` 不动，照样报 `Too many open files`。Ubuntu 22.04 默认 `LimitNOFILE` 已是 1024（软）/524288（硬），但 sshd 登录会话可能被 `UsePAM` 与 `MaxSessions` 影响。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台 Linux | 能 `sudo` |
| 一个测试服务 | 本章用一个 `sleep` 型 unit 观察 `LimitNOFILE` |
| 测试用户 | `mizuno`（化名） |

```bash
whoami; systemctl --version | head -1
# 预期：打印当前用户；systemd 版本（决定 drop-in 语法）
```

## 一、先弄懂：五套东西谁管谁

### 一张表分清

| 机制 | 作用对象 | 生效范围 | 典型参数 |
| --- | --- | --- | --- |
| `/proc/sys/*` | 内核 | 立即、全局 | `net.core.somaxconn` |
| `/etc/sysctl.d/*.conf` | 内核 | 开机 + `sysctl --system` | 同上（持久化） |
| `ulimit`（shell 内建） | 当前 shell 及其子进程 | 当前会话 | `-n` 句柄数 |
| `/etc/security/limits.conf` | PAM 登录会话 | 重新登录后 | `nofile` |
| systemd `LimitNOFILE=` | 单个 service | 服务重启后 | `LimitNOFILE=65535` |

**结论**：`/proc/sys` 与 `sysctl.d` 管内核；`ulimit`/`limits.conf`/`LimitNOFILE` 管进程能拿多少资源，三者互不替代。

### 软限制与硬限制

```text
soft（ulimit -Sn）：当前实际生效的上限，普通用户可以往上调，但不超过 hard
hard（ulimit -Hn）：天花板，只有 root 能提高
```

所以"`ulimit -n 100000` 报 Operation not permitted"，就是硬限制不够，得先 root 提 hard 再降 soft。

### 三个最常改的参数

| 参数 | 默认 | 作用 | 改大的理由 |
| --- | --- | --- | --- |
| `net.core.somaxconn` | 4096（新内核） | accept 队列长度 | 高并发短连接丢 SYN |
| `net.ipv4.ip_local_port_range` | `32768 60999` | 客户端可用端口 | 主动连接多时端口耗尽 |
| `vm.swappiness` | 60 | 换出倾向 | 数据库机器想尽量不换出（设 1–10） |

## 二、动手 A：sysctl 临时改与永久改

### 第 1 步：先临时改，验证影响面

```bash
sudo sysctl -w net.core.somaxconn=1024
sysctl -n net.core.somaxconn
# 预期：输出 1024；重启后失效（这就是"临时"）
```

### 第 2 步：写持久化文件（不要改 /etc/sysctl.conf）

```bash
sudo tee /etc/sysctl.d/99-watcher-tuning.conf >/dev/null <<'EOF'
net.core.somaxconn = 4096
net.ipv4.ip_local_port_range = 10240 65000
vm.swappiness = 10
fs.file-max = 2000000
EOF
sudo sysctl --system 2>&1 | grep -A1 watcher-tuning | head -6
# 预期：加载时打印 "Applying /etc/sysctl.d/99-watcher-tuning.conf" 与三条配置
sysctl -n net.core.somaxconn vm.swappiness fs.file-max
# 预期：4096、10、2000000
```

文件名用 `99-` 前缀：`sysctl.d` 按字典序加载，**数字大的后加载、覆盖前面的**。想看谁覆盖了谁，用 `sysctl --system` 的输出顺序。

### 第 3 步：验证参数真的作用到行为上

```bash
sysctl -n net.ipv4.ip_local_port_range
ss -s | head -3
cat /proc/sys/net/core/somaxconn
# 预期：端口范围是新值；ss -s 显示当前 socket 统计
```

内核参数只影响"新建立"的连接与队列，**已有连接不受影响**——所以调完要看新流量。

### 第 4 步：回滚（演练）

```bash
sudo rm -f /etc/sysctl.d/99-watcher-tuning.conf
sudo sysctl --system >/dev/null
sysctl -n net.core.somaxconn
# 预期：回到系统默认值（如 4096 或 128，视内核），证明改动可逆
```

## 三、动手 B：把"Too many open files"复现并修好

### 第 5 步：先复现（低限制下打开大量文件）

```bash
bash -c 'ulimit -n 64; python3 - <<'"'"'PY'"'"'
import os
fds=[]
try:
    for i in range(200):
        fds.append(open("/etc/hostname"))
except OSError as e:
    print("FAILED at", len(fds), "->", e)
finally:
    [f.close() for f in fds]
PY'
# 预期：在打开 60 多个文件后报 "Too many open files"
```

### 第 6 步：给登录用户提限制（limits.conf）

```bash
sudo tee /etc/security/limits.d/99-watcher.conf >/dev/null <<'EOF'
mizuno  soft  nofile  65535
mizuno  hard  nofile  65535
EOF
sudo -u mizuno bash -lc 'ulimit -n'
# 预期：如果 PAM 已加载 pam_limits，输出 65535；否则仍可能是旧值（见第 7 步说明）
```

`limits.conf` 只在**通过 PAM 登录**（ssh 登录、`su -`、`login`）时生效；`sudo -u` 不加 `-i` 可能绕过，`systemd` 直接启动的服务完全不读它。

### 第 7 步：给 systemd 服务提限制（真正有效的做法）

```bash
sudo tee /etc/systemd/system/watcher-fd.service >/dev/null <<'EOF'
[Unit]
Description=Watcher fd probe
[Service]
ExecStart=/bin/sleep 300
LimitNOFILE=65535
[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl start watcher-fd
PID=$(systemctl show -p MainPID --value watcher-fd)
grep 'Max open files' /proc/$PID/limits
# 预期：Max open files 一行显示 65535（soft）与 65535（hard）——这才是服务真正拿到的限制
sudo systemctl stop watcher-fd
```

drop-in 写法（不改原 unit）：

```bash
sudo mkdir -p /etc/systemd/system/watcher-fd.service.d
printf '[Service]\nLimitNOFILE=100000\n' | sudo tee /etc/systemd/system/watcher-fd.service.d/limits.conf >/dev/null
sudo systemctl daemon-reload && sudo systemctl start watcher-fd
grep 'Max open files' /proc/$(systemctl show -p MainPID --value watcher-fd)/limits
# 预期：100000（drop-in 覆盖了 unit 里的值）
sudo systemctl stop watcher-fd
```

### 第 8 步：用 prlimit 在运行中查看（不改）

```bash
prlimit --pid $$ | grep -i nofile
cat /proc/self/limits | grep -i 'open files'
# 预期：两者都显示当前 shell 进程的软/硬句柄上限
```

### 第 9 步：看系统级总量与谁在吃句柄

```bash
cat /proc/sys/fs/file-nr
sudo lsof 2>/dev/null | awk '{print $1}' | sort | uniq -c | sort -rn | head -5
# 预期：file-nr 三个数（已分配/未用/上限）；按进程名统计打开文件数排行
```

### 第 10 步：压测验证调参有效（可选）

```bash
bash -c 'ulimit -n 4096; python3 - <<'"'"'PY'"'"'
import os
fds=[]
for i in range(2000):
    fds.append(open("/etc/hostname"))
print("opened", len(fds))
[f.close() for f in fds]
PY'
# 预期：成功打开 2000 个（不再报 Too many open files），证明提高上限确实解决问题
```

## 四、判据表（做完逐条对）

| 判据 | 命令 | 通过标准 |
| --- | --- | --- |
| 临时生效 | `sysctl -n net.core.somaxconn` | 等于新值 |
| 永久生效 | 重启后 `sysctl -n …` | 仍是新值 |
| 加载顺序可见 | `sysctl --system` | 输出里能看到自己的文件 |
| 会话限制 | 新登录 `ulimit -n` | 等于 limits 配置值 |
| 服务限制 | `/proc/PID/limits` | `Max open files` 为新值 |
| 系统总量 | `cat /proc/sys/fs/file-nr` | 第三列为上限 |
| 故障可复现 | 低 `ulimit` 下打开多文件 | 报 Too many open files |
| 修复有效 | 提高后重跑 | 打开成功 |

## 五、五个坑（现象 → 原因 → 处置）

1. **改了 limits.conf，服务还是报 Too many open files**
   现象：`ulimit -n` 在 shell 里是 65535，服务仍失败。
   原因：systemd 启动的服务不经过 PAM，不读 `limits.conf`。
   处置：在 unit 里写 `LimitNOFILE=`，或用 drop-in；改完 `daemon-reload` + 重启服务。

2. **`sysctl -p` 后参数没变**
   现象：执行成功但值还是旧的。
   原因：`sysctl -p` 只读 `/etc/sysctl.conf`，不读 `sysctl.d/`；或同名参数在 `99-sysctl.conf` 里被后面的文件覆盖。
   处置：用 `sysctl --system`；用 `99-` 前缀并检查同名字段是否在多个文件里出现。

3. **`ulimit -n 100000` 报 Operation not permitted**
   现象：普通用户提不上去。
   原因：硬限制低于目标值，只有 root 能提硬限制。
   处置：root 先 `ulimit -Hn 100000`，或改 `limits.conf` 的 hard 项后重新登录。

4. **调大 `somaxconn` 后仍然丢连接**
   现象：压测仍有 SYN 丢失。
   原因：应用 listen backlog 参数（如 nginx `backlog`、Go 代码里的 `Listen`）比内核值小，取两者较小值。
   处置：内核与应用两侧一起调；用 `ss -lnt` 的 `Send-Q` 列看实际 backlog。

5. **`vm.swappiness=0` 后机器反而更卡**
   现象：内存压力下出现长时间卡顿甚至 OOM。
   原因：`0` 不是"禁用 swap"，而是"尽量不用"，内存不足时仍会换出，且更容易触发直接回收。
   处置：数据库机器用 `1`–`10` 而不是 `0`；真正不想用 swap 就 `swapoff -a` 并保证内存余量。

## 六、本章要点与练习

要点：

- 内核参数走 `sysctl.d`（`--system` 加载），进程限制走 `ulimit`/`limits.conf`/`LimitNOFILE`。
- systemd 服务只认 unit 里的 `Limit*`，不认 `limits.conf`。
- `fs.file-max` 是系统总量，`ulimit -n` 是单进程上限，两者都要够。
- 改前先记基线，改后必须用 `/proc/PID/limits` 这类"硬证据"验证。

练习：

1. 给 nginx 或任意 web 服务写 drop-in，把 `LimitNOFILE` 提到 65535，并用 `ss -lnt` 对比 backlog。
2. 用 `sysctl --system` 的输出顺序，解释为什么你写的 `99-` 文件能覆盖 `50-default.conf`。
3. 复现 `ip_local_port_range` 耗尽（大量 `curl` 短连接），用 `ss -s` 与 `netstat -an | grep TIME_WAIT | wc -l` 观察。
4. 写一份"上线前参数基线"：web、数据库、消息队列三类服务各列 5 个关键 sysctl 与 limits 值及理由。
