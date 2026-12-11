---
title: 组件、props 与 v-model：单向数据流怎么守
module: 熟练篇
summary: props 为什么不能改、v-model 其实是两个事件的语法糖、slot 与 provide 各自的使用边界。
minutes: 45
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「vue3」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**Vue 的组件契约只有一句：数据向下流（props），事件向上流（emit）。**

```
父 → 子：props（只读）
子 → 父：emit 事件，由父决定怎么改
```

这一章讲 props 声明与校验、emit 契约、插槽形态与自定义 v-model；响应式原理与依赖收集在响应式那一章，这里不展开。

### 为什么 props 不能改

如果子组件能改父的数据，一次渲染的来源就有多处写入，问题无法定位。Vue 在开发环境警告 `Set operation on key ... failed: target is readonly`。需要改父数据时，子组件 emit 事件，父组件在自己的作用域里改。

### defineProps 的类型与默认值

```js
const props = defineProps({
  modelValue: { type: Number, default: 0 },
  min: { type: Number, default: 0 },
  title: { type: String, required: true },
  tags: { type: Array, default: () => [] },
  role: { type: String, validator: (v) => ['admin', 'user'].includes(v) },
});
```

判据：对象与数组的默认值必须用工厂函数返回，不能直接写 `default: []`，否则多实例共享同一引用；`required` 缺失会在开发环境告警；`validator` 拦截非法取值。

### emit 声明与校验

```js
const emit = defineEmits({
  update: (value) => typeof value === 'number',
  change: [Number, String],
});
function onInput(e) { emit('update', Number(e.target.value)); }
```

判据：事件名是父子之间的契约，先在 `defineEmits` 里声明，再在模板里触发；声明了校验函数或类型，父组件监听时事件名拼错会有提示，未声明的事件静默失效。

### v-model 的真正结构

```vue
<Child v-model="msg" />
```

等价于：

```vue
<Child :modelValue="msg" @update:modelValue="msg = $event" />
```

组件支持 v-model 必须做两件事：声明 `modelValue` prop，emit `update:modelValue`。要改字段名用 `v-model:title`，对应 prop `title` 与事件 `update:title`；多个 v-model 可以同时绑不同字段。

### 插槽与作用域插槽

```vue
<!-- 默认插槽 -->
<Card><p>内容</p></Card>

<!-- 具名插槽 -->
<Card>
  <template #header>标题</template>
  <template #default>正文</template>
</Card>

<!-- 作用域插槽：子组件把内部数据回传给父组件排版 -->
<Table :rows="list">
  <template #row="{ item }">
    <strong>{{ item.name }}</strong>
  </template>
</Table>
```

判据：传"数据"用 props，传"结构/组件"用 slot；子组件需要把内部状态交给父组件决定怎么渲染时，用作用域插槽回传字段。

### props / emit / provide 的分工

| 需求 | 手段 | 边界 |
| --- | --- | --- |
| 传数据给直接子组件 | props | 层级浅、显式 |
| 子组件通知父组件 | emit | 事件名即契约 |
| 深层组件共享状态 | `provide/inject` | 跨层、但隐式 |
| 跨页面共享 | Pinia | 全局、可持久化 |

判据：props 传了三层还在往下传，该用 provide 或状态库。

一套合格的组件设计与一套不合格的，差别在单向数据流守住、契约显式、插槽分工清楚：

- 合格：props 只读带类型与默认值，emit 先声明，v-model 双件齐全，结构用 slot、数据用 props，卸载清理副作用。
- 不合格：子组件直接改 props，对象引用被跨组件写，emit 名随意拼，深层 props 逐层透传，v-model 绑到 props 上。

**底线：props 只读、修改走 emit；默认值对象数组用工厂函数；事件先声明再触发；v-model 是 prop 加 update 事件；结构用 slot、作用域数据用作用域插槽。**

## 二、动手：一个可控的输入组件

1. 写带校验的数值输入组件：

```vue
<!-- components/ScoreInput.vue -->
<script setup>
const props = defineProps({
  modelValue: { type: Number, default: 0 },
  min: { type: Number, default: 0 },
  max: { type: Number, default: 100 },
});
const emit = defineEmits(['update:modelValue', 'change']);

function onInput(e) {
  let v = Number(e.target.value);
  if (Number.isNaN(v)) v = props.min;
  v = Math.min(props.max, Math.max(props.min, v));
  emit('update:modelValue', v);
  emit('change', v);
}
</script>

<template>
  <input type="number" :value="props.modelValue" :min="props.min" :max="props.max" @input="onInput" />
</template>
```

2. 父组件使用，绑 v-model 并监听 change：

```vue
<ScoreInput v-model="score" :max="120" @change="save" />
```

3. 加一个带作用域插槽的列表组件，把子组件的行数据交给父组件排版：

```vue
<template>
  <div v-for="item in rows" :key="item.id">
    <slot name="row" :item="item" />
  </div>
</template>
```

```vue
<ScoreTable :rows="list">
  <template #row="{ item }">
    <strong>{{ item.name }}</strong>
    <span>{{ item.score }}</span>
  </template>
</ScoreTable>
```

**观察点**：值域约束放在子组件里，持久化放在父组件 `@change`；子组件不直接写库、不直接发请求。作用域插槽里 `item` 来自子组件回传，父组件只决定渲染结构。

**演练要求**：props 带类型、默认值与必要校验；emit 先声明；v-model 双件齐全；默认/具名/作用域插槽分得清；子组件不直接访问全局状态与网络。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 警告 props is readonly | 子组件直接改 props | 改成 emit 让父组件改 |
| v-model 不生效 | 缺 `update:modelValue` emit | 事件名拼写与 prop 名 |
| 对象/数组 props 多实例串数据 | 默认值未用工厂函数 | `default` 是否写成 `() => []` |
| 非法取值没被拦住 | 缺 validator 或类型声明 | props 定义里的 type/validator |
| 深层组件拿不到数据 | 未 provide 或层级断 | provide 键名与 inject 对应 |
| 父传对象子改了父也变 | 对象按引用传递 | 传不可变副本或只读约定 |
| 插槽内容拿不到子组件数据 | 未用作用域插槽回传字段 | slot 上是否绑定 `:item` |
| 卸载后定时器还在跑 | 未清理副作用 | `onUnmounted` 里清理监听与定时器 |

## 四、五个坑

1. **把 props 里的对象当自己的状态改**
   现象：父子共享引用，隐蔽的跨组件写。
   原因：对象按引用传递，子组件改属性父组件同步变。
   怎么避免：props 只读，需要副本就在子组件内拷贝后再改。

2. **emit 事件名随意改**
   现象：父组件静默失效，无类型提示。
   原因：事件名未在 defineEmits 声明，父子契约对不上。
   怎么避免：先声明事件与校验，模板里用声明的名字触发。

3. **默认值直接写对象字面量**
   现象：多个实例共用同一个数组/对象，互相串改。
   原因：对象数组默认值必须走工厂函数。
   怎么避免：`default: () => []`，每次实例返回新值。

4. **v-model 绑到 props**
   现象：编译期报错或单向数据流被破坏。
   原因：v-model 要求可写绑定，props 只读。
   怎么避免：在子组件内用本地副本，通过 update 事件同步给父。

5. **卸载不清理 watch 与监听**
   现象：组件卸载后定时器、监听仍在跑。
   原因：副作用没有在卸载钩子里回收。
   怎么避免：`watch` 返回的 stop 要调用，监听与定时器在 `onUnmounted` 清理。

## 五、检查清单

```
[ ] props 只读，修改一律走 emit
[ ] defineProps 写清类型、默认值，对象数组默认值用工厂函数
[ ] 必要字段标 required，取值范围用 validator 校验
[ ] defineEmits 先声明事件与校验，再在模板触发
[ ] v-model 组件实现 modelValue + update:modelValue
[ ] 多个 v-model 用具名参数对应 update:title 等事件
[ ] 默认/具名插槽用于传结构，作用域插槽回传子组件数据
[ ] 传数据用 props，传结构用 slot，跨层用 provide 或 Pinia
[ ] 卸载钩子里清理定时器、监听与请求
[ ] 组件不直接访问全局状态与网络
```
