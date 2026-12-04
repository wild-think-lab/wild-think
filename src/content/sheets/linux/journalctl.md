---
title: journalctl 速查
summary: 按服务、时间、优先级与启动编号查日志，含字段检索、输出判读、持久化与容量控制的常用组合。
group: Linux 系统
order: 1
tags: [Linux, systemd, 日志]
---

### 基础查询

```bash
journalctl -u nginx                      # 指定 unit，等价于 --unit
journalctl -u nginx -f                   # 跟随输出，等价 tail -f
journalctl -u nginx -n 100 --no-pager    # 最近 100 行，不进分页器（适合管道）
journalctl -u nginx --since today        # 今天 00:00 起
journalctl -u nginx --since "2026-12-04 09:00" --until "2026-12-04 10:00"
journalctl -u nginx -o short-iso         # 带时区的 ISO 时间戳，跨机对齐用这个
journalctl --list-boots                  # 启动编号：0=本次，-1=上次，-2=上上次
journalctl -b -1 -p err                  # 上次启动的 err 及以上
journalctl -k -p warning                 # 内核环缓冲，内容约等于 dmesg
```

### 常用组合

```bash
# ① 服务反复重启：先确认在崩，再定死亡时间与退出原因
systemctl show nginx -p NRestarts        # 重启次数，>0 说明反复崩过
journalctl -u nginx --since "15 min ago" -o short-iso-precise | tail -40
journalctl -u nginx | grep -iE "failed|exit|killed|oom"   # 退出码与信号

# ② 定位"某个时刻开始不对"：固定时间窗导出，再与业务日志对齐
journalctl --since "2026-12-04 09:10" --until "2026-12-04 09:20" \
  -p info --no-pager > /tmp/window.log

# ③ 追某个进程或某类进程留下的记录
journalctl _PID=1234                     # 按 PID
journalctl _COMM=sshd                    # 按进程名（不含路径）
journalctl _EXE=/usr/sbin/nginx          # 按可执行文件绝对路径

# ④ 结构化导出，交给 jq 做聚合统计
journalctl -u nginx -o json --since today \
  | jq -r '.PRIORITY + " " + .MESSAGE' | sort | uniq -c | sort -rn | head

# ⑤ 交接给别人：固定启动编号 + 级别区间 + 纯文本
journalctl -b -1 -p err..warning --no-pager > /tmp/last-boot-err.log
```

### 输出怎么读

```
Dec 04 09:12:33 web01 nginx[1823]: 2026/12/04 09:12:33 [error] connect() failed
└── 时间 ──┘ └主机┘ └单元[PID]┘ └──────────── MESSAGE 字段 ────────────┘
```

- 默认时间**不带时区**，跨机器对比会错位；`-o short-iso` 带 `+08:00`，`-o short-iso-precise` 精确到微秒。
- `-o json` 里 `PRIORITY` 是字符串（`"3"`），常用过滤键还有 `_SYSTEMD_UNIT`、`_PID`、`_TRANSPORT`（`journal` / `stdout` / `kernel`）。
- 正常值：绝大多数是 6（info），偶发 4（warning）；连续出现 3（err）才值得追根因。
- 看到 `Suppressed N messages from ...` 说明**速率限制生效、日志被丢**，不是应用没打。
- `--disk-usage` 给出 journal 占用；超过 `SystemMaxUse` 会先删最旧的归档文件。

### 优先级与字段过滤

```
0 emerg  1 alert  2 crit  3 err  4 warning  5 notice  6 info  7 debug
```

```bash
journalctl -p 3..4                # 区间写法：err 到 warning
journalctl -p err -b              # 本次启动的 err 及以上
journalctl -F _SYSTEMD_UNIT       # 列出该字段所有取值，用于核对 unit 名是否写错
journalctl -o verbose -n 1        # 单条记录的全部字段，确认有哪些键可用来过滤
journalctl -u nginx --no-hostname # 本机日志去掉主机名，列宽更舒服
```

### 持久化与容量

```bash
ls /var/log/journal              # 目录存在 → Storage=auto 即持久化；不存在则只写内存
journalctl --disk-usage
journalctl --vacuum-size=1G      # 按总量清理最旧归档
journalctl --vacuum-time=14d     # 按保留期清理
journalctl --rotate              # 强制轮转当前文件，便于立刻清理
```

```ini
# /etc/systemd/journald.conf，改完 systemctl restart systemd-journald
[Journal]
Storage=persistent         # volatile 只存内存，none 关闭持久化
SystemMaxUse=2G            # 默认约为文件系统的 10%，上限 4G
SystemKeepFree=1G          # 至少给文件系统留出的空闲量
MaxRetentionSec=30day      # 默认 0，表示不按时间淘汰
RateLimitIntervalSec=30s   # 抑制窗口长度
RateLimitBurst=10000       # 每窗口最多允许的条数
```

### 判据表

| 现象 | 先看什么 | 结论 |
| --- | --- | --- |
| 服务崩了却查不到日志 | `journalctl -u x -b -1` | 未持久化，重启前的记录随内存目录丢失 |
| 日志在某刻突然断档 | 全文搜 `Suppressed` | 速率限制丢日志，调 `RateLimitBurst` 而非怀疑应用 |
| 时间与业务日志对不上 | `-o short-iso` 或 `--utc` | 默认本地时间且无时区标记 |
| 不确定是哪次启动出的问题 | `--list-boots` 配合 `-b -N` | 用启动编号定位，不要用日期反推 |
| 磁盘被日志吃满 | `--disk-usage` 加 `SystemMaxUse` | 上限未配或配得过大 |

### 五个坑

1. **没持久化**：`/var/log/journal` 不存在时 journald 只写 `/run/log/journal`（内存），重启即失；设 `Storage=persistent` 并 `mkdir -p /var/log/journal` 后重启服务才生效。
2. **容器日志不在 journalctl**：默认 `json-file` 驱动的容器日志落在 `/var/lib/docker/containers/<id>/<id>-json.log`，要用 `docker logs` 或 `crictl logs`；只有显式 `--log-driver=journald` 才进 journal。
3. **`-p` 过滤的不是业务级别**：它按 syslog 优先级过滤，应用把错误打成 info（`PRIORITY=6`）时 `-p err` 会漏，必要时改用关键字检索。
4. **速率限制会静默丢日志**：默认 30 秒 10000 条，突发刷屏会被抑制且只留一行 `Suppressed`；现场先确认这一行，再决定调 `RateLimitBurst`。
5. **`--vacuum-*` 是立即删除**：排障过程中清日志会把证据一起删；要清也先 `--rotate`，或先 `-o export > /tmp/boot.log` 备份再清。
