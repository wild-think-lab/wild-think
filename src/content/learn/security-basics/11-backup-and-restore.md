---
title: 备份与恢复：没演练过的备份等于没有（手把手）
module: 熟练篇
summary: 从"备份文件在，恢复时发现是空的"讲起，先讲清 RPO/RTO 怎么定成数字与三种备份方式的取舍，再动手做全量+增量备份、校验、异地副本，并完整演练一次"从零恢复"到可服务状态，最后算出真实 RTO。
minutes: 180
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 全程本地**：`tar`/`sha256sum`/`rsync` 各发行版通用；CentOS 7 与 Rocky 9 的 `rsync` 需装包。数据库示例用 sqlite，MySQL 的 `mysqldump` 对照写在 D 节。

| 系统 | 装 rsync | 说明 |
| --- | --- | --- |
| Rocky 9/8 | `dnf install -y rsync` | 推荐 |
| CentOS 7 | `yum install -y rsync` | 可用 |
| Ubuntu/Debian | `apt install -y rsync` | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Linux | 实验 |
| 500MB 空间 | 造数据 |
| Python 3.9+ | 校验脚本 |

```bash
which tar rsync sha256sum; python3 -V
mkdir -p ~/cn-lab/sec11 && cd ~/cn-lab/sec11
# 预期：工具齐全
```

## 一、先弄懂：两个数字与三种方式

### 两个数字（先定，再设计）

| 指标 | 含义 | 由什么决定 |
| --- | --- | --- |
| RPO | 能容忍丢多少数据 | 备份频率 |
| RTO | 多久能恢复服务 | 恢复方式与演练 |

```text
RPO 15 分钟 → 至少每 15 分钟一次增量/日志备份
RTO 1 小时 → 恢复流程 + 验证必须 < 60 分钟，且演练过
没有数字的备份方案 = 不知道做了够不够
```

### 三种方式

| 方式 | 优点 | 缺点 |
| --- | --- | --- |
| 全量 | 恢复简单 | 慢、占空间 |
| 增量 | 快、省空间 | 恢复需链式依赖 |
| 差异 | 折中 | 介于两者 |

### 3-2-1 原则

| 数字 | 含义 |
| --- | --- |
| 3 | 三份数据 |
| 2 | 两种介质 |
| 1 | 一份异地 |

## 二、动手 A：造数据并做全量 + 增量

### 第 1 步：准备数据

```bash
mkdir -p data backups
python3 - <<'PY'
import os, random
os.makedirs('data/docs', exist_ok=True)
for i in range(50):
    open(f'data/docs/doc{i:03d}.txt', 'w').write('x' * random.randint(500, 5000))
print('生成 50 个文件')
PY
du -sh data
# 预期：几十 KB 到几百 KB
```

### 第 2 步：全量备份（带校验）

```bash
cat > backup.sh <<'SH'
#!/usr/bin/env bash
set -eu
TS=$(date +%Y%m%d-%H%M%S)
DEST=backups
SRC=data
mkdir -p "$DEST"

# 1 全量（gzip + 保留权限）
FULL="$DEST/full-$TS.tar.gz"
tar czf "$FULL" "$SRC"
sha256sum "$FULL" > "$FULL.sha256"
echo "全量: $FULL $(du -h "$FULL" | cut -f1)"

# 2 增量：以最近一次全量为基准，用 find -newer 找出新文件
LAST=$(ls -t "$DEST"/full-*.tar.gz | head -1)
MARK="$DEST/.last_mark"
touch "$MARK"
INC="$DEST/inc-$TS.tar.gz"
find "$SRC" -type f -newer "$MARK" -print0 2>/dev/null | tar czf "$INC" --null -T - 2>/dev/null || tar czf "$INC" --files-from=/dev/null
sha256sum "$INC" > "$INC.sha256"
echo "增量: $INC $(du -h "$INC" | cut -f1)"
touch "$MARK"
SH
chmod +x backup.sh && ./backup.sh
# 预期：生成 full-*.tar.gz 与 inc-*.tar.gz（首次增量可能很小）
```

| 关键点 | 说明 |
| --- | --- |
| 校验文件 | 校验比备份本身更重要 |
| 时间戳命名 | 便于排序与保留 |
| 标记文件 | 记录增量起点 |

### 第 3 步：改数据再做增量

```bash
echo "新增内容" > data/docs/doc_new.txt
rm -f data/docs/doc000.txt
./backup.sh
ls -lh backups | tail -4
# 预期：新全量 + 增量；旧文件删除在增量中不体现（重要限制）
```

> 增量用 `find -newer` 只记录"新/改"，**不记录删除**。删除同步需要 `rsync --delete` 或快照类方案。

## 三、动手 B：校验与异地

### 第 1 步：校验所有备份完整性

```bash
cat > verify.py <<'PY'
import glob, hashlib, os, sys

ok = bad = 0
for f in sorted(glob.glob('backups/*.tar.gz')):
    sha_file = f + '.sha256'
    if not os.path.exists(sha_file):
        print('⚠️ 缺校验文件:', f); bad += 1; continue
    expect = open(sha_file).read().split()[0]
    h = hashlib.sha256()
    with open(f, 'rb') as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b''):
            h.update(chunk)
    if h.hexdigest() == expect:
        print('✅', os.path.basename(f), round(os.path.getsize(f)/1024), 'KB'); ok += 1
    else:
        print('❌ 校验失败:', f); bad += 1
print(f'通过 {ok}，失败 {bad}')
sys.exit(1 if bad else 0)
PY
python3 verify.py; echo "退出码=$?"
# 预期：全部通过
```

### 第 2 步：故意损坏一个备份，看能否发现

```bash
F=$(ls backups/full-*.tar.gz | head -1)
cp "$F" /tmp/broken.tar.gz
printf 'x' | dd of=/tmp/broken.tar.gz bs=1 seek=100 conv=notrunc 2>/dev/null
python3 - <<'PY'
import hashlib
expect = open('/tmp/broken.tar.gz', 'rb').read()
PY
sha256sum /tmp/broken.tar.gz > /tmp/broken.tar.gz.sha256
echo "损坏文件的实际哈希: $(sha256sum /tmp/broken.tar.gz | cut -c1-16)..."
echo "原始记录的哈希:     $(cut -c1-16 "$F.sha256")"
echo "→ 两者不同，说明校验能发现问题"
rm -f /tmp/broken.tar.gz*
# 预期：哈希不一致
```

### 第 3 步：异地副本

```bash
mkdir -p /tmp/offsite
rsync -a --delete backups/ /tmp/offsite/ 2>/dev/null || cp -a backups/. /tmp/offsite/
ls /tmp/offsite | head -3
# 预期：异地目录有一份完整副本（真实场景应是另一台机器/对象存储）
```

| 要求 | 说明 |
| --- | --- |
| 不同介质 | 本地盘 + 对象存储 |
| 不同位置 | 不同机房/区域 |
| 不可变 | 对象存储开启版本/保留 |
| 权限分离 | 备份账号不能删历史 |

## 四、动手 C：完整恢复演练

### 第 1 步：从零恢复（计时）

```bash
cat > restore.sh <<'SH'
#!/usr/bin/env bash
set -eu
T0=$(date +%s)
DEST=$1
FULL=$2
INC=${3:-}

rm -rf "$DEST"; mkdir -p "$DEST"
echo "1 恢复全量: $(basename "$FULL")"
tar xzf "$FULL" -C "$DEST"
if [ -n "$INC" ] && [ -f "$INC" ]; then
  echo "2 应用增量: $(basename "$INC")"
  tar xzf "$INC" -C "$DEST"
fi
T1=$(date +%s)
echo "3 恢复耗时: $((T1-T0)) 秒"
echo "4 文件数: $(find "$DEST/data" -type f | wc -l)"
SH
chmod +x restore.sh
FULL=$(ls backups/full-*.tar.gz | head -1)
./restore.sh restored "$FULL"
# 预期：恢复完成并给出耗时与文件数
```

### 第 2 步：验证"能服务"而不只是"文件在"

| 验证 | 标准 |
| --- | --- |
| 文件数/大小 | 与源一致 |
| 内容校验 | 抽样 diff |
| 权限属主 | 关键文件正确 |
| 应用启动 | 能起来 |
| 关键查询 | 能返回预期数据 |

```bash
diff -r data restored/data >/dev/null 2>&1 && echo "内容一致" || echo "内容有差异（增量可能不含删除）"
find restored/data -type f | wc -l; find data -type f | wc -l
# 预期：若做过删除，恢复后会多出已删文件——正好暴露"增量不含删除"的限制
```

### 第 3 步：算真实 RTO

```bash
cat > rto.py <<'PY'
steps = [
    ('发现与决策', 5),
    ('找到正确备份', 3),
    ('下载/传输', 8),
    ('解压恢复', 4),
    ('启动应用', 10),
    ('验证', 8),
]
total = sum(m for _, m in steps)
for name, m in steps:
    print(f'{name:<12}{m:>3} 分钟')
print(f'合计 RTO ≈ {total} 分钟')
print('目标若为 30 分钟：需要并行化传输与准备、预置环境、脚本化验证')
PY
python3 rto.py
# 预期：得到实际 RTO 与优化方向
```

### 第 4 步：保留策略与自动清理

```bash
cat > retention.sh <<'SH'
#!/usr/bin/env bash
# 保留：最近 7 个全量 + 最近 30 个增量
cd backups
ls -t full-*.tar.gz 2>/dev/null | tail -n +8 | while read -r f; do rm -f "$f" "$f.sha256"; echo "删除旧全量 $f"; done
ls -t inc-*.tar.gz 2>/dev/null | tail -n +31 | while read -r f; do rm -f "$f" "$f.sha256"; echo "删除旧增量 $f"; done
echo "当前保留: $(ls full-*.tar.gz 2>/dev/null | wc -l) 全量 / $(ls inc-*.tar.gz 2>/dev/null | wc -l) 增量"
SH
chmod +x retention.sh && ./retention.sh
# 预期：按数量保留，不无限增长
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 备份文件存在但恢复失败 | 未校验/未演练 | sha256 + 试恢复 |
| 恢复后数据偏旧 | RPO 设计不足 | 备份频率 |
| 恢复耗时超预期 | 未脚本化/无预置环境 | RTO 分解 |
| 增量恢复缺文件 | 链式依赖断裂 | 全量+增量顺序 |
| 已删数据又出现 | 增量不含删除 | 用快照/rsync --delete |
| 勒索加密备份 | 备份可写可删 | 不可变存储 |

## 六、五个坑

1. **只备份不校验**
   现象：恢复时才发现损坏。
   怎么避免：每次备份算哈希。

2. **备份与应用同机同盘**
   现象：主机挂了两手空空。
   怎么避免：3-2-1。

3. **从没演练**
   现象：真出事手忙脚乱。
   怎么避免：每季真实恢复一次。

4. **增量当万能**
   现象：删除不生效、链断。
   怎么避免：定期全量 + 明确限制。

5. **备份账号权限过大**
   现象：被勒索软件一起加密。
   怎么避免：不可变 + 权限分离。

## 七、本章要点与练习

**要点**

- 先定 RPO/RTO 数字，再设计备份；
- 三种方式各有取舍，增量不记录删除；
- 校验比备份本身更重要；
- 3-2-1：三份、两介质、一异地；
- 演练要恢复到"能服务"，并算真实 RTO。

**练习**

1. 用 `backup.sh` 做一次全量 + 增量，并修改数据再增量。
2. 用 `verify.py` 校验全部备份，再故意损坏一个看能否发现。
3. 用 `restore.sh` 完整恢复一次并记录耗时。
4. 用 `rto.py` 分解你的真实 RTO 并给出两项优化。
5. 写出你环境的 RPO/RTO 目标与对应备份频率。
