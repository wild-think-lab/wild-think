---
title: 数据安全：分级、脱敏、导出与留存（手把手）
module: 进阶篇
summary: 从"运营随手导出一个全量用户表发群里"讲起，先讲清数据分四级与四道闸（采集最小化、存储加密、使用脱敏、导出审批），再动手实现一个脱敏函数库 + 导出审批清单 + 留存到期自动清理脚本，并验证脱敏前后可用性。
minutes: 170
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 不需要数据库**：全章 Python 标准库 + 本地文件，`openssl` 用于演示加密，各发行版自带。

| 系统 | openssl | 说明 |
| --- | --- | --- |
| Rocky 9/8 | 自带 | 推荐 |
| CentOS 7 | 自带 | 可用 |
| Ubuntu/Debian | 自带 | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 脱敏脚本 |
| 无外网 | 全部本地 |

```bash
python3 -V; openssl version
mkdir -p ~/cn-lab/sec10 && cd ~/cn-lab/sec10
# 预期：Python 3.9+；openssl 版本
```

### 装法与发行版差异（审计 / 防火墙 / 完整性校验）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 审计 | `yum install -y audit`，`systemctl enable --now auditd` | `dnf install -y audit` | `apt install -y auditd`，`systemctl enable --now auditd` | 同 Ubuntu |
| 防火墙 | firewalld：`firewall-cmd --add-port=8080/tcp --permanent` | firewalld 同上 | ufw：`ufw allow 8080/tcp` | nftables：`nft add rule inet filter input tcp dport 8080 accept` |
| 文件完整性 | `yum install -y aide` | `dnf install -y aide` | `apt install -y aide` | 同 Ubuntu |
| 加固检查 | `yum install -y openscap-scanner` | `dnf install -y openscap-scanner` | `apt install -y libopenscap8` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 的 firewalld 版本较老，`--add-rich-rule` 部分语法不支持；Ubuntu 默认没开 ufw，`ufw status` 显示 `inactive` 时要先 `ufw enable`，否则规则不生效。

## 一、先弄懂：四级与四道闸

### 四级（与资产分级对齐）

| 级别 | 例子 | 要求 |
| --- | --- | --- |
| L4 个人敏感 | 身份证、银行卡、精确定位、生物特征 | 加密存储 + 严格审批 + 审计 |
| L3 个人一般 | 手机号、邮箱、地址 | 脱敏展示 + 授权访问 |
| L2 业务数据 | 订单、库存 | 内部可见 + 审计 |
| L1 公开 | 商品描述 | 无限制 |

### 四道闸

| 闸 | 问题 | 手段 |
| --- | --- | --- |
| 采集 | 真的需要这个字段吗 | 最小化 |
| 存储 | 明文躺着吗 | 加密/令牌化 |
| 使用 | 谁能看到明文 | 脱敏 + 权限 |
| 流出 | 导出/共享给谁 | 审批 + 水印 + 审计 |

### 三条合规底线

```text
1 目的限定：收集时说的用途，不能拿去干别的
2 最小必要：能不用就不用，能不存就不存
3 可删除：用户要求删除时，能定位并删干净（含备份策略）
```

## 二、动手 A：分类与最小化

### 第 1 步：给字段打标

```bash
cat > fields.py <<'PY'
import json

fields = [
    {'name': 'user_id', 'level': 'L2', 'need': True},
    {'name': 'nickname', 'level': 'L1', 'need': True},
    {'name': 'phone', 'level': 'L3', 'need': True},
    {'name': 'id_card', 'level': 'L4', 'need': False, 'why': '业务不需要实名，删除采集'},
    {'name': 'address', 'level': 'L3', 'need': True},
    {'name': 'gps', 'level': 'L4', 'need': False, 'why': '仅城市级需求，改为城市字段'},
    {'name': 'order_amount', 'level': 'L2', 'need': True},
]

for f in fields:
    flag = '' if f['need'] else f" ← 建议不采集（{f.get('why','')}）"
    print(f"{f['name']:<14}{f['level']:<4}{'采集' if f['need'] else '不采集'}{flag}")

json.dump(fields, open('fields.json', 'w'), ensure_ascii=False, indent=1)
PY
python3 fields.py
# 预期：身份证与 GPS 被标为"不采集"
```

| 判断 | 做法 |
| --- | --- |
| 业务不需要 | 不采集 |
| 只需粗粒度 | 存城市而非坐标 |
| 只需校验 | 存哈希/后四位 |

### 第 2 步：能推导就别存

| 原始 | 替代 |
| --- | --- |
| 身份证号 | 哈希 + 后四位 |
| 精确地址 | 城市 + 区 |
| 出生日期 | 年龄段 |
| 手机号 | 哈希（用于匹配）+ 掩码（用于展示） |

```bash
cat > derive.py <<'PY'
import hashlib

def tokenize(v, salt='cn-lab-salt'):
    return hashlib.sha256((salt + v).encode()).hexdigest()[:16]

for v in ('13800000002', '110101199001011234'):
    print(f'{v[:6]}... → token {tokenize(v)}')
print('说明：token 可用于等值匹配（同一手机号得到同一 token），但无法反推原文')
PY
python3 derive.py
# 预期：同值同 token，无法还原
```

## 三、动手 B：脱敏函数库

### 第 1 步：实现五类脱敏

```bash
cat > mask.py <<'PY'
import re, hashlib

def mask_phone(v):
    return v[:3] + '****' + v[-4:] if len(v) >= 7 else '***'

def mask_id(v):
    return v[:4] + '*' * (len(v) - 8) + v[-4:] if len(v) >= 8 else '***'

def mask_email(v):
    name, _, domain = v.partition('@')
    return (name[:2] + '***@' + domain) if domain else '***'

def mask_name(v):
    return v[0] + '*' * (len(v) - 1) if len(v) > 1 else v

def mask_addr(v):
    return re.sub(r'\d+', '*', v)

def mask_dict(d, rules):
    out = dict(d)
    for k, fn in rules.items():
        if k in out and out[k] is not None:
            out[k] = fn(str(out[k]))
    return out

RULES = {'phone': mask_phone, 'id_card': mask_id, 'email': mask_email,
         'name': mask_name, 'address': mask_addr}

if __name__ == '__main__':
    row = {'name': '水野亚美', 'phone': '13800000002', 'id_card': '110101199001011234',
           'email': 'ami@example.com', 'address': '北京市朝阳区建国路 88 号 3 单元'}
    print('原始:', row)
    print('脱敏:', mask_dict(row, RULES))
PY
python3 mask.py
# 预期：手机/证件/邮箱/姓名/地址均被掩码
```

| 类型 | 保留 | 掩码 |
| --- | --- | --- |
| 手机 | 前 3 后 4 | 中间 |
| 身份证 | 前 4 后 4 | 中间 |
| 邮箱 | 前 2 字符 + 域名 | 用户名 |
| 姓名 | 首字 | 其余 |
| 地址 | 结构 | 门牌号 |

### 第 2 步：验证"可用性没被破坏"

```bash
cat > verify_mask.py <<'PY'
from mask import mask_dict, RULES

rows = [
    {'name': '水冰月', 'phone': '13900000001', 'id_card': '110101199501011111'},
    {'name': '火野丽', 'phone': '13700000003', 'id_card': '110101199702022222'},
]
masked = [mask_dict(r, RULES) for r in rows]

print('脱敏后仍可按手机号后 4 位区分:',
      len({m['phone'][-4:] for m in masked}) == len(masked))
print('原文不再出现:', all(r['phone'] not in str(m) for r, m in zip(rows, masked)))
print('样例:', masked[0])
PY
python3 verify_mask.py
# 预期：可区分、无原文残留
```

### 第 3 步：日志与导出也要脱敏

| 场景 | 做法 |
| --- | --- |
| 应用日志 | 统一脱敏函数，禁止直接打印对象 |
| 导出 CSV | 默认脱敏列，需要明文走审批 |
| 测试数据 | 用生成器造，不用生产数据 |
| 截图/报表 | 掩码后再发 |

```bash
cat > safe_log.py <<'PY'
import logging, json
from mask import mask_dict, RULES

class MaskFilter(logging.Filter):
    def filter(self, record):
        msg = record.getMessage()
        if msg.startswith('{'):
            try:
                d = json.loads(msg)
                record.msg = json.dumps(mask_dict(d, RULES), ensure_ascii=False)
                record.args = ()
            except Exception:
                pass
        return True

log = logging.getLogger('app')
h = logging.StreamHandler(); h.addFilter(MaskFilter())
log.addHandler(h); log.setLevel(logging.INFO)

log.info(json.dumps({'name': '木野真琴', 'phone': '13600000004'}, ensure_ascii=False))
# 预期：日志里手机号已掩码
PY
python3 safe_log.py
# 预期：输出中手机号为 136****0004
```

## 四、动手 C：导出审批与留存

### 第 1 步：导出审批单

```bash
cat > export_request.md <<'MD'
# 数据导出申请
- 申请人 / 部门：
- 数据范围（字段 + 时间 + 条数）：
- 用途（具体到场景）：
- 是否需要明文（默认脱敏）：
- 存储位置与保留期：
- 销毁方式与时间：
- 审批人：
- 审计留痕：导出文件哈希 + 操作日志
MD
cat export_request.md
# 预期：八项，含"默认脱敏"与"销毁"
```

| 规则 | 说明 |
| --- | --- |
| 默认脱敏 | 明文需额外理由 |
| 限量 | 一次导出上限（如 1 万行） |
| 加水印 | 可追溯到人 |
| 到期销毁 | 到点自动删 |

### 第 2 步：留存到期自动清理

```bash
cat > retention.py <<'PY'
import os, time, json, datetime

RULES = [
    ('exports', 7),        # 导出文件保留 7 天
    ('logs', 30),          # 日志 30 天
    ('backups', 180),      # 备份 180 天
]

def scan(base='.'):
    now = time.time()
    report = []
    for folder, days in RULES:
        p = os.path.join(base, folder)
        if not os.path.isdir(p):
            continue
        for f in os.listdir(p):
            fp = os.path.join(p, f)
            if not os.path.isfile(fp):
                continue
            age = (now - os.path.getmtime(fp)) / 86400
            report.append({'file': fp, 'age_days': round(age, 1),
                           'limit': days, 'expired': age > days})
    return report

def main(dry_run=True):
    os.makedirs('exports', exist_ok=True)
    # 造三个文件：新、临期、过期
    for name, days in (('new.csv', 0), ('soon.csv', 5), ('old.csv', 10)):
        fp = os.path.join('exports', name)
        open(fp, 'w').write('demo')
        t = time.time() - days * 86400
        os.utime(fp, (t, t))

    rep = scan()
    for r in rep:
        print(f"{r['file']:<18}年龄 {r['age_days']:>5} 天 上限 {r['limit']} "
              f"{'→ 待删除' if r['expired'] else ''}")
        if r['expired'] and not dry_run:
            os.remove(r['file']); print('   已删除', r['file'])

main(dry_run=True)
print('（dry-run：只报告不删除；确认后传 dry_run=False）')
PY
python3 retention.py
# 预期：old.csv 被标为待删除
```

### 第 3 步：存储加密（演示）

```bash
# 用 openssl 加密一个导出文件（口令方式仅演示，生产用 KMS）
echo 'name,phone' > exports/demo.csv
echo '水野亚美,13800000002' >> exports/demo.csv
openssl enc -aes-256-cbc -pbkdf2 -salt -in exports/demo.csv -out exports/demo.csv.enc -pass pass:'ChangeMe-2026' 2>/dev/null
ls -l exports/demo.csv*
openssl enc -d -aes-256-cbc -pbkdf2 -in exports/demo.csv.enc -pass pass:'ChangeMe-2026' 2>/dev/null | head -2
rm -f exports/demo.csv exports/demo.csv.enc
# 预期：加密后能看到密文文件；解密可还原
```

| 场景 | 加密方式 |
| --- | --- |
| 数据库字段 | 列级加密/TDE |
| 导出文件 | 信封加密（KMS 管密钥） |
| 备份 | 加密 + 密钥分离 |
| 传输 | TLS |

### 第 4 步：删除请求怎么落地

| 步骤 | 要点 |
| --- | --- |
| 定位 | 按 user_id 找所有表/文件/日志 |
| 删除 | 主库删 + 缓存删 + 搜索索引删 |
| 备份 | 备份不能改，需"到期自然淘汰 + 不再恢复" |
| 留痕 | 记录删除时间与范围（不记内容） |

```bash
cat > delete_plan.md <<'MD'
# 用户数据删除清单
- [ ] 业务库：users / orders / logs 表中该 user_id
- [ ] 缓存：redis key 前缀
- [ ] 对象存储：附件目录
- [ ] 搜索索引：文档删除
- [ ] 数仓：维表 + 事实表（按分区）
- [ ] 备份：标记不可恢复，随保留期淘汰
- [ ] 第三方：通知合作方删除
MD
cat delete_plan.md
# 预期：七处位置，避免"删了主库忘了数仓"
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 群里出现全量表格 | 无导出审批 | 导出记录 |
| 日志里有明文手机号 | 未做统一脱敏 | 日志采样 |
| 报表能看到身份证 | 未按级别处理 | 字段分级 |
| 删了用户数据还在 | 多副本未清 | 删除清单 |
| 测试环境用生产数据 | 无数据生成器 | 测试数据来源 |

## 六、五个坑

1. **"内部系统不用脱敏"**
   现象：内部人批量导出。
   怎么避免：默认脱敏。

2. **脱敏只做前端**
   现象：接口返回明文。
   怎么避免：服务端脱敏。

3. **导出无数量上限**
   现象：一次拖走全库。
   怎么避免：限量 + 审批。

4. **删除只删主库**
   现象：数仓/备份仍有。
   怎么避免：删除清单。

5. **加密密钥与应用同机**
   现象：拿到机器即解密。
   怎么避免：KMS/密钥分离。

## 七、本章要点与练习

**要点**

- 数据分四级，L4 最严；
- 四道闸：采集最小化、存储加密、使用脱敏、流出审批；
- 能推导就别存（token 化）；
- 删除要覆盖库、缓存、数仓、备份、第三方；
- 留存必须自动到期清理。

**练习**

1. 用 `fields.py` 给你的业务字段分级，找出可删除的采集项。
2. 用 `mask.py` 处理一份样例数据并检查可用性。
3. 给 `safe_log.py` 增加"地址脱敏"。
4. 用 `retention.py` 做一次 dry-run 并解读结果。
5. 写一份你团队的"数据导出审批"三条硬规则。
