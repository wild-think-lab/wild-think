---
title: 组合式 API 进阶：composable、清理与依赖注入（手把手）
module: 进阶篇
summary: 从"三个页面都写了同一段请求+loading+error 逻辑，改一处要改三遍"讲起，先讲清 composable 就是"用函数封装响应式状态"、副作用的清理时机、生命周期钩子必须同步调用，再动手抽一个可复用的 useFetch、处理组件卸载时的取消、用 inject 做依赖替换（便于测试）。
minutes: 125
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：需要 Node 18+（Vite 5/6）与已有 Vue 3 项目；示例需要一个假接口，可用 `python3 -m http.server` 或 Node 起（Rocky `dnf install python3`、Ubuntu/Debian `apt install python3`、CentOS 7 需单独装）。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Vue 3 项目 | 见第 1 章第 0 步 |
| 假接口 | 可选，用延时 Promise 代替也行 |

```bash
cd ~/vue-lab/reactive-demo 2>/dev/null || { echo "先按第 1 章建项目"; exit 1; }
curl -s -o /dev/null -w 'dev=%{http_code}\n' http://localhost:5173/ || {
  npm run dev > dev.log 2>&1 & sleep 4; curl -s -o /dev/null -w 'dev=%{http_code}\n' http://localhost:5173/
}
# 预期：dev=200
```

## 一、先弄懂：composable 到底是个什么

### 三个事实

| 事实 | 说明 |
| --- | --- |
| 它就是普通函数 | 内部用 `ref`/`computed`/生命周期钩子 |
| 每次调用各有一份状态 | 不在函数外共享变量 |
| 必须在 `setup` 期间同步调用 | 否则生命周期钩子挂不上 |

### 清理时机表

| 副作用 | 什么时候清 |
| --- | --- |
| `setInterval` | `onUnmounted` / `onScopeDispose` |
| 事件监听 | 同上，或用 `AbortSignal` |
| 进行中的请求 | `AbortController` + 卸载时 abort |
| `watch` | 组件销毁自动停；在 effectScope 外要手动 |

### inject 的价值不只是"跨层传值"

| 用途 | 好处 |
| --- | --- |
| 提供 API 客户端 | 测试时注入假实现 |
| 提供 clock/now 函数 | 测时间相关逻辑 |
| 提供配置 | 一个应用多实例不同配置 |

## 二、动手 A：把重复逻辑抽成 useFetch

### 第 1 步：先看"重复三遍"的原样

```bash
mkdir -p src/composables src/components
cat > src/components/PageRaw.vue <<'EOF'
<template>
  <div class="box">
    <h2>每页都重复的写法</h2>
    <p v-if="loading">加载中...</p>
    <p v-else-if="error" class="err">{{ error }}</p>
    <ul v-else><li v-for="it in data" :key="it">{{ it }}</li></ul>
    <button @click="load">重新加载</button>
  </div>
</template>

<script setup>
import { ref, onMounted } from 'vue';

const data = ref([]);
const loading = ref(false);
const error = ref('');

async function load() {
  loading.value = true; error.value = '';
  try {
    await new Promise((r) => setTimeout(r, 600));
    data.value = ['水冰月', '水野亚美', '火野丽'];
  } catch (e) {
    error.value = e.message;
  } finally {
    loading.value = false;
  }
}

onMounted(load);
</script>

<style scoped>
.box { background: #1b1f27; padding: 16px; border-radius: 10px; font-family: system-ui; color: #e6e8ee; }
.err { color: #ff6b6b; }
button { font: inherit; padding: 6px 12px; border: 0; border-radius: 6px; background: #ff8a3d; cursor: pointer; }
</style>
EOF
echo ok
# 预期：写入反例组件
```

### 第 2 步：抽成 composable

```bash
cat > src/composables/useAsync.js <<'EOF'
import { ref, shallowRef, onScopeDispose } from 'vue';

/**
 * 把"loading / error / data / 重试 / 卸载取消"封装一次
 * @param {(signal: AbortSignal) => Promise<any>} task
 * @param {{ immediate?: boolean }} options
 */
export function useAsync(task, options = {}) {
  const { immediate = true } = options;

  const data = shallowRef(null);
  const loading = ref(false);
  const error = ref('');
  const lastAt = ref(0);
  const count = ref(0);

  let ctrl = null;

  async function run() {
    if (ctrl) ctrl.abort();              // 上一次没结束就取消，避免竞态
    ctrl = new AbortController();
    const my = ++count;

    loading.value = true;
    error.value = '';
    try {
      const result = await task(ctrl.signal);
      if (my !== count) return;          // 有更新的请求，丢弃本次结果
      data.value = result;
      lastAt.value = Date.now();
    } catch (e) {
      if (e.name === 'AbortError') return;
      error.value = e.message || String(e);
    } finally {
      if (my === count) loading.value = false;
    }
  }

  onScopeDispose(() => { if (ctrl) ctrl.abort(); });   // 组件卸载自动取消

  if (immediate) run();

  return { data, loading, error, lastAt, run };
}
EOF

cat > src/components/PageA.vue <<'EOF'
<template>
  <div class="box">
    <h2>抽成 composable 之后</h2>
    <p v-if="loading">加载中...</p>
    <p v-else-if="error" class="err">{{ error }}</p>
    <ul v-else><li v-for="it in data" :key="it">{{ it }}</li></ul>
    <p class="meta">最近一次成功：{{ lastAt ? new Date(lastAt).toLocaleTimeString() : '—' }}</p>
    <button @click="run">重新加载</button>
    <button @click="fail">制造一次失败</button>
  </div>
</template>

<script setup>
import { useAsync } from '../composables/useAsync.js';

let shouldFail = false;

const { data, loading, error, lastAt, run } = useAsync(
  async (signal) => {
    await new Promise((r) => setTimeout(r, 600));
    if (signal.aborted) throw new DOMException('取消', 'AbortError');
    if (shouldFail) throw new Error('接口 500：模拟失败');
    return ['水冰月', '水野亚美', '火野丽'];
  },
  { immediate: true }
);

function fail() { shouldFail = true; run(); }
</script>

<style scoped>
.box { background: #1b1f27; padding: 16px; border-radius: 10px; font-family: system-ui; color: #e6e8ee; }
.err { color: #ff6b6b; }
.meta { color: #9aa4b2; font-size: 13px; }
button { font: inherit; padding: 6px 12px; margin-right: 8px; border: 0; border-radius: 6px; background: #ff8a3d; cursor: pointer; }
</style>
EOF
echo ok
# 预期：composable 与使用方写入
```

### 第 3 步：验证三件事

| 验证点 | 操作 | 预期 |
| --- | --- | --- |
| 状态互不共享 | 同页放两个 `PageA` | 各自 loading 互不影响 |
| 卸载自动取消 | 切走路由再切回 | 不报错、不警告 |
| 连点不竞态 | 快速点"重新加载"5 次 | 只渲染最后一次结果 |

```bash
cat > src/components/TwoInstances.vue <<'EOF'
<template>
  <div>
    <p class="hint">下面两个组件各持一份状态：连点左边"重新加载"，右边不受影响</p>
    <div class="grid">
      <PageA /><PageA />
    </div>
  </div>
</template>

<script setup>
import PageA from './PageA.vue';
</script>

<style scoped>
.grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.hint { color: #9aa4b2; font-family: system-ui; }
</style>
EOF
curl -s -o /dev/null -w 'page=%{http_code}\n' http://localhost:5173/
# 预期：page=200（在 App.vue 里引入 TwoInstances 后可见）
```

## 三、动手 B：生命周期钩子的三条硬规矩

### 第 1 步：钩子必须同步注册

```bash
cat > src/composables/useBadHook.js <<'EOF'
import { onMounted } from 'vue';

export async function useBadHook() {
  await Promise.resolve();     // 这行让后续代码跑到微任务里
  onMounted(() => console.log('这个钩子永远不会被调用，控制台会有警告'));
}
EOF

cat > src/composables/useGoodHook.js <<'EOF'
import { onMounted } from 'vue';

export function useGoodHook() {
  onMounted(() => console.log('[useGoodHook] 挂载了，钩子正常执行'));
}
EOF
node -e "console.log('规则：onMounted/onUnmounted 等必须在 setup 同步执行期间注册')"
# 预期：打印规则
```

| 写法 | 结果 |
| --- | --- |
| `setup` 里同步调 `onMounted` | 正常 |
| `await` 之后调 | 警告 "no active component instance" |
| 在 `setTimeout` 里调 | 同上 |

### 第 2 步：`onScopeDispose` vs `onUnmounted`

| API | 何时触发 | 用在哪 |
| --- | --- | --- |
| `onUnmounted` | 组件卸载 | 组件内部 |
| `onScopeDispose` | 所在的 effectScope 停止 | composable 内部（更通用） |
| `onBeforeUnmount` | 卸载前 | 需要先读 DOM 时 |

```bash
cat > src/composables/useTicker.js <<'EOF'
import { ref, onScopeDispose, getCurrentScope } from 'vue';

export function useTicker(interval = 1000) {
  const ticks = ref(0);
  const id = setInterval(() => { ticks.value++; }, interval);

  const stop = () => clearInterval(id);

  if (getCurrentScope()) onScopeDispose(stop);   // 有作用域才注册，独立使用也不报错

  return { ticks, stop };
}
EOF
echo ok
# 预期：写入 useTicker
```

### 第 3 步：独立使用时的 effectScope

```bash
node -e "
import('vue').then(({ effectScope, ref, onScopeDispose }) => {
  const scope = effectScope();
  scope.run(() => {
    const n = ref(0);
    onScopeDispose(() => console.log('scope 停止，清理执行'));
  });
  scope.stop();
});
"
# 预期：scope 停止，清理执行
```

## 四、动手 C：用 inject 做可替换依赖

### 第 1 步：把 API 客户端做成可注入

```bash
cat > src/composables/apiKey.js <<'EOF'
export const ApiKey = Symbol('api');
EOF

cat > src/composables/useUserApi.js <<'EOF'
import { inject } from 'vue';
import { ApiKey } from './apiKey.js';

export function useUserApi() {
  const api = inject(ApiKey);
  if (!api) throw new Error('缺少 ApiKey 注入：请在根组件 provide');
  return {
    list: () => api.get('/users'),
    detail: (id) => api.get('/users/' + id),
  };
}
EOF

cat > src/components/InjectedPage.vue <<'EOF'
<template>
  <div class="box">
    <h2>可替换依赖</h2>
    <p v-if="loading">加载中...</p>
    <ul v-else><li v-for="u in users" :key="u.id">{{ u.name }}</li></ul>
    <p class="meta">当前用的是：{{ mode }}</p>
  </div>
</template>

<script setup>
import { inject, ref, onMounted } from 'vue';
import { ApiKey } from '../composables/apiKey.js';
import { useUserApi } from '../composables/useUserApi.js';

const api = inject(ApiKey);
const users = ref([]);
const loading = ref(true);
const mode = ref(api.mode);

const userApi = useUserApi();

onMounted(async () => {
  users.value = await userApi.list();
  loading.value = false;
});
</script>

<style scoped>
.box { background: #1b1f27; padding: 16px; border-radius: 10px; font-family: system-ui; color: #e6e8ee; }
.meta { color: #9aa4b2; font-size: 13px; }
</style>
EOF
echo ok
# 预期：key、hook、使用方写入
```

### 第 2 步：真实现与假实现切换

```bash
cat > src/components/InjectProvider.vue <<'EOF'
<template>
  <div>
    <p>
      <button @click="useReal = true">用真实 API</button>
      <button @click="useReal = false">用 Mock API</button>
    </p>
    <InjectedPage />
  </div>
</template>

<script setup>
import { ref, provide, computed, watchEffect } from 'vue';
import { ApiKey } from '../composables/apiKey.js';
import InjectedPage from './InjectedPage.vue';

const useReal = ref(false);

const realApi = {
  mode: '真实 HTTP',
  async get(path) {
    const res = await fetch(path);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  },
};

const mockApi = {
  mode: 'Mock（内存数据）',
  async get() {
    await new Promise((r) => setTimeout(r, 200));
    return [{ id: 1, name: '木野真琴' }, { id: 2, name: '爱野美奈子' }];
  },
};

// provide 的值可以是 computed，切换时自动生效
provide(ApiKey, computed(() => (useReal.value ? realApi : mockApi)).value);

watchEffect(() => {
  console.log('当前模式：', useReal.value ? '真实' : 'Mock');
});
</script>
EOF
node -e "console.log('注意：上面 provide 写成 computed(...).value 只会取一次；要可切换请看下方修正')"
# 预期：提示（下一步给出正确写法）
```

### 第 3 步：可切换的正确写法

```bash
cat > src/components/InjectProvider.vue <<'EOF'
<template>
  <div class="wrap">
    <p>
      <button @click="mode = 'mock'">用 Mock API</button>
      <button @click="mode = 'real'">用真实 API（本机没有 /users，会报错）</button>
      <span class="meta">当前：{{ mode }}</span>
    </p>
    <InjectedPage :key="mode" />
    <p class="meta">用 :key 强制重建，是因为 inject 取的是"注入那一刻的值"</p>
  </div>
</template>

<script setup>
import { ref, provide, shallowRef } from 'vue';
import { ApiKey } from '../composables/apiKey.js';
import InjectedPage from './InjectedPage.vue';

const mode = ref('mock');

const realApi = {
  mode: '真实 HTTP',
  async get(path) {
    const res = await fetch(path);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  },
};

const mockApi = {
  mode: 'Mock（内存数据）',
  async get() {
    await new Promise((r) => setTimeout(r, 200));
    return [{ id: 1, name: '木野真琴' }, { id: 2, name: '爱野美奈子' }];
  },
};

// 每次 mode 变都重新 provide（父级重渲染时执行）
provide(ApiKey, mode.value === 'real' ? realApi : mockApi);
</script>

<style scoped>
.wrap { font-family: system-ui; color: #e6e8ee; }
.meta { color: #9aa4b2; font-size: 13px; }
button { font: inherit; padding: 6px 12px; margin-right: 8px; border: 0; border-radius: 6px; background: #232833; color: #e6e8ee; cursor: pointer; }
</style>
EOF
curl -s -o /dev/null -w 'inj=%{http_code}\n' http://localhost:5173/
# 预期：inj=200（引入后切换按钮能换掉数据源）
```

| 做法 | 是否可切换 | 说明 |
| --- | --- | --- |
| `provide(Key, fixedObject)` | 否 | 常用于配置、客户端实例 |
| `provide(Key, ref(x))` + 用 `.value` | 是 | 需要消费者读 ref |
| 切模式 + `:key` 重建 | 是 | 最直观，适合测试注入 |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 控制台警告 no active component instance | 钩子在 await 之后注册 | 移到同步区 |
| 切走页面还报错 | 没取消进行中的请求 | `AbortController` |
| 两个组件状态串了 | 状态定义在函数外 | 移到函数内 |
| 连点结果乱 | 没丢弃过期响应 | 序号比对 |
| inject 报"缺少注入" | provider 不在祖先链 | 看层级/Key 引用 |
| 卸载后定时器还在跑 | 只写了 `onUnmounted` 在错误位置 | 用 `onScopeDispose` |

## 六、五个坑

1. **`useXxx` 里用模块级变量存状态**
   现象：所有组件共享同一份数据。
   怎么避免：状态在函数内创建。

2. **`await` 之后注册钩子**
   现象：钩子静默失效。
   怎么避免：同步注册，异步逻辑放钩子内。

3. **忘记处理 AbortError**
   现象：控制台红色一片。
   怎么避免：先判 `e.name === 'AbortError'`。

4. **provide 一个会在外部被改的对象**
   现象：消费者读到意外值。
   怎么避免：`readonly` 或提供方法。

5. **composable 里 `throw` 而不返回 error**
   现象：一处失败整页白屏。
   怎么避免：统一 error ref + 组件决定怎么展示。

## 七、本章要点与练习

**要点**

- composable = 普通函数 + 响应式状态 + 生命周期；
- 状态一定在函数内创建，避免跨实例共享；
- 钩子必须同步注册，异步清理用 `onScopeDispose`；
- 请求要能取消，过期结果要丢弃；
- inject 可用于依赖替换，切换时注意重建。

**练习**

1. 给 `useAsync` 加 `retry(n)` 与指数退避。
2. 用两个 `PageA` 验证状态隔离，截图对比 loading 不同步。
3. 把 `useTicker` 用在组件里，卸载后打印 `stop` 是否被调用。
4. 把 `InjectProvider` 改成 `provide(Key, readonly(ref))`，写出消费者读取方式。
5. 用 `effectScope` 在组件外组织两个 composable，并手动 `stop()` 验证清理。
