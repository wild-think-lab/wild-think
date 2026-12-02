---
title: 脚本自己的日志：轮转、分级与别写满磁盘
description: 统一重定向脚本输出，按大小切分压缩留档，或交给 logrotate 与 rsyslog，讲清分级、空间判断和哪些输出不该进日志。
date: 2023-07-18
tags: [Shell, 日志, 运维, 磁盘]
---

### 起因：一条 curl 的返回体把日志写到了几个 G

一个同步脚本每天跑，日志文件放在 `/var/log/sync/`。某天对端接口返回了一段很长的错误页面，脚本把每次 curl 的完整响应体都追加进日志，几天下来日志涨到十几个 G，把所在分区写满，其他服务的临时文件和数据库写入接连报错。清理时才发现：日志里九成内容是重复的响应体和进度输出，真正需要留档的错误记录不到一百行。

脚本日志不是越多越好。它要回答三个问题：出问题时能不能查到关键线索；磁盘会不会被慢慢写满；哪些输出属于调试噪声不该落盘。这一篇讲统一重定向、自己轮转压缩、交给系统 logrotate、接入 rsyslog，以及写盘前怎么判断空间、怎么分级。

### 统一重定向：把标准输出和错误都收进同一个日志

脚本开头把后续所有命令的输出重定向到日志文件，不用每条命令单独写 `>>`：

```bash
#!/usr/bin/env bash
set -euo pipefail

log="/var/log/sync/sync.log"
mkdir -p "$(dirname "$log")"
exec >>"$log" 2>&1

echo "[$(date '+%F %T')] INFO 同步开始"
# 主流程
```

- `exec >>"$log" 2>&1`：当前脚本及其子进程的标准输出追加进日志，标准错误合并到标准输出。
- `>>` 追加而不是 `>` 覆盖，避免每次跑把历史日志清掉。
- 目录先 `mkdir -p` 建好，重定向目标不存在时脚本直接起不来。
- 想同时在终端看到输出又留档，可以在脚本外层用 `tee`；脚本内部统一重定向更适合 cron 场景。

### 自己轮转：按大小切分、压缩、保留 N 份

不依赖系统工具时，脚本在写日志前先判断当前日志大小，超阈值就切分压缩：

```bash
rotate_if_needed() {
  local log="$1" max_size=10485760 keep=5
  [[ -f "$log" ]] || return 0
  local size
  size=$(stat -c %s "$log")
  if (( size > max_size )); then
    gzip "$log"
    mv "$log.gz" "$log.$(date '+%Y%m%d%H%M').gz"
    # 只保留最近 keep 份，更早的删掉
    ls -1t "$log".*.gz 2>/dev/null | tail -n +$((keep + 1)) | xargs -r rm -f
  fi
}
```

- 阈值按字节算，示例 10485760 即 10 MiB；保留份数 `keep` 控制归档上限。
- 先 `gzip` 压缩再改名带时间戳；`xargs -r` 没有输入时不执行删除。
- 自己轮转的缺点是切分逻辑分散在每个脚本里，阈值和保留份数不好统一管理；机器多、脚本多时更适合交给系统 logrotate。

### 交给 logrotate：一份配置管多个脚本日志

系统已有 `logrotate` 时，给脚本日志写一个配置片段，放在 `/etc/logrotate.d/myscript`：

```text
/var/log/sync/*.log {
    size 10M
    rotate 5
    compress
    missingok
    notifempty
    copytruncate
}
```

各指令取舍：

| 指令 | 作用 | 取舍 |
| --- | --- | --- |
| `size 10M` | 超过大小才轮转 | 按大小切；按时间切用 `daily`/`weekly` |
| `rotate 5` | 保留 5 份归档 | 份数越多占空间越多，按排查周期定 |
| `compress` | 归档后 gzip 压缩 | 省空间，解压后再查；压缩有少量 CPU 开销 |
| `copytruncate` | 复制后清空原文件 | 脚本一直持有日志句柄时用；非 copytruncate 要脚本重新打开文件 |
| `missingok` | 日志不存在不报错 | 首次运行、日志还没生成时避免告警 |
| `notifempty` | 空日志不轮转 | 避免空文件也占一个归档名额 |

`copytruncate` 适合脚本长期打开日志文件、不重启也不重新打开句柄的场景；代价是复制和清空之间有极短窗口，可能丢少量日志。能在脚本收到信号后重新打开日志句柄时，用默认的 rename 方式更干净。

### 接入 rsyslog：用 logger 交系统日志

日志不需要长期留档、只供近期排查时，用 `logger` 把条目交给系统日志服务：

```bash
logger -t sync-script "INFO 同步完成，处理 ${count} 条"
logger -t sync-script "ERROR 接口返回非 200，状态码 $code"
```

- `-t` 打标签，后续在 `/var/log/` 下按标签过滤；条目分级、留存周期由 rsyslog 配置统一管。
- 脚本自身不再维护大日志文件，轮转和空间策略交给系统日志。
- 关键业务记录、需要长期归档的内容仍应落独立文件，不要全塞进系统日志。

### 写盘前判断空间，分级记录

追加日志前先看剩余空间，分区水位过高就停止写新日志或先清旧归档：

```bash
avail_kb=$(df -Pk "$(dirname "$log")" | awk 'NR==2 {print $4}')
if (( avail_kb < 102400 )); then
  echo "[$(date '+%F %T')] WARN 磁盘剩余不足 100 MiB，停止写日志" >&2
  exit 1
fi
```

日志按级别加前缀，排查时能按关键字过滤：

```bash
log_info()  { echo "[$(date '+%F %T')] INFO  $*"; }
log_warn()  { echo "[$(date '+%F %T')] WARN  $*"; }
log_error() { echo "[$(date '+%F %T')] ERROR $*" >&2; }
```

几条记录口径：

- 每条只记决策相关的信息：处理了多少条、目标是谁、哪一步失败、退出码多少。
- 不要把每条 `curl` 的完整响应体、命令的进度刷新、大段环境变量写进日志；调试需要时临时开详细级别，跑完关掉。
- 敏感信息（密码、令牌、密钥）不落日志，日志里只留脱敏后的标识。

### 判断表：日志方案怎么选

| 情形 | 方案 | 判据 |
| --- | --- | --- |
| 单机 cron 脚本，日志量不大 | 脚本内统一重定向 + 自己轮转 | 结构简单，不依赖系统配置 |
| 多机多脚本，策略要统一 | logrotate 配置片段 | 阈值、份数、压缩集中管理 |
| 只需近期排查、不留长期归档 | `logger -t` 交 rsyslog | 轮转与留存由系统日志负责 |
| 关键审计记录需长期留存 | 独立文件 + 单独归档 | 不混进易轮转覆盖的系统日志 |
| 磁盘水位可能被打满 | 写盘前 `df` 判断剩余空间 | 低于阈值先停写或清旧档 |
| 调试阶段输出爆炸 | 临时详细级别，跑完关闭 | 响应体、进度条不进正式日志 |

### 本章要点

- `exec >>"$log" 2>&1` 统一收束输出，目录先建好再重定向
- 自轮转按大小切分、gzip 压缩、只留 N 份；机器多就交给 logrotate
- logrotate 的 `size`/`rotate`/`compress`/`copytruncate` 各有取舍，句柄常驻时用 copytruncate
- `logger -t` 交 rsyslog，写盘前 `df` 判断剩余空间
- 日志按 INFO/WARN/ERROR 分级，响应体和进度噪声别落盘，敏感信息脱敏
