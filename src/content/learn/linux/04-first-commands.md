---
title: 第 4 章 · 第一批命令：看、找、改（手把手练十个）
module: 入门篇
summary: 只练十个别必须命令，每个都给"什么时候用、怎么用、输出怎么读"，并讲清通配符是 Shell 先展开、不是命令自己认的。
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

## 一、先弄懂：命令的通用结构

```
命令  [选项]  [参数]
ls    -lh     /var/log
```

- **选项**：以 `-`（短）或 `--`（长）开头，改变行为；
- **参数**：命令作用的对象，通常是文件/目录/字符串；
- **顺序**：一般"命令 → 选项 → 参数"，但 `ls /var/log -lh` 也能跑。

**三个万能求助**：

```bash
ls --help | head -20
man ls            # q 退出
man -k copy       # 按关键词找手册
```

`man` 里常用按键：空格翻页、`/关键词` 搜索、`n` 下一个、`q` 退出。

## 二、先弄懂：通配符是 Shell 干的，不是命令干的

```bash
echo *.log
# 预期：Shell 先把 *.log 展开成 a.log b.log 再传给 echo
```

| 通配符 | 匹配 |
| --- | --- |
| `*` | 任意多个字符（含 0 个） |
| `?` | 恰好一个字符 |
| `[abc]` | a 或 b 或 c |
| `[0-9]` | 一个数字 |
| `{a,b}` | 大括号展开（不是通配，是文本展开） |

**关键后果**：`rm *.log` 里如果没匹配到，某些 shell 会把 `*.log` 原样传给 rm，导致"删除一个字面叫 `*.log` 的文件"的报错。**危险操作先用 `ls` 试一遍同样的通配符**。

## 三、动手：看（4 个命令）

### 1 ls —— 列目录

```bash
ls -lh /var/log | head
# 预期：权限、链接数、属主、大小（人类可读）、时间、名字
ls -lt /var/log | head -5     # 按时间倒序
ls -lS /var/log | head -5     # 按大小倒序
ls -la ~                      # 含隐藏文件
```

### 2 cat / less / head / tail —— 看内容

```bash
cat /etc/hostname
less /etc/services              # 大文件用 less，不要 cat
head -5 /etc/passwd
tail -5 /etc/passwd
tail -f /var/log/messages       # 实时跟，Ctrl+C 退出
```

**习惯**：超过一屏的文件一律 `less`；日志排障用 `tail -f` 跟。

### 3 grep —— 在内容里找

```bash
grep -n "PermitRootLogin" /etc/ssh/sshd_config
# 预期：带行号的匹配行
grep -rn "listen 80" /etc/nginx/ 2>/dev/null
# 预期：递归搜索并显示文件名:行号
grep -i "error" /var/log/messages | tail -5
```

`-n` 行号、`-r` 递归、`-i` 忽略大小写、`-v` 反向（不要匹配的行）、`-c` 计数。

### 4 wc / du / df —— 数一数与看容量

```bash
wc -l /etc/passwd
du -sh /var/log
df -h /
```

## 四、动手：找（2 个命令）

### find —— 按条件找文件（最常用）

```bash
# 按名字
find /etc -name "*.conf" | head
# 按大小（大于 100M）
sudo find /var -type f -size +100M 2>/dev/null
# 按时间（7 天内修改过）
find /var/log -type f -mtime -7 | head
# 找到后执行动作（注意结尾 \;）
find /tmp -name "*.tmp" -mtime +7 -exec ls -lh {} \;
```

参数速记：`-type f` 文件 / `d` 目录、`-name` 名字、`-size` 大小、`-mtime` 修改天数、`-exec ... {} \;` 对每个结果执行。

**红线**：`find / -name xxx -delete` 这种带删除的组合，先把 `-delete` 换成 `-print` 看清结果再真删。

### locate —— 按数据库快找（可选）

```bash
sudo updatedb      # 先更新索引
locate sshd_config | head
```

比 find 快，但索引不是实时，刚建的文件可能找不到。

## 五、动手：改（4 个命令）

### 1 cp / mv / rm

```bash
cp -a /etc/ssh /tmp/ssh-backup     # -a 保留权限与时间
mv /tmp/ssh-backup /tmp/ssh-bak2   # 重命名/移动
rm -rf /tmp/ssh-bak2
```

`cp -a` 是备份配置的正确姿势；`rm -rf` 前先 `ls` 同路径。

### 2 chmod / chown —— 改权限与属主

```bash
chmod 640 /tmp/demo.txt
chown root:root /tmp/demo.txt
ls -l /tmp/demo.txt
```

细节在第 5 章，这里知道"改权限用 chmod、改属主用 chown"即可。

### 3 sed —— 批量替换（先备份）

```bash
sed -n '1,5p' /etc/passwd              # 只看 1-5 行
sed 's/foo/bar/g' demo.txt > demo.new  # 输出到新文件，安全
sed -i.bak 's/foo/bar/g' demo.txt      # 原地改并留 .bak
```

**红线**：`sed -i` 直接改生产配置很危险，至少 `-i.bak`，或先输出到新文件对比。

### 4 tee —— 一边看一边写

```bash
echo "nameserver 223.5.5.5" | sudo tee -a /etc/resolv.conf
```

`>` 需要 sudo 时会失败（重定向由 shell 执行），`tee` 解决这个问题。

## 六、动手：把它们串起来（真实任务）

**任务**：找出 `/var/log` 下 7 天内修改过、且包含 `error` 的日志，按大小排前 3。

```bash
find /var/log -type f -mtime -7 -name "*.log" -exec grep -l -i "error" {} \; 2>/dev/null \
  | xargs -r du -h | sort -h | tail -3
```

逐步拆：

1. `find` 找出候选文件；
2. `grep -l` 只输出含匹配的文件名；
3. `xargs du -h` 对每个文件算大小；
4. `sort -h | tail -3` 取最大的三个。

**这条链就是 Linux 的思维方式**：小工具各干一件事，用管道拼起来。

## 七、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `rm: cannot remove '*.log': No such file` | 通配符没匹配到，原样传参 | 先 `ls *.log` 确认 |
| `find: paths must precede expression` | `-name` 放在路径前 | 路径在前，条件在后 |
| `Permission denied` 重定向 | `>` 由 shell 执行，未提权 | 用 `sudo tee` |
| `grep` 输出太多 | 没加过滤 | `-n`/`-i`/`--include` 收窄 |
| `sed -i` 后文件空了 | 表达式写错 | 用 `-i.bak` 或先输出新文件 |
| `du` 与 `df` 不一致 | 已删未释放/inode | 见第 9 章 |

## 八、五个坑

1. **`rm -rf $DIR/` 里 DIR 为空**
   现象：变成 `rm -rf /`。
   怎么避免：脚本开头 `set -u`，删除前 `[ -n "$DIR" ]` 校验。

2. **`cat` 看大文件**
   现象：刷屏卡住终端。
   怎么避免：`less` 或 `head`。

3. **`find / -name` 不带 `2>/dev/null`**
   现象：满屏权限报错淹没结果。
   怎么避免：加错误重定向，或限定目录。

4. **`sed -i` 改配置不备份**
   现象：改错无法回退。
   怎么避免：`-i.bak`。

5. **以为 `*` 能匹配隐藏文件**
   现象：`rm *` 删不到 `.env`。
   怎么避免：隐藏文件用 `.*` 单独处理，或 `find`。

## 九、本章要点与练习

**要点**

- 命令结构：命令 + 选项 + 参数；求助用 `--help`/`man`。
- 通配符由 Shell 先展开，危险操作先用 `ls` 试。
- 看：`ls -lh`、`less`、`grep -n`、`tail -f`。
- 找：`find` 按名字/大小/时间，`-exec` 后接动作。
- 改：`cp -a`、`sed -i.bak`、`tee` 解决 sudo 重定向。

**练习**

1. 用 `ls -lt`、`ls -lS` 各找出 `/var/log` 最新与最大的三个文件。
2. 用 `grep -rn` 在 `/etc` 里找所有含 `Port 22` 的配置。
3. 用 `find` 找出 `/var` 下大于 50M 的文件，输出大小与路径。
4. 用 `sed -i.bak` 把一份测试配置里的 `8080` 换成 `9090`，再用 `diff` 对比备份。
5. 把本章"串起来"的任务完整跑一遍，写清每条管道的作用。
