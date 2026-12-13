---
title: 网络自动化：配置模板与批量变更（手把手）
module: 进阶篇
summary: 从模板与清单起步，讲清变更前备份、diff 审核、灰度执行与失败回滚。本章用 Python 标准库做一套"清单 + 模板 + diff + 灰度"的最小流水线，并对本地假设备批量生成与校验配置。
minutes: 200
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 不需要真设备**：本章用 Python 生成配置并模拟下发，设备侧只给出 SSH/NETCONF 的对接方式。**不需要 Docker，不需要 Ansible**（可选对照）。

| 系统 | Python 3 | ansible（可选） | 说明 |
| --- | --- | --- | --- |
| Rocky 9/8 | 自带 | `dnf install -y ansible-core` | 推荐 |
| CentOS 7 | `python3` | `yum install -y ansible` | 已 EOL |
| Ubuntu/Debian | 自带 | `apt install -y ansible-core` | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 全流程 |
| 一份设备清单 | CSV/JSON |
| 备份目录 | 变更前快照 |

```bash
python3 -V; command -v ansible-playbook 2>/dev/null || echo "可选：未装 ansible，本章脚本足够完成"
mkdir -p ~/cn-lab/net12/{templates,inventory,backup,out} && cd ~/cn-lab/net12
# 预期：目录就绪
```

## 一、先弄懂：自动化的四条铁律

### 为什么"批量变更"最容易出事故

| 事故 | 原因 |
| --- | --- |
| 全网同时不可达 | 没有灰度，一次改全部 |
| 改错 VLAN 全断 | 没有 diff 审核 |
| 回不去 | 没有备份 |
| 有人手改过 | 配置漂移未纳管 |

### 四条铁律

```text
1 清单是唯一事实来源（不靠人记）
2 模板生成，不手写逐台配置
3 变更前必备份，变更后必 diff
4 先 1 台灰度 → 观察 → 再全量；随时能回滚
```

### 流水线五步

| 步 | 动作 | 产物 |
| --- | --- | --- |
| 1 | 读清单 | 目标列表 |
| 2 | 渲染模板 | 每台配置 |
| 3 | 与现网 diff | 变更预览 |
| 4 | 灰度下发 1 台 + 验证 | 灰度结果 |
| 5 | 全量 + 归档 | 变更记录 |

## 二、动手 A：清单与模板

### 第 1 步：写设备清单

```bash
cat > inventory/devices.csv <<'CSV'
hostname,mgmt_ip,role,vlan_ids,site
BJ-ACC01,10.20.40.11,access,10;20;50,BJ
BJ-ACC02,10.20.40.12,access,10;20;50,BJ
BJ-ACC03,10.20.40.13,access,10;30,BJ
BJ-CORE01,10.20.40.1,core,10;20;30;40;50,BJ
CSV
cat inventory/devices.csv
# 预期：四台设备，VLAN 用分号分隔
```

### 第 2 步：写配置模板

```bash
cat > templates/switch.cfg.j2 <<'TPL'
! {{ hostname }} @ {{ site }}  role={{ role }}
hostname {{ hostname }}
!
vlan {% for v in vlans %}{{ v }}{% if not loop.last %},{% endif %}{% endfor %}
!
{% for v in vlans %}
interface Vlan{{ v }}
 description {{ role }}-vlan{{ v }}
 ip address 10.20.{{ v }}.1 255.255.255.0
 no shutdown
{% endfor %}
!
interface range GigabitEthernet1/0/1-24
 switchport mode access
 spanning-tree portfast
!
ip default-gateway 10.20.40.254
snmp-server host 10.20.40.200 version 2c {{ snmp_ro }}
!
end
TPL
cat templates/switch.cfg.j2 | head -12
# 预期：占位符 hostname/site/role/vlans/snmp_ro
```

> 若不想用 Jinja2，下面用 `str.format` 的等价实现，零依赖。

### 第 3 步：零依赖渲染

```bash
cat > render.py <<'PY'
import csv, os

TPL = """! {hostname} @ {site}  role={role}
hostname {hostname}
!
vlan {vlan_list}
!
{vlan_blocks}!
ip default-gateway 10.20.40.254
snmp-server host 10.20.40.200 version 2c {snmp_ro}
!
end
"""

def block(role, v):
    return (f"interface Vlan{v}\n description {role}-vlan{v}\n"
            f" ip address 10.20.{v}.1 255.255.255.0\n no shutdown\n!\n")

rows = list(csv.DictReader(open('inventory/devices.csv')))
os.makedirs('out', exist_ok=True)
for r in rows:
    vlans = [x for x in r['vlan_ids'].split(';') if x]
    cfg = TPL.format(
        hostname=r['hostname'], site=r['site'], role=r['role'],
        vlan_list=','.join(vlans),
        vlan_blocks=''.join(block(r['role'], v) for v in vlans),
        snmp_ro='ReadOnly2026',
    )
    path = f"out/{r['hostname']}.cfg"
    open(path, 'w').write(cfg)
    print(f"生成 {path}  ({len(cfg.splitlines())} 行, VLAN {vlans})")
PY
python3 render.py
# 预期：四份配置，行数合理
```

| 校验 | 标准 |
| --- | --- |
| 每台都有 hostname | 与清单一致 |
| VLAN 数量 | 与清单一致 |
| 无空占位符 | 不含 `{` `}` |
| 行尾统一 | 无混用 CRLF |

### 第 4 步：渲染后自检

```bash
cat > lint_cfg.py <<'PY'
import glob, re, sys

bad = 0
for f in sorted(glob.glob('out/*.cfg')):
    txt = open(f).read()
    problems = []
    if '{' in txt or '}' in txt:
        problems.append('存在未替换占位符')
    if 'hostname' not in txt:
        problems.append('缺 hostname')
    if txt.count('interface Vlan') == 0:
        problems.append('无 VLAN 接口')
    if '\r' in txt:
        problems.append('含 CRLF')
    if not txt.rstrip().endswith('end'):
        problems.append('未以 end 结尾')
    if problems:
        bad += 1
        print('❌', f, problems)
    else:
        print('✅', f)
sys.exit(1 if bad else 0)
PY
python3 lint_cfg.py; echo "退出码=$?"
# 预期：全部 ✅
```

## 三、动手 B：diff 与灰度

### 第 1 步：变更前备份

```bash
cat > backup.sh <<'SH'
#!/usr/bin/env bash
set -eu
TS=$(date +%Y%m%d-%H%M%S)
mkdir -p backup/$TS
for f in out/*.cfg; do
  b=$(basename "$f")
  if [ -f "backup/latest/$b" ]; then
    cp "backup/latest/$b" "backup/$TS/$b"
  fi
done
mkdir -p backup/latest
cp out/*.cfg backup/latest/
echo "备份完成: backup/$TS（$(ls backup/$TS 2>/dev/null | wc -l) 个文件）"
SH
chmod +x backup.sh && ./backup.sh
# 预期：首次执行备份 0 个（无上一版），latest 更新
```

### 第 2 步：diff 生成变更预览

```bash
cat > diffcfg.py <<'PY'
import glob, os, subprocess

changed = 0
for f in sorted(glob.glob('out/*.cfg')):
    b = os.path.basename(f)
    old = os.path.join('backup', 'latest', b)
    if not os.path.exists(old):
        print(f'[{b}] 新增（无上一版）'); changed += 1; continue
    r = subprocess.run(['diff', '-u', old, f], capture_output=True, text=True)
    if r.stdout:
        print(f'=== {b} ===')
        print('\n'.join(r.stdout.splitlines()[:12]))
        changed += 1
    else:
        print(f'[{b}] 无变化')
print(f'\n共 {changed} 台有变更')
PY
python3 diffcfg.py
# 预期：首次全部"新增"
```

### 第 3 步：改一处清单制造变更

```bash
sed -i 's/BJ-ACC03,10.20.40.13,access,10;30,BJ/BJ-ACC03,10.20.40.13,access,10;30;50,BJ/' inventory/devices.csv
grep ACC03 inventory/devices.csv
python3 render.py >/dev/null
./backup.sh >/dev/null 2>&1 || true
python3 diffcfg.py
# 预期：只有 BJ-ACC03 显示新增 VLAN50 的变更
```

| 审核项 | 说明 |
| --- | --- |
| 变更台数 | 是否与预期一致 |
| 变更内容 | 只动了该动的 |
| 风险行 | 是否涉及管理口/默认路由 |

### 第 4 步：灰度执行（1 台）

```bash
cat > apply.sh <<'SH'
#!/usr/bin/env bash
# 用法: ./apply.sh <hostname> [--dry-run]
set -eu
H=${1:?需要主机名}
MODE=${2:---dry-run}
CFG="out/$H.cfg"
[ -f "$CFG" ] || { echo "无配置: $CFG"; exit 2; }

echo "== 目标 $H =="
python3 - "$CFG" <<'PY'
import sys, re
txt = open(sys.argv[1]).read()
# 危险行检查
risky = [l for l in txt.splitlines() if re.search(r'(shutdown|no ip route|default-gateway)', l) and 'no shutdown' not in l]
print('危险行:', risky or '无')
PY

if [ "$MODE" = "--dry-run" ]; then
  echo "[dry-run] 将下发 $(wc -l < "$CFG") 行到 $H"
  exit 0
fi
echo "[apply] 下发中...（真实环境用 ssh/scp 或 NETCONF）"
# ssh admin@<mgmt_ip> < "$CFG"
echo "[apply] 完成，请立即验证：接口、VLAN、管理可达"
SH
chmod +x apply.sh
./apply.sh BJ-ACC03
# 预期：dry-run 给出行数与危险行检查
```

### 第 5 步：灰度验证四项

| 验证 | 命令（真机） |
| --- | --- |
| 管理可达 | `ping mgmt_ip` |
| 接口 up | `show ip int brief` |
| VLAN 生效 | `show vlan brief` |
| 业务通 | 从终端 ping 网关 |

```bash
cat > verify.md <<'MD'
# 灰度验证清单（1 台）
- [ ] 管理 IP 仍可达（5 分钟内不掉）
- [ ] 关键上联口 up
- [ ] 新 VLAN 已创建并 active
- [ ] 接入终端能拿到地址
- [ ] 日志无异常重启/告警
未通过 → 立即回滚（下发 backup/latest/<host>.cfg）
MD
cat verify.md
# 预期：五项
```

## 四、动手 C：全量与回滚

### 第 1 步：全量编排

```bash
cat > rollout.sh <<'SH'
#!/usr/bin/env bash
set -eu
echo "== 阶段 1：灰度 1 台 =="
FIRST=$(tail -n +2 inventory/devices.csv | head -1 | cut -d, -f1)
./apply.sh "$FIRST" --dry-run

echo "== 阶段 2：等待人工确认（生产中此处暂停）=="
echo "== 阶段 3：其余设备 =="
tail -n +2 inventory/devices.csv | cut -d, -f1 | tail -n +2 | while read -r h; do
  echo "  → $h"
done
echo "== 阶段 4：归档变更记录 =="
TS=$(date +%Y%m%d-%H%M%S)
mkdir -p "backup/changes"
{ echo "time=$TS"; echo "devices=$(tail -n +2 inventory/devices.csv | wc -l)"; } > "backup/changes/$TS.log"
cat "backup/changes/$TS.log"
SH
chmod +x rollout.sh && ./rollout.sh
# 预期：四阶段清晰，灰度在前
```

### 第 2 步：回滚脚本

```bash
cat > rollback.sh <<'SH'
#!/usr/bin/env bash
set -eu
H=${1:?需要主机名}
TS=${2:-latest}
SRC="backup/$TS/$H.cfg"
[ -f "$SRC" ] || { echo "无备份: $SRC"; exit 2; }
echo "回滚 $H ← $SRC （$(wc -l < "$SRC") 行）"
# ssh admin@<mgmt_ip> < "$SRC"
echo "请验证：管理可达、关键口 up"
SH
chmod +x rollback.sh && ./rollback.sh BJ-ACC03
# 预期：能找到备份并提示
```

### 第 3 步：配置漂移检测

```bash
cat > drift.py <<'PY'
import glob, os, subprocess

drift = []
for f in sorted(glob.glob('out/*.cfg')):
    b = os.path.basename(f)
    base = os.path.join('backup', 'latest', b)
    if not os.path.exists(base):
        continue
    if subprocess.run(['diff', '-q', base, f], capture_output=True).returncode != 0:
        drift.append(b)

print('与模板不一致（疑似漂移）:', drift or '无')
print('建议：漂移设备先纳管再改，不要直接覆盖')
PY
python3 drift.py
# 预期：列出与基线不一致的设备
```

### 第 4 步：安全五条（生产必须）

```bash
cat > rules.md <<'MD'
1 管理通道独立于业务（带外或独立 VLAN）
2 每次变更前备份，且备份可下发（语法合法）
3 变更窗口 + 双人复核 + 灰度
4 危险命令黑名单：`no ip route`、`shutdown` 上联口、`write erase`
5 失败即回滚，不现场调试
MD
cat rules.md
# 预期：五条
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 全网同时断 | 无灰度 | `rollout.sh` 阶段 |
| 改错 VLAN | 未 diff 审核 | `diffcfg.py` |
| 回不去 | 无备份/备份非法 | `backup.sh` + lint |
| 有人手改过 | 配置漂移 | `drift.py` |
| 下发一半失败 | 无事务/无回滚 | 灰度 + 回滚脚本 |
| 配置生成报错 | 清单字段缺失 | `lint_cfg.py` |

## 六、五个坑

1. **直接全量下发**
   现象：一个错全网断。
   怎么避免：1 台灰度。

2. **不备份就改**
   现象：回不去。
   怎么避免：改前必备份 + 验证可用。

3. **模板里留占位符**
   现象：设备收到 `{vlan}`。
   怎么避免：lint 检查。

4. **清单和现网两张皮**
   现象：自动化和实际不一致。
   怎么避免：定期采集回写 + 漂移检测。

5. **一次改多个变量**
   现象：出问题无法定位。
   怎么避免：一次一个变更类型。

## 七、本章要点与练习

**要点**

- 清单是唯一事实来源，模板生成不手写；
- 变更前备份、变更后 diff、1 台灰度；
- 渲染后必须 lint（占位符/行尾/结尾）；
- 危险命令要有黑名单；
- 漂移检测让自动化可信。

**练习**

1. 用 `render.py` 给 5 台设备生成配置并 lint 通过。
2. 改清单让一台新增 VLAN，用 `diffcfg.py` 只看到这一台的变化。
3. 用 `apply.sh` 做一次 dry-run，指出危险行检查的作用。
4. 写一条你的"危险命令黑名单"。
5. 用 `drift.py` 检测一次漂移并说明处置顺序。
