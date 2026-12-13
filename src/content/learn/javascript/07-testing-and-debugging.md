---
title: 测试与调试：vitest、mock 与断点定位（手把手）
module: 进阶篇
summary: 从"改了一行工具函数，结果三个页面一起坏"讲起，先讲清单元测试的边界是"可替换的副作用"、三类 mock 的分工与覆盖率盲区，再动手用 vitest 写出第一个用例、把时间与网络 mock 掉、用 DevTools 的四种断点定位线上级 bug。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：需要 Node 18+ 装 vitest。Rocky/CentOS 8+：`dnf module install nodejs:20`；Ubuntu 22.04 自带 Node 12 装不了 vitest 2.x，需 NodeSource/nvm；Debian 12 自带 Node 18 可用；CentOS 7 必须 NodeSource。国内慢就先 `npm config set registry https://registry.npmmirror.com`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Node 18+ | vitest 依赖 |
| vitest | `npm i -D vitest` |
| 浏览器 | DevTools 断点 |

```bash
mkdir -p ~/js-lab/test && cd ~/js-lab/test
npm init -y > /dev/null
npm pkg set type=module
npm i -D vitest@2 > /dev/null 2>&1
npx vitest --version
# 预期：2.x.x
```

### 装法与发行版差异（Node 与包管理器）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Node 20 | 先加 NodeSource 源：`curl -fsSL https://rpm.nodesource.com/setup_20.x \| bash -` 再 `yum install -y nodejs` | `dnf module install nodejs:20` | 22.04 自带 Node 12 不够，用 nvm 或 NodeSource：`curl -fsSL https://deb.nodesource.com/setup_20.x \| sudo -E bash - && sudo apt install -y nodejs` | 12 自带 Node 18 可用；要 20 用 NodeSource |
| 装 pnpm | `npm i -g pnpm` | 同左 | 同左 | 同左 |
| 换 npm 源 | `npm config set registry https://registry.npmmirror.com` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 自带 Node 太老且 `dnf module` 不存在，必须走 NodeSource 或 nvm；Ubuntu 22.04 自带 Node 12 装不了 vite 5 / vue 3.4 的新特性，务必升到 18+ 再动手。

## 一、先弄懂：测什么、mock 什么

### 测试的边界

| 该测 | 不必测（或用集成测试） |
| --- | --- |
| 纯函数逻辑 | 浏览器原生行为 |
| 状态迁移 | 第三方库内部实现 |
| 边界与异常 | 样式像素级还原 |

**核心判断**：这段代码里有"副作用"（网络、时间、随机、存储、DOM）吗？有就把它替掉再测。

### 三类 mock

| 类型 | 手段 | 用在哪 |
| --- | --- | --- |
| 函数替身 | `vi.fn()` | 回调是否被调用、参数对不对 |
| 模块替身 | `vi.mock('模块')` | 替换整个依赖模块 |
| 全局环境 | `vi.useFakeTimers()` / `vi.stubGlobal` | 时间、随机、fetch |

### 覆盖率的盲区

| 盲区 | 说明 |
| --- | --- |
| 行覆盖 ≠ 逻辑覆盖 | 执行了 if 的一边不等于另一边对 |
| mock 太多 | 测的是 mock 不是代码 |
| 没测异常路径 | 线上炸的常是 catch 分支 |
| 时间相关 | 没冻结时间就会偶发失败 |

## 二、动手 A：第一个 vitest 用例

### 第 1 步：写被测函数

```bash
mkdir -p src tests
cat > src/cart.js <<'EOF'
export function totalPrice(items) {
  if (!Array.isArray(items)) throw new TypeError('items 必须是数组');
  return items.reduce(function (sum, it) {
    if (!it || typeof it.price !== 'number') throw new TypeError('每项必须有数字 price');
    if (it.price < 0) throw new RangeError('price 不能为负');
    return sum + it.price * (it.qty ?? 1);
  }, 0);
}

export function applyCoupon(sum, coupon) {
  if (!coupon) return sum;
  if (coupon.type === 'percent') return Math.round(sum * (1 - coupon.value) * 100) / 100;
  if (coupon.type === 'minus') return Math.max(0, sum - coupon.value);
  throw new Error('未知优惠券类型：' + coupon.type);
}
EOF
node -e "import('./src/cart.js').then(m => console.log(m.totalPrice([{price:10},{price:2.5,qty:2}])))"
# 预期：15
```

### 第 2 步：写测试

```bash
cat > tests/cart.test.js <<'EOF'
import { describe, it, expect } from 'vitest';
import { totalPrice, applyCoupon } from '../src/cart.js';

describe('totalPrice', () => {
  it('累加单价 × 数量', () => {
    expect(totalPrice([{ price: 10 }, { price: 2.5, qty: 2 }])).toBe(15);
  });

  it('空数组为 0', () => {
    expect(totalPrice([])).toBe(0);
  });

  it('非数组抛 TypeError', () => {
    expect(() => totalPrice('x')).toThrow(TypeError);
  });

  it('负价抛 RangeError', () => {
    expect(() => totalPrice([{ price: -1 }])).toThrow(RangeError);
  });

  it('缺 price 抛 TypeError', () => {
    expect(() => totalPrice([{ qty: 2 }])).toThrow(/price/);
  });
});

describe('applyCoupon', () => {
  it('百分比优惠', () => {
    expect(applyCoupon(100, { type: 'percent', value: 0.15 })).toBe(85);
  });

  it('满减不低于 0', () => {
    expect(applyCoupon(30, { type: 'minus', value: 50 })).toBe(0);
  });

  it('未知类型抛错', () => {
    expect(() => applyCoupon(100, { type: 'xx', value: 1 })).toThrow(/未知优惠券/);
  });
});
EOF
npx vitest run 2>&1 | tail -12
# 预期：Test Files 1 passed，Tests 8 passed
```

### 第 3 步：看覆盖率并找漏掉的分支

```bash
npm i -D @vitest/coverage-v8 > /dev/null 2>&1
npx vitest run --coverage 2>&1 | tail -12
# 预期：覆盖率表格；cart.js 未覆盖的分支行会被标出
```

**读覆盖率的方法**：先看未覆盖行有没有异常分支，再看有没有"永远走不到"的死代码。

## 三、动手 B：mock 时间、随机与网络

### 第 1 步：被测代码里带时间

```bash
cat > src/token.js <<'EOF'
export function makeToken(user) {
  return {
    sub: user.id,
    iat: Date.now(),
    exp: Date.now() + 30 * 60 * 1000,
    nonce: Math.random().toString(36).slice(2),
  };
}

export function isExpired(token) {
  return Date.now() > token.exp;
}
EOF

cat > tests/token.test.js <<'EOF'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeToken, isExpired } from '../src/token.js';

describe('token', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T00:00:00Z'));
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('iat 等于冻结时间', () => {
    const t = makeToken({ id: 7 });
    expect(t.iat).toBe(new Date('2026-12-12T00:00:00Z').getTime());
    expect(t.exp - t.iat).toBe(30 * 60 * 1000);
  });

  it('刚签发不过期', () => {
    expect(isExpired(makeToken({ id: 7 }))).toBe(false);
  });

  it('31 分钟后过期', () => {
    const t = makeToken({ id: 7 });
    vi.advanceTimersByTime(31 * 60 * 1000);
    expect(isExpired(t)).toBe(true);
  });

  it('nonce 由 random 决定，可固定断言', () => {
    expect(makeToken({ id: 1 }).nonce.length).toBeGreaterThan(0);
  });
});
EOF
npx vitest run tests/token.test.js 2>&1 | tail -10
# 预期：4 passed（时间已冻结，不会偶发失败）
```

| API | 作用 |
| --- | --- |
| `vi.useFakeTimers()` | 接管 `setTimeout/Date` |
| `vi.setSystemTime()` | 固定当前时间 |
| `vi.advanceTimersByTime(n)` | 快进 |
| `vi.spyOn(obj, 'm')` | 监听并可改返回值 |

### 第 2 步：mock 网络

```bash
cat > src/api.js <<'EOF'
export async function fetchUsers(kw) {
  const res = await fetch('/api/users?kw=' + encodeURIComponent(kw));
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}
EOF

cat > tests/api.test.js <<'EOF'
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchUsers } from '../src/api.js';

afterEach(() => vi.restoreAllMocks());

describe('fetchUsers', () => {
  it('正常返回数组', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => [{ id: 1, name: '水冰月' }],
    })));

    const users = await fetchUsers('水');
    expect(users).toHaveLength(1);
    expect(fetch).toHaveBeenCalledWith('/api/users?kw=%E6%B0%B4');
  });

  it('500 抛错', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })));
    await expect(fetchUsers('x')).rejects.toThrow('HTTP 500');
  });

  it('断言调用次数与参数', async () => {
    const f = vi.fn(async () => ({ ok: true, json: async () => [] }));
    vi.stubGlobal('fetch', f);
    await fetchUsers('a');
    await fetchUsers('b');
    expect(f).toHaveBeenCalledTimes(2);
    expect(f.mock.calls[1][0]).toContain('kw=b');
  });
});
EOF
npx vitest run tests/api.test.js 2>&1 | tail -10
# 预期：3 passed
```

### 第 3 步：模块级 mock（替掉整个依赖）

```bash
cat > src/logger.js <<'EOF'
export function log(msg) { console.log('[LOG]', msg); }
EOF

cat > src/service.js <<'EOF'
import { log } from './logger.js';
export function create(id) { log('create ' + id); return { id }; }
EOF

cat > tests/service.test.js <<'EOF'
import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/logger.js', () => ({ log: vi.fn() }));

import { create } from '../src/service.js';
import { log } from '../src/logger.js';

describe('service', () => {
  it('调用 logger 一次', () => {
    create(42);
    expect(log).toHaveBeenCalledWith('create 42');
  });
});
EOF
npx vitest run tests/service.test.js 2>&1 | tail -8
# 预期：1 passed，控制台没有 [LOG] 输出
```

## 四、动手 C：断点定位

### 第 1 步：四种断点

| 断点 | 怎么加 | 抓什么 |
| --- | --- | --- |
| 行断点 | Sources 面板点行号 | 常规调试 |
| 条件断点 | 右键行号 → Add conditional | 只在 `i === 999` 停 |
| 事件监听断点 | Sources → Event Listener Breakpoints | 抓 click / submit |
| 异常断点 | Sources → 勾 Pause on exceptions | 抓第一次抛错现场 |

```bash
cat > breakpoint.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>断点</title></head>
<body style="font-family:system-ui;padding:24px">
<button id="go">触发一段会报错的逻辑</button>
<pre id="out" style="color:#9aa4b2"></pre>
<script>
document.getElementById('go').onclick = function () {
  var out = document.getElementById('out');
  var acc = 0;
  for (var i = 0; i < 100; i++) {
    acc += i;
    if (i === 98) {
      var obj = null;
      out.textContent = '即将在下一行抛错';
      console.log(obj.name);        // TypeError：在这里下"异常断点"最能看清调用栈
    }
  }
  return acc;
};
</script>
</body></html>
EOF
curl -s -o /dev/null -w 'bp=%{http_code}\n' http://127.0.0.1:8012/breakpoint.html
# 预期：bp=200
```

### 第 2 步：用条件断点跳过 100 次循环

操作：Sources 打开 `breakpoint.html` → 在 `acc += i;` 行号右击 → Add conditional breakpoint → 输入 `i === 97`。

| 现象 | 说明 |
| --- | --- |
| 每次循环都停 | 用的是普通断点 |
| 只停一次 | 条件断点生效 |

### 第 3 步：`debugger` 与 sourcemap

```bash
cat > debug-me.js <<'EOF'
function calc(list) {
  let sum = 0;
  for (const it of list) {
    debugger;                 // 若开着 DevTools，会在此暂停
    sum += it.price ?? 0;
  }
  return sum;
}
console.log(calc([{ price: 1 }, {}, { price: 3 }]));
EOF
node debug-me.js
# 预期：4（Node 无调试器连接时 debugger 不生效，可加 node --inspect-brk 连 Chrome）
```

| 场景 | 命令 |
| --- | --- |
| Node 断点 | `node --inspect-brk app.js`，Chrome 打开 `chrome://inspect` |
| 已压缩的线上代码 | 上传 sourcemap 或保留 `//# sourceMappingURL` |
| 只看某函数调用次数 | DevTools → Performance → 录制后看 Call Tree |

### 第 4 步：偶发 bug 的排查顺序

| 步骤 | 做法 |
| --- | --- |
| 1 复现 | 记录输入、时间、账号 |
| 2 缩小 | 二分注释代码 / 二分数据 |
| 3 抓现场 | 异常断点 + 调用栈 |
| 4 固化 | 把复现输入写成测试用例 |
| 5 防回归 | 加断言进 CI |

```bash
npx vitest run 2>&1 | tail -6
# 预期：所有用例通过（把 bug 固化成用例后，回归会被这里拦住）
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 测试偶发失败 | 没冻结时间/随机 | `useFakeTimers` |
| 覆盖率很高但还是坏 | 测的是 mock | 减少 mock，加集成用例 |
| `toHaveBeenCalledWith` 老失败 | 参数对象引用/顺序不同 | 打印实际入参 |
| CI 里跑不过本地能过 | Node 版本/时区不同 | 固定版本与 TZ |
| 断点停在压缩代码 | 没 sourcemap | 保留 map 或映射 |
| 异常抓不到 | 异常被 try 吞了 | 在 catch 里加断点 |

## 六、五个坑

1. **只测 happy path**
   现象：线上炸在 catch 分支。
   怎么避免：每个函数至少一条异常用例。

2. **用真实网络做单测**
   现象：CI 无网就红。
   怎么避免：`stubGlobal('fetch')`。

3. **忘了 `restoreAllMocks`**
   现象：用例间互相污染。
   怎么避免：`afterEach` 统一清理。

4. **`mock.calls[0][0]` 猜参数位置**
   现象：断言写错还"通过"。
   怎么避免：用 `toHaveBeenCalledWith` 直接比对。

5. **覆盖率当 KPI**
   现象：为了数字写无效断言。
   怎么避免：盯"未覆盖的异常分支"。

## 七、本章要点与练习

**要点**

- 测试边界是"有副作用的地方"，替掉它再测；
- 三类 mock：函数 `vi.fn`、模块 `vi.mock`、环境 `vi.stubGlobal`/`useFakeTimers`；
- 时间与随机必须冻结，否则偶发失败；
- 断点四种：行、条件、事件、异常；
- bug 修完要固化成用例。

**练习**

1. 给 `applyCoupon` 加"满 200 减 30"的规则，先写失败用例再实现。
2. 用条件断点只停在 `i === 97`，截图记录调用栈。
3. 把 `tests/api.test.js` 的 fetch mock 改成"第一次 500、第二次 200"，测重试逻辑。
4. 故意删掉 `afterEach` 里的 restore，观察用例互相污染。
5. 用 `node --inspect-brk` 调试 `debug-me.js`，在 Chrome 里改一个变量值再继续。
