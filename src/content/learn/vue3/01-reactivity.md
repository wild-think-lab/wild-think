---
title: Vue 3 的响应式：ref 与 reactive 凭什么自动更新（手把手）
module: 入门篇
summary: 从"我改了对象里的值，页面却纹丝不动"讲起，先讲清 Proxy 拦了哪些操作、track 与 trigger 怎么配对，再动手建一个 Vue 3 项目、用 console 观察读取与写入时到底触发了什么、复现"解构丢响应性"并修好，最后搞清 ref 与 reactive 的选择边界。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：需要 Node 18+（Vite 5/6 要求）。Rocky/CentOS 8+：`dnf module install nodejs:20`；Ubuntu 22.04 自带 Node 12 **跑不了 Vite**，必须 NodeSource/nvm；Debian 12 自带 Node 18 可用；CentOS 7 必须 NodeSource。国内慢先执行 `npm config set registry https://registry.npmmirror.com`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Node 18+ / npm | 建项目、跑 dev |
| 浏览器 | 看页面与控制台 |

```bash
node -v && npm -v
# 预期：v18+ 与 9+
mkdir -p ~/vue-lab && cd ~/vue-lab
```

### 第 0 步：建一个 Vue 3 项目

```bash
npm create vite@latest reactive-demo -- --template vue > /dev/null 2>&1
cd reactive-demo
npm install > /dev/null 2>&1
ls src
# 预期：App.vue  components  main.js  style.css
```

```bash
npm run dev > dev.log 2>&1 &
sleep 4
tail -5 dev.log
# 预期：Local: http://localhost:5173/
```

浏览器打开 `http://localhost:5173/`，看到 Vite + Vue 默认页即成功。

### 装法与发行版差异（Node 与包管理器）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Node 20 | 先加 NodeSource 源：`curl -fsSL https://rpm.nodesource.com/setup_20.x \| bash -` 再 `yum install -y nodejs` | `dnf module install nodejs:20` | 22.04 自带 Node 12 不够，用 nvm 或 NodeSource：`curl -fsSL https://deb.nodesource.com/setup_20.x \| sudo -E bash - && sudo apt install -y nodejs` | 12 自带 Node 18 可用；要 20 用 NodeSource |
| 装 pnpm | `npm i -g pnpm` | 同左 | 同左 | 同左 |
| 换 npm 源 | `npm config set registry https://registry.npmmirror.com` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 自带 Node 太老且 `dnf module` 不存在，必须走 NodeSource 或 nvm；Ubuntu 22.04 自带 Node 12 装不了 vite 5 / vue 3.4 的新特性，务必升到 18+ 再动手。

## 一、先弄懂：Proxy 的两件事

### track 与 trigger

| 阶段 | 动作 | 调用 |
| --- | --- | --- |
| 读到属性 | 记录"谁依赖了这个属性" | `track(target, key)` |
| 写属性 | 找出所有依赖者并重新执行 | `trigger(target, key)` |

```text
渲染函数执行 → 读到 state.count → 记下"渲染依赖 count"
state.count++ → trigger → 渲染函数重新执行 → 页面更新
```

### 为什么必须是 Proxy

| 方案 | 问题 |
| --- | --- |
| `Object.defineProperty`（Vue 2） | 新增/删除属性要 `$set`，数组下标要重写方法 |
| Proxy（Vue 3） | 增删改查、数组索引、`in`、`delete` 全都能拦 |

### ref 与 reactive 的选择

| API | 适用于 | 访问方式 | 注意 |
| --- | --- | --- | --- |
| `ref(x)` | 任意值（含基本类型） | 脚本里 `.value`，模板里自动解包 | 最通用 |
| `reactive(obj)` | 对象/数组 | 直接 `obj.x` | 解构会丢响应性 |
| `shallowRef` | 大对象整体替换 | `.value` | 内部改动不触发 |
| `shallowReactive` | 只关心顶层字段 | 直接访问 | 深层不追踪 |

## 二、动手 A：看清"读"和"写"到底发生了什么

### 第 1 步：写一个能看见副作用的组件

```bash
cat > src/components/Track.vue <<'EOF'
<template>
  <div class="card">
    <h2>track / trigger 观察台</h2>
    <p>count = <b>{{ state.count }}</b>（模板渲染依赖了 count）</p>
    <p>other = <b>{{ state.other }}</b>（模板没用到 other）</p>
    <p>
      <button @click="incCount">count++（应触发重渲染）</button>
      <button @click="incOther">other++（不应触发重渲染）</button>
    </p>
    <p class="hint">按 F12 打开 Console，点按钮看日志与渲染次数</p>
  </div>
</template>

<script setup>
import { reactive, onUpdated, ref } from 'vue';

const state = reactive({ count: 0, other: 0 });
const renders = ref(0);

onUpdated(() => {
  renders.value++;
  console.log('[重渲染] 第', renders.value, '次；count =', state.count, ', other =', state.other);
});

function incCount() {
  console.log('--- 写 count 前');
  state.count++;
  console.log('--- 写 count 后（重渲染发生在微任务里）');
}

function incOther() {
  state.other++;
  console.log('--- 写 other 后（没人依赖它，不重渲染）');
}
</script>

<style scoped>
.card { background: #1b1f27; color: #e6e8ee; padding: 16px; border-radius: 10px; font-family: system-ui; }
button { font: inherit; padding: 6px 12px; margin-right: 8px; border: 0; border-radius: 6px; background: #ff8a3d; cursor: pointer; }
.hint { color: #9aa4b2; font-size: 13px; }
</style>
EOF
echo "已写入 Track.vue"
# 预期：生成 src/components/Track.vue
```

### 第 2 步：挂到 App.vue 上

```bash
cat > src/App.vue <<'EOF'
<template>
  <Track />
</template>

<script setup>
import Track from './components/Track.vue';
</script>
EOF
sleep 2
curl -s -o /dev/null -w 'dev=%{http_code}\n' http://localhost:5173/
# 预期：dev=200；页面出现"track / trigger 观察台"
```

### 第 3 步：验证结论

| 操作 | Console 里看到 | 结论 |
| --- | --- | --- |
| 点 count++ | `[重渲染] 第 1 次` | 模板读过 count → 被 track |
| 点 other++ | 只看到"写 other 后"，无重渲染 | 模板没读过 other → 没被 track |
| 连续点 count 三次 | 可能只重渲染 1 次 | 同一 tick 内合并 |

**关键理解**：响应式不是"改了值就刷新"，而是"**谁读过这个值，谁才在它变时被通知**"。

## 三、动手 B：解构丢响应性——复现与修复

### 第 1 步：复现有 bug 的写法

```bash
cat > src/components/Destructure.vue <<'EOF'
<template>
  <div class="card">
    <h2>解构丢响应性</h2>
    <p>错误写法：count = {{ count }}（点了不变）</p>
    <p>正确写法：count = {{ state.count }}（点了会变）</p>
    <p>toRefs 写法：count = {{ c.value }}（点了也会变）</p>
    <p>
      <button @click="bad">改解构出来的 count</button>
      <button @click="good">改 state.count</button>
      <button @click="fix">改 toRefs 出来的 c</button>
    </p>
  </div>
</template>

<script setup>
import { reactive, toRefs } from 'vue';

const state = reactive({ count: 0 });

const { count } = state;        // 拿到的只是一个数字（0），与 state 断开了
const { count: c } = toRefs(state);   // 拿到的是一个 ref，仍连在 state 上

function bad() {
  count++;                      // 改的是局部变量，模板读的还是那个旧数字
  console.log('bad 后，state.count =', state.count, '，局部 count =', count);
}

function good() { state.count++; }
function fix() { c.value++; }
</script>

<style scoped>
.card { background: #1b1f27; color: #e6e8ee; padding: 16px; border-radius: 10px; font-family: system-ui; margin-top: 16px; }
button { font: inherit; padding: 6px 12px; margin-right: 8px; border: 0; border-radius: 6px; background: #232833; color: #e6e8ee; cursor: pointer; }
</style>
EOF
cat > src/App.vue <<'EOF'
<template>
  <Track />
  <Destructure />
</template>

<script setup>
import Track from './components/Track.vue';
import Destructure from './components/Destructure.vue';
</script>
EOF
curl -s -o /dev/null -w 'page=%{http_code}\n' http://localhost:5173/
# 预期：page=200；点"改解构出来的 count"，第一行数字不动，Console 显示 state.count 仍是 0
```

### 第 2 步：三种修法对比

| 修法 | 写法 | 代价 |
| --- | --- | --- |
| 不解构 | 一直用 `state.count` | 模板稍啰嗦 |
| `toRefs` | `const { count } = toRefs(state)` | 要写 `.value` |
| 只解构函数 | `const { inc } = store` | 函数不带状态，安全 |

```bash
cat > src/components/DestructureFixed.vue <<'EOF'
<template>
  <div class="card">
    <h2>推荐写法：状态留对象，函数随便解构</h2>
    <p>count = {{ count }}</p>
    <button @click="inc">+1</button>
  </div>
</template>

<script setup>
import { reactive, toRefs } from 'vue';

const state = reactive({ count: 0, step: 1 });
const { count } = toRefs(state);      // 模板里自动解包，写起来像普通值

function inc() { state.count += state.step; }
</script>

<style scoped>
.card { background: #1b1f27; color: #e6e8ee; padding: 16px; border-radius: 10px; font-family: system-ui; margin-top: 16px; }
button { font: inherit; padding: 6px 12px; border: 0; border-radius: 6px; background: #ff8a3d; cursor: pointer; }
</style>
EOF
echo "已写入 DestructureFixed.vue"
# 预期：文件生成（在 App.vue 里引入后可见）
```

## 四、动手 C：computed、watch 与 shallow

### 第 1 步：computed 是缓存，watch 是副作用

```bash
cat > src/components/ComputedWatch.vue <<'EOF'
<template>
  <div class="card">
    <h2>computed / watch</h2>
    <p>单价：{{ price }}，数量：{{ qty }}</p>
    <p>总价（computed）：{{ total }}，含税：{{ withTax }}</p>
    <p>
      <button @click="qty++">数量 +1</button>
      <button @click="reads++">手动触发一次渲染（reads={{ reads }}）</button>
    </p>
    <p class="hint">Console 里每次重渲染只应打一次"计算 total"，说明 computed 有缓存</p>
  </div>
</template>

<script setup>
import { ref, computed, watch } from 'vue';

const price = ref(99);
const qty = ref(1);
const reads = ref(0);

const total = computed(() => {
  console.log('[计算 total]');
  return price.value * qty.value;
});

const withTax = computed(() => Math.round(total.value * 1.13 * 100) / 100);

watch(qty, (n, o) => {
  console.log('[watch qty] 从', o, '变成', n, '，此时 total =', total.value);
});

watch(total, (n) => {
  if (n > 500) console.log('[watch total] 超过 500 了：', n);
});
</script>

<style scoped>
.card { background: #1b1f27; color: #e6e8ee; padding: 16px; border-radius: 10px; font-family: system-ui; margin-top: 16px; }
button { font: inherit; padding: 6px 12px; margin-right: 8px; border: 0; border-radius: 6px; background: #232833; color: #e6e8ee; cursor: pointer; }
.hint { color: #9aa4b2; font-size: 13px; }
</style>
EOF
curl -s -o /dev/null -w 'cw=%{http_code}\n' http://localhost:5173/
# 预期：cw=200（需要在 App.vue 里引入后可见）
```

### 第 2 步：`watch` 与 `watchEffect` 的差别

| API | 依赖怎么来 | 首次执行 | 适用 |
| --- | --- | --- | --- |
| `watch(src, cb)` | 显式指定 | 否（除非 `immediate`） | 明确知道依赖 |
| `watchEffect(fn)` | 自动收集 fn 里读到的 | 是 | 依赖多、懒得列 |

```bash
node -e "console.log('在组件里写 watchEffect 时，console.log 会在挂载阶段先打一次')"
# 预期：打印提示（实际效果需在 Vue 组件中观察）
```

### 第 3 步：shallowRef 与"整体替换"

```bash
cat > src/components/Shallow.vue <<'EOF'
<template>
  <div class="card">
    <h2>shallowRef：大对象只关心整体替换</h2>
    <p>列表长度：{{ list.value.length }}</p>
    <p>第一项：{{ list.value[0] && list.value[0].name }}</p>
    <p>
      <button @click="mutate">改内部（不触发）</button>
      <button @click="replace">整体替换（触发）</button>
    </p>
  </div>
</template>

<script setup>
import { shallowRef, triggerRef } from 'vue';

const list = shallowRef([{ name: '水冰月' }, { name: '水野亚美' }]);

function mutate() {
  list.value[0].name = '改了内部' + Math.random().toFixed(2);   // 深层改动不触发
  console.log('内部改了但页面不动；需要时手动 triggerRef');
}

function replace() {
  list.value = [{ name: '火野丽' }, ...list.value];             // 换引用才触发
}

// 想强制刷新时：
// triggerRef(list);
</script>

<style scoped>
.card { background: #1b1f27; color: #e6e8ee; padding: 16px; border-radius: 10px; font-family: system-ui; margin-top: 16px; }
button { font: inherit; padding: 6px 12px; margin-right: 8px; border: 0; border-radius: 6px; background: #232833; color: #e6e8ee; cursor: pointer; }
</style>
EOF
echo "已写入 Shallow.vue"
# 预期：文件生成
```

| API | 深层改动 | 换引用 | 场景 |
| --- | --- | --- | --- |
| `ref` | 触发 | 触发 | 一般数据 |
| `shallowRef` | 不触发 | 触发 | 大列表、图表实例、第三方对象 |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 改了值页面不动 | 改了非响应式副本 | 是否解构过 |
| 只改了对象内部没反应 | 用了 `shallowRef` | 换引用或 `triggerRef` |
| 页面频繁闪烁 | 每帧多次改状态 | 合并写、用 `computed` |
| `computed` 里又写状态 | 用了副作用 | 改成 `watch` |
| 模板里 `.value` 报错 | 模板自动解包，写多了 | 模板里去掉 `.value` |
| 新增属性不响应 | 用了 `reactive` 后整体赋值 | `Object.assign(state, {})` |

## 六、五个坑

1. **`const { count } = reactive({...})`**
   现象：数字不再更新。
   怎么避免：用 `toRefs` 或不解构。

2. **`reactive` 整体重新赋值**
   现象：`state = {...}` 断掉引用。
   怎么避免：`Object.assign(state, next)`。

3. **在 `computed` 里发请求**
   现象：重复请求、难以取消。
   怎么避免：请求放 `watch`/`onMounted`。

4. **用 `ref` 包超大对象**
   现象：深层代理拖慢性能。
   怎么避免：`shallowRef` + 换引用。

5. **忘了 `watch` 默认浅比较**
   现象：对象内部变化不触发。
   怎么避免：`{ deep: true }` 或 watch 具体字段。

## 七、本章要点与练习

**要点**

- 响应式 = 读时 `track`、写时 `trigger`，靠 Proxy 实现；
- 只通知"真正读过它"的依赖；
- 解构 `reactive` 会断开连接，`toRefs` 可救；
- `computed` 有缓存，`watch` 是副作用；
- 大对象用 `shallowRef`，靠换引用触发。

**练习**

1. 在 `Track.vue` 里把 `other` 也渲染出来，验证点 `other++` 开始触发重渲染。
2. 给 `Destructure.vue` 加 `toRefs` 版按钮，对比三个按钮的效果。
3. 用 `watchEffect` 打印 `total`，观察首次挂载就会执行一次。
4. 把 `Shallow.vue` 改成 `ref`，验证内部改动会立刻触发。
5. 用 `computed` 写一个"购物车总价 + 满 200 减 30"，不许在 computed 里改任何状态。
