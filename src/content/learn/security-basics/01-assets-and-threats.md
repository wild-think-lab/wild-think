---
title: 安全不是"装个防火墙"，是先想清楚保护什么（手把手）
module: 入门篇
summary: 从"买了防火墙和堡垒机，还是被拖库"讲起，先讲清资产/威胁/影响三要素与分级方法，再动手用脚本做一份自己的资产清单（含数据分级与责任人），算出每项资产的风险分并排出防护优先级。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 全部为防御视角**：本章只做资产盘点与风险评估，不涉及任何攻击操作；命令在各发行版通用。

| 系统 | Python | 说明 |
| --- | --- | --- |
| Rocky 9/8 | 3.9+ | 推荐 |
| CentOS 7 | `yum install -y python3` | 可用 |
| Ubuntu/Debian | 3.10+ | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 盘点脚本 |
| 一台自己的机器 | 用于盘点 |
| 不需要外网 | 全部本地 |

```bash
python3 -V; mkdir -p ~/cn-lab/sec1 && cd ~/cn-lab/sec1
# 预期：Python 3.9+
```

### 装法与发行版差异（审计 / 防火墙 / 完整性校验）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 审计 | `yum install -y audit`，`systemctl enable --now auditd` | `dnf install -y audit` | `apt install -y auditd`，`systemctl enable --now auditd` | 同 Ubuntu |
| 防火墙 | firewalld：`firewall-cmd --add-port=8080/tcp --permanent` | firewalld 同上 | ufw：`ufw allow 8080/tcp` | nftables：`nft add rule inet filter input tcp dport 8080 accept` |
| 文件完整性 | `yum install -y aide` | `dnf install -y aide` | `apt install -y aide` | 同 Ubuntu |
| 加固检查 | `yum install -y openscap-scanner` | `dnf install -y openscap-scanner` | `apt install -y libopenscap8` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 的 firewalld 版本较老，`--add-rich-rule` 部分语法不支持；Ubuntu 默认没开 ufw，`ufw status` 显示 `inactive` 时要先 `ufw enable`，否则规则不生效。

## 一、先弄懂：三要素与一次分级

### 三要素

| 要素 | 问题 | 例子 |
| --- | --- | --- |
| 资产 | 保护什么 | 数据库、代码、账号、日志 |
| 威胁 | 谁会怎么动它 | 外部扫描、内部误操作、供应链 |
| 影响 | 最坏会怎样 | 数据泄露、业务中断、罚款 |

### 资产分级

| 级别 | 判定 | 例子 |
| --- | --- | --- |
| L4 极敏感 | 泄露即重大合规/舆情 | 用户身份信息、支付数据 |
| L3 敏感 | 泄露影响业务 | 订单、内部文档 |
| L2 内部 | 仅内部可见 | 部署脚本、监控数据 |
| L1 公开 | 可公开 | 官网静态资源 |

### 风险怎么算

```text
风险 = 影响（1–5） × 可能性（1–5）
≥ 16：立即处理
9–15：本季度处理
≤ 8：接受并记录
```

### 先问三个问题

| 问题 | 作用 |
| --- | --- |
| 这东西丢了/被改了，谁最痛？ | 定影响 |
| 谁能合法访问它？ | 定权限边界 |
| 出了事怎么发现？ | 定检测点 |

## 二、动手 A：盘出自己的资产

### 第 1 步：主机侧自动盘点

```bash
cat > inventory.py <<'PY'
import json, os, socket, subprocess, platform

def sh(cmd):
    try:
        return subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=5).stdout.strip()
    except Exception:
        return ''

inv = {
    'host': socket.gethostname(),
    'ip': sh("hostname -I | awk '{print $1}'"),
    'os': platform.platform(),
    'kernel': platform.release(),
    'listening': [],
    'users_with_shell': [],
    'cron_jobs': 0,
    'ssh_key_files': 0,
    'docker_containers': 0,
}

# 监听端口（资产暴露面的第一手资料）
for line in sh('ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null').splitlines()[1:]:
    parts = line.split()
    if len(parts) >= 4:
        inv['listening'].append(parts[3])

# 可登录账号
for line in open('/etc/passwd'):
    f = line.strip().split(':')
    if len(f) >= 7 and f[6] not in ('/sbin/nologin', '/bin/false', '/usr/sbin/nologin'):
        inv['users_with_shell'].append(f[0])

# 定时任务
inv['cron_jobs'] = len([l for l in sh('crontab -l 2>/dev/null').splitlines() if l and not l.startswith('#')])
inv['cron_jobs'] += len(sh('ls /etc/cron.d 2>/dev/null').splitlines())

# SSH 密钥
inv['ssh_key_files'] = len(sh('ls -1 ~/.ssh/*.pub /root/.ssh/*.pub 2>/dev/null').splitlines())
inv['docker_containers'] = len(sh('docker ps -q 2>/dev/null').splitlines())

json.dump(inv, open('inventory.json', 'w'), ensure_ascii=False, indent=1)
print(json.dumps(inv, ensure_ascii=False, indent=1)[:800])
PY
python3 inventory.py
# 预期：输出主机名、监听端口、可登录账号、定时任务数等
```

| 字段 | 为什么重要 |
| --- | --- |
| 监听端口 | 暴露面 |
| 可登录账号 | 攻击面 |
| 定时任务 | 常被忽略的持久化点 |
| SSH 密钥 | 免密通道 |

### 第 2 步：人工补"文档里的资产"

```bash
cat > assets.md <<'MD'
# 资产清单（示例，按你实际改）
| ID | 资产 | 类型 | 位置 | 分级 | 责任人 | 谁能访问 |
| --- | --- | --- | --- | --- | --- | --- |
| A-01 | 用户库 | 数据 | mysql-prod-01 | L4 | 水野亚美 | 订单服务、DBA |
| A-02 | 订单服务 | 应用 | k8s prod | L3 | 火野丽 | 网关 |
| A-03 | 支付密钥 | 凭据 | 密钥管理服务 | L4 | 木野真琴 | 支付服务 |
| A-04 | 监控数据 | 数据 | prometheus | L2 | 爱野美奈子 | 运维 |
| A-05 | 官网静态 | 内容 | CDN | L1 | 土萌萤 | 所有人 |
MD
cat assets.md
# 预期：五项覆盖数据/应用/凭据/监控/公开
```

**关键：没有责任人的资产等于没人管。**

### 第 3 步：把主机盘点与文档清单对齐

```bash
cat > reconcile.py <<'PY'
import json

inv = json.load(open('inventory.json'))
print('主机上监听的端口：', inv['listening'][:8])
print('可登录账号：', inv['users_with_shell'])
print()
print('对齐检查（人工确认）：')
checks = [
    ('每个监听端口是否有对应资产记录', '未登记的端口 = 未知暴露面'),
    ('每个可登录账号是否有责任人', '共享账号 = 无法追责'),
    ('每个 L4 资产是否有加密与审计', '最坏情况的第一道闸'),
    ('每个资产是否有备份', '可用性底线'),
]
for q, why in checks:
    print(f'- [ ] {q}（{why}）')
PY
python3 reconcile.py
# 预期：四项检查，逐条人工确认
```

## 三、动手 B：算风险与排优先级

### 第 1 步：给每项资产打分

```bash
cat > risk.py <<'PY'
import json

assets = [
    {'id': 'A-01', 'name': '用户库', 'impact': 5, 'likelihood': 4, 'why': '公网可达的应用可读它'},
    {'id': 'A-02', 'name': '订单服务', 'impact': 4, 'likelihood': 3, 'why': '对外暴露 API'},
    {'id': 'A-03', 'name': '支付密钥', 'impact': 5, 'likelihood': 2, 'why': '泄露即资金风险'},
    {'id': 'A-04', 'name': '监控数据', 'impact': 2, 'likelihood': 3, 'why': '泄露内部拓扑'},
    {'id': 'A-05', 'name': '官网静态', 'impact': 1, 'likelihood': 2, 'why': '被篡改影响品牌'},
]

for a in assets:
    a['risk'] = a['impact'] * a['likelihood']
    a['level'] = '立即处理' if a['risk'] >= 16 else ('本季度' if a['risk'] >= 9 else '接受并记录')

assets.sort(key=lambda x: -x['risk'])
print(f"{'ID':<6}{'资产':<12}{'影响':>4}{'可能':>4}{'风险':>5}  {'处置'}")
for a in assets:
    print(f"{a['id']:<6}{a['name']:<12}{a['impact']:>4}{a['likelihood']:>4}{a['risk']:>5}  {a['level']}（{a['why']}）")

json.dump(assets, open('risk.json', 'w'), ensure_ascii=False, indent=1)
PY
python3 risk.py
# 预期：用户库与支付密钥排最前
```

| 分数 | 处置 |
| --- | --- |
| ≥16 | 本周内措施 |
| 9–15 | 本季度 |
| ≤8 | 记录并接受 |

### 第 2 步：把高风险项转成具体措施

```bash
cat > measures.md <<'MD'
# 高风险项 → 措施（示例）
## A-01 用户库（风险 20）
- 影响降级：应用侧脱敏，只取必要字段
- 可能性降低：仅内网可达 + 白名单 + 强口令 + 审计
- 检测：异常大批量 SELECT 告警
## A-03 支付密钥（风险 10）
- 存密钥管理服务，应用运行时注入
- 轮换周期 90 天
- 使用审计：谁在什么时候取过
MD
cat measures.md
# 预期：每项都有"降影响/降可能/加检测"三方向
```

### 第 3 步：验证清单是否可执行

| 差的做法 | 好的做法 |
| --- | --- |
| "加强数据库安全" | "只允许 10.0.2.0/24 访问 3306，本周五前生效" |
| "注意密钥管理" | "密钥迁到 KMS，90 天轮换，12-31 前完成" |
| "提升意识" | "季度钓鱼演练，点击率 < 5%" |

```bash
cat > check_action.py <<'PY'
import re
items = [
    '加强数据库安全',
    '只允许 10.0.2.0/24 访问 3306，本周五前生效',
    '注意密钥管理',
    '密钥迁到 KMS，90 天轮换，12-31 前完成',
]
for it in items:
    ok = bool(re.search(r'\d', it)) and any(k in it for k in ('前', '允许', '轮换', '告警'))
    print(('✅' if ok else '❌'), it)
PY
python3 check_action.py
# 预期：含糊项被标 ❌
```

## 四、动手 C：让盘点可持续

### 第 1 步：每月自动重跑

```bash
cat > monthly.sh <<'SH'
#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
python3 inventory.py > /dev/null
echo "盘点完成：$(date '+%F %T')"
echo "监听端口数：$(python3 -c "import json;print(len(json.load(open('inventory.json'))['listening']))")"
echo "可登录账号数：$(python3 -c "import json;print(len(json.load(open('inventory.json'))['users_with_shell']))")"
SH
chmod +x monthly.sh && ./monthly.sh
# 预期：打印本次盘点摘要
```

> 生产环境用 systemd timer 或 cron 每月跑一次，结果推到工单/群里。

### 第 2 步：变更时同步更新

| 事件 | 要更新的资产项 |
| --- | --- |
| 新上线服务 | 新增应用资产 + 端口 |
| 新增第三方依赖 | 供应链条目 |
| 人员离职 | 权限与责任人 |
| 下线服务 | 删除资产 + 关端口 |

```bash
cat > change_rules.md <<'MD'
- 上线检查单加一项：「资产清单已更新，责任人已指定」
- 下线检查单加一项：「端口已关闭，资产已归档」
- 每季度核对：清单 vs 实际扫描，差异必须解释
MD
cat change_rules.md
# 预期：三条规则可直接进流程
```

### 第 3 步：三个常见误区

| 误区 | 纠正 |
| --- | --- |
| 资产清单一次性做完就不管 | 每月重跑 + 变更同步 |
| 只盘服务器不盘数据和凭据 | 数据与密钥才是 L4 |
| 只写技术不写责任人 | 没责任人就没人修 |

```bash
echo "自检：清单里每一项都能说出"谁负责、泄露会怎样、怎么发现"吗？"
# 预期：打印自检问题
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 出事不知道影响范围 | 无资产清单 | 端口 + 数据流 |
| 资产清单与实际不符 | 无定期核对 | 扫描对比 |
| 高风险项长期不修 | 无责任人/无截止 | 责任人列 |
| 安全投入看不出效果 | 无风险排序 | 风险分变化 |
| 新服务绕过管控 | 上线流程缺项 | 检查单 |

## 六、五个坑

1. **从工具开始**
   现象：买了一堆设备，不知道保护谁。
   怎么避免：先盘资产。

2. **只盘机器**
   现象：数据与密钥被忽略。
   怎么避免：按"数据/应用/凭据/账号"四类盘。

3. **风险打分拍脑袋**
   现象：所有项都"高危"。
   怎么避免：影响 × 可能性，附理由。

4. **措施不可验收**
   现象：永远在做。
   怎么避免：带数字、日期、判据。

5. **清单不更新**
   现象：半年后全是错的。
   怎么避免：月度重跑 + 变更同步。

## 七、本章要点与练习

**要点**

- 安全从"保护什么"开始，不是从买设备开始；
- 资产四类：数据、应用、凭据、账号；
- 风险 = 影响 × 可能性，≥16 立即处理；
- 每项资产必须有责任人；
- 清单要月度重跑并与变更流程绑定。

**练习**

1. 用 `inventory.py` 盘出你机器的监听端口，逐个说明用途。
2. 给 `assets.md` 补 5 项你实际负责的资产并分级。
3. 用 `risk.py` 给你的资产打分并排序。
4. 把风险最高的一项写成"带数字与日期"的措施。
5. 设计一张"上线前资产检查"清单（5 项）。
