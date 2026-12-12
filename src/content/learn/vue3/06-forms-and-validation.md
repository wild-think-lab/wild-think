---
title: 表单与校验：受控状态、异步校验与错误聚合（手把手）
module: 进阶篇
summary: 从"用户填完 12 个字段，点提交才告诉你用户名已存在"讲起，先讲清受控与半受控的区别、校验时机该放哪里、异步校验的竞态与去抖，再动手写一个带字段级/表单级错误聚合的注册表单、加"唯一性异步校验"、再补上重复提交与错误聚焦。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：需要 Node 18+（Vite 5/6）与已有 Vue 3 项目；异步校验用一个延时 Promise 模拟，不必起后端（想用真接口可用第 6 章 JS 的 Python 假接口做法，Rocky `dnf install python3` / Ubuntu `apt install python3`）。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Vue 3 项目 | 见第 1 章第 0 步 |
| 浏览器 | 看焦点与错误提示 |

```bash
cd ~/vue-lab/reactive-demo 2>/dev/null || { echo "先按第 1 章建项目"; exit 1; }
curl -s -o /dev/null -w 'dev=%{http_code}\n' http://localhost:5173/ || {
  npm run dev > dev.log 2>&1 & sleep 4; curl -s -o /dev/null -w 'dev=%{http_code}\n' http://localhost:5173/
}
# 预期：dev=200
```

## 一、先弄懂：校验的三个时机

### 时机表

| 时机 | 体验 | 风险 |
| --- | --- | --- |
| 每次输入都校验 | 太吵，边打字边报红 | 未填完就报错 |
| 失焦（blur）校验 | 主流做法 | 用户跳过不填时无提示 |
| 提交时校验 | 最省事 | 错误一次性全砸出来 |
| **组合**：blur 校验 + 提交全量 + 输入后清除旧错 | 最佳 | 实现略复杂 |

### 受控状态

| 写法 | 谁是唯一数据源 | 能否格式化 |
| --- | --- | --- |
| `v-model` | 组件 | 需要 computed 或 `@input` 处理 |
| `:value` + `@input` | 父级 | 完全可控 |
| `v-model.lazy` | 组件（change 才同步） | 适合文本域 |

### 异步校验的两个坑

| 坑 | 现象 | 解法 |
| --- | --- | --- |
| 竞态 | 先发的慢请求覆盖后发的 | 序号比对 / `AbortController` |
| 风暴 | 每敲一个字发一次请求 | 去抖 300–500ms + 长度阈值 |

## 二、动手 A：写一个注册表单（字段级错误）

### 第 1 步：规则与表单模型

```bash
mkdir -p src/forms src/components
cat > src/forms/rules.js <<'EOF'
export const rules = {
  username(v) {
    if (!v) return '用户名必填';
    if (!/^[a-zA-Z][a-zA-Z0-9_]{3,15}$/.test(v)) return '字母开头，4–16 位字母数字下划线';
    return '';
  },
  email(v) {
    if (!v) return '邮箱必填';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v)) return '邮箱格式不正确';
    return '';
  },
  password(v) {
    if (!v) return '密码必填';
    if (v.length < 8) return '至少 8 位';
    if (!/[a-z]/.test(v) || !/[A-Z]/.test(v) || !/\d/.test(v)) return '需含大小写字母和数字';
    return '';
  },
  confirm(v, all) {
    if (!v) return '请再输一次密码';
    if (v !== all.password) return '两次输入不一致';
    return '';
  },
  age(v) {
    if (v === '' || v === null) return '年龄必填';
    const n = Number(v);
    if (!Number.isInteger(n)) return '必须是整数';
    if (n < 18 || n > 120) return '需在 18–120 之间';
    return '';
  },
};
EOF
node -e "console.log('规则已写入，纯函数，便于单测')"
# 预期：打印提示
```

### 第 2 步：表单组件（含失焦校验与提交全量校验）

```bash
cat > src/components/RegisterForm.vue <<'EOF'
<template>
  <form class="box" novalidate @submit.prevent="onSubmit">
    <h2>注册（字段级校验）</h2>

    <label class="field" :class="{ bad: errors.username }">
      <span>用户名</span>
      <input v-model.trim="form.username" @blur="validateField('username')" placeholder="字母开头 4–16 位" />
      <em v-if="errors.username">{{ errors.username }}</em>
    </label>

    <label class="field" :class="{ bad: errors.email }">
      <span>邮箱</span>
      <input v-model.trim="form.email" @blur="validateField('email')" placeholder="you@example.com" />
      <em v-if="errors.email">{{ errors.email }}</em>
    </label>

    <label class="field" :class="{ bad: errors.password }">
      <span>密码</span>
      <input type="password" v-model="form.password" @blur="validateField('password')" />
      <em v-if="errors.password">{{ errors.password }}</em>
    </label>

    <label class="field" :class="{ bad: errors.confirm }">
      <span>确认密码</span>
      <input type="password" v-model="form.confirm" @blur="validateField('confirm')" />
      <em v-if="errors.confirm">{{ errors.confirm }}</em>
    </label>

    <label class="field" :class="{ bad: errors.age }">
      <span>年龄</span>
      <input v-model="form.age" @blur="validateField('age')" inputmode="numeric" />
      <em v-if="errors.age">{{ errors.age }}</em>
    </label>

    <p v-if="formError" class="form-error">{{ formError }}</p>

    <p>
      <button type="submit" :disabled="submitting">{{ submitting ? '提交中...' : '提交' }}</button>
      <button type="button" @click="reset">重置</button>
    </p>

    <p class="hint">点"提交"会校验全部字段并把焦点移到第一个错误上</p>
  </form>
</template>

<script setup>
import { reactive, ref, nextTick } from 'vue';
import { rules } from '../forms/rules.js';

const empty = () => ({ username: '', email: '', password: '', confirm: '', age: '' });

const form = reactive(empty());
const errors = reactive({ username: '', email: '', password: '', confirm: '', age: '' });
const formError = ref('');
const submitting = ref(false);

function validateField(key) {
  errors[key] = rules[key](form[key], form);
  return !errors[key];
}

function validateAll() {
  let ok = true;
  Object.keys(rules).forEach((k) => { if (!validateField(k)) ok = false; });
  return ok;
}

async function focusFirstError() {
  await nextTick();
  const bad = document.querySelector('.field.bad input');
  if (bad) bad.focus();
}

async function onSubmit() {
  formError.value = '';
  if (!validateAll()) {
    formError.value = '有 ' + Object.values(errors).filter(Boolean).length + ' 个字段需要修正';
    focusFirstError();
    return;
  }

  submitting.value = true;
  try {
    await new Promise((r) => setTimeout(r, 700));       // 模拟提交
    alert('提交成功：' + form.username);
    Object.assign(form, empty());
    Object.keys(errors).forEach((k) => { errors[k] = ''; });
  } catch (e) {
    formError.value = '提交失败：' + e.message;
  } finally {
    submitting.value = false;
  }
}

function reset() {
  Object.assign(form, empty());
  Object.keys(errors).forEach((k) => { errors[k] = ''; });
  formError.value = '';
}
</script>

<style scoped>
.box { background: #1b1f27; padding: 20px; border-radius: 10px; font-family: system-ui; color: #e6e8ee; max-width: 420px; }
.field { display: block; margin-bottom: 14px; }
.field span { display: block; font-size: 13px; color: #9aa4b2; margin-bottom: 4px; }
.field input { width: 100%; box-sizing: border-box; font: inherit; padding: 8px 10px; border-radius: 6px; border: 1px solid #2a2f3a; background: #0f1115; color: #e6e8ee; }
.field.bad input { border-color: #ff6b6b; }
.field em { display: block; color: #ff6b6b; font-size: 12px; font-style: normal; margin-top: 4px; }
.form-error { color: #ff6b6b; background: #ff6b6b1a; padding: 8px 10px; border-radius: 6px; }
button { font: inherit; padding: 8px 16px; margin-right: 8px; border: 0; border-radius: 6px; background: #ff8a3d; cursor: pointer; }
button[disabled] { opacity: .6; cursor: not-allowed; }
.hint { color: #9aa4b2; font-size: 13px; }
</style>
EOF
curl -s -o /dev/null -w 'form=%{http_code}\n' http://localhost:5173/
# 预期：form=200（在 App.vue 引入后可见）
```

### 第 3 步：验证行为

| 操作 | 预期 |
| --- | --- |
| 用户名输 `1abc` 后失焦 | 提示"字母开头…" |
| 密码输 `abcdefgh` | 提示"需含大小写字母和数字" |
| 确认密码不一致 | 提示"两次输入不一致" |
| 什么都不填点提交 | 汇总错误数 + 焦点跳到用户名 |
| 合法数据提交 | 700ms 后提示成功并清空 |

## 三、动手 B：异步唯一性校验（含竞态与去抖）

### 第 1 步：写一个"慢接口"

```bash
cat > src/forms/checkUsername.js <<'EOF'
const taken = ['admin', 'root', 'test', 'shuibingyue'];

export function checkUsername(name, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      if (signal && signal.aborted) return reject(new DOMException('aborted', 'AbortError'));
      resolve({ ok: !taken.includes(name.toLowerCase()), name });
    }, 600);

    if (signal) signal.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new DOMException('aborted', 'AbortError'));
    }, { once: true });
  });
}
EOF
node -e "console.log('checkUsername：600ms 延时，admin/root/test/shuibingyue 视为已占用')"
# 预期：打印说明
```

### 第 2 步：接进表单（去抖 + 取消 + 状态）

```bash
cat > src/components/UsernameField.vue <<'EOF'
<template>
  <div class="field" :class="{ bad: err, ok: state === 'ok' }">
    <span>用户名（异步唯一性校验）</span>
    <input
      :value="modelValue"
      @input="onInput"
      @blur="flush"
      placeholder="试试 admin / shuibingyue / 其他"
    />
    <em v-if="err">{{ err }}</em>
    <em v-else-if="state === 'checking'" class="checking">检查中...</em>
    <em v-else-if="state === 'ok'" class="good">可以使用</em>
  </div>
</template>

<script setup>
import { ref, watch, onBeforeUnmount } from 'vue';
import { checkUsername } from '../forms/checkUsername.js';

const props = defineProps({ modelValue: { type: String, default: '' } });
const emit = defineEmits(['update:modelValue', 'validity']);

const err = ref('');
const state = ref('idle');           // idle | checking | ok | bad
let timer = null;
let ctrl = null;
let seq = 0;

function schedule(name) {
  clearTimeout(timer);
  if (name.length < 4) { err.value = ''; state.value = 'idle'; emit('validity', false); return; }

  timer = setTimeout(() => run(name), 400);   // 去抖 400ms
}

async function run(name) {
  if (ctrl) ctrl.abort();
  ctrl = new AbortController();
  const my = ++seq;

  state.value = 'checking';
  err.value = '';
  try {
    const r = await checkUsername(name, ctrl.signal);
    if (my !== seq) return;                   // 过期结果直接丢弃
    if (r.ok) { state.value = 'ok'; emit('validity', true); }
    else { state.value = 'bad'; err.value = '该用户名已被占用'; emit('validity', false); }
  } catch (e) {
    if (e.name === 'AbortError') return;
    state.value = 'idle';
    err.value = '校验失败：' + e.message;
  }
}

function onInput(e) {
  const v = e.target.value.trim();
  emit('update:modelValue', v);
  schedule(v);
}

function flush() {
  clearTimeout(timer);
  if (props.modelValue.length >= 4 && state.value === 'idle') run(props.modelValue);
}

watch(() => props.modelValue, (v) => { if (!v) { err.value = ''; state.value = 'idle'; } });
onBeforeUnmount(() => { clearTimeout(timer); if (ctrl) ctrl.abort(); });
</script>

<style scoped>
.field { display: block; margin-bottom: 14px; font-family: system-ui; }
.field > span { display: block; font-size: 13px; color: #9aa4b2; margin-bottom: 4px; }
input { width: 300px; font: inherit; padding: 8px 10px; border-radius: 6px; border: 1px solid #2a2f3a; background: #0f1115; color: #e6e8ee; }
.field.bad input { border-color: #ff6b6b; }
.field.ok input { border-color: #57d98b; }
em { display: block; font-style: normal; font-size: 12px; margin-top: 4px; color: #ff6b6b; }
em.checking { color: #9aa4b2; }
em.good { color: #57d98b; }
</style>
EOF
echo ok
# 预期：写入 UsernameField
```

### 第 3 步：验证三件事

| 操作 | 预期 |
| --- | --- |
| 快速输入 `adminx` 再删成 `admin` | 只以最后一次为准，最终提示已占用 |
| 输入 `shuibingyue` 中途停 | 400ms 后才发请求 |
| 输入时立刻切走组件 | 无 AbortError 报错 |

```bash
node -e "
import('./src/forms/checkUsername.js').then(async ({ checkUsername }) => {
  const a = checkUsername('admin');
  const b = checkUsername('hello');
  const [ra, rb] = await Promise.all([a, b]);
  console.log('admin 可用?', ra.ok, '| hello 可用?', rb.ok);
});
" 2>/dev/null || echo "（在项目目录下执行才能解析 ESM，等价检查见页面）"
# 预期：admin 可用? false | hello 可用? true
```

## 四、动手 C：错误聚合、重复提交与可访问性

### 第 1 步：错误聚合的两种层级

| 层级 | 放什么 | 展示位置 |
| --- | --- | --- |
| 字段级 | 格式、必填、长度 | 字段下方 |
| 表单级 | 跨字段（密码不一致）、提交失败、服务端 409 | 表单顶部 |
| 全局级 | 网络断开、登录过期 | 顶部 Toast |

```bash
cat > src/components/ErrorSummary.vue <<'EOF'
<template>
  <div v-if="items.length" class="summary" role="alert">
    <strong>提交前请修正 {{ items.length }} 处：</strong>
    <ul>
      <li v-for="it in items" :key="it.key">
        <a href="#" @click.prevent="$emit('jump', it.key)">{{ it.label }}：{{ it.message }}</a>
      </li>
    </ul>
  </div>
</template>

<script setup>
defineProps({ items: { type: Array, default: () => [] } });
defineEmits(['jump']);
</script>

<style scoped>
.summary { background: #ff6b6b1a; border: 1px solid #ff6b6b55; border-radius: 8px; padding: 10px 14px; color: #ffb3b3; font-family: system-ui; font-size: 13px; }
ul { margin: 6px 0 0; padding-left: 18px; }
a { color: #ffb3b3; }
</style>
EOF
echo ok
# 预期：写入 ErrorSummary
```

### 第 2 步：防重复提交的三层

| 层 | 做法 |
| --- | --- |
| UI | 按钮 `:disabled="submitting"` |
| 逻辑 | 提交函数入口 `if (submitting.value) return` |
| 服务端 | 幂等键（同一请求 id 只处理一次） |

```bash
cat > src/components/SubmitGuard.vue <<'EOF'
<template>
  <div class="box">
    <h2>防重复提交</h2>
    <p>已提交次数：{{ done }}</p>
    <button @click="submit" :disabled="submitting">{{ submitting ? '提交中…' : '提交（连点试试）' }}</button>
    <p class="hint">按钮 disabled + 函数入口 return，双保险</p>
  </div>
</template>

<script setup>
import { ref } from 'vue';

const submitting = ref(false);
const done = ref(0);

async function submit() {
  if (submitting.value) return;         // 逻辑层拦截
  submitting.value = true;
  try {
    await new Promise((r) => setTimeout(r, 900));
    done.value++;
  } finally {
    submitting.value = false;
  }
}
</script>

<style scoped>
.box { background: #1b1f27; padding: 16px; border-radius: 10px; font-family: system-ui; color: #e6e8ee; }
button { font: inherit; padding: 8px 16px; border: 0; border-radius: 6px; background: #ff8a3d; cursor: pointer; }
button[disabled] { opacity: .55; cursor: not-allowed; }
.hint { color: #9aa4b2; font-size: 13px; }
</style>
EOF
curl -s -o /dev/null -w 'guard=%{http_code}\n' http://localhost:5173/
# 预期：guard=200；连点只加 1
```

### 第 3 步：可访问性的四个必做项

| 项 | 怎么做 |
| --- | --- |
| label 关联 | `<label for>` 或包裹 input |
| 错误播报 | `aria-invalid="true"` + `aria-describedby` 指向错误文本 |
| 焦点管理 | 提交失败后聚焦第一个错误字段 |
| 键盘可用 | 不用 `div` 当按钮 |

```bash
cat > src/components/A11yField.vue <<'EOF'
<template>
  <div class="field">
    <label :for="id">{{ label }}</label>
    <input
      :id="id"
      :value="modelValue"
      :aria-invalid="!!error"
      :aria-describedby="error ? id + '-err' : undefined"
      @input="$emit('update:modelValue', $event.target.value)"
    />
    <p v-if="error" :id="id + '-err'" class="err">{{ error }}</p>
  </div>
</template>

<script setup>
defineProps({
  id: { type: String, required: true },
  label: { type: String, default: '' },
  modelValue: { type: String, default: '' },
  error: { type: String, default: '' },
});
defineEmits(['update:modelValue']);
</script>

<style scoped>
.field { font-family: system-ui; color: #e6e8ee; margin-bottom: 12px; }
label { display: block; font-size: 13px; color: #9aa4b2; margin-bottom: 4px; }
input { font: inherit; padding: 8px 10px; border-radius: 6px; border: 1px solid #2a2f3a; background: #0f1115; color: #e6e8ee; width: 260px; }
input[aria-invalid="true"] { border-color: #ff6b6b; }
.err { color: #ff6b6b; font-size: 12px; margin: 4px 0 0; }
</style>
EOF
echo ok
# 预期：写入可访问字段组件
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 打字时满天红 | 在 `@input` 上做全量校验 | 改 `@blur` |
| 用户名闪烁"可用/占用" | 异步结果乱序 | 加序号 + 取消 |
| 每敲一字都发请求 | 没去抖 | `setTimeout` 300–500ms |
| 连点提交重复创建 | 只在 UI 禁用 | 函数入口也拦 |
| 错误看不见 | 没做焦点管理 | 提交后 focus |
| 屏幕阅读器读不到错误 | 缺 `aria-describedby` | 补属性 |

## 六、五个坑

1. **`v-model` 加 `.trim` 但校验用的是未 trim 值**
   现象：`" abc"` 通过校验却带空格入库。
   怎么避免：统一在赋值处 trim。

2. **异步校验失败还允许提交**
   现象：前端过了，后端 409。
   怎么避免：把异步结果计入"能否提交"。

3. **把错误信息拼成一个字符串**
   现象：无法定位到字段。
   怎么避免：按字段 key 存对象。

4. **重置表单只清值不清错误**
   现象：红框残留。
   怎么避免：值/错误/提交态一起重置。

5. **用 `alert` 展示校验错误**
   现象：打断流程、不可访问。
   怎么避免：内联错误 + 汇总区。

## 七、本章要点与练习

**要点**

- 校验时机：blur + 提交全量 + 输入后清旧错；
- 异步校验必须去抖 + 取消 + 序号；
- 错误分层：字段、表单、全局；
- 防重复提交三层：UI、逻辑、服务端幂等；
- 可访问性四件套：label、aria-invalid、焦点、键盘。

**练习**

1. 给 `rules.age` 加"不超过 150"并写三条边界用例。
2. 把 `UsernameField` 的去抖从 400ms 改成 0，观察请求数量变化。
3. 给 `RegisterForm` 加 `ErrorSummary`，点条目能聚焦到对应字段。
4. 用 `SubmitGuard` 演示"只靠 disabled 不够"：手动在控制台调用 `submit()` 两次。
5. 给 `A11yField` 加 `aria-live="polite"` 的错误播报，验证读屏提示。
