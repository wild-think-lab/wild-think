---
title: 第 5 章 · 权限与用户：为什么总被 Permission denied（手把手）
module: 入门篇
summary: 从 ls -l 的一串字符讲起，逐步做出"建用户→分组→授权→验证"的完整实验，把 rwx、数字位、umask、sudo 一次搞明白。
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

## 一、先弄懂：那一串 `-rwxr-xr--` 到底在说什么

`ls -l` 输出的第一列是 10 个字符，拆成四段：

```
-  rwx  r-x  r--
│   │    │    └─ other（其他人）
│   │    └────── group（属组）
│   └─────────── owner（属主）
└─────────────── 文件类型：- 普通文件、d 目录、l 链接
```

三种权限对**文件**和**目录**的含义完全不同，这是最容易搞错的地方：

| 权限 | 对文件 | 对目录 |
| --- | --- | --- |
| r | 读内容 | 列出里面有哪些名字（`ls`） |
| w | 改内容 | 在里面新建/删除/重命名文件 |
| x | 执行 | **进入**目录（`cd`）、访问里面的文件 |

**关键结论**：目录只有 `r` 没有 `x`，你能看到文件名但打不开；只有 `x` 没有 `r`，你能 `cd` 进去并访问已知路径的文件，但 `ls` 不出来。

数字记法：`r=4, w=2, x=1`，三位相加，`755 = rwxr-xr-x`，`644 = rw-r--r--`。

## 二、动手 A：先看清自己是谁

### 第 1 步：确认身份

```bash
whoami
id
# 预期：uid=1000(dev) gid=1000(dev) groups=1000(dev),10(wheel) 之类
```

`uid=0` 就是 root。`groups` 里的附加组决定了你能不能读某些文件。

### 第 2 步：看一个目录的真实权限

```bash
ls -ld /etc /etc/passwd /root
# 预期：/etc 一般是 drwxr-xr-x，/root 一般是 drwx------（其他人进不去）
ls -l /etc/shadow
# 预期：---------- 或 -rw------- root root
```

`/etc/shadow` 存密码哈希，普通用户读不到，这就是"权限设计"的典型例子。

## 三、动手 B：建用户、建组、授权，走一遍完整流程

### 第 1 步：建用户和组

```bash
sudo groupadd devops
sudo useradd -m -s /bin/bash -G devops alice
sudo passwd alice
# 预期：输入两次密码，提示 passwd: all authentication tokens updated successfully
id alice
# 预期：uid=1001(alice) gid=1001(alice) groups=1001(alice),1002(devops)
```

参数含义：`-m` 建家目录、`-s` 指定 shell、`-G` 附加组。

### 第 2 步：造一个共享目录

```bash
sudo mkdir -p /srv/app/logs
sudo chown -R alice:devops /srv/app
sudo chmod 750 /srv/app /srv/app/logs
ls -ld /srv/app /srv/app/logs
# 预期：drwxr-x--- alice devops ...
```

`750` 的含义：属主全权、属组可读可进、其他人完全没份。

### 第 3 步：用另一个用户验证

```bash
sudo useradd -m bob
sudo -u bob ls /srv/app
# 预期：Permission denied —— bob 既不是 alice 也不在 devops 组
sudo usermod -aG devops bob
# 注意：组变更要重新登录/新会话才生效
sudo -u bob bash -c 'id; ls /srv/app'
# 预期：groups 里有 devops，能列出目录内容
```

**这是本项目最常见的"改了没用"**：`usermod -aG` 后当前会话仍然是旧组，必须重开终端或 `newgrp devops`。

### 第 4 步：两种改权限的写法

```bash
# 数字法
sudo chmod 640 /srv/app/readme.txt
# 符号法（更精确，不动其他位）
sudo chmod u+x /srv/app/run.sh
sudo chmod g-w /srv/app/readme.txt
ls -l /srv/app
```

符号法格式：`[ugoa][+-=][rwx]`。改脚本执行权限时推荐 `chmod u+x`，避免把 `644` 一口气刷成 `755`。

## 四、动手 C：umask 与默认权限

```bash
umask
# 预期：0022
touch /tmp/newfile && ls -l /tmp/newfile
# 预期：-rw-r--r-- （666 - 022 = 644）
mkdir /tmp/newdir && ls -ld /tmp/newdir
# 预期：drwxr-xr-x （777 - 022 = 755）
```

`umask 027` 会让新文件变 `640`、新目录变 `750`，适合共享服务器。

**注意坑**：root 的 umask 常是 `0022`，但有些发行版是 `0077`，所以脚本里**不要依赖默认权限**，要显式 `chmod`。

## 五、动手 D：sudo 与 su 的正确用法

```bash
sudo -l
# 预期：列出当前用户可执行的命令
sudo visudo -c
# 预期：/etc/sudoers: parsed OK
```

给某个组免密执行特定命令（写进 `/etc/sudoers.d/devops`）：

```
%devops ALL=(ALL) NOPASSWD: /usr/bin/systemctl restart nginx, /usr/bin/systemctl status nginx
```

```bash
sudo -u alice sudo -n systemctl status nginx
# 预期：不需要密码直接执行
```

**红线**：不要 `chmod 777` 解决问题，不要给 `NOPASSWD: ALL`，不要直接编辑 `/etc/sudoers`（用 `visudo`，语法错会锁死 sudo）。

## 六、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `cd` 报 Permission denied | 目录缺 `x` | `chmod +x` 或调整属组 |
| `ls` 能看名字但打不开文件 | 目录有 `r` 缺 `x` | 给目录补 `x` |
| 能读不能删 | 删除看**父目录**的 `w` | 检查父目录权限 |
| 加了组还是不行 | 会话未刷新 | 重新登录或 `newgrp` |
| 脚本 `Permission denied` | 缺 `x` 或无 shebang | `chmod u+x` + 首行 `#!/bin/bash` |
| 服务读不到配置文件 | 服务以专用用户运行 | `chown` 给对应服务用户 |

## 七、五个坑

1. **遇到权限问题就 `chmod 777`**
   现象：短期能用，长期是安全事故。
   怎么避免：按"属主/属组/其他人"逐位想清楚再改。

2. **改目录权限忘了递归**
   现象：目录对了，里面的文件还是不行。
   怎么避免：`chmod -R`，但要先 `ls` 看清范围，别对 `/` 递归。

3. **`chown user:group` 只改属主不改属组**
   现象：组还是旧的。
   怎么避免：冒号两边都写，或 `chgrp` 单独改。

4. **给脚本 `755` 让它"能跑"**
   现象：任何人都能改它。
   怎么避免：`chmod 750` + 属组管控。

5. **用 root 直接跑服务**
   现象：被入侵即拿整机。
   怎么避免：建专用系统用户，`systemd` 里 `User=` 指定。

## 八、本章要点与练习

**要点**

- 权限串四段：类型、属主、属组、其他人。
- 目录的 `x` 是"能进"，`r` 是"能列"，`w` 是"能增删"。
- 数字法 `r4 w2 x1`，`750` 是最常用的共享目录权限。
- `usermod -aG` 后必须重开会话。
- sudo 用 `visudo`，只授具体命令，不做 `ALL` 免密。

**练习**

1. 建 `devops` 组和两个用户，做一个 `750` 的共享目录，验证"组内可用、组外拒绝"。
2. 造一个"能 ls 不能 cd"的目录（`r` 无 `x`），再补 `x` 观察变化。
3. 把 `umask` 从 `022` 改成 `027`，对比新建文件与目录的默认权限。
4. 用 `/etc/sudoers.d/` 授权某用户只能重启 nginx，并验证其他命令被拒。
