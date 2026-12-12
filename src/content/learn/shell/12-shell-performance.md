---
title: 第 12 章 · 脚本性能与并发：减少子进程，并行有上限（手把手）
module: 进阶篇
summary: 从"一个脚本跑 40 分钟"讲起，用 time 找出热点，按"能不 fork 就不 fork、能内建就内建、能批量就批量"三层优化，再用 xargs -P 与后台 PID 池做有上限的并发，最后用同一份任务对比串行与并行的实测耗时。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky 用 `dnf`，Ubuntu/Debian 用 `apt`；**`time` 的用法不同**：CentOS 7 的最小安装可能没有独立的 `/usr/bin/time`，用 bash 内建 `time` 即可；`bc`、`parallel` 需要额外装。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 |
| --- | --- |
| 系统 | Rocky 9 / Ubuntu 22.04 / CentOS 7 |
| 工具 | `bash` `xargs` `time` `seq`，可选 `parallel` |
| CPU | 至少 2 核（观察并发效果） |

```bash
nproc
# 预期：>=2，记下这个数，后面并发上限参考它

mkdir -p ~/sh-lab/perf && cd ~/sh-lab/perf
```

## 一、先弄懂：Shell 慢的三个真实来源

| 来源 | 表现 | 代价量级 |
| --- | --- | --- |
| 子进程太多 | 循环里 `$(...)`、`grep`、`cat` | 每次 fork ~1ms 起 |
| 循环处理大文件 | `while read` 逐行 | 几十万行就慢 |
| 串行做 I/O | 一个个 ssh/curl | 线性叠加 |

### 关键认知：内建 vs 外部命令

```bash
type -a echo printf test [ [[
# 预期：echo/printf/test/[ 可能是内建或外部；[[ 是关键字（最快）
```

| 写法 | 子进程 | 说明 |
| --- | --- | --- |
| `[[ ... ]]` | 0 | bash 关键字 |
| `[ ... ]` | 0（内建）但更弱 | 不支持正则 |
| `$(cmd)` | 1 | 每次替换都 fork |
| `while read` 管道 | 1 个循环子 shell | 变量改动会丢（管道子 shell） |

## 二、动手 A：先测量，别猜

### 第 1 步：造一个"慢脚本"

```bash
cat > slow.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail
for i in $(seq 1 200); do
  n=$(echo "$i" | grep -c '[0-9]')      # 两次 fork
  m=`cat /etc/hostname | wc -c`          # 两次 fork，且没用上
  printf '%s\n' "$n" >/dev/null
done
EOF
chmod +x slow.sh
time ./slow.sh
# 预期：real 约 1s 以上，具体视机器
```

### 第 2 步：用 strace 数 fork

```bash
strace -f -c -e trace=clone,fork,vfork ./slow.sh 2>&1 | tail -8
# 预期：clone 次数约 800+（每次 $(...) 与管道都算）
```

**`-c` 出汇总表**，看 `calls` 列就知道 fork 有多少。

### 第 3 步：改成零 fork 版本

```bash
cat > fast.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail
for ((i=1;i<=200;i++)); do
  [[ $i =~ [0-9] ]] && n=1 || n=0
  printf '%s\n' "$n" >/dev/null
done
EOF
chmod +x fast.sh
time ./fast.sh
# 预期：real 明显小于 slow.sh
```

```bash
for f in slow.sh fast.sh; do printf '%s ' "$f"; ( time ./$f ) 2>&1 | grep real; done
# 预期：fast.sh 的 real 更小
```

## 三、动手 B：文件处理的正确姿势

### 第 1 步：while read 逐行 vs awk 一次

```bash
seq 1 200000 | awk '{print "line"$1}' > big.txt
wc -l big.txt
# 预期：200000 big.txt

time (while IFS= read -r l; do :; done < big.txt)
# 预期：较慢（数秒级）

time awk '{n++} END{print n}' big.txt
# 预期：明显更快
```

### 第 2 步：避免管道子 shell 丢变量

```bash
count=0
cat big.txt | while IFS= read -r l; do count=$((count+1)); done
echo "管道里 count=$count"
# 预期：count=0 —— 变量在子 shell 里丢了

count=0
while IFS= read -r l; do count=$((count+1)); done < big.txt
echo "重定向 count=$count"
# 预期：count=200000
```

**用 `< file` 重定向而不是 `cat |`**，循环就在当前 shell 里跑。

### 第 3 步：批量替代逐个

```bash
time (for f in $(seq 1 50); do touch "f$f" >/dev/null; done)
time (seq 1 50 | xargs -n 50 touch)
# 预期：后者更快（一次 exec 多个参数）
```

## 四、动手 C：有上限的并发

### 第 1 步：xargs -P（最省事）

```bash
cat > job.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail
sleep 0.3
echo "done $1"
EOF
chmod +x job.sh

time (seq 1 12 | xargs -n1 -P4 ./job.sh)
# 预期：12 个任务、并发 4，real 约 1s（12/4*0.3）
```

```bash
time (seq 1 12 | xargs -n1 -P4 ./job.sh | wc -l)
# 预期：12
```

**`-P` 必须给上限**，`-P0`（不限）会打满机器。

### 第 2 步：PID 池控制并发（需要精细控制时）

```bash
cat > pool.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail
MAX=${MAX:-4}
running=0

for i in $(seq 1 12); do
  ./job.sh "$i" &
  running=$((running+1))
  if (( running >= MAX )); then
    wait -n      # 等任意一个结束
    running=$((running-1))
  fi
done
wait
echo "全部完成，峰值并发 $MAX"
EOF
chmod +x pool.sh
time ./pool.sh
# 预期：real 约 1s，最后打印"全部完成，峰值并发 4"
```

```bash
MAX=2 ./pool.sh
# 预期：real 约 2s（并发越低越慢）
```

**`wait -n` 需要 bash 4.3+**，CentOS 7 的 bash 4.2 **没有**，要用 `jobs -r | wc -l` 轮询：

```bash
# CentOS 7 兼容写法
while (( $(jobs -rp | wc -l) >= MAX )); do sleep 0.1; done
```

### 第 3 步：并发 + 失败处理

```bash
cat > safe-parallel.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail
fail=0
export -f 2>/dev/null || true

run_one() {
  local id=$1
  if [[ $((id % 5)) -eq 0 ]]; then
    echo "FAIL $id" >&2
    return 1
  fi
  echo "OK $id"
}
export -f run_one

seq 1 10 | xargs -n1 -P4 -I{} bash -c 'run_one {}' || fail=1
echo "fail=$fail"
# 预期：两个 FAIL、八个 OK，fail=1
EOF
chmod +x safe-parallel.sh
./safe-parallel.sh
```

### 第 4 步：并发上限怎么定

| 任务类型 | 建议并发 | 理由 |
| --- | --- | --- |
| CPU 密集（压缩/计算） | = 核数 | 超了只增加切换 |
| 网络 I/O（curl/ssh） | 核数 × 4~10 | 等网络时能交错 |
| 磁盘 I/O（大量小文件） | 2~4 | 磁盘寻道是瓶颈 |
| 对端有限流 | 按对方限制 | 超了会被封 |

```bash
nproc; grep -c ^processor /proc/cpuinfo
# 两个数应一致，作为 CPU 密集任务的并发基准
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 脚本运行时间随行数线性涨 | 每行 fork | `strace -c -f` 看 clone |
| 循环里变量不生效 | 管道子 shell | 改 `< file` |
| 并发跑完更慢 | 并发超过瓶颈 | 降 `-P`，看 CPU/IO |
| `wait -n` 报错 | bash 版本低 | `bash --version` |
| xargs 参数被拆错 | 含空格 | `-0` + `find -print0` |
| 内存暴涨 | 把大文件读进变量 | 改流式处理 |

## 六、五个坑

1. **循环里 `$(cmd)` 当免费**
   现象：200 行就 1 秒。
   怎么避免：先 `strace -c` 量化，再换内建。

2. **`cat file | while read` 改不了外层变量**
   现象：计数器永远是 0。
   怎么避免：`while ... done < file`。

3. **`xargs -P0`**
   现象：把机器打满，别人任务被拖死。
   怎么避免：显式给上限，按任务类型定。

4. **CentOS 7 上抄了 `wait -n`**
   现象：`wait: -n: invalid option`。
   怎么避免：`jobs -rp | wc -l` 轮询。

5. **并发任务失败被吞**
   现象：xargs 返回 123 但脚本没检查。
   怎么避免：`|| fail=1` 收集，最后统一返回。

## 七、本章要点与练习

**要点**

- 先测后调：`time` + `strace -c` 定位 fork 热点；
- 内建 `[[ ]]`、C 风格 for、`< file` 重定向是三大提速点；
- 批量 exec（xargs -n）优于逐个调用；
- 并发必须有上限，按 CPU/IO/对端三类分别定；
- 兼容性：CentOS 7 没有 `wait -n`。

**练习**

1. 把 `slow.sh` 改到 fork 次数 < 10，用 strace 证明。
2. 用 200 万行文件对比 `while read` 与 `awk` 的耗时。
3. 用 `xargs -P` 与 PID 池各写一遍同一任务，比较代码量与耗时。
4. 造一个 20% 失败率的任务集，让脚本最后正确返回非 0。
5. 在你的机器上测出"磁盘小文件任务"的最佳并发数并说明依据。
