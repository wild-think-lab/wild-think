---
title: 第 8 章 · 日志与排错：从打不开到定位原因
module: 入门篇
summary: 学会 journalctl 按服务、时间、级别过滤，按五步顺序缩小故障范围。
minutes: 30
---

## 一、先弄懂它是什么

日志像门店的值班监控录像：出事先调录像，按柜台（服务）、时间段、事件级别筛，而不是把几个月的带子从头看到尾。录像只记录"发生过什么"，不替你判断责任。

一句话定义：日志是程序和系统把发生过的事按时间记下来的记录；现代 Linux 由 systemd 的 journal 统一收存，传统应用则写 `/var/log` 下的文件。边界：报错链里最内层原因才是根因，最外层那句往往只是"请求失败"；日志看不全时，先怀疑范围没筛对，而不是系统没记录。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| journal | systemd 统一管理的日志库，用 `journalctl` 查询 |
| 日志级别 | 事件严重程度，如 err、warning、info；`-p err` 只看错误 |
| 轮转（rotate） | 日志写到一定大小就归档、新开文件，防止无限增长 |
| 时间戳 | 每条记录前面的时间，排错第一步是先对齐它 |
| 时区 | 时间戳按哪个时区显示，设错会整体偏移几个小时 |
| 单元（-u） | 按服务名过滤日志，`-u sshd` 只看 sshd 的记录 |

## 二、动手：按范围过滤日志，走一遍五步排查

**Step 1｜确认日志入口在不在**

为什么：先分清这台机器走 journal 还是传统文件日志，再决定敲哪条命令。

```bash
journalctl -n 5 --no-pager
# 预期：打印最近 5 条系统日志；若提示 command not found，说明未用 systemd，改看 /var/log 文件
ls /var/log
# 预期：看到 syslog 或 messages、auth.log 或 secure、应用自己的日志目录
```

`--no-pager` 表示不分页直接输出，写脚本和查少量记录时常用。

**Step 2｜按服务过滤，再实时跟随**

为什么：全量日志没法看，先 `-u` 锁到出问题的那个服务。

```bash
journalctl -u sshd -n 50 --no-pager
# 预期：只显示 sshd 单元最近 50 行
journalctl -u sshd -f
# 预期：停在现场持续滚动新日志，按 Ctrl+C 退出
```

`-u` 后面跟的是单元名（通常 `.service` 后缀可省略）；查不到记录先 `systemctl list-units --type=service` 核对名字有没有拼错。

**Step 3｜按时间和级别缩小范围**

为什么：知道故障发生在什么时候、是什么级别，过滤后剩下的几行往往直接就是答案。

```bash
journalctl -u sshd --since "10min ago" -p err
# 预期：最近 10min 内 sshd 的错误及以上级别记录
journalctl --since "2026-12-01 09:00" --until "2026-12-01 09:30" --no-pager
# 预期：指定时间段内的日志；--since 起、--until 止
```

`-p err` 只留错误与更严重级别，`-n 50` 限行数。时间对不上时先看日志里的时间和 `date` 是否一致，别把旧错误当今天的。

**Step 4｜读传统文件日志，认识轮转**

为什么：很多应用不写 journal，直接把日志落到 `/var/log` 文件里；旧日志会被轮转归档。

```bash
tail -20 /var/log/messages
# 预期：RHEL 系系统总体日志；Debian/Ubuntu 对应 /var/log/syslog
grep -i "error" /var/log/nginx/error.log | tail -20
# 预期：从错误日志里挑出含 error 的行；文件不存在说明 nginx 未装或路径不同
ls /var/log/nginx/
# 预期：能看到 error.log、access.log，以及带日期的归档文件，那就是轮转产物
```

轮转由 logrotate 定时完成：旧日志压缩归档、新日志重新开始写。看到 `*.gz` 归档别当成垃圾乱删，先确认保留周期配置。

**Step 5｜按五步顺序走一遍排查**

为什么：排错不是到处改配置碰运气，而是逐层缩小范围，每一层用一条命令验证。

```bash
# 第 1 步：服务起了吗
systemctl status sshd
# 第 2 步：端口在监听吗
ss -lntp | grep :22
# 第 3 步：本机连得通吗
curl -I http://127.0.0.1
# 第 4 步：外部连得通吗，查防火墙规则
firewall-cmd --list-all
# 第 5 步：应用自己报什么错
journalctl -u sshd -n 30 --no-pager
```

顺序固定：服务 → 端口 → 本机 → 外部 → 应用日志。哪一层先不通，就停在那一层深挖；不要跳过本机直连去改防火墙。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 日志时间比本机钟点差几个小时 | 系统时区没设对 | `timedatectl`、`date`，核对 Time zone 与本机一致 |
| 翻遍日志找不到刚发生的报错 | 时间范围没对齐，把旧记录当成了新的 | `journalctl --since "10min ago"` 从当前时间往前取 |
| `-u 服务名` 查不到任何记录 | 单元名拼错，或服务根本没写 journal | `systemctl list-units --type=service` 核对名字 |
| journal 里没有应用报错 | 应用把日志写到自己的文件里 | `ls /var/log/应用名`，`tail` 对应文件日志 |
| 日志目录暴涨占满磁盘 | 没配轮转，或 journal 没设限额 | `journalctl --disk-usage`，查 logrotate 配置 |
| 访问返回 403 Forbidden | 服务以某用户运行，但目录权限不让读 | `ls -ld 目录`、`ps aux \| grep 服务名` 看运行用户 |
| 访问返回 502 Bad Gateway | 后端服务没起来或中途崩溃 | `ss -lntp \| grep 后端端口`、`journalctl -u 后端单元` |

## 四、五个坑

1. **一上来全量翻日志**：几千上万行里逐条肉眼找，效率极低且容易漏。先用 `-u` 锁服务、`--since` 锁时间、`-p err` 锁级别，范围缩到几十行再看内容。
2. **忽略时间戳与时区**：日志时间和本机差几个小时时，很容易把昨天的旧错误当成今天的故障。动手前先 `date` 和 `timedatectl` 对齐时间与时区。
3. **只翻 journal 不看应用文件日志**：不少应用直接写自己的日志文件，journal 里一片空白。服务状态正常但业务报错时，去 `/var/log/应用名` 下找文件日志。
4. **报错链只看第一条**：一串堆栈从外到内逐层包裹，最外层常常只是"请求失败"，最内层的 `caused by` 才是根因。顺着报错链读到最后一条再下结论。
5. **改完日志配置不验证轮转**：以为配了轮转就安全，实际配置路径或周期写错，日志继续无限增长。改完用 `logrotate -d 配置文件` 做一次干跑演练，确认归档动作正常。

## 五、检查清单

```text
[ ] 会用 -u、-n、-f、--since/--until、-p err 组合过滤 journal
[ ] 知道 syslog/messages、auth.log/secure、应用 error.log/access.log 各放什么
[ ] 能按 服务 → 端口 → 本机 → 外部 → 应用日志 五步顺序缩小范围
[ ] 会用 timedatectl 和 date 核对时间与时区，不把旧错误当新故障
[ ] 知道日志轮转的作用，认识 /var/log 下带日期的归档文件
[ ] 能顺着报错链读到最内层原因，而不是只看第一条
[ ] 会用 journalctl --disk-usage 查看日志占用的磁盘空间
[ ] 排查时先记录现象与时间，再动手查日志，有自己的记录习惯
```
