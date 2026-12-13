---
title: Web 与 API 安全：最常见的四类洞（手把手）
module: 进阶篇
summary: 从"参数化了还是被注入"讲起，先讲清注入、越权、认证会话、敏感数据暴露四类洞的成因，再动手在一个本地小服务上复现四类问题的"错误写法"，然后逐一改成防御写法并用脚本验证差异。
minutes: 180
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **全部内容为防御视角**：只在本地自建服务上验证"错误写法 vs 防御写法"，不针对任何真实系统。Python 标准库即可，不需要框架。

| 系统 | Python | 说明 |
| --- | --- | --- |
| Rocky 9/8 | 3.9+ | 推荐 |
| CentOS 7 | `yum install -y python3` | 可用 |
| Ubuntu/Debian | 3.10+ | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 起本地服务 |
| sqlite3 | 内置 |
| 端口 | 9301 |

```bash
python3 -V; mkdir -p ~/cn-lab/sec9 && cd ~/cn-lab/sec9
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

## 一、先弄懂：四类洞的成因

### 四类

| 类 | 成因一句话 | 防御核心 |
| --- | --- | --- |
| 注入 | 把数据当代码拼接 | 参数化/白名单 |
| 越权 | 只验"登录了"没验"能看这条吗" | 每次访问都校验归属 |
| 认证会话 | 令牌可猜/不过期/无失效 | 强随机 + 短周期 + 可撤销 |
| 敏感数据暴露 | 返回整行/整对象 | 白名单字段 + 脱敏 |

### 三个通用原则

```text
1 永不信任输入（类型、长度、范围、格式）
2 每次请求都重新授权（不依赖前端隐藏）
3 默认最小返回（不多给一个字段）
```

### 越权的两种

| 类型 | 例子 |
| --- | --- |
| 水平越权 | 改 order_id 看别人的订单 |
| 垂直越权 | 普通用户调到管理员接口 |

## 二、动手 A：注入与参数化

### 第 1 步：造数据与错误写法

```bash
cat > init.py <<'PY'
import sqlite3
con = sqlite3.connect('app.db')
con.execute('CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT, role TEXT, phone TEXT)')
con.execute('DELETE FROM users')
con.executemany('INSERT INTO users(name, role, phone) VALUES(?,?,?)', [
    ('水冰月', 'admin', '13800000001'),
    ('水野亚美', 'user', '13800000002'),
    ('火野丽', 'user', '13800000003'),
])
con.commit(); con.close()
print('数据就绪')
PY
python3 init.py
```

```bash
cat > inject_demo.py <<'PY'
import sqlite3

def bad_query(name):
    con = sqlite3.connect('app.db')
    sql = f"SELECT id, name, role FROM users WHERE name = '{name}'"
    try:
        return con.execute(sql).fetchall(), sql
    finally:
        con.close()

def good_query(name):
    con = sqlite3.connect('app.db')
    sql = "SELECT id, name, role FROM users WHERE name = ?"
    try:
        return con.execute(sql, (name,)).fetchall(), sql
    finally:
        con.close()

payload = "x' OR '1'='1"
rows_bad, sql_bad = bad_query(payload)
rows_good, sql_good = good_query(payload)
print('错误写法 SQL:', sql_bad)
print('  返回行数:', len(rows_bad))
print('正确写法 SQL:', sql_good, '(参数绑定)')
print('  返回行数:', len(rows_good))

# 正常输入两者一致
print('正常输入 bad:', bad_query('水野亚美')[0])
print('正常输入 good:', good_query('水野亚美')[0])
PY
python3 inject_demo.py
# 预期：错误写法返回全部 3 行；参数化返回 0 行
```

| 写法 | 结果 |
| --- | --- |
| 字符串拼接 | 输入可改变语义 |
| `?` 参数绑定 | 输入永远只是数据 |
| ORM 的 filter | 默认参数化 |

### 第 2 步：LIKE 与排序也要防

```bash
cat > like_demo.py <<'PY'
import sqlite3

con = sqlite3.connect('app.db')

def bad_like(kw):
    sql = f"SELECT name FROM users WHERE name LIKE '%{kw}%'"
    return con.execute(sql).fetchall()

def good_like(kw):
    sql = "SELECT name FROM users WHERE name LIKE ?"
    return con.execute(sql, (f'%{kw}%',)).fetchall()

print('bad :', bad_like("' OR 1=1 --"))
print('good:', good_like("' OR 1=1 --"))

# 排序列必须白名单
ALLOW = {'name', 'role'}
def safe_order(col):
    if col not in ALLOW:
        raise ValueError('非法排序字段')
    return con.execute(f'SELECT name FROM users ORDER BY {col}').fetchall()

print('白名单排序:', safe_order('name')[:2])
try:
    safe_order('id; DROP TABLE users')
except ValueError as e:
    print('拒绝:', e)
PY
python3 like_demo.py
# 预期：LIKE 参数化后无异常返回；排序白名单拒绝非法字段
```

## 三、动手 B：越权与会话

### 第 1 步：水平越权的错误与正确写法

```bash
cat > idor.py <<'PY'
import sqlite3

con = sqlite3.connect('app.db')
con.execute('CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, owner TEXT, amount INT)')
con.execute('DELETE FROM orders')
con.executemany('INSERT INTO orders(id, owner, amount) VALUES(?,?,?)',
                [(101, '水野亚美', 100), (102, '火野丽', 200), (103, '木野真琴', 300)])
con.commit()

def bad_get(order_id, current_user):
    # 只按 id 查，未校验归属
    return con.execute('SELECT id, owner, amount FROM orders WHERE id = ?', (order_id,)).fetchone()

def good_get(order_id, current_user):
    # 查询条件带 owner，越权自然查不到
    return con.execute('SELECT id, owner, amount FROM orders WHERE id = ? AND owner = ?',
                       (order_id, current_user)).fetchone()

print('错误写法（火野丽查 101）:', bad_get(101, '火野丽'))
print('正确写法（火野丽查 101）:', good_get(101, '火野丽'))
print('正确写法（水野亚美查 101）:', good_get(101, '水野亚美'))
PY
python3 idor.py
# 预期：错误写法返回别人的订单；正确写法返回 None
```

| 防御写法 | 说明 |
| --- | --- |
| 查询条件带 `owner` | 最可靠 |
| 取回后再比对 | 容易漏 |
| 统一鉴权中间件 | 减少遗漏 |

### 第 2 步：垂直越权（接口级）

```bash
cat > rbac.py <<'PY'
PERMS = {
    'admin': {'order:read', 'order:write', 'user:manage'},
    'user':  {'order:read'},
}

def require(perm):
    def deco(fn):
        def wrapper(user_role, *a, **kw):
            if perm not in PERMS.get(user_role, set()):
                return '403 拒绝'
            return fn(user_role, *a, **kw)
        return wrapper
    return deco

@require('user:manage')
def list_users(role):
    return '用户列表'

print('user 调管理接口:', list_users('user'))
print('admin 调管理接口:', list_users('admin'))
PY
python3 rbac.py
# 预期：user 被 403；admin 成功
```

> 关键：**后端每个接口都要校验**，不能只靠前端隐藏按钮。

### 第 3 步：会话与令牌

| 错误 | 后果 |
| --- | --- |
| 令牌可预测（自增/时间戳） | 可枚举 |
| 永不过期 | 泄露即长期有效 |
| 无法撤销 | 离职/泄露后无解 |
| 放在 URL 参数 | 进日志/Referer |

```bash
cat > token_demo.py <<'PY'
import secrets, time, hashlib

# 错误：可预测
bad = f"{int(time.time())}-{1}"
print('可预测令牌:', bad)

# 正确：高熵随机
good = secrets.token_urlsafe(32)
print('强随机令牌:', good[:20] + '...')

# 存储：只存哈希，不存明文
stored = hashlib.sha256(good.encode()).hexdigest()
print('服务端只存哈希:', stored[:16] + '...')

# 过期与撤销（示意）
sessions = {stored: {'user': '水野亚美', 'exp': time.time() + 1800}}
def check(tok):
    h = hashlib.sha256(tok.encode()).hexdigest()
    s = sessions.get(h)
    if not s: return '无效'
    if s['exp'] < time.time(): return '已过期'
    return s['user']
print('校验:', check(good))
sessions.clear()
print('撤销后:', check(good))
PY
python3 token_demo.py
# 预期：强随机令牌 + 哈希存储 + 撤销后失效
```

| 项 | 建议 |
| --- | --- |
| 令牌长度 | ≥ 128 bit 随机 |
| 有效期 | 访问 15–30 分钟，刷新 7 天 |
| 存储 | 服务端存哈希 |
| Cookie | `HttpOnly; Secure; SameSite=Lax` |

## 四、动手 C：敏感数据暴露与验证

### 第 1 步：最小返回 + 脱敏

```bash
cat > leak.py <<'PY'
import sqlite3, json

con = sqlite3.connect('app.db')

def bad_profile(uid):
    row = con.execute('SELECT * FROM users WHERE id = ?', (uid,)).fetchone()
    return {'id': row[0], 'name': row[1], 'role': row[2], 'phone': row[3]}

def good_profile(uid):
    row = con.execute('SELECT id, name, phone FROM users WHERE id = ?', (uid,)).fetchone()
    phone = row[2]
    masked = phone[:3] + '****' + phone[-4:] if phone else ''
    return {'id': row[0], 'name': row[1], 'phone': masked}   # 不返回 role、不返回明文手机号

print('错误（全字段+明文）:', json.dumps(bad_profile(1), ensure_ascii=False))
print('正确（白名单+脱敏）:', json.dumps(good_profile(1), ensure_ascii=False))
PY
python3 leak.py
# 预期：错误版返回 role 与明文手机号；正确版只返回必要字段并脱敏
```

| 原则 | 做法 |
| --- | --- |
| 白名单返回 | 显式列出字段 |
| 脱敏 | 手机/证件/邮箱 |
| 错误信息 | 不暴露堆栈/SQL |
| 日志 | 不打印令牌与密码 |

### 第 2 步：错误信息与日志

```bash
cat > errinfo.py <<'PY'
def bad_error(e):
    return {'error': str(e), 'sql': 'SELECT * FROM users WHERE ...', 'stack': '...'}

def good_error(e):
    return {'error': '请求处理失败', 'trace_id': 'a1b2c3d4'}

print('错误写法:', bad_error(Exception("no such column: passwrod")))
print('正确写法:', good_error(Exception('internal')))
print('说明：详细原因写进服务端日志，用 trace_id 关联，不回给客户端')
PY
python3 errinfo.py
# 预期：对外只有泛化信息 + trace_id
```

### 第 3 步：四条自查（上线前）

| 检查 | 做法 |
| --- | --- |
| 所有 SQL | 搜字符串拼接，改参数化 |
| 所有按 id 查询 | 加 owner 条件 |
| 所有接口 | 有权限注解/中间件 |
| 所有响应 | 白名单字段 |

```bash
cat > selfcheck.py <<'PY'
import re, pathlib

patterns = {
    'SQL 拼接（可疑）': re.compile(r'(execute|query)\s*\(\s*f?["\'].*(%s|\{|\+)'),
    '无 owner 条件的按 id 查': re.compile(r'WHERE\s+id\s*=\s*[?%]'),
    '返回 SELECT *': re.compile(r'SELECT\s+\*\s+FROM', re.I),
    '令牌放 URL': re.compile(r'[?&](token|access_token)='),
}
files = list(pathlib.Path('.').glob('*.py'))
for name, pat in patterns.items():
    hits = []
    for f in files:
        for i, line in enumerate(f.read_text(errors='ignore').splitlines(), 1):
            if pat.search(line) and 'sqlite3' not in line:
                hits.append(f'{f.name}:{i}')
    print(f'{name}: {hits[:5] if hits else "未发现"}')
PY
python3 selfcheck.py
# 预期：列出可疑位置（供人工复核，不是绝对判据）
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 输入单引号报 SQL 错 | 字符串拼接 | 是否参数化 |
| 改 id 能看到别人数据 | 缺归属校验 | 查询条件 |
| 普通用户能调管理接口 | 接口未鉴权 | 权限中间件 |
| 令牌永不过期 | 会话设计缺陷 | 过期与撤销 |
| 接口返回一堆无用字段 | 未做白名单 | 响应结构 |
| 报错暴露表结构 | 错误信息未处理 | 统一异常 |

## 六、五个坑

1. **以为用了 ORM 就安全**
   现象：原生 SQL 拼接仍在。
   怎么避免：全量搜拼接。

2. **只在前端隐藏按钮**
   现象：直接调接口即可越权。
   怎么避免：后端逐接口校验。

3. **令牌放 localStorage 且不过期**
   现象：XSS 即长期接管。
   怎么避免：HttpOnly + 短周期。

4. **返回整个对象"方便前端"**
   现象：泄露手机号/内部字段。
   怎么避免：显式白名单。

5. **错误直接抛给用户**
   现象：泄露 SQL/路径。
   怎么避免：统一异常 + trace_id。

## 七、本章要点与练习

**要点**

- 注入的根因是"数据当代码"，解法是参数化与白名单；
- 越权要在每次查询里校验归属，不能只验登录；
- 令牌要强随机、短周期、可撤销、存哈希；
- 响应要白名单 + 脱敏；
- 错误信息对外泛化，对内留 trace_id。

**练习**

1. 用 `inject_demo.py` 对比三种输入下的行为差异。
2. 把 `idor.py` 的 `good_get` 改成"先查再比对"，说明为什么更容易出错。
3. 给 `token_demo.py` 加"刷新令牌"逻辑。
4. 用 `leak.py` 的思路改造你项目里一个接口的返回。
5. 用 `selfcheck.py` 扫你项目并逐条复核。
