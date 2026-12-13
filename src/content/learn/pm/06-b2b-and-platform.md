---
title: 第 6 章 · B 端产品与平台产品（手把手）
module: 熟练篇
summary: 理清权限模型、审批流程与多租户隔离，讲清私有化部署、数据迁移和培训怎么落地。本章用 Python 设计一套"角色×资源×动作"权限矩阵并做冲突检测，再跑一遍租户隔离校验，把 B 端最容易返工的三件事变成可验证的表。
minutes: 190
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要装软件**：Python 3 标准库完成权限矩阵、冲突检测、租户隔离校验。

| 系统 | Python 3 | 说明 |
| --- | --- | --- |
| Rocky 9/8 | 自带 | 推荐 |
| CentOS 7 | `yum install -y python3` | 已 EOL |
| Ubuntu/Debian | 自带 | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一个 B 端需求 | 真实场景 |
| 客户的组织结构 | 谁审批谁 |

```bash
python3 -V; mkdir -p ~/cn-lab/pm06 && cd ~/cn-lab/pm06
```

## 一、先弄懂：B 端与 C 端的四个不同

### 四个不同

| 维度 | C 端 | B 端 |
| --- | --- | --- |
| 使用者与付费者 | 同一个人 | 常常不是同一人 |
| 决策 | 个人冲动 | 流程与合规 |
| 失败代价 | 用户流失 | 业务停摆/合规风险 |
| 交付 | 持续上线 | 常含私有化与培训 |

### B 端三件必做

| 件 | 为什么 |
| --- | --- |
| 权限模型 | 不设计就会被"临时加个管理员"搞乱 |
| 审批流 | 客户的组织规则，不是你的产品规则 |
| 多租户隔离 | 一家客户看到另一家的数据就是事故 |

### 平台产品的定义

```text
平台 = 给内部/外部开发者提供能力，让他们不用重复造轮子
判断标准：是否有"使用方自己接入"的需求
如果没有，别做平台，做一个功能就好
```

## 二、动手 A：设计权限矩阵

### 第 1 步：先列资源与动作

```bash
cat > matrix.py <<'PY'
# 资源 × 动作
RESOURCES = {
    'order': ['read', 'create', 'refund', 'export'],
    'user': ['read', 'create', 'disable', 'reset_pwd'],
    'report': ['read', 'export'],
    'setting': ['read', 'write'],
}

# 角色 → 允许的 (资源, 动作)
ROLES = {
    'viewer':   [('order', 'read'), ('report', 'read')],
    'operator': [('order', 'read'), ('order', 'create'), ('order', 'export'),
                 ('report', 'read')],
    'cs_lead':  [('order', 'read'), ('order', 'refund'), ('report', 'read'), ('report', 'export')],
    'admin':    [('order', 'read'), ('user', 'read'), ('user', 'create'),
                 ('setting', 'read'), ('setting', 'write')],
}

print(f"{'角色':<10}{'资源':<10}{'动作':<12}")
for role, perms in ROLES.items():
    for res, act in perms:
        print(f'{role:<10}{res:<10}{act:<12}')
PY
python3 matrix.py
# 预期：四个角色的授权清单
```

| 设计原则 | 说明 |
| --- | --- |
| 资源+动作 | 不要用"管理员/普通用户"这种模糊角色 |
| 最小授权 | 默认无权限 |
| 可审计 | 每次授权有记录 |

### 第 2 步：冲突与空洞检测

```bash
cat > matrix_check.py <<'PY'
RESOURCES = {
    'order': ['read', 'create', 'refund', 'export'],
    'user': ['read', 'create', 'disable', 'reset_pwd'],
    'report': ['read', 'export'],
    'setting': ['read', 'write'],
}
ROLES = {
    'viewer':   [('order', 'read'), ('report', 'read')],
    'operator': [('order', 'read'), ('order', 'create'), ('order', 'export'), ('report', 'read')],
    'cs_lead':  [('order', 'read'), ('order', 'refund'), ('report', 'read'), ('report', 'export')],
    'admin':    [('order', 'read'), ('user', 'read'), ('user', 'create'),
                 ('setting', 'read'), ('setting', 'write')],
}

# 1 检查授权是否引用了不存在的资源/动作
bad = []
for role, perms in ROLES.items():
    for res, act in perms:
        if res not in RESOURCES or act not in RESOURCES[res]:
            bad.append((role, res, act))
print('非法授权:', bad or '无')

# 2 检查关键动作是否有角色覆盖（空洞）
covered = set()
for perms in ROLES.values():
    covered.update(perms)
print('\n没人能做的动作（空洞）:')
for res, acts in RESOURCES.items():
    for a in acts:
        if (res, a) not in covered:
            print(f'  {res}.{a}')

# 3 检查高危动作是否只有一个角色
print('\n高危动作持有者:')
for res, a in [('order', 'refund'), ('user', 'reset_pwd'), ('setting', 'write')]:
    holders = [r for r, ps in ROLES.items() if (res, a) in ps]
    print(f'  {res}.{a}: {holders or "无人"}')
PY
python3 matrix_check.py
# 预期：暴露出 user.reset_pwd / user.disable 无人可做
```

| 检测 | 发现什么 |
| --- | --- |
| 非法授权 | 拼错的资源名（上线即报错） |
| 空洞 | 某个动作没人有权限（流程卡死） |
| 高危集中 | 只有一人能做，离职即瘫痪 |

### 第 3 步：审批流设计

```bash
cat > flow.md <<'MD'
# 审批流（退款为例）
1 客服发起退款申请（金额、订单号、原因）
2 金额 ≤ 200：组长审批（1 级）
3 200 < 金额 ≤ 5000：组长 + 财务（2 级）
4 金额 > 5000：再加业务负责人（3 级）
5 任一节点拒绝：流程结束并通知发起人
6 超 24 小时未审批：提醒 + 升级到上级
7 全部通过：系统执行退款，记录审批链
MD
cat flow.md
# 预期：分级 + 超时 + 留痕
```

| 要素 | 必须写清 |
| --- | --- |
| 触发条件 | 金额/类型/客户等级 |
| 审批人 | 岗位而非人名 |
| 超时 | 多久提醒、升级给谁 |
| 留痕 | 谁在什么时间批的 |

## 三、动手 B：多租户隔离

### 第 1 步：三种隔离方式

| 方式 | 隔离强度 | 成本 |
| --- | --- | --- |
| 独立库 | 最强 | 最高 |
| 共享库独立 schema | 中 | 中 |
| 共享表 + tenant_id | 最弱（靠代码） | 最低 |

```text
选型：金融/医疗优先独立库；中小企业 SaaS 常用 tenant_id
无论哪种，都必须有"租户上下文"，且不能被请求参数覆盖
```

### 第 2 步：用脚本验证"越租户访问"

```bash
cat > tenant.py <<'PY'
# 模拟：所有查询必须带 tenant_id
DATA = [
    {'tenant': 'A', 'id': 1, 'order': 'A-001'},
    {'tenant': 'A', 'id': 2, 'order': 'A-002'},
    {'tenant': 'B', 'id': 3, 'order': 'B-001'},
]

def query_bad(order_id):
    """❌ 只按 id 查，不带租户"""
    return [d for d in DATA if d['id'] == order_id]

def query_good(tenant, order_id):
    """✅ 租户与 id 一起作为条件"""
    return [d for d in DATA if d['tenant'] == tenant and d['id'] == order_id]

print('越权复现: 租户A 查 id=3 →', query_bad(3))
print('修复后:   租户A 查 id=3 →', query_good('A', 3))
print('修复后:   租户B 查 id=3 →', query_good('B', 3))
PY
python3 tenant.py
# 预期：越权能拿到 B 的数据，修复后为空
```

| 防护 | 做法 |
| --- | --- |
| 租户来自会话 | 不从 URL/body 取 |
| 数据层强制 | ORM 全局过滤器/RLS |
| 测试 | 每个接口都测"跨租户" |

### 第 3 步：私有化部署清单

```bash
cat > onprem.md <<'MD'
# 私有化部署清单
## 交付物
- [ ] 安装包（离线可装，含依赖）
- [ ] 部署文档（含最低配置：CPU/内存/磁盘/端口）
- [ ] 升级脚本与回滚脚本
- [ ] 许可证机制（到期提醒）
## 环境差异
- [ ] 支持的系统版本（CentOS 7 / Rocky 9 / Ubuntu 22 / 麒麟等）
- [ ] 数据库版本与字符集
- [ ] 是否允许出网（不允许时如何离线升级）
## 运维
- [ ] 日志位置与采集方式
- [ ] 备份与恢复步骤
- [ ] 常见故障 5 条
MD
cat onprem.md
# 预期：四组，覆盖"离线/差异/运维"
```

> **发行版差异必写**：私有化客户常见 CentOS 7（已 EOL）、Rocky 9、Ubuntu 22、国产化系统。安装脚本要按发行版分支（`dnf`/`yum`/`apt`），不能只写一种。

### 第 4 步：数据迁移方案

```bash
cat > migration.md <<'MD'
1 盘点：源系统有哪些表/字段，多少行
2 映射：字段对应表（含类型转换与默认值）
3 试跑：全量导入测试环境，比对行数与抽样值
4 增量：切换窗口内的增量如何追平（时间戳/触发器）
5 切换：停写 → 追平 → 校验 → 开写
6 回滚：保留旧系统只读 N 天
7 验收：抽样 100 条逐字段比对 + 关键报表数字一致
MD
cat migration.md
# 预期：七步
```

## 四、动手 C：培训与上线

### 第 1 步：培训材料三件套

| 材料 | 内容 |
| --- | --- |
| 3 分钟视频 | 只讲最高频的一个操作 |
| 一页图文 | 截图 + 3 步 |
| FAQ 10 条 | 从试点用户问题里挑 |

```bash
cat > training.md <<'MD'
# 培训材料清单
- [ ] 3 分钟操作视频（最高频场景）
- [ ] 一页图文（截图编号对应步骤）
- [ ] FAQ 10 条（来自试点真实提问）
- [ ] 角色对照表（谁能做什么）
- [ ] 出问题找谁（联系人 + 群）
MD
cat training.md
# 预期：五项
```

### 第 2 步：试点与推广

| 阶段 | 目标 | 判据 |
| --- | --- | --- |
| 试点 1 个部门 | 找出流程不通处 | 一周内无阻断问题 |
| 试点 3 个部门 | 验证不同角色 | 各角色都能完成主流程 |
| 全量 | 稳定运行 | 工单量下降/效率提升可测 |

### 第 3 步：B 端验收的五个数字

```bash
cat > b2b_accept.md <<'MD'
- 主流程完成率：____%（目标 ≥95%）
- 平均操作步数：____ 步（比旧系统少 __ 步）
- 权限相关工单：____ 件/周（目标下降）
- 培训后一周提问数：____（应递减）
- 关键报表与旧系统差异：____ 条（目标 0）
MD
cat b2b_accept.md
# 预期：五个可测数字
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 上线后天天加管理员 | 权限模型太粗 | `matrix.py` |
| 某个动作没人能做 | 权限空洞 | `matrix_check.py` |
| 客户 A 看到客户 B 数据 | 租户未强制 | `tenant.py` |
| 私有化装不上 | 未适配发行版 | `onprem.md` |
| 迁移后报表对不上 | 映射/口径错 | `migration.md` |
| 培训后仍不会用 | 材料不是按场景写 | `training.md` |

## 六、五个坑

1. **用"管理员/普通用户"两角色**
   现象：业务一复杂就崩。
   怎么避免：资源×动作。

2. **租户 ID 从请求参数取**
   现象：改参数越权。
   怎么避免：从会话取 + 数据层强制。

3. **只支持一种发行版**
   现象：客户环境装不上。
   怎么避免：按发行版分支脚本。

4. **迁移只对行数**
   现象：字段值错了没人发现。
   怎么避免：抽样逐字段比对。

5. **培训讲功能不讲场景**
   现象：听完还是不会。
   怎么避免：按"我要做什么"组织。

## 七、本章要点与练习

**要点**

- B 端三件：权限、审批、租户隔离；
- 权限用资源×动作，检测空洞与高危集中；
- 审批要分级 + 超时 + 留痕；
- 租户上下文必须来自会话并在数据层强制；
- 私有化要覆盖多发行版与离线场景。

**练习**

1. 用 `matrix.py` 给你的系统列 4 资源×动作。
2. 跑 `matrix_check.py`，补上空洞动作的角色。
3. 用 `tenant.py` 复现一次跨租户访问并修好。
4. 用 `onprem.md` 给你产品写一份私有化清单。
5. 用 `b2b_accept.md` 定 5 个上线验收数字。
