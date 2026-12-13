---
title: 第 2 章 · 架构分层与边界（手把手）
module: 入门篇
summary: 把接入、应用、领域、数据、基础设施五层各管什么讲清，按变化频率与事务边界划界，并给出检查依赖方向的命令。本章用一个可运行的分层示例 + 依赖方向扫描脚本，让你的代码"依赖只能向内"这条规则变成可自动检查的事。
minutes: 180
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要装框架**：Python 3 标准库搭一个五层小例子，再用脚本扫描 import 方向是否违规。



### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一个多模块项目 | 练扫描 |
| Python 3.9+ | 示例与检查 |

```bash
python3 -V; mkdir -p ~/cn-lab/ar02/app && cd ~/cn-lab/ar02
```


### 装法与发行版差异（Python 3 与 pip）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Python 3 | `yum install -y python3` | `dnf install -y python3` | 自带 | 自带 |
| 装 pip | `yum install -y python3-pip` | `dnf install -y python3-pip` | `apt install -y python3-pip` | `apt install -y python3-pip` |
| 建虚拟环境 | `python3 -m venv .venv` | 同左 | 先 `apt install -y python3-venv`，再 `python3 -m venv .venv` | 同 Ubuntu |
| 换国内源 | `pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 `python3` 是 3.6，`match`、`str.removeprefix` 等 3.9+ 语法不可用，要更高版本得装 SCL 或源码编译；Ubuntu 22.04 是 3.10、Debian 12 是 3.11，本章脚本都能直接跑。CentOS 7 源已进 vault，`yum` 报 `Cannot find a valid baseurl` 时把 `mirrorlist` 换成 `baseurl=https://vault.centos.org/7.9.2009/os/$basearch/`。

## 一、先弄懂：五层各管什么

### 五层职责

| 层 | 管什么 | 不该管什么 |
| --- | --- | --- |
| 接入层 | 协议、鉴权、限流、参数校验 | 业务规则 |
| 应用层 | 用例编排、事务边界、调用领域 | SQL、HTTP 细节 |
| 领域层 | 业务规则、状态流转、不变量 | 数据库/框架依赖 |
| 数据层 | 持久化、查询、映射 | 业务判断 |
| 基础设施 | 日志、配置、消息、缓存客户端 | 业务语义 |

### 依赖方向铁律

```text
接入 → 应用 → 领域 ← 数据
              ↑
        基础设施（被依赖，不反向依赖业务）

一句话：内层不知道外层；领域层不 import 数据库/HTTP 框架
```

### 划界的两个判据

| 判据 | 说明 |
| --- | --- |
| 变化频率 | 变的一起、不变的分开 |
| 事务边界 | 必须强一致的放一起，可最终一致的才拆 |

## 二、动手 A：搭一个五层小例子

### 第 1 步：建目录与领域层

```bash
mkdir -p app/{api,application,domain,infra,repo}
cat > app/domain/order.py <<'PY'
"""领域层：只有业务规则，不 import 任何框架/数据库"""
from dataclasses import dataclass

@dataclass
class Order:
    id: str
    amount: int
    status: str = 'created'

    def pay(self):
        if self.status != 'created':
            raise ValueError(f'订单状态 {self.status} 不能支付')
        if self.amount <= 0:
            raise ValueError('金额必须大于 0')
        self.status = 'paid'

    def refund(self):
        if self.status != 'paid':
            raise ValueError('只有已支付订单能退款')
        self.status = 'refunded'
PY
python3 -c "import sys; sys.path.insert(0,'app'); from domain.order import Order; o=Order('1',100); o.pay(); print(o.status)"
# 预期：paid
```

### 第 2 步：数据层与仓储接口

```bash
cat > app/domain/repo.py <<'PY'
"""领域层定义接口，数据层实现（依赖倒置）"""
from typing import Protocol, Optional
from .order import Order

class OrderRepo(Protocol):
    def save(self, o: Order) -> None: ...
    def get(self, oid: str) -> Optional[Order]: ...
PY

cat > app/repo/memory.py <<'PY'
"""数据层：实现接口，可用内存/数据库"""
from typing import Dict, Optional
from app.domain.order import Order
from app.domain.repo import OrderRepo

class MemoryOrderRepo:
    def __init__(self):
        self._db: Dict[str, Order] = {}
    def save(self, o: Order) -> None:
        self._db[o.id] = o
    def get(self, oid: str) -> Optional[Order]:
        return self._db.get(oid)
PY
# 预期：文件已建
```

### 第 3 步：应用层编排

```bash
cat > app/application/pay_order.py <<'PY'
"""应用层：用例编排，不写业务规则"""
from app.domain.repo import OrderRepo

class PayOrderUseCase:
    def __init__(self, repo: OrderRepo):
        self.repo = repo

    def execute(self, oid: str) -> str:
        o = self.repo.get(oid)
        if not o:
            raise LookupError('订单不存在')
        o.pay()              # 规则在领域层
        self.repo.save(o)
        return o.status
PY

cat > app/api/http_handler.py <<'PY'
"""接入层：只做协议转换与校验"""
from app.application.pay_order import PayOrderUseCase

def pay_endpoint(uid: str, pay: PayOrderUseCase) -> dict:
    try:
        status = pay.execute(uid)
        return {'code': 0, 'status': status}
    except LookupError as e:
        return {'code': 404, 'msg': str(e)}
    except ValueError as e:
        return {'code': 400, 'msg': str(e)}
PY
# 预期：三层依赖方向正确
```

### 第 4 步：跑通一次

```bash
cat > app/main.py <<'PY'
import sys, os
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from app.domain.order import Order
from app.repo.memory import MemoryOrderRepo
from app.application.pay_order import PayOrderUseCase
from app.api.http_handler import pay_endpoint

repo = MemoryOrderRepo()
repo.save(Order('A1', 100))
uc = PayOrderUseCase(repo)

print(pay_endpoint('A1', uc))    # 正常
print(pay_endpoint('A1', uc))    # 重复支付
print(pay_endpoint('X9', uc))    # 不存在
PY
python3 app/main.py
# 预期：0/400/404 三种结果
```

## 三、动手 B：扫描依赖方向

### 第 1 步：写检查脚本

```bash
cat > check_layers.py <<'PY'
import os, ast, sys

RULES = {
    # 本层 → 允许依赖的层
    'domain':      {'domain'},
    'application': {'domain', 'application'},
    'repo':        {'domain', 'repo'},
    'infra':       {'domain', 'infra'},
    'api':         {'application', 'api'},
}

def layer_of(path):
    parts = path.replace('\\', '/').split('/')
    for p in parts:
        if p in RULES:
            return p
    return None

def imports_of(path):
    tree = ast.parse(open(path).read())
    out = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            out += [a.name for a in node.names]
        elif isinstance(node, ast.ImportFrom) and node.module:
            out.append((node.module or '') if node.level == 0 else node.module)
    return out

bad = 0
for root, _, files in os.walk('app'):
    for f in files:
        if not f.endswith('.py'): continue
        path = os.path.join(root, f)
        me = layer_of(path)
        if not me: continue
        for imp in imports_of(path):
            target = None
            for lay in RULES:
                if f'.{lay}' in imp or imp.startswith(f'app.{lay}') or imp == lay:
                    target = lay; break
            if target and target not in RULES[me]:
                print(f'❌ {path}: {me} 依赖了 {target}（via {imp}）')
                bad += 1
print(f'违规 {bad} 处')
sys.exit(1 if bad else 0)
PY
python3 check_layers.py; echo "退出码=$?"
# 预期：0 违规
```

| 违规例子 | 为什么坏 |
| --- | --- |
| domain import sqlalchemy | 领域被框架绑架，无法单测 |
| repo import application | 数据层反向依赖业务 |
| api 直接 import repo | 跳过用例，事务边界混乱 |

### 第 2 步：故意造一个违规，看能否抓到

```bash
cat > app/domain/bad_example.py <<'PY'
import sqlite3   # ❌ 领域层依赖数据库

def dump():
    return sqlite3.connect(':memory:')
PY
python3 check_layers.py; echo "退出码=$?"
# 预期：报 domain 依赖 sqlite（若规则里没定义 sqlite 层则不报，需手动补规则）
rm app/domain/bad_example.py
```

> 用 import-linter / ArchUnit / dependency-cruiser 可获得同等能力；关键是**把规则跑进 CI**，而不是写在文档里。

### 第 3 步：用测试替代"架构警察"

```bash
cat > app/domain/test_order.py <<'PY'
"""领域层可单测，说明边界划对了"""
from app.domain.order import Order

def test_pay_ok():
    o = Order('1', 100); o.pay()
    assert o.status == 'paid'

def test_pay_twice_fails():
    o = Order('1', 100); o.pay()
    try:
        o.pay(); assert False
    except ValueError:
        pass

def test_refund_requires_paid():
    o = Order('1', 100)
    try:
        o.refund(); assert False
    except ValueError:
        pass
PY
python3 -m pytest app/domain/test_order.py -q 2>/dev/null || python3 - <<'PY'
import sys; sys.path.insert(0, '.')
from app.domain.test_order import *
for name in ['test_pay_ok', 'test_pay_twice_fails', 'test_refund_requires_paid']:
    globals()[name](); print('✅', name)
PY
# 预期：三个测试通过（无 pytest 也能跑）
```

## 四、动手 C：边界决策与拆分

### 第 1 步：按变化频率分区

| 区域 | 变化频率 | 处理 |
| --- | --- | --- |
| 业务规则 | 高 | 独立、可单测 |
| 数据模型 | 中 | 版本化迁移 |
| 协议/接口 | 低 | 版本策略 |
| 基础设施 | 低 | 插件化 |

### 第 2 步：按事务边界决定"是否拆服务"

```bash
cat > txn.py <<'PY'
scenarios = [
    ('下单扣库存', '强一致', '同一事务/同一服务'),
    ('下单发积分', '最终一致', '可异步/可拆'),
    ('支付与账务', '强一致', '同库或分布式事务'),
    ('浏览与推荐', '无一致要求', '可拆、可降级'),
]
for name, cons, decision in scenarios:
    print(f'{name:<12}{cons:<10}{decision}')
print('\n规则：需要强一致的别拆服务；拆了就要付出分布式事务的成本')
PY
python3 txn.py
# 预期：四行对照
```

### 第 3 步：边界清单（写进项目）

```bash
cat > boundaries.md <<'MD'
# 边界清单
## 允许
- api → application
- application → domain
- repo → domain（实现接口）
## 禁止
- domain → 任何框架/数据库/HTTP
- api → repo（跳过用例）
- 服务 A 直接读服务 B 的库
## 跨边界方式
- 同步：HTTP/gRPC（要有超时、重试、熔断）
- 异步：消息（要有幂等、死信）
MD
cat boundaries.md
# 预期：三组
```

### 第 4 步：分层自检

```bash
cat > layer_check.md <<'MD'
- [ ] 领域层单测不需要数据库/网络
- [ ] 依赖检查脚本跑在 CI 里
- [ ] 跨服务只通过接口，不直连库
- [ ] 每个跨边界调用都有超时
- [ ] 更改一层不需要改多层（变化被隔离）
MD
cat layer_check.md
# 预期：五项
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 改个小需求要动五个文件 | 边界没划开 | `check_layers.py` |
| 单测必须连数据库 | 领域层被污染 | 领域 import |
| 服务之间互相读库 | 边界被绕过 | `boundaries.md` |
| 一改就全崩 | 强耦合 | 依赖方向 |
| 拆了服务反而更慢 | 拆错事务边界 | `txn.py` |

## 六、五个坑

1. **按技术分层但不按业务分**
   现象：一个领域改动横跨多层。
   怎么避免：领域优先，技术层在内。

2. **领域层 import ORM**
   现象：无法单测、被框架绑架。
   怎么避免：仓储接口 + 依赖倒置。

3. **为"整洁"过度分层**
   现象：一个查询穿五层。
   怎么避免：按变化频率，不为形式。

4. **强一致也拆服务**
   现象：分布式事务地狱。
   怎么避免：先看事务边界。

5. **规则只写在文档**
   现象：半年后全乱。
   怎么避免：脚本进 CI。

## 七、本章要点与练习

**要点**

- 五层各有明确职责，领域层最纯；
- 依赖只能向内，领域不知道数据库；
- 划界看变化频率与事务边界；
- 规则要能被脚本/CI 检查；
- 强一致的不要拆服务。

**练习**

1. 按本章目录搭一个五层小例子并跑通。
2. 跑 `check_layers.py`，确认 0 违规。
3. 故意让 domain 依赖 sqlite，看能否被发现（必要时补规则）。
4. 给你的项目写 `boundaries.md` 三组清单。
5. 用 `txn.py` 判断你系统里哪两个模块不该拆。
