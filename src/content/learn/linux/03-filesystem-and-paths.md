---
title: 第 3 章 · 文件系统与路径：一切皆文件（手把手认路）
module: 入门篇
summary: 逐个讲清 /etc /var /usr 等目录各放什么，动手做绝对/相对路径实验，搞懂软链接与硬链接的真实差别。
minutes: 65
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

## 一、先弄懂："一切皆文件"是什么意思

Linux 把硬件、设备、内核参数都抽象成文件：

| 你以为是 | 实际路径 | 用 `cat` 能看到 |
| --- | --- | --- |
| 硬盘 | `/dev/sda` | 二进制块（别 cat） |
| CPU 信息 | `/proc/cpuinfo` | 每核型号与频率 |
| 内存信息 | `/proc/meminfo` | MemTotal 等 |
| 内核参数 | `/proc/sys/net/ipv4/ip_forward` | `0` 或 `1` |
| 随机数 | `/dev/urandom` | 随机字节 |

**意义**：读写文件的方式就能读硬件状态、改内核行为，不需要专门的工具。这是 Linux 设计的核心。

## 二、先弄懂：根目录下每个目录干什么

| 目录 | 放什么 | 记忆点 |
| --- | --- | --- |
| `/etc` | **配置文件** | 改配置都在这 |
| `/var` | 会变大的数据（日志、库、缓存、邮件） | `var` = variable |
| `/usr` | 系统程序与库（`/usr/bin`、`/usr/lib`） | 只读为主 |
| `/home` | 普通用户家目录 | 你的东西 |
| `/root` | root 的家目录 | 权限 700 |
| `/tmp` | 临时文件 | 重启可能清空 |
| `/opt` | 第三方软件 | 手装软件常放这 |
| `/srv` | 服务数据（网站、FTP） | 可选 |
| `/dev` | 设备文件 | 磁盘、终端 |
| `/proc`、`/sys` | 内核与进程的虚拟文件系统 | 不占磁盘 |
| `/bin`、`/sbin` | 基础命令（多数已链到 `/usr/bin`） | 兼容保留 |

**排障时的直觉**：服务起不来先看 `/etc/<服务>` 配置，再 `journalctl`，再看 `/var/log`，数据问题看 `/var/lib/<服务>`。

## 三、动手 A：走一遍目录，认位置

```bash
ls -ld /etc /var /usr /home /opt /tmp
# 预期：每行权限、属主、目录名
du -sh /var/* 2>/dev/null | sort -h | tail -5
# 预期：/var/log、/var/lib 之类最大
ls /var/log | head
# 预期：messages / syslog / nginx 等
```

## 四、动手 B：绝对路径 vs 相对路径

```bash
cd /var/log
pwd
# 预期：/var/log —— 绝对路径从 / 开始，任何位置都有效
ls messages
# 相对路径，等价于 /var/log/messages
cd ..
pwd
# 预期：/var
cd ../etc
pwd
# 预期：/etc（.. 是上一级）
cd ~
pwd
# 预期：/root 或 /home/you
```

四个特殊符号必须记：

| 符号 | 含义 |
| --- | --- |
| `/` | 根目录 |
| `~` | 当前用户家目录 |
| `.` | 当前目录 |
| `..` | 上一级目录 |
| `-` | 上一次所在目录（`cd -` 来回切） |

```bash
cd /etc
cd -
# 预期：回到上一个目录
```

## 五、动手 C：看文件、建文件、删文件

### 第 1 步：看

```bash
cat /etc/hostname
# 预期：主机名
less /etc/services
# 空格翻页、q 退出
head -3 /etc/passwd
tail -3 /etc/passwd
wc -l /etc/passwd
# 预期：行数
```

### 第 2 步：建

```bash
mkdir -p ~/lab/a/b/c
touch ~/lab/a/note.txt
ls -R ~/lab
# 预期：树状列出 a/b/c 与 note.txt
```

### 第 3 步：改与删

```bash
echo "hello" > ~/lab/a/note.txt      # 覆盖
echo "world" >> ~/lab/a/note.txt     # 追加
cat ~/lab/a/note.txt
# 预期：两行 hello world
rm ~/lab/a/note.txt
rmdir ~/lab/a/b/c
```

**红线**：`rm -rf` 不会进回收站。执行前先 `ls` 确认路径；变量拼路径时先 `echo` 试跑。

## 六、动手 D：软链接 vs 硬链接（必须动手才懂）

```bash
cd ~/lab
echo "original" > file.txt
ln file.txt hard.txt        # 硬链接
ln -s file.txt soft.txt     # 软链接
ls -li
# 预期：file.txt 与 hard.txt 的 inode 号相同；soft.txt 的 inode 不同，且带 ->
```

验证差别：

```bash
rm file.txt
cat hard.txt
# 预期：original —— 硬链接仍指向数据块
cat soft.txt
# 预期：No such file or directory —— 软链接指向的是"名字"
```

| 对比 | 硬链接 | 软链接 |
| --- | --- | --- |
| inode | 与原文件相同 | 独立 inode |
| 删原文件 | 仍可用 | 断链 |
| 跨文件系统 | 不行 | 可以 |
| 指向目录 | 不允许（普通用户） | 允许 |

**实用场景**：升级软件用软链接切版本（`/opt/app/current -> /opt/app/v2`），改指向即回滚。

## 七、动手 E：权限与属主一瞥

```bash
ls -l /etc/passwd /etc/shadow
# 预期：-rw-r--r-- 与 ----------（或 -rw-------）
stat /etc/passwd
# 预期：Size、Access/Modify/Change 时间、Uid/Gid
```

权限细节第 5 章专讲，这里只需知道：**看到 `----------` 别惊讶，那是故意的。**

## 八、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `No such file or directory` | 路径错/软链接断 | `ls -l` 看链接目标 |
| `Not a directory` | 把文件当目录用 | `ls -ld` 确认类型 |
| `Is a directory` | 对目录用了 `cat`/`rm` 无 `-r` | 用 `ls` 或 `rm -r` |
| 磁盘满但找不到大文件 | 已删未释放 / inode | 见第 9 章 |
| 改了配置没生效 | 改的不是运行中的那份 | `systemctl cat` 看真实路径 |
| `cd` 报权限拒绝 | 目录缺 `x` | 第 5 章 |

## 九、五个坑

1. **在 `/tmp` 存重要数据**
   现象：重启后没了。
   怎么避免：临时就是临时，重要数据放 `/var/lib` 或家目录。

2. **软链接当备份**
   现象：原文件一删，备份也废。
   怎么避免：备份用 `cp`/`rsync`/`tar`。

3. **相对路径在 cron 里失效**
   现象：手动跑正常，定时任务报找不到文件。
   怎么避免：脚本里一律用绝对路径。

4. **对 `/` 递归改权限**
   现象：系统报废。
   怎么避免：先 `ls` 验证范围，必要时先 `echo`。

5. **以为 `/bin` 和 `/usr/bin` 是两份**
   现象：疑惑同一命令出现两次。
   怎么避免：`ls -ld /bin` 看是否指向 `/usr/bin`。

## 十、本章要点与练习

**要点**

- 一切皆文件：设备、内核参数都能用文件接口读写。
- `/etc` 配置、`/var` 数据、`/usr` 程序、`/home` 用户。
- 绝对路径从 `/` 起，相对路径依赖当前目录，`cd -` 回上一个。
- 硬链接共享 inode，软链接是独立文件指向名字。
- `rm` 无回收站，删前先看。

**练习**

1. 画出你机器上 `/` 下每个目录的一句话用途，贴在自己的笔记里。
2. 用 `cd`、`cd ..`、`cd -`、`cd ~` 走一遍，记录每次 `pwd`。
3. 做软硬链接实验：删原文件后分别验证两者行为，并解释 inode。
4. 用 `du -sh /var/*` 找出占空间最大的三个目录，说明它们是什么。
