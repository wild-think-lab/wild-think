---
title: 测试与质量：组件测试边界与 e2e 取舍（手把手）
module: 进阶篇
summary: 从"手改了 20 个组件，不知道哪几个还正常"讲起，先讲清测试金字塔在 Vue 项目里怎么落、组件测试的边界是"用户可见行为"、异步更新为什么要 await，再动手用 vitest + @vue/test-utils 写纯函数测试与组件测试、用桩替掉子组件、最后判断哪些流程必须交给 Playwright 做 e2e。
minutes: 135
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：需要 Node 18+（vitest 2 与 Vite 5/6）。Rocky/CentOS 8+：`dnf module install nodejs:20`；Ubuntu 22.04 自带 Node 12 装不动，需 NodeSource/nvm；Debian 12 自带 Node 18 可用；CentOS 7 必须 NodeSource。e2e 需要下载浏览器二进制，国内网络慢可先只做前两节。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Vue 3 项目 | 见第 1 章第 0 步 |
| vitest / @vue/test-utils / jsdom | 本章安装 |

```bash
cd ~/vue-lab/reactive-demo 2>/dev/null || { echo "先按第 1 章建项目"; exit 1; }
npm i -D vitest@2 @vue/test-utils@2 jsdom @vitejs/plugin-vue > /dev/null 2>&1
npx vitest --version
node -e "console.log('test-utils:', require('./node_modules/@vue/test-utils/package.json').version)"
# 预期：2.x.x 与 2.x.x
```

### 装法与发行版差异（Node 与包管理器）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Node 20 | 先加 NodeSource 源：`curl -fsSL https://rpm.nodesource.com/setup_20.x \| bash -` 再 `yum install -y nodejs` | `dnf module install nodejs:20` | 22.04 自带 Node 12 不够，用 nvm 或 NodeSource：`curl -fsSL https://deb.nodesource.com/setup_20.x \| sudo -E bash - && sudo apt install -y nodejs` | 12 自带 Node 18 可用；要 20 用 NodeSource |
| 装 pnpm | `npm i -g pnpm` | 同左 | 同左 | 同左 |
| 换 npm 源 | `npm config set registry https://registry.npmmirror.com` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 自带 Node 太老且 `dnf module` 不存在，必须走 NodeSource 或 nvm；Ubuntu 22.04 自带 Node 12 装不了 vite 5 / vue 3.4 的新特性，务必升到 18+ 再动手。

## 一、先弄懂：金字塔与"测什么"

### 三层分工

| 层 | 测什么 | 工具 | 数量 |
| --- | --- | --- | --- |
| 单元 | 纯函数、规则、工具 | vitest | 最多 |
| 组件 | 渲染结果、交互、emit | @vue/test-utils | 中等 |
| e2e | 真实浏览器里的关键流程 | Playwright | 最少（3–10 条） |

### 组件测试的边界

| 该断言 | 不该断言 |
| --- | --- |
| 文本/可见元素 | 内部 `ref` 的名字 |
| 点击后 emit 的参数 | 私有方法是否被调用 |
| 禁用态、错误提示 | CSS 具体颜色值 |
| 条件渲染的分支 | 组件内部实现顺序 |

**一句话**：断言"用户能感知到的东西"。

### 为什么必须 await

| 动作 | 为什么要 await |
| --- | --- |
| 改 props / 触事件 | DOM 更新在微任务里 |
| `setValue` | 同上 |
| 异步接口返回 | 要用 `flushPromises` 清微任务 |

## 二、动手 A：纯函数测试（最快见效）

### 第 1 步：被测规则

```bash
mkdir -p tests
cat > src/forms/rules.js <<'EOF'
export const rules = {
  username(v) {
    if (!v) return '用户名必填';
    if (!/^[a-zA-Z][a-zA-Z0-9_]{3,15}$/.test(v)) return '字母开头，4–16 位字母数字下划线';
    return '';
  },
  age(v) {
    if (v === '' || v == null) return '年龄必填';
    const n = Number(v);
    if (!Number.isInteger(n)) return '必须是整数';
    if (n < 18 || n > 120) return '需在 18–120 之间';
    return '';
  },
};

export function summarize(errors) {
  const list = Object.entries(errors).filter(([, v]) => v);
  return { count: list.length, first: list[0] ? list[0][0] : null };
}
EOF

cat > tests/rules.test.js <<'EOF'
import { describe, it, expect } from 'vitest';
import { rules, summarize } from '../src/forms/rules.js';

describe('rules.username', () => {
  it('合法', () => {
    expect(rules.username('shuiyamei')).toBe('');
  });
  it.each([
    ['', '用户名必填'],
    ['1abc', '字母开头，4–16 位字母数字下划线'],
    ['ab', '字母开头，4–16 位字母数字下划线'],
    ['a'.repeat(17), '字母开头，4–16 位字母数字下划线'],
  ])('非法 %s', (input, msg) => {
    expect(rules.username(input)).toBe(msg);
  });
});

describe('rules.age', () => {
  it('边界 18 与 120 通过', () => {
    expect(rules.age(18)).toBe('');
    expect(rules.age(120)).toBe('');
  });
  it('17 与 121 不通过', () => {
    expect(rules.age(17)).toBe('需在 18–120 之间');
    expect(rules.age(121)).toBe('需在 18–120 之间');
  });
  it('小数不通过', () => {
    expect(rules.age(18.5)).toBe('必须是整数');
  });
  it('空值必填', () => {
    expect(rules.age('')).toBe('年龄必填');
  });
});

describe('summarize', () => {
  it('统计并取第一个字段', () => {
    expect(summarize({ a: 'x', b: '', c: 'y' })).toEqual({ count: 2, first: 'a' });
  });
  it('全空返回 0', () => {
    expect(summarize({ a: '', b: '' })).toEqual({ count: 0, first: null });
  });
});
EOF
npx vitest run tests/rules.test.js 2>&1 | tail -8
# 预期：Tests 9 passed（it.each 会展开成多条）
```

## 三、动手 B：组件测试

### 第 1 步：配置 vitest（jsdom 环境）

```bash
cat > vitest.config.js <<'EOF'
import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  test: {
    environment: 'jsdom',
    include: ['tests/**/*.test.js'],
    globals: false,
    restoreMocks: true,
  },
});
EOF

cat > src/components/Counter.vue <<'EOF'
<template>
  <div class="counter">
    <button data-test="dec" :disabled="n <= min" @click="change(-step)">-</button>
    <span data-test="value">{{ n }}</span>
    <button data-test="inc" :disabled="n >= max" @click="change(step)">+</button>
    <p v-if="n >= max" class="warn">已到上限</p>
  </div>
</template>

<script setup>
import { ref, watch } from 'vue';

const props = defineProps({
  modelValue: { type: Number, default: 0 },
  min: { type: Number, default: 0 },
  max: { type: Number, default: 10 },
  step: { type: Number, default: 1 },
});
const emit = defineEmits(['update:modelValue', 'reach-max']);

const n = ref(props.modelValue);

watch(() => props.modelValue, (v) => { n.value = v; });

function change(delta) {
  const next = Math.min(props.max, Math.max(props.min, n.value + delta));
  n.value = next;
  emit('update:modelValue', next);
  if (next >= props.max) emit('reach-max', next);
}
</script>

<style scoped>
.counter { display: flex; gap: 8px; align-items: center; font-family: system-ui; }
.warn { color: #ff8a3d; }
</style>
EOF
echo ok
# 预期：配置与组件写入
```

### 第 2 步：写组件测试（渲染、交互、emit、边界）

```bash
cat > tests/Counter.test.js <<'EOF'
import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import Counter from '../src/components/Counter.vue';

describe('Counter', () => {
  it('默认渲染 modelValue', () => {
    const w = mount(Counter, { props: { modelValue: 3 } });
    expect(w.get('[data-test="value"]').text()).toBe('3');
  });

  it('点 + 后 emit 新值', async () => {
    const w = mount(Counter, { props: { modelValue: 3, step: 2 } });
    await w.get('[data-test="inc"]').trigger('click');
    expect(w.emitted('update:modelValue')[0]).toEqual([5]);
    expect(w.get('[data-test="value"]').text()).toBe('5');   // 本地状态也更新
  });

  it('到上限时按钮禁用并 emit reach-max', async () => {
    const w = mount(Counter, { props: { modelValue: 9, max: 10 } });
    await w.get('[data-test="inc"]').trigger('click');
    expect(w.emitted('reach-max')[0]).toEqual([10]);
    expect(w.get('[data-test="inc"]').attributes('disabled')).toBeDefined();
    expect(w.text()).toContain('已到上限');
  });

  it('到下限时减号禁用', () => {
    const w = mount(Counter, { props: { modelValue: 0, min: 0 } });
    expect(w.get('[data-test="dec"]').attributes('disabled')).toBeDefined();
  });

  it('props 变化会同步到内部', async () => {
    const w = mount(Counter, { props: { modelValue: 1 } });
    await w.setProps({ modelValue: 7 });
    expect(w.get('[data-test="value"]').text()).toBe('7');
  });

  it('不越界：min 为 2 时点减号停在 2', async () => {
    const w = mount(Counter, { props: { modelValue: 2, min: 2 } });
    await w.get('[data-test="dec"]').trigger('click');   // 按钮禁用，trigger 无效
    expect(w.get('[data-test="value"]').text()).toBe('2');
  });
});
EOF
npx vitest run tests/Counter.test.js 2>&1 | tail -10
# 预期：6 passed
```

### 第 3 步：异步组件与桩（stub）

```bash
cat > src/components/UserCard.vue <<'EOF'
<template>
  <article class="card">
    <h3>{{ user?.name || '加载中...' }}</h3>
    <Avatar :src="user?.avatar" />
    <button @click="load">刷新</button>
  </article>
</template>

<script setup>
import { ref } from 'vue';
import Avatar from './Avatar.vue';

const user = ref(null);

async function load() {
  user.value = null;
  await new Promise((r) => setTimeout(r, 100));
  user.value = { name: '水冰月', avatar: '/a.png' };
}
</script>

<style scoped>
.card { background: #1b1f27; color: #e6e8ee; padding: 12px; border-radius: 8px; font-family: system-ui; }
</style>
EOF

cat > src/components/Avatar.vue <<'EOF'
<template>
  <img :src="src" alt="avatar" class="avatar" />
</template>

<script setup>
defineProps({ src: { type: String, default: '' } });
</script>

<style scoped>.avatar { width: 32px; height: 32px; border-radius: 50%; }</style>
EOF

cat > tests/UserCard.test.js <<'EOF'
import { describe, it, expect } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import UserCard from '../src/components/UserCard.vue';

describe('UserCard', () => {
  it('初始显示加载中', () => {
    const w = mount(UserCard, { global: { stubs: { Avatar: true } } });
    expect(w.text()).toContain('加载中');
  });

  it('点刷新后显示用户名（用桩替掉 Avatar）', async () => {
    const w = mount(UserCard, { global: { stubs: { Avatar: true } } });

    await w.get('button').trigger('click');
    expect(w.text()).toContain('加载中');          // 还没到点

    await flushPromises();                          // 等 100ms 定时器触发的 promise
    await new Promise((r) => setTimeout(r, 120));   // 定时器是真实的，这里真的等
    await w.vm.$nextTick();

    expect(w.text()).toContain('水冰月');
    expect(w.findComponent({ name: 'Avatar' }).exists()).toBe(false);   // 桩被使用
  });

  it('用假实现替掉 Avatar 并断言 props', () => {
    const w = mount(UserCard, {
      global: {
        stubs: {
          Avatar: { props: ['src'], template: '<i class="fake-avatar" :data-src="src" />' },
        },
      },
    });
    expect(w.find('.fake-avatar').exists()).toBe(true);
  });
});
EOF
npx vitest run tests/UserCard.test.js 2>&1 | tail -10
# 预期：3 passed
```

| 手段 | 用途 |
| --- | --- |
| `stubs: { 组件: true }` | 完全替掉，不渲染 |
| `stubs: { 组件: {template} }` | 用轻量模板替换 |
| `flushPromises()` | 清空微任务队列 |
| 真实定时器 | 需要 `setTimeout` 真的走 |

## 四、动手 C：什么时候必须上 e2e

### 第 1 步：判断表

| 场景 | 组件测试够吗 | 要 e2e 吗 |
| --- | --- | --- |
| 表单校验规则 | 够 | 不用 |
| 路由跳转 + 守卫 | 勉强 | **要** |
| 登录 → 下单 → 支付 | 不够 | **必须** |
| 文件上传、拖拽 | 不够 | 要 |
| 跨域、cookie、重定向 | 不行 | **必须** |
| 视觉回归 | 不行 | 要（截图对比） |

### 第 2 步：Playwright 最小可用流程

```bash
npm i -D @playwright/test > /dev/null 2>&1
npx playwright install chromium 2>&1 | tail -3
# 预期：下载 chromium（国内网络慢可跳过，改用已有 Chrome：channel: 'chrome'）
```

```bash
cat > playwright.config.js <<'EOF'
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  use: {
    baseURL: 'http://127.0.0.1:4173',
    channel: 'chrome',        // 用本机 Chrome，省一次下载
    trace: 'on-first-retry',
  },
  webServer: {
    command: 'npx vite preview --port 4173',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: true,
    timeout: 60000,
  },
});
EOF

mkdir -p e2e
cat > e2e/smoke.spec.js <<'EOF'
import { test, expect } from '@playwright/test';

test('首页可打开并渲染出导航', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('nav')).toBeVisible();
});

test('深链刷新不 404（SPA 回退生效）', async ({ page }) => {
  const res = await page.goto('/user/1');
  expect(res.status()).toBeLessThan(400);
  await expect(page.locator('h2')).toContainText('用户详情');
});
EOF
head -6 playwright.config.js
# 预期：打印配置头部（真正运行需先 npm run build）
```

```bash
npm run build > build.log 2>&1 && npx playwright test 2>&1 | tail -10
# 预期：2 passed（若本机无 Chrome，把 channel 改成 'chromium' 并安装）
```

### 第 3 步：质量闸门放在哪

| 阶段 | 跑什么 | 时长目标 |
| --- | --- | --- |
| 提交前（本地） | 单元 + 组件 | < 10s |
| PR | 单元 + 组件 + 构建 | < 3min |
| 合并后 | e2e 冒烟 3–5 条 | < 5min |
| 发布前 | e2e 全量 + 视觉回归 | 可长 |

```bash
npx vitest run 2>&1 | tail -6
# 预期：所有测试文件通过
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 断言 DOM 没更新 | 忘了 `await trigger` | 加 await |
| `emitted()` 为空 | 事件名拼错 | 对照 `defineEmits` |
| 异步组件一直"加载中" | 定时器没等 | `flushPromises` + 延时 |
| 桩没生效 | 组件是 `<script setup>` 且名字大小写不同 | 用 `findComponent({name})` 核对 |
| e2e 深层路由 404 | preview 前没 build 或没回退 | 先 `npm run build` |
| CI 偶发红 | 真实定时器/网络 | 冻结时间、禁网 |

## 六、五个坑

1. **断言 CSS 颜色/像素**
   现象：改主题就红一片。
   怎么避免：断言语义（禁用、可见、文本）。

2. **不 await 就断言**
   现象：时过时不过。
   怎么避免：所有 `trigger`/`setProps` 都 await。

3. **测试里用真实网络**
   现象：CI 无网必红。
   怎么避免：桩掉请求或 MSW。

4. **一个 e2e 覆盖全部流程**
   现象：一处改动全红，难定位。
   怎么避免：按用户旅程拆小。

5. **只测 happy path**
   现象：线上炸在错误分支。
   怎么避免：每个组件至少一条错误/边界用例。

## 七、本章要点与练习

**要点**

- 三层金字塔：单元最多、组件居中、e2e 精挑；
- 组件测试只断言用户可见行为；
- 一切 DOM 更新都要 await；
- 异步用 `flushPromises`，子组件用桩隔离；
- 路由守卫、登录、跨域、上传必须 e2e。

**练习**

1. 给 `rules.username` 加"不能全数字"规则，先写红再写实现。
2. 给 `Counter` 加 `data-test="reset"`，写一条"点了回 0"的用例。
3. 用自定义桩替掉 `Avatar`，断言拿到的 `src` 是 `/a.png`。
4. 写一条 e2e：从首页点"用户 1"，断言 URL 与标题都正确。
5. 把 `vitest.config.js` 的 `environment` 改成 `node`，观察组件测试怎么报错（理解为什么需要 jsdom）。
