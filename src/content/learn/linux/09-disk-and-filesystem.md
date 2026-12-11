---
title: 第 9 章 · 磁盘与文件系统：空间到底去哪了（手把手）
module: 入门篇
summary: 从分区、挂载讲起，按 df → du → inode → 已删除未释放四层逐步定位，最后动手扩一块盘并挂载。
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

## 一、先弄懂：盘、分区、文件系统、挂载点

四层关系，一层都不能跳：

```
物理盘 /dev/sdb  →  分区 /dev/sdb1  →  文件系统 ext4/xfs  →  挂载点 /data
```

- **分区**只是把盘切开；**文件系统**才让目录、文件、权限有意义；
- **挂载（mount）** 是把文件系统接到目录树上，`/data` 之前的内容会被"盖住"；
- 开机自动挂载写在 `/etc/fstab`，**写错会导致开不了机**（后面给安全做法）。

`df` 看"文件系统层还剩多少"，`du` 看"目录里文件占多少"，`lsblk` 看"盘和分区长什么样"——三个工具回答三个不同问题，混用就会得出矛盾结论。

## 二、动手 A：先看清现状

### 第 1 步：盘与分区

```bash
lsblk -f
# 预期：NAME SIZE FSTYPE MOUNTPOINT，能看到 sda/sdb 与各自分区、文件系统类型
```

### 第 2 步：文件系统用量

```bash
df -hT
# 预期：Size/Used/Avail/Use%/Mounted on，含 / 与 /boot
df -i
# 预期：Inodes 使用率（小文件多时先看这个）
```

### 第 3 步：目录占用

```bash
sudo du -sh /var/* 2>/dev/null | sort -h | tail -5
# 预期：最大的几个目录，常见是 /var/log、/var/lib/docker
sudo du -xh / --max-depth=1 2>/dev/null | sort -h | tail
```

`-x` 表示不跨文件系统，避免把挂载的 `/data` 算进 `/`。

## 三、动手 B：四层定位法（顺序不能换）

### 现象：`No space left on device`，但 `df -h` 显示还有空间

这是最经典的坑，按下面四层查：

**第 1 层：是不是 inode 满了**

```bash
df -i /
# 预期：IUse% 100% 即 inode 耗尽（大量小文件，如 session、缓存）
```

**第 2 层：是不是有"已删除但被进程占着"的文件**

```bash
sudo lsof +L1 | head
# 预期：列出 deleted 但仍被打开的文件；常见于日志被 rm 后进程还开着
sudo lsof +L1 | awk '{s+=$7} END {print s/1024/1024" MB"}'
```

修法：重启对应服务（或 `> /proc/<pid>/fd/<n>` 截断），空间立刻释放。**`rm` 不等于释放**，这点必须记住。

**第 3 层：是不是被某个大文件占了**

```bash
sudo find / -xdev -type f -size +500M -exec ls -lh {} \; 2>/dev/null | sort -k5 -h | tail
# 预期：列出大于 500M 的文件
```

**第 4 层：是不是日志没轮转**

```bash
sudo du -sh /var/log/*
sudo journalctl --disk-usage
# 预期：Archived and active journals take up X.XG
sudo journalctl --vacuum-size=500M
```

## 四、动手 C：加一块盘并用起来（完整流程）

### 第 1 步：识别新盘

```bash
lsblk
# 预期：多出一个没有挂载点、没有分区的 sdb（大小符合）
```

**红线**：确认盘符！`/dev/sdb` 可能是你的数据盘，也可能是系统的另一块盘，弄错就是数据全毁。用 `lsblk -o NAME,SIZE,SERIAL,MODEL` 对照序列号最稳。

### 第 2 步：分区 + 建文件系统

```bash
sudo parted /dev/sdb --script mklabel gpt mkpart primary xfs 0% 100%
sudo mkfs.xfs /dev/sdb1
# 预期：meta-data=/dev/sdb1 ... 建好
```

ext4 则用 `sudo mkfs.ext4 /dev/sdb1`。

### 第 3 步：挂载并验证

```bash
sudo mkdir -p /data
sudo mount /dev/sdb1 /data
df -hT /data
# 预期：/dev/sdb1 xfs ... /data
sudo touch /data/test && ls -l /data/test
```

### 第 4 步：写入 fstab（用 UUID，别用盘符）

```bash
sudo blkid /dev/sdb1
# 预期：UUID="xxxx-xxxx" TYPE="xfs"
echo "UUID=xxxx-xxxx /data xfs defaults 0 0" | sudo tee -a /etc/fstab
sudo mount -a
# 预期：无输出即成功；有报错立刻改掉
sudo findmnt --verify
# 预期：0 parse errors
```

**安全做法**：改 fstab 后必须 `mount -a` 验证，且保留一个 root shell 再重启。fstab 写错会让系统进 emergency mode。

### 第 5 步：扩大已有文件系统（LVM 场景）

```bash
sudo pvs; sudo vgs; sudo lvs
# 确认有空闲空间
sudo lvextend -r -l +100%FREE /dev/mapper/vg-root
# -r 会自动 resize 文件系统
df -h /
```

## 五、判据表

| 现象 | 口径 | 命令 |
| --- | --- | --- |
| `df` 显示满 | 文件系统块用量 | `df -h` |
| `df` 未满却报 No space | inode | `df -i` |
| 删了文件空间没回来 | 进程持有已删文件 | `lsof +L1` |
| 某目录异常大 | 单目录 | `du -sh`、`du -xh --max-depth=1` |
| 找不到大盘 | 分区/未挂载 | `lsblk`、`find -size +500M` |
| 开机进 emergency | fstab 错 | 控制台 `mount -a` 看报错 |

## 六、五个坑

1. **`rm` 大文件后空间不释放**
   现象：`df` 没变。
   怎么避免：先 `lsof +L1` 找占用进程，重启它或截断 fd。

2. **`du` 与 `df` 数字差很多**
   现象：以为工具坏了。
   怎么避免：`du` 不跨挂载点用 `-x`；差异大就是"已删除未释放"或 inode。

3. **fstab 用 `/dev/sdb1` 写**
   现象：换机/加盘后盘符变，开机挂载失败。
   怎么避免：用 `UUID=` 或 `LABEL=`。

4. **挂载点已有文件被覆盖**
   现象：数据"消失"。
   怎么避免：挂载前确认目录为空，或先备份。

5. **对根分区随手 `chmod -R` / `rm -rf`**
   现象：系统报废。
   怎么避免：对 `/` 的操作先 `ls` 验证路径，必要时先 `echo` 试跑。

## 七、本章要点与练习

**要点**

- 四层：盘 → 分区 → 文件系统 → 挂载点。
- `df` 看块、`df -i` 看 inode、`du` 看目录，三者口径不同。
- 空间不足按四层查：inode → 已删未释放 → 大文件 → 日志。
- fstab 用 UUID，改完必须 `mount -a` 验证。
- 加盘流程：lsblk 确认 → parted → mkfs → mount → fstab。

**练习**

1. 用 `df -h`、`df -i`、`du -xh --max-depth=1 /` 三个命令各出一份报告，说明差异原因。
2. 制造"删除日志但空间不释放"的场景（`tail -f` 打开后 `rm`），用 `lsof +L1` 定位并释放。
3. 给虚拟机加一块 5G 盘，从分区到 fstab 完整挂到 `/data`，重启验证自动挂载。
