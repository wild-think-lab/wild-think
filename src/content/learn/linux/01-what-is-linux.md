---
title: 第 1 章 · 从一台空服务器开始：Linux 到底是什么（手把手第一课）
module: 入门篇
summary: 用"一家餐厅"讲清内核、发行版、Shell，再一步一步完成第一次登录，用五个命令认识自己在哪、能干什么，并学会安全退出。
minutes: 60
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

## 一、先弄懂：Linux 不是"一个系统"

用一家餐厅打比方：

| 名词 | 餐厅里的角色 | 实际是什么 |
| --- | --- | --- |
| 内核（kernel） | 后厨 | 管 CPU、内存、磁盘、网卡，唯一直接碰硬件的 |
| 发行版（distro） | 整套餐厅 | 内核 + 工具 + 包管理 + 默认配置，如 Ubuntu、Rocky、Debian |
| Shell | 服务员 | 你说话它翻译给后厨，如 bash、zsh |
| 终端（terminal） | 点餐窗口 | 你敲字、看输出的界面 |
| 命令（command） | 一道菜 | `/bin/ls`、`/usr/bin/curl` 这些可执行文件 |

**关键认知**：你在终端敲的每条命令，本质是**一个可执行文件**。Shell 负责找到它、把它启动起来、把输出显示给你。

**发行版两大流派**（后面章节反复用）：

| 流派 | 代表 | 包管理器 | 配置文件风格 |
| --- | --- | --- | --- |
| Debian 系 | Ubuntu、Debian | `apt` / `dpkg` | `/etc/apt/` |
| RHEL 系 | Rocky、Alma、CentOS Stream | `dnf` / `rpm` | `/etc/yum.repos.d/` |

**命令不通用**：网上抄来的命令第一件事是判断"这是哪一系"。

## 二、动手 A：第一次登录

### 方式 1：云服务器 SSH

```bash
ssh root@<公网IP>
# 首次连接会提示 The authenticity of host ... can't be established.
# 输入 yes，再输密码
```

第一次看到 `yes/no` 不要慌：那是让你确认对方指纹，输 `yes` 才会继续。

### 方式 2：本机虚拟机

装好系统后在控制台输入用户名密码即可；或者用 SSH 连 `ssh 用户名@虚拟机IP`。

### 登录成功后你会看到什么

```
[root@web-01 ~]#
```

拆开看：

- `root`：当前用户；
- `web-01`：主机名；
- `~`：当前目录（`~` 表示家目录）；
- `#`：**root 提示符**（普通用户是 `$`）。

**看到 `#` 就意味着"你有全部权限，删错就是真删"**，后面所有命令都要慢一拍。

## 三、动手 B：五个命令认识这台机器

### 第 1 步：我是谁、在哪

```bash
whoami
# 预期：root
pwd
# 预期：/root
hostname
# 预期：web-01
```

### 第 2 步：这台机器什么配置

```bash
cat /etc/os-release
# 预期：NAME="Rocky Linux" VERSION="9.x" 之类
uname -r
# 预期：5.14.0-xxx.el9.x86_64
nproc
# 预期：CPU 核数，如 2
free -h
# 预期：Mem 与 Swap 总量
df -h /
# 预期：根分区容量与使用率
```

这五行信息是**问问题前必须提供的**：发行版、内核、核数、内存、磁盘。以后求助贴这五行，别人能直接判断。

### 第 3 步：看看目录长什么样

```bash
ls /
# 预期：bin boot dev etc home lib media mnt opt proc root run sbin srv sys tmp usr var
```

先别背，下一章专门讲每个目录干什么。

## 四、动手 C：命令的三种"救命"方式

### 1 卡住了：Ctrl+C

```bash
ping 127.0.0.1
# 一直输出不停，按 Ctrl+C
# 预期：^C 并回到提示符
```

**`Ctrl+C` 是中断当前前台程序**，不是关终端，也不会删东西。新手最该先记住这个。

### 2 想挂起：Ctrl+Z 与 fg

```bash
sleep 100
# 按 Ctrl+Z
# 预期：[1]+ Stopped  sleep 100
jobs
# 预期：[1]+ Stopped
fg
# 回到 sleep，再按 Ctrl+C 结束
```

### 3 输出太长：管道与 less

```bash
ls /usr/bin | wc -l
# 预期：几百到上千
ls /usr/bin | less
# 空格翻页，q 退出
```

`|` 把前一个命令的输出交给后一个命令，这是 Linux 最核心的组合方式之一，后面会反复用。

## 五、动手 D：安全退出的三种姿势

```bash
exit
# 或 Ctrl+D，退出当前 shell
```

**红线**：不要在没保存工作的时候直接关终端窗口；远程操作时先确认命令执行完，再 exit。

## 六、判据表：第一次登录常见现象

| 现象 | 含义 | 处理 |
| --- | --- | --- |
| `Permission denied (publickey)` | 服务器只允许密钥 | 用正确私钥 `-i`，或让管理员加公钥 |
| `Connection timed out` | 22 端口不通 | 查安全组/防火墙/公网 IP |
| `Connection refused` | SSH 服务没起或端口改过 | 控制台登录查 `ss -ltnp` |
| 提示符是 `$` | 普通用户 | 需要管理操作时 `sudo` |
| 中文乱码 | 字符集问题 | `export LANG=en_US.UTF-8` 先看英文 |
| `command not found` | 没装或不在 PATH | `which`、装包（第 6 章） |

## 七、五个坑

1. **把发行版记混**
   现象：照抄 `apt install` 在 Rocky 上报错。
   怎么避免：先 `cat /etc/os-release`。

2. **用 root 做实验**
   现象：一条 `rm -rf` 毁掉系统。
   怎么避免：日常用普通用户 + `sudo`，危险命令先 `echo` 试跑。

3. **复制粘贴带换行/带 `$` 的命令**
   现象：执行了半截或报奇怪错误。
   怎么避免：粘贴后先看一遍，特别留意 `#` 注释被当成命令。

4. **Ctrl+C 当成"撤销"**
   现象：以为中断了就没事，实际前半段已生效。
   怎么避免：中断只停止后续，已写的数据要自己检查。

5. **不敢问、不看输出**
   现象：反复试同一件事。
   怎么避免：任何报错先完整读一遍，第一行往往就写了原因。

## 八、本章要点与练习

**要点**

- 内核管硬件，发行版是整套餐，Shell 是翻译，终端是窗口。
- `#` 是 root，`$` 是普通用户，看到 `#` 要慢一拍。
- 五条基础信息：发行版、内核、核数、内存、磁盘。
- Ctrl+C 中断、Ctrl+Z 挂起、`|` 组合命令。
- 命令不通用，先判断 Debian 系还是 RHEL 系。

**练习**

1. 登录你的机器，把「五条基础信息」抄成一张卡片。
2. 用 `cat /etc/os-release` 判断系统属于哪个流派，并写出它的包管理器。
3. 跑 `ping 127.0.0.1`，分别用 Ctrl+C、Ctrl+Z+fg 两种方式结束。
4. 用 `ls /usr/bin | wc -l` 数一下系统有多少命令，再用 `less` 翻看。
