---
title: Linux 日常命令速查
summary: 找文件看磁盘查进程，管道文本处理与批量并行，时间时区校准，一条命令看全系统，含命令分工与关键时刻写法五个坑。
group: Linux 系统
order: 1
tags: [Linux, 命令, 运维]
---

### 文件与目录查找

日常找文件先按名称、大小、时间三个维度组合 `find`，`ls` 与 `du` 看目录占用。下面是现场最常敲的一批。

```bash
ls -lh --time-style=long-iso          # 人类可读大小 + 标准时间
ls -lt | head -20                      # 最近改过的 20 个
du -sh * | sort -rh | head -10         # 当前目录下谁最占空间
du -shx /* 2>/dev/null | sort -rh      # 全盘一级目录排序，-x 不跨文件系统
df -hT                                 # 按文件系统看容量与类型
df -i                                  # inode 是否用尽（满了也报磁盘满）
find /var/log -type f -size +200M -mtime +7 -ls
find . -name '*.log' -mmin -30         # 30 分钟内改过的
find . -type f -newermt '2026-11-20'   # 某日期之后修改的
```

`stat 文件` 看三个时间：`Access` 访问、`Modify` 内容改动、`Change` 元数据（权限/属主）改动；`find -mtime`、`-mmin` 用的是 Modify 时间。`-x` 防止 `du` 跨到挂载点重复统计。按大小找文件先限定目录与类型，全盘扫一遍耗时较长。

### 磁盘与空间

空间问题先区分块空间满还是 inode 满，再找大文件与被占用的已删文件。

```bash
ncdu /data                 # 交互式目录占用，比 du 直观
lsof +L1                   # 文件已删但空间没释放的进程
journalctl --disk-usage    # 系统日志占多少
du -sh /var/lib/docker/*   # 容器环境先看这里
```

空间没释放的标准处理：`lsof +L1` 找到 PID，重启或 `kill -HUP` 该进程；临时救急可 `: > /proc/<pid>/fd/<n>` 截断句柄指向的文件。`ncdu` 交互式逐层下钻，定位大目录比 `du` 排序更快。容器环境先看 `/var/lib/docker` 与镜像、日志占用，再排查系统目录。

### 进程与资源

查进程按内存、CPU 排序，定位单进程后看线程与常驻内存。

```bash
ps aux --sort=-%mem | head -10
ps -eo pid,ppid,%cpu,%mem,rss,etime,cmd --sort=-%cpu | head
pgrep -af nginx           # 按名字找，带完整命令行
pidstat -p 1234 1 5       # 单进程 CPU/IO，每 5 秒一组
top -H -p 1234            # 看该进程内的线程
```

`RSS` 是常驻物理内存，`VSZ` 是虚拟地址空间，不用太在意；判断内存泄漏看 RSS 是否单调上涨。`pgrep -af` 比 `ps -ef | grep` 更直接，`-f` 匹配完整命令行。`etime` 是进程已运行时长，配合 RSS 判断长期占用是否异常。

找进程时先按资源排序锁定候选，再用 PID 回看完整命令行与启动时间；同名多进程靠 PID 与参数区分。`pgrep` 给 PID，`ps -fp <pid>` 补全命令行与父进程。判断是常驻服务还是临时任务，看 etime 与 cmdline，避免把一次性脚本误判成泄漏进程。

### 管道与文本处理

文本处理三件套分工：`grep` 筛行 → `awk` 取列/计算 → `sort|uniq -c` 统计，够用不必上 Python。

```bash
awk '{print $1}' access.log | sort | uniq -c | sort -rn | head -20
awk -F'"' '{print $2}' access.log | awk '{print $1, $2}' | sort | uniq -c | sort -rn
grep -c ' 500 ' access.log
grep -v 'healthz' access.log | tail -100
sed -n '100,140p' file.txt          # 只打印指定行范围
sed -i.bak 's/old/new/g' file       # 带备份原地替换
sort -t$'\t' -k2 -nr file           # 按第二列数字倒序
cut -d: -f1 /etc/passwd
tr -s ' ' '\n' < file | sort -u
paste -d'|' a.txt b.txt
```

`awk -F` 换分隔符，引号包裹的字段用 `-F'"'` 切。`uniq -c` 必须接在 `sort` 之后，相邻重复才会合并。`sed -i.bak` 先留备份，确认替换无误再删 `.bak`。`cut` 只适合单分隔符的规整文本，字段含分隔符时改用 awk。

| 工具 | 擅长 | 不适合 |
| --- | --- | --- |
| `grep` | 按关键字筛行、计数 | 取列、计算、字段重组 |
| `awk` | 按列取值、条件过滤、聚合 | 全文正则替换、跨行编辑 |
| `sed` | 按行替换、删除、插入范围行 | 分组统计、复杂计算 |
| `sort/uniq` | 排序与相邻合并计数 | 字段解析本身 |

文本链路先确定是筛行、改文本还是统计，再选工具；多步需求用管道串联，不要指望单条命令全包。

### 批量与并行

批量操作先保证可回滚，再控制并发，避免一次性压满机器。

```bash
for f in *.log; do gzip -9 "$f"; done
find . -name '*.tmp' -delete
xargs -I{} -P8 sh -c 'sha256sum "{}"' < list.txt   # 8 并发
```

`-P` 并发数不要超过核数两倍；文件名带空格或特殊字符时，`find -print0` 配 `xargs -0` 才能安全处理。`-delete` 直接删除，执行前先 `-print` 确认匹配结果。循环里改文件先在少量样本上试，确认命令正确再批量跑。

批量改名、压缩、清理这类操作，先把要处理的清单导出核对，再执行动作；带删除或覆盖语义的命令，先 dry-run 打印命中对象。并发控制按机器负载调整，IO 密集任务并发过高反而互相争抢。跨目录批量操作留意软链接与挂载点，避免跟到其他文件系统。

### 时间与时区

时区错误会导致日志时间错乱、证书校验失败、定时任务跑偏，登录服务器先核对时间同步状态。

```bash
date -u                        # UTC 时间
timedatectl                    # 时区与 NTP 同步状态
timedatectl set-timezone Asia/Shanghai
chronyc sources -v             # chrony 环境看时间源
ntpq -p                        # 老的 ntp 环境
```

`timedatectl` 里 `System clock synchronized` 为 yes 才是时间已同步；`NTP service` 显示启用状态。容器内时区常继承宿主或镜像默认值，应用时区要单独核对。时间跳变会影响证书有效期判断与日志排序，排障前先排除时区问题。

### 常用组合

```bash
# ① 登机器先看全局：负载、内存、磁盘、监听端口一屏看完
uptime; free -h; df -hT | grep -v tmpfs; ss -lntp | head -20

# ② 找大文件：限定目录与大小，避免全盘慢扫
find /var -xdev -type f -size +500M -ls 2>/dev/null | head

# ③ 统计日志 TopN：取列 → 排序 → 合并计数 → 倒序
awk '{print $7}' access.log | sort | uniq -c | sort -rn | head -20

# ④ 清理已删未释放文件：定位句柄进程再处理
lsof +L1 | sort -k7 -n | tail

# ⑤ 核对时间与时区：同步状态、时区、时间源一并确认
timedatectl
chronyc sources -v
```

日常操作遵循"先看全局再下钻"：一条全局命令确认整体健康，再按磁盘、进程、文本哪个方向有问题深入。批量改动先小样本验证，保留备份与回滚路径。

### 输出怎么读

字段含义先分清正常值与异常值，避免把局部现象误判成整机问题；读数先对照历史基线与同期业务量。

| 命令 | 关键字段 | 正常值 / 异常值读法 |
| --- | --- | --- |
| `df -h` | `Use%` 块空间占用 | 长时间接近 100% 为块满；空间够却写失败，转看 inode |
| `df -i` | `IUse%` inode 占用 | inode 满与块满是两类问题，应清零散小文件而非删大文件 |
| `ss -s` | `ESTAB`、`TIME-WAIT` 量级 | ESTAB 随业务波动；TIME-WAIT 异常堆积先查短连接模型 |
| `ps` | `RSS`、`VSZ` | RSS 常驻物理内存，泄漏看 RSS 是否单调上涨；VSZ 虚拟空间不必盯 |
| `du -sh` 与 `df` | 目录占用与文件系统 | 两者不一致多为已删文件仍被进程占用，用 `lsof +L1` 定位句柄 |

补充口径：`free -h` 看 `available` 而不是 `free`，可回收缓存不算缺内存；`top` 的 `%CPU` 持续偏高时先排除编译、备份等批量任务，再判断是否异常。`df` 与 `du` 对不上时，先按已删占用文件排查，不要急着删现存大目录。

### 五个坑

1. **把 inode 用尽当成磁盘满**：`df -h` 空间够但写文件仍报满，是 inode 耗尽（小文件海量）；用 `df -i` 确认，清理零散小文件而不是删大文件。
2. **`sed -i` 不留备份**：直接 `-i` 替换出错无法回退；先用 `-i.bak`，核对结果后再删备份文件。
3. **`uniq` 前没排序**：`uniq` 只合并相邻重复，不先 `sort` 会得到重复计数；统计链路必须是取值 → `sort` → `uniq -c` → 再 `sort -rn`。
4. **文件名带空格被 xargs 拆碎**：默认按空白分词，含空格文件名会被当成多个参数；用 `find -print0` 配 `xargs -0` 处理。
5. **忽略时区直接比对日志**：跨机器日志时间戳未标时区，先核对时区与 NTP 同步，否则按时间对齐的结论可能错位。
