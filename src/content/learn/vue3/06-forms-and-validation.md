---
title: 表单与校验：受控状态、异步校验与错误聚合
module: 进阶篇
summary: 从 v-model 受控状态讲到异步唯一性校验的竞态防护，以及字段级、表单级错误聚合与重复提交防护。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「vue3」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

把表单想成一个登记窗口：每个输入项有当前值，窗口后面有一本台账（状态），改输入先改台账再回显；校验像初审员，当场能判的规则立即判，要问后台的问题排队问，回复回来后只认最新一次结果。提交前先汇总所有错误，有错就拦住并指到对应字段，没错才放行。

一句话定义：本章讲 `v-model` 受控状态与单一数据源、自定义组件的 `modelValue` 双向绑定、同步与异步校验（防抖与竞态防护）、字段级与表单级错误聚合、提交前拦截、重复提交防护与可访问性。边界：不讲第三方表单库的 API 细节，只讲状态与校验的底层模型。

### 受控状态与单一数据源

受控表单的输入值由组件状态持有，输入事件先更新状态，视图再从状态渲染，而不是直接读 DOM。这样一处状态对应一份真值，校验、回显、重置都围绕这份状态计算。多个字段用一个响应式对象集中管理，修改走同一套更新路径；避免在模板、组件 props、DOM 之间各存一份值造成不一致。重置表单就是把状态对象恢复到初始值，错误信息一并清空。

### v-model 修饰与自定义组件绑定

`v-model` 在原生元素上是 `:value` 加 `@input` 的语法糖；`.lazy` 改为 change 事件更新，`.number` 转数字，`.trim` 去首尾空格。自定义组件上 `v-model` 对应 `modelValue` prop 与 `update:modelValue` 事件：父组件传值，子组件通过事件把新值回传。组件内部不要直接改 prop，而是触发事件让父级更新；多字段组件可用具名 `v-model` 分别绑定不同 prop。双向绑定约定统一后，外层换组件实现不影响表单状态。

### 同步校验规则与错误聚合

同步校验不依赖后台：必填、长度、格式、取值范围、两次密码一致这类规则在输入或失活时立即跑。错误按字段聚合到该字段的错误列表，表单级错误（如整体校验不通过）单独存放。展示时字段错误就近提示，提交时汇总成表单级摘要；校验结果派生自当前状态，不要把错误消息复制成第二份真值。规则可组合：先判必填，再判格式，避免空值跑出格式错误。

### 异步校验与竞态防护

唯一性、重复昵称这类要问后台的校验是异步的：输入先防抖，间隔内连续输入不发请求；请求发出后用户又改值，旧请求晚到会覆盖新结果，形成竞态。防护用请求序号：每次校验递增序号，响应回来时比对序号是否仍是最新，过期结果直接丢弃；也可用 AbortController 取消上一次请求。异步校验进行中要给出加载态，完成后再置错误或清空；防抖时长与接口延迟匹配，避免既卡顿又丢更新。

### 提交拦截与重复提交防护

提交事件先 `preventDefault`，再跑整表校验：有字段错误或异步校验未完成时拦截，聚焦到第一个错误字段。提交过程中按钮置灰或禁用，防止连点产生重复请求；请求结束（成功或失败）后恢复可提交。错误提交不重置已填内容，只清错误态；接口成功后按流程跳转或清空表单。重复提交防护要在提交锁里覆盖整个异步过程，不能只在点击瞬间判断。

### 可访问性与错误提示关联

可访问性上，输入框用 `aria-invalid` 标注当前是否有错，错误提示用 `aria-describedby` 与字段关联；屏幕阅读器读到错误时能定位到对应输入。错误文案说清问题与修正方向，不只写"格式错误"。标签（label）与字段用 `for`/`id` 绑定，键盘可在字段间顺序移动；错误字段在提交后获得焦点，方便用户直接修改。视觉提示不要只靠颜色，文字与图标一并给出。

## 二、动手：带异步唯一性校验的注册表单，用请求序号修掉竞态

1. 建受控状态对象与初始值：

所有字段集中在一个响应式对象，重置时恢复初始值，错误信息单独存放。

```vue
<script setup>
import { reactive, ref } from 'vue'

const form = reactive({ name: '', email: '', password: '', confirm: '' })
const errors = reactive({ name: [], email: [], password: [] })
const submitting = ref(false)
</script>
```

状态是唯一数据源；模板渲染、校验、重置都从 `form` 取，不另存副本。

2. 写同步校验并聚合到字段：

必填、长度、格式与两次密码一致当场判，错误按字段放入对应列表。

```js
function validateSync() {
  errors.name = form.name.trim() ? [] : ['昵称不能为空']
  errors.email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email) ? [] : ['邮箱格式不正确']
  errors.password = form.password.length >= 8 ? [] : ['密码至少 8 位']
  if (form.password !== form.confirm) errors.password.push('两次密码不一致')
  return Object.values(errors).every((e) => e.length === 0)
}
```

规则先判必填再判格式；字段错误就近展示，表单级结论由汇总结果给出。

3. 用请求序号做异步唯一性校验：

每次输入递增序号，旧响应回来时丢弃；防抖后再发请求。

```js
let checkSeq = 0
let timer = null

function checkNameUnique() {
  clearTimeout(timer)
  const seq = ++checkSeq
  timer = setTimeout(async () => {
    const used = await api.nameTaken(form.name)
    if (seq !== checkSeq) return // 过期结果丢弃
    errors.name = used ? ['该昵称已被占用'] : []
  }, 300)
}
```

加载期间可显示校验中；响应晚到但序号已过期，不覆盖新错误。也可用 AbortController 取消上一次请求。

4. 提交前拦截并加重复提交锁：

整表校验通过才发请求，提交期间禁用按钮，结束后恢复。

```js
async function onSubmit() {
  if (submitting.value) return
  if (!validateSync()) { focusFirstError(); return }
  submitting.value = true
  try {
    await api.register({ ...form })
    // 成功后跳转或清空表单
  } finally {
    submitting.value = false
  }
}
```

```vue
<form @submit.prevent="onSubmit">
  <input v-model="form.name" :aria-invalid="errors.name.length > 0"
    :aria-describedby="errors.name.length ? 'name-err' : ''" />
  <p id="name-err" v-if="errors.name.length">{{ errors.name[0] }}</p>
  <button type="submit" :disabled="submitting">注册</button>
</form>
```

`@submit.prevent` 拦掉默认跳转；提交锁覆盖整个异步过程，连点不会重复发请求。

5. 复核可访问性与错误关联：

检查 label 绑定、`aria-invalid` 与描述关联，错误字段提交后聚焦。

```text
# 核对清单
# label 的 for 对应输入 id；错误提示 id 挂在 aria-describedby
# 错误不只靠颜色，文案说明问题与修正方向；键盘顺序可遍历
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 输入后视图不更新 | 值直接改 DOM，状态不是单一数据源 | 检查是否先更新响应式对象再回显 |
| 自定义组件 v-model 不回传 | 缺 `update:modelValue` 事件 | 核对 props 名与事件名，子组件不直接改 prop |
| 异步校验结果忽对忽错 | 旧请求晚到覆盖最新结果（竞态） | 加请求序号或 AbortController，过期响应丢弃 |
| 连续输入发出一堆请求 | 没做防抖 | 输入事件加防抖定时器，间隔内不发请求 |
| 连点提交产生重复账号 | 提交锁只在点击瞬间判断 | 锁覆盖整个异步请求，结束后才恢复按钮 |
| 屏幕阅读器读不到错误 | 缺 `aria-invalid` 与描述关联 | 核对字段 aria 属性与错误提示 id 绑定 |
| 重置后旧错误还在 | 重置只清了字段值没清错误态 | 重置时一并清空 errors 列表与加载态 |

## 四、五个坑

1. **在多处各存一份表单值**
   现象：输入、校验、回显不一致，改一处另一处不跟着变。
   原因：模板、props、DOM 之间复制了多份真值。
   怎么避免：用一个响应式对象做单一数据源，派生状态从它计算。

2. **异步校验不防竞态**
   现象：快速改值后，旧请求把新昵称判成已占用。
   原因：没有序号或取消机制，过期响应照常覆盖。
   怎么避免：请求序号比对最新值，或用 AbortController 取消上一次请求。

3. **提交不拦截默认行为**
   现象：表单提交后页面刷新或跳到错误地址。
   原因：没在 submit 上 preventDefault，浏览器走了原生提交。
   怎么避免：用 `@submit.prevent`，先校验再发异步请求。

4. **校验错误只靠颜色提示**
   现象：色弱用户看不出字段有错，阅读器也读不到问题。
   原因：缺文案与可访问性属性，提示纯视觉。
   怎么避免：配 `aria-invalid`、`aria-describedby` 与文字说明，不只改颜色。

5. **提交锁在请求前就释放**
   现象：接口慢时按钮恢复可点，用户再次提交产生重复数据。
   原因：锁的范围没覆盖整个异步过程。
   怎么避免：在 `finally` 里恢复可提交，等待响应全程禁用。

## 五、检查清单

```text
[ ] 表单字段集中在响应式对象，状态是唯一数据源，重置可恢复初始值
[ ] 原生 v-model 知道 .lazy/.number/.trim 的差别
[ ] 自定义组件用 modelValue 与 update:modelValue 实现双向绑定
[ ] 同步规则按必填、格式、一致性格式组合，错误聚合到对应字段
[ ] 异步唯一性校验有防抖，并用请求序号或取消机制防竞态
[ ] 异步校验进行中有加载态，过期响应不会覆盖最新结果
[ ] 提交前跑整表校验，有错聚焦第一个错误字段
[ ] 提交锁覆盖整个异步过程，按钮在请求期间禁用
[ ] 输入框配 aria-invalid 与 aria-describedby，错误与字段关联
[ ] label 与字段绑定，错误文案说清问题与修正方向，不只靠颜色
```
