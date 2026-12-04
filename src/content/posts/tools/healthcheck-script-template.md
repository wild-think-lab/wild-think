---
title: 脚本模板：一份能直接用的 Linux 巡检脚本
description: 以代码为主给出磁盘、内存、负载、inode、关键服务五项检查模板，含阈值、退出码、统一输出与定时挂载方式。
date: 2026-08-29
tags: [Shell,运维,虚拟化]
---

### 起因：一堆命令拼起来，跑完还得人肉逐行看

巡检脚本常见毛病：命令东拼西凑、输出格式不统一、跑完要逐行翻终端，既没法沉淀日志也没法和历史对比。更好的做法是固定输出格式、明确阈值判断、机器可读落盘，再用定时任务按周期跑。这一篇以代码为主，给出能直接改的 Linux 巡检模板：磁盘、内存、负载、inode、关键服务五项检查，阈值提成变量，退出码区分正常与告警，输出结构化，最后接 cron 或 systemd timer 定期执行。

### 脚本骨架与 set 严格模式

脚本开头用严格模式约束：未定义变量报错、命令失败即退出、管道中任一环节失败也算失败，避免脚本在静默错误下继续往下跑。变量集中定义在开头，检查函数各自独立，主流程依次调用并汇总状态。退出码统一约定：0 全部正常，1 存在告警，2 脚本自身执行异常。

```bash
#!/usr/bin/env bash
set -euo pipefail

# ===== 阈值配置（按业务调整）=====
DISK_USE_WARN=85
MEM_USE_WARN=80
LOAD_WARN=4
INODE_USE_WARN=80
CHECK_SERVICES=("sshd" "crond")

ALERT=0
REPORT=""

add_report() {
  REPORT+="$1"$'\n'
}
```

严格模式下要注意：某些命令返回非零是正常判断分支，此时用条件判断包起来，避免脚本直接退出。函数内先取数再比较，取不到数值时记为脚本异常而不是当成零。公共变量在函数间传递，检查结果统一追加到报告，最后一次性输出。脚本路径、日志路径在开头定义，方便不同机器复用。写完先在测试机手动跑一遍，确认严格模式下不会被正常的非零返回打断。

### 五项检查：磁盘、内存、负载、inode、关键服务

五项检查各取一个可比较的数值。磁盘看各挂载点使用率；内存看已用占比；负载看 1 分钟负载并和核数有个对照；inode 看文件节点使用率，区别于磁盘空间；关键服务看进程或 systemd 单元是否在运行。每一项超阈值就置告警并写入报告。

```bash
check_disk() {
  local line use
  while read -r line; do
    use=$(echo "$line" | awk '{print $5}' | tr -d '%')
    local mount=$(echo "$line" | awk '{print $6}')
    if [ "$use" -ge "$DISK_USE_WARN" ]; then
      ALERT=1
      add_report "[WARN] 磁盘 $mount 使用率 ${use}% >= ${DISK_USE_WARN}%"
    fi
  done < <(df -P | awk 'NR>1 && $1 !~ /tmpfs|devtmpfs/')
}

check_memory() {
  local total used use
  total=$(free -m | awk '/Mem:/{print $2}')
  used=$(free -m | awk '/Mem:/{print $3}')
  use=$(( used * 100 / total ))
  if [ "$use" -ge "$MEM_USE_WARN" ]; then
    ALERT=1
    add_report "[WARN] 内存使用率 ${use}% >= ${MEM_USE_WARN}%"
  fi
}

check_load() {
  local load1 cores
  load1=$(uptime | awk -F'load average:' '{print $2}' | awk -F',' '{print $1}' | tr -d ' ')
  cores=$(nproc)
  if [ "${load1%.*}" -ge "$LOAD_WARN" ]; then
    ALERT=1
    add_report "[WARN] 1 分钟负载 ${load1}，核数 ${cores}"
  fi
}

check_inode() {
  local line use mount
  while read -r line; do
    use=$(echo "$line" | awk '{print $5}' | tr -d '%')
    mount=$(echo "$line" | awk '{print $6}')
    if [ "$use" -ge "$INODE_USE_WARN" ]; then
      ALERT=1
      add_report "[WARN] inode $mount 使用率 ${use}%"
    fi
  done < <(df -Pi | awk 'NR>1 && $1 !~ /tmpfs|devtmpfs/')
}

check_services() {
  for s in "${CHECK_SERVICES[@]}"; do
    if ! systemctl is-active --quiet "$s"; then
      ALERT=1
      add_report "[WARN] 服务 $s 未运行"
    fi
  done
}
```

取数要保证可移植：`df -P` 保证单行输出不被换行截断，`free` 字段按当前发行版对齐，负载取小数前先转整数比较。服务检查在不同环境可换 `pgrep` 兜底。每一项只输出结论和数值，不堆砌原始命令回显。后续要加检查项，照同一模式写函数并在主流程注册即可。阈值不在函数里写死，便于按机器规格调整。

| 检查项 | 判定指标 | 阈值思路 |
| --- | --- | --- |
| 磁盘 | 各挂载点使用率 | 超 85% 记告警 |
| 内存 | 已用占比 | 超 80% 记告警 |
| 负载 | 1 分钟负载对照核数 | 超阈值记告警 |
| inode | 节点使用率 | 超 80% 记告警 |
| 关键服务 | systemd 活跃状态 | 未运行记告警 |

### 阈值变量与退出码设计

阈值提成开头的变量，而不是散落在判断里，这样巡检标准集中可见，不同机器按规格覆盖。退出码区分三类：全部达标返回 0，有指标超阈值返回 1，脚本自身缺命令、取不到数据等异常返回 2。调用方按退出码决定是否通知，而不是解析文本。

```bash
main() {
  check_disk
  check_memory
  check_load
  check_inode
  check_services

  echo "===== 巡检报告 $(date '+%F %T') ====="
  printf '%s' "$REPORT"
  [ -z "$REPORT" ] && echo "全部检查通过"
  exit "$ALERT"
}

main
```

退出码语义要在脚本注释里写清，避免下游把 1 和 2 混为一谈。阈值告警留有余量，不要卡在刚好用满；临界波动频繁触发告警时，结合连续几次结果判断，而不是单次越限就打扰。脚本异常退出码 2 应单独通知，因为它代表巡检本身不可信，和业务指标告警不是一类。新增检查项时同步约定它影响哪个退出码。

### 输出格式：可进日志与邮件

输出统一带时间戳、机器名、级别和指标，纯文本即可同时满足落盘日志和邮件正文。每行一条结论，级别前缀固定为 `[WARN]` 或 `[OK]`，方便后续 grep 统计。报告头部标机器与时间，尾部给汇总结论。需要更易对接监控时，可再补一段键值或 JSON 输出，但文本报告应始终保留，便于人工查看。

```text
# 输出样例
# ===== 巡检报告 2026-08-29 10:00:01 (host-web-01) =====
# [WARN] 磁盘 /data 使用率 88% >= 85%
# [OK]   内存使用率 42%
# [OK]   服务 sshd 运行中
```

报告落盘按天滚动，保留周期与日志策略一致；告警结果单独发邮件或接告警平台，正常结果记普通日志。输出不要包含敏感信息，命令回显和密钥路径不落报告。多台机器集中巡检时，报告带机器名前缀，便于在汇总侧区分来源。历史报告保留下来才能对比趋势，单次快照看不出容量增长。

### cron 与 systemd timer 两种挂载

定时执行两种常见方式。cron 简单直接，按分钟或小时周期跑，把输出追加到日志文件；systemd timer 与 service 单元配对，适合需要记录上次运行时间、受控启停和统一日志的环境。两种方式都要考虑脚本执行身份、日志路径和退出码处理。

```text
# crontab 示例（每 30 分钟巡检一次）
# */30 * * * * /opt/bin/healthcheck.sh >> /var/log/healthcheck.log 2>&1

# systemd timer 思路
# healthcheck.service 执行脚本
# healthcheck.timer 设定 OnCalendar 与随机延迟
# 日志走 journalctl 按单元查看
```

cron 环境变量不完整，脚本内用到的命令要用全路径或在脚本里补 PATH。定时任务要避免多实例重叠：上一次还没跑完又触发，会造成重复告警，可用锁文件或 timer 的 `Persistent` 配合控制。告警通知在脚本外部接告警系统，脚本只负责输出退出码和报告。上线前手动执行确认权限与路径，再挂定时；定期抽查历史日志，确认任务确实在按周期运行而不是静默失败。

### 本章要点

- 开头启用严格模式，阈值集中定义为变量，函数化各检查项，主流程汇总状态
- 五项检查分别取磁盘、内存、负载、inode、关键服务的可比较数值，超阈值置告警
- 退出码区分正常、指标告警、脚本异常三类，下游按码决定是否通知
- 输出带时间戳、机器名、级别和指标，每行一条，可落日志也可进邮件
- 定时挂载选 cron 或 systemd timer，注意执行身份、全路径命令与避免实例重叠
- 新增检查项沿用同一函数模式，阈值可调，报告保留历史便于对比趋势
