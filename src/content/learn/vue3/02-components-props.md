---
title: 组件、props 与 v-model：单向数据流怎么守（手把手）
module: 熟练篇
summary: 从"子组件直接改 props 报错、父组件数据还被改了"讲起，先讲清单向数据流的原因与 v-model 的等价展开式，再动手写一个受控组件、把 v-model 换成显式 props+emit、用 slot 做布局插槽、用 provide/inject 跨层传依赖并看清它的边界。
minutes: 125
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：需要 Node 18+（Vite 5/6）。Rocky/CentOS 8+：`dnf module install nodejs:20`；Ubuntu 22.04 自带 Node 12 跑不了 Vite，需 NodeSource/nvm；Debian 12 自带 Node 18 可用；CentOS 7 必须 NodeSource。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 已有 Vue 3 项目 | 没有就先做[第 1 章](/wild-think/learn/vue3/01-reactivity/)的"第 0 步" |
| 浏览器 | 看控制台警告 |

```bash
cd ~/vue-lab/reactive-demo 2>/dev/null || {
  mkdir -p ~/vue-lab && cd ~/vue-lab
  npm create vite@latest reactive-demo -- --template vue > /dev/null 2>&1
  cd reactive-demo && npm install > /dev/null 2>&1
}
ls src/components && curl -s -o /dev/null -w 'dev=%{http_code}\n' http://localhost:5173/ || {
  npm run dev > dev.log 2>&1 & sleep 4; curl -s -o /dev/null -w 'dev=%{http_code}\n' http://localhost:5173/
}
# 预期：列出组件文件；dev=200
```

### 装法与发行版差异（Node 与包管理器）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Node 20 | 先加 NodeSource 源：`curl -fsSL https://rpm.nodesource.com/setup_20.x \| bash -` 再 `yum install -y nodejs` | `dnf module install nodejs:20` | 22.04 自带 Node 12 不够，用 nvm 或 NodeSource：`curl -fsSL https://deb.nodesource.com/setup_20.x \| sudo -E bash - && sudo apt install -y nodejs` | 12 自带 Node 18 可用；要 20 用 NodeSource |
| 装 pnpm | `npm i -g pnpm` | 同左 | 同左 | 同左 |
| 换 npm 源 | `npm config set registry https://registry.npmmirror.com` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 自带 Node 太老且 `dnf module` 不存在，必须走 NodeSource 或 nvm；Ubuntu 22.04 自带 Node 12 装不了 vite 5 / vue 3.4 的新特性，务必升到 18+ 再动手。

## 一、先弄懂：为什么 props 不能改

### 单向数据流

```text
父（数据源） --props--> 子（只读）
父 <--emit--- 子（请求修改）
```

| 如果允许子改 props | 后果 |
| --- | --- |
| 父组件不知道数据变了 | 状态不一致 |
| 多个子组件改同一份 | 改顺序决定结果 |
| 调试时找不到"谁改的" | 无法排查 |

### v-model 的等价展开

```text
<Child v-model="name" />
等价于
<Child :modelValue="name" @update:modelValue="name = $event" />
```

有参数时：

```text
<Child v-model:title="t" />
等价于
<Child :title="t" @update:title="t = $event" />
```

### slot 与 provide 的边界

| 手段 | 传什么 | 适用 | 不适用 |
| --- | --- | --- | --- |
| props | 数据 + 事件 | 父子直接通信 | 隔 3 层以上 |
| slot | 模板片段 | 布局、内容分发 | 需要数据逻辑 |
| provide/inject | 依赖、上下文 | 主题、i18n、表单上下文 | 频繁变化的业务数据 |

## 二、动手 A：写一个受控输入框

### 第 1 步：先犯一次错（子组件直接改 props）

```bash
cat > src/components/BadInput.vue <<'EOF'
<template>
  <div class="box">
    <p class="title">反例：直接改 props</p>
    <input :value="modelValue" @input="modelValue = $event.target.value" />
    <p class="warn">父组件的值不会更新，控制台会警告</p>
  </div>
</template>

<script setup>
const props = defineProps({ modelValue: { type: String, default: '' } });
</script>

<style scoped>
.box { background: #1b1f27; padding: 16px; border-radius: 10px; font-family: system-ui; color: #e6e8ee; }
.title { margin: 0 0 8px; }
.warn { color: #ff8a3d; font-size: 13px; }
input { font: inherit; padding: 6px 10px; border-radius: 6px; border: 1px solid #2a2f3a; background: #0f1115; color: #e6e8ee; }
</style>
EOF
echo ok
# 预期：写入 BadInput.vue
```

### 第 2 步：改成 props 只读 + emit 通知

```bash
cat > src/components/GoodInput.vue <<'EOF'
<template>
  <div class="box">
    <label class="title">受控输入框（v-model 版）</label>
    <input
      :value="modelValue"
      :placeholder="placeholder"
      @input="onInput"
    />
    <p class="meta">当前值：{{ modelValue || '（空）' }}，长度 {{ modelValue.length }}</p>
  </div>
</template>

<script setup>
const props = defineProps({
  modelValue: { type: String, default: '' },
  placeholder: { type: String, default: '请输入' },
  maxLength: { type: Number, default: 20 },
});

const emit = defineEmits(['update:modelValue', 'overflow']);

function onInput(e) {
  let v = e.target.value;
  if (v.length > props.maxLength) {
    emit('overflow', v.length);          // 超出就通知父级，不自己截断
    v = v.slice(0, props.maxLength);
  }
  emit('update:modelValue', v);
}
</script>

<style scoped>
.box { background: #1b1f27; padding: 16px; border-radius: 10px; font-family: system-ui; color: #e6e8ee; margin-top: 16px; }
.title { display: block; margin-bottom: 8px; }
.meta { color: #9aa4b2; font-size: 13px; margin: 8px 0 0; }
input { font: inherit; padding: 6px 10px; border-radius: 6px; border: 1px solid #2a2f3a; background: #0f1115; color: #e6e8ee; width: 260px; }
</style>
EOF
echo ok
# 预期：写入 GoodInput.vue
```

### 第 3 步：父组件用起来并验证数据流

```bash
cat > src/App.vue <<'EOF'
<template>
  <main class="wrap">
    <h1>组件通信实验</h1>

    <section>
      <h2>① v-model 语法糖</h2>
      <GoodInput v-model="name" placeholder="输入名字（最多 6 字）" :max-length="6" @overflow="onOverflow" />
      <p class="echo">父组件收到：{{ name }}</p>
    </section>

    <section>
      <h2>② 显式 props + emit（其实是同一件事）</h2>
      <GoodInput
        :model-value="name2"
        @update:model-value="name2 = $event"
        placeholder="同上，但写全了"
      />
      <p class="echo">父组件收到：{{ name2 }}</p>
    </section>

    <section>
      <h2>③ 多个 v-model</h2>
      <Range v-model:min="min" v-model:max="max" />
      <p class="echo">范围：{{ min }} - {{ max }}</p>
    </section>
  </main>
</template>

<script setup>
import { ref } from 'vue';
import GoodInput from './components/GoodInput.vue';
import Range from './components/Range.vue';

const name = ref('');
const name2 = ref('');
const min = ref(10);
const max = ref(80);

function onOverflow(len) {
  console.log('输入超长，实际长度', len);
}
</script>

<style>
body { margin: 0; background: #0f1115; }
.wrap { font-family: system-ui; color: #e6e8ee; padding: 24px; max-width: 720px; }
h1 { font-size: 20px; } h2 { font-size: 15px; color: #9aa4b2; margin: 24px 0 8px; }
.echo { color: #ff8a3d; }
</style>
EOF

cat > src/components/Range.vue <<'EOF'
<template>
  <div class="box">
    <label>min <input type="number" :value="min" @input="update('min', $event)" /></label>
    <label>max <input type="number" :value="max" @input="update('max', $event)" /></label>
  </div>
</template>

<script setup>
const props = defineProps({ min: Number, max: Number });
const emit = defineEmits(['update:min', 'update:max']);

function update(key, e) {
  const n = Number(e.target.value);
  if (key === 'min' && n > props.max) return;   // 约束在子组件里判断，值仍由父级改
  if (key === 'max' && n < props.min) return;
  emit('update:' + key, n);
}
</script>

<style scoped>
.box { background: #1b1f27; padding: 12px 16px; border-radius: 10px; font-family: system-ui; color: #e6e8ee; display: flex; gap: 16px; }
input { font: inherit; width: 80px; padding: 4px 8px; border-radius: 6px; border: 1px solid #2a2f3a; background: #0f1115; color: #e6e8ee; }
</style>
EOF
sleep 2
curl -s -o /dev/null -w 'page=%{http_code}\n' http://localhost:5173/
# 预期：page=200；两个输入框都能改父级数据，第三个能约束 min/max
```

| 观察点 | 结论 |
| --- | --- |
| 输入 7 个字 | 只保留 6 个，`onOverflow` 打印实际长度 |
| ② 的写法与 ① 效果一致 | `v-model` 就是那两个绑定的简写 |
| Range 里 min>max 不生效 | 约束写在子组件，改值仍走 emit |

## 三、动手 B：slot 做布局，不传数据

### 第 1 步：三种 slot

```bash
cat > src/components/Panel.vue <<'EOF'
<template>
  <section class="panel">
    <header class="head">
      <slot name="title">默认标题</slot>
      <span class="badge" v-if="$slots.extra"><slot name="extra" /></span>
    </header>
    <div class="body">
      <slot>没有内容时显示这段兜底</slot>
    </div>
    <footer class="foot">
      <slot name="footer" :count="count">共 {{ count }} 条</slot>
    </footer>
  </section>
</template>

<script setup>
defineProps({ count: { type: Number, default: 0 } });
</script>

<style scoped>
.panel { background: #1b1f27; border: 1px solid #2a2f3a; border-radius: 10px; font-family: system-ui; color: #e6e8ee; margin-top: 12px; }
.head { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; border-bottom: 1px solid #2a2f3a; font-weight: 600; }
.badge { background: #ff8a3d; color: #14171d; border-radius: 999px; padding: 2px 8px; font-size: 12px; }
.body { padding: 14px; }
.foot { padding: 10px 14px; border-top: 1px solid #2a2f3a; color: #9aa4b2; font-size: 13px; }
</style>
EOF

cat > src/components/SlotDemo.vue <<'EOF'
<template>
  <div>
    <Panel :count="3">
      <template #title>带标题插槽</template>
      <template #extra>NEW</template>
      <p>这段是默认插槽内容。</p>
      <template #footer="{ count }">自定义页脚：父级拿到 count = {{ count }}</template>
    </Panel>

    <Panel>
      <template #title>只有标题</template>
    </Panel>

    <Panel :count="0" />
  </div>
</template>

<script setup>
import Panel from './Panel.vue';
</script>
EOF
echo ok
# 预期：两个组件写入
```

**要点**：`#footer="{ count }"` 是作用域插槽——**数据在子组件，模板在父组件**。它不属于"子改父"，因为只是把数据交给父级渲染。

## 四、动手 C：provide/inject 与它的边界

### 第 1 步：跨层传主题

```bash
cat > src/components/ThemeProvider.vue <<'EOF'
<template>
  <div :data-theme="theme" class="provider">
    <p>当前主题：{{ theme }}</p>
    <button @click="toggle">切换主题</button>
    <DeepChild />
  </div>
</template>

<script setup>
import { ref, provide, readonly } from 'vue';
import DeepChild from './DeepChild.vue';

const theme = ref('dark');

provide('theme', {
  theme: readonly(theme),        // 只读暴露，防止后代乱改
  toggle,                        // 改的方法由提供方控制
});

function toggle() { theme.value = theme.value === 'dark' ? 'light' : 'dark'; }
</script>

<style scoped>
.provider { background: #1b1f27; color: #e6e8ee; padding: 16px; border-radius: 10px; font-family: system-ui; margin-top: 16px; }
.provider[data-theme="light"] { background: #f4f6fa; color: #14171d; }
button { font: inherit; padding: 6px 12px; border: 0; border-radius: 6px; background: #ff8a3d; cursor: pointer; }
</style>
EOF

cat > src/components/DeepChild.vue <<'EOF'
<template>
  <div class="deep">
    <p>我是第 3 层，没有收到任何 props</p>
    <p>但我知道主题是：{{ theme }}</p>
    <button @click="toggle">我也能切（因为拿的是方法）</button>
    <p class="hint">试着 theme = 'x' 会警告：readonly 不可改</p>
  </div>
</template>

<script setup>
import { inject } from 'vue';

const { theme, toggle } = inject('theme');
</script>

<style scoped>
.deep { margin-top: 12px; padding: 12px; border: 1px dashed #2a2f3a; border-radius: 8px; }
.hint { color: #9aa4b2; font-size: 12px; }
button { font: inherit; padding: 6px 12px; border: 0; border-radius: 6px; background: #232833; color: inherit; cursor: pointer; }
</style>
EOF
echo ok
# 预期：写入两个组件
```

### 第 2 步：用 Symbol 做 key 避免冲突

```bash
cat > src/keys.js <<'EOF'
export const ThemeKey = Symbol('theme');
export const FormKey = Symbol('form');
EOF

node -e "console.log('Symbol key 的好处：不同库/模块不会撞名，且无法被字符串猜中')"
# 预期：打印说明
```

| 做法 | 评价 |
| --- | --- |
| `provide('theme', x)` | 简单，适合小项目 |
| `provide(Symbol(), x)` | 推荐，避免命名冲突 |
| `inject('theme', 默认值)` | 有默认值，组件可独立使用 |
| 把业务列表状态 provide | 不推荐，难追踪变化 |

### 第 3 步：把插槽与主题实验挂到页面上

```bash
cat > src/App.vue <<'EOF'
<template>
  <main class="wrap">
    <h1>组件通信实验</h1>

    <section>
      <h2>① v-model 语法糖</h2>
      <GoodInput v-model="name" placeholder="输入名字（最多 6 字）" :max-length="6" @overflow="onOverflow" />
      <p class="echo">父组件收到：{{ name }}</p>
    </section>

    <section>
      <h2>② 显式 props + emit</h2>
      <GoodInput :model-value="name2" @update:model-value="name2 = $event" placeholder="同上，但写全了" />
      <p class="echo">父组件收到：{{ name2 }}</p>
    </section>

    <section>
      <h2>③ 多个 v-model</h2>
      <Range v-model:min="min" v-model:max="max" />
      <p class="echo">范围：{{ min }} - {{ max }}</p>
    </section>

    <section>
      <h2>④ 插槽</h2>
      <SlotDemo />
    </section>

    <section>
      <h2>⑤ provide / inject</h2>
      <ThemeProvider />
    </section>
  </main>
</template>

<script setup>
import { ref } from 'vue';
import GoodInput from './components/GoodInput.vue';
import Range from './components/Range.vue';
import SlotDemo from './components/SlotDemo.vue';
import ThemeProvider from './components/ThemeProvider.vue';

const name = ref('');
const name2 = ref('');
const min = ref(10);
const max = ref(80);

function onOverflow(len) { console.log('输入超长，实际长度', len); }
</script>

<style>
body { margin: 0; background: #0f1115; }
.wrap { font-family: system-ui; color: #e6e8ee; padding: 24px; max-width: 720px; }
h1 { font-size: 20px; } h2 { font-size: 15px; color: #9aa4b2; margin: 24px 0 8px; }
.echo { color: #ff8a3d; }
</style>
EOF
curl -s -o /dev/null -w 'all=%{http_code}\n' http://localhost:5173/
# 预期：all=200；页面出现五段实验区
```

### 第 4 步：provide 的边界判断表

| 数据特征 | 用 provide/inject？ |
| --- | --- |
| 全站主题、i18n | 是 |
| 表单上下文（label 对齐、校验） | 是 |
| 用户信息（很少变） | 是 |
| 高频变化的列表数据 | 否（用 Pinia） |
| 需要 devtools 追踪 | 否（用 Pinia） |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 控制台警告 "Set operation on key ... failed" | 子组件直接改 props | 改 emit |
| 父级数据不变 | 只改了子组件本地副本 | 检查是否 emit |
| `v-model` 不生效 | 子组件没 emit `update:modelValue` | 查 `defineEmits` |
| 多参数 v-model 失效 | 用了 `modelValue` 而不是命名参数 | `v-model:xxx` |
| inject 得到 undefined | key 不一致 / 不在后代里 | 检查 Symbol 引用 |
| 插槽内容不显示 | 用了 `#name` 但子级没 `<slot name>` | 对比名字 |

## 六、五个坑

1. **为了省事用 `defineProps` 的可变对象**
   现象：深层字段被子组件改了，父级也变（对象引用共享）。
   怎么避免：只读使用 + 需要改就 emit。

2. **`v-model` 只写 `@input` 不 emit**
   现象：值不更新。
   怎么避免：`emit('update:modelValue', v)`。

3. **把 props 复制到本地 `ref` 再同步**
   现象：双向不同步。
   怎么避免：直接用 props 读，用 emit 写，或用 `computed` 读写。

4. **provide 大对象却不 readonly**
   现象：后代随意改，问题难查。
   怎么避免：暴露 `readonly` + 方法。

5. **靠 slot 传业务数据做逻辑**
   现象：模板里堆逻辑，难测试。
   怎么避免：逻辑放组件，slot 只负责渲染。

## 七、本章要点与练习

**要点**

- props 只读，改数据一律 emit 回父级；
- `v-model` = `:modelValue` + `@update:modelValue`；
- 命名 v-model 支持多参数绑定；
- slot 分发模板，作用域插槽把子数据交给父渲染；
- provide/inject 传依赖，不传高频业务状态。

**练习**

1. 给 `GoodInput` 加 `clearable`，点清空时 emit 空字符串。
2. 把 `Range` 的约束改成"min 必须小于 max"，越界时 emit 一个 `invalid` 事件。
3. 用 `computed` 的 get/set 写一个"props 进来、emit 出去"的双向绑定封装。
4. 给 `Panel` 加 `#actions` 插槽，并演示不传时的兜底内容。
5. 把 `ThemeProvider` 的 key 换成 `Symbol`，验证换 key 后 `DeepChild` 拿到 undefined（说明必须同引用）。
