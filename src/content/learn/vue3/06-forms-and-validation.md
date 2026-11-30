---
title: 表单与校验：受控状态、异步校验与错误聚合
module: 进阶篇
summary: 从 v-model 受控状态讲到异步唯一性校验的竞态防护，以及字段级、表单级错误聚合与重复提交防护。
minutes: 50
---

## 一、先弄懂它是什么

**表单状态保存在组件里、由状态驱动输入框显示，这就是受控；v-model 只是 `:modelValue` 加 `@update:modelValue` 的语法糖。**

```
v-model="username"
  展开为：
  :modelValue="username"
  @update:modelValue="username = $event"

受控链路：用户敲键 → input 事件 → 更新 state → state 回流到 value
半受控：props 给初始值，挂载后内部接管
非受控：ref 拿 DOM，提交时再读值
```

受控的好处是状态唯一可预测：校验、回填、重置都操作同一份 state；半受控只适合"外部给默认值、之后内部完全自己管"的场景；非受控在 Vue 项目里只用于极少数难以映射到 state 的第三方控件。

### 校验时机：input、change、blur 各管一段

| 触发时机 | 事件 | 适合的校验 | 代价 |
| --- | --- | --- | --- |
| 每次敲键 | `input` | 必填、长度、格式等本地同步规则 | 提示频繁，异步请求不能直接挂 |
| 失焦 | `blur` | 唯一性等需要网络的异步校验 | 提示滞后一轮，体验可控 |
| 提交前 | `submit` | 全量复核、跨字段一致性 | 兜底，防止绕过 blur |

本地同步规则可以绑在 input 上即时反馈；异步校验（用户名是否被占用、邮箱是否注册过）应在 blur 或输入防抖后发起，不能每个字符都打一次网络请求。

### 异步校验的竞态：后发先至

```
输入 a → 请求 1 发出（慢）
输入 ab → 请求 2 发出（快）
请求 2 先返回，界面显示 ab 的结果
请求 1 后返回，旧响应把界面覆盖成 a 的结果  ← 竞态错误
```

防护手段有两种：一是请求序号（每次发起递增，只接受序号最新的响应）；二是 `AbortController`，新一轮请求发起时中断上一轮。无论哪种，都要先防抖：输入停顿一段时间再发请求，避免按键节奏产生一串无效请求。

### 错误聚合：三层结构分开存

```
errors.username   字段级：随输入清除，显示在对应输入框下方
errors.password
errors.confirm
errors.form       表单级：跨字段或整体校验失败，显示在表单顶部
submitError       提交级：提交请求失败、网络异常，与字段错误分开
```

字段错误在用户重新输入该字段时立即清除；表单级错误在再次提交前保留；服务端返回的校验错误按字段名映射回填到对应字段，无法归到具体字段的（如"服务暂时不可用"）放表单级。

### 提交防护与服务端回填

- 提交期间用 `submitting` 状态禁用按钮，防止连点发出多条重复请求；接口返回后在 `finally` 里复位。
- 服务端校验失败（如 422）通常返回字段名到错误信息的映射，前端按同样的键回填；服务端给的整体错误文案放到表单级，不要堆到每个字段上。
- 受控输入框若把 value 绑到只读 props、又不在 input 里更新本地 state，输入框会打不上字，这是受控写法最常见的反向错误。

**三条判据**：第一，异步校验结果必须与当前输入值绑定，不能只靠最后 resolve 的 Promise；第二，服务端回填的字段键名要与前端 state 字段对齐，对不上的错误降级到表单级；第三，初始值来自 props 的受控组件，props 更新时要显式同步到本地 state，否则会出现"外部改了值、界面改不回去"。

## 二、动手：带异步唯一性校验的注册表单，用请求序号修掉竞态

```vue
<!-- components/RegisterForm.vue -->
<script setup>
import { ref, reactive } from 'vue'

const username = ref('')
const password = ref('')
const confirm = ref('')
const errors = reactive({ username: '', password: '', confirm: '', form: '' })
const submitting = ref(false)

// 竞态防护：每次请求递增序号，只接受最新一次的响应
let requestSeq = 0
let debounceTimer = null

function clearFieldError(name) { errors[name] = '' }

async function checkUsername(value) {
  if (!value) { errors.username = '请输入用户名'; return }
  if (debounceTimer) clearTimeout(debounceTimer)
  const seq = ++requestSeq
  debounceTimer = setTimeout(async () => {
    try {
      const res = await fetch(`https://api.internal/users/check-name?name=${encodeURIComponent(value)}`)
      const data = await res.json()
      if (seq !== requestSeq) return // 已有更新的请求，丢弃本次响应
      errors.username = !res.ok ? (data.message || '校验失败') : (data.available ? '' : '该用户名已被占用')
    } catch (e) {
      if (seq === requestSeq) errors.username = '网络异常，稍后重试'
    }
  }, 300)
}

function onUsernameInput(e) {
  username.value = e.target.value
  clearFieldError('username')
  checkUsername(username.value)
}

function validateLocal() {
  errors.password = password.value.length >= 6 ? '' : '密码至少 6 位'
  errors.confirm = confirm.value === password.value ? '' : '两次密码不一致'
  return !errors.password && !errors.confirm
}

async function onSubmit() {
  if (submitting.value) return
  errors.form = ''
  checkUsername(username.value)
  if (!validateLocal() || errors.username) return
  submitting.value = true
  try {
    const res = await fetch('https://api.internal/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: username.value, password: password.value }),
    })
    const data = await res.json()
    if (!res.ok) {
      Object.assign(errors, data.fields || {}) // 服务端字段错误按名回填
      errors.form = data.message || '注册失败'
      return
    }
  } catch (e) {
    errors.form = '网络异常，提交未成功'
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <form novalidate @submit.prevent="onSubmit">
    <label>用户名
      <input type="text" :value="username" @input="onUsernameInput" />
    </label>
    <p v-if="errors.username">{{ errors.username }}</p>

    <label>密码
      <input type="password" v-model="password" @input="clearFieldError('password')" />
    </label>
    <p v-if="errors.password">{{ errors.password }}</p>

    <label>确认密码
      <input type="password" v-model="confirm" @input="clearFieldError('confirm')" />
    </label>
    <p v-if="errors.confirm">{{ errors.confirm }}</p>

    <p v-if="errors.form">{{ errors.form }}</p>
    <button type="submit" :disabled="submitting">{{ submitting ? '提交中…' : '提交注册' }}</button>
  </form>
</template>
```

下面是**反例片段**：去掉序号防护，旧响应后到就会覆盖新状态。接口为占位地址，本机调试时可先用 `setTimeout` 模拟不同延迟。

```js
// 反例：不做序号防护，旧响应后到会覆盖新状态
async function checkUsernameRace(value) {
  const res = await fetch(`https://api.internal/users/check-name?name=${encodeURIComponent(value)}`)
  const data = await res.json()
  errors.username = data.available ? '' : '该用户名已被占用'
}
```

```bash
npm install
npm run dev
```

**观察点**：快速连续输入用户名时打开 Network 面板，可看到多个校验请求先后返回；带序号版本的错误提示始终对应当前输入，反例版本会短暂闪现更早输入对应的占用结果。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 连点提交发出多条相同请求 | 未用 submitting 禁用按钮 | 提交中按钮是否 `:disabled` |
| 输入到一半就报"已占用" | 异步校验绑在 input 且无防抖 | 是否延迟到 blur 或 300ms 防抖 |
| 错误提示与当前输入对不上 | 竞态，旧响应后到覆盖新状态 | 是否有请求序号或 AbortController |
| 服务端返回字段错误但界面不显示 | 未按字段名回填 errors | 回填映射的键名是否对齐 |
| 输入框打不上字 | value 绑只读 props，未更新本地 state | input 事件里是否回写 state |
| 重新输入后旧错误提示不消失 | input 时未清除对应字段错误 | 是否调用了 clearFieldError |
| 改了密码后确认密码状态不刷新 | 未联动重校验确认字段 | 密码变更时是否复核 confirm |

## 四、五个坑

1. **每个字符都打异步校验请求**：无防抖，接口压力大、提示抖动，应停顿后再发起。
2. **不做竞态防护**：慢请求后到覆盖新状态，校验结果与输入不一致，必须加序号或中断。
3. **用一个 error 字符串装所有错误**：无法逐字段清除和定位，字段级与表单级必须分开存。
4. **提交中未禁用按钮**：连点产生重复提交，服务端可能生成重复记录。
5. **服务端原始错误文案堆到表单顶部**：不归并到字段，用户看不出哪一项要改，应按字段映射回填。

## 五、检查清单

```text
[ ] 输入框受控，状态保存在组件内并在 input 时回写
[ ] 异步校验有防抖，且带请求序号或 AbortController 防护
[ ] 字段级、表单级、提交级错误分开存放
[ ] 提交期间禁用按钮并在 finally 复位 submitting
[ ] 服务端校验错误按字段名回填，未知错误降级到表单级
[ ] 字段错误在重新输入时清除，跨字段一致性在提交前复核
```
