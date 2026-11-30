---
title: 组件、props 与 v-model：单向数据流怎么守
module: 熟练篇
summary: props 为什么不能改、v-model 其实是两个事件的语法糖、slot 与 provide 各自的使用边界。
minutes: 45
---

## 一、先弄懂它是什么

**Vue 的组件契约只有一句：数据向下流（props），事件向上流（emit）。**

```
父 → 子：props（只读）
子 → 父：emit 事件，由父决定怎么改
```

**为什么 props 不能改**：如果子组件能改父的数据，一次渲染的来源就有多处写入，问题无法定位。所以 Vue 会在开发环境警告"Set operation on key ... failed: target is readonly"。

### v-model 的真正结构

```vue
<Child v-model="msg" />
```

等价于：

```vue
<Child :modelValue="msg" @update:modelValue="msg = $event" />
```

**所以组件要支持 v-model 必须做两件事**：

```vue
<script setup>
const props = defineProps({ modelValue: String });
const emit = defineEmits(['update:modelValue']);
const input = (e) => emit('update:modelValue', e.target.value);
</script>

<template>
  <input :value="props.modelValue" @input="input" />
</template>
```

要改字段名：`defineProps({ title: String })` + `v-model:title="msg"`。

### props / emit / provide 的分工

| 需求 | 手段 | 边界 |
| --- | --- | --- |
| 传数据给直接子组件 | props | 层级浅、显式 |
| 子组件通知父组件 | emit | 事件名即契约 |
| 深层组件共享状态 | `provide/inject` | 跨层、但隐式 |
| 跨页面共享 | Pinia | 全局、可持久化 |

**判据**：props 传了三层还在往下传 → 该用 provide 或状态库。

### slot 的两种形态

```vue
<!-- 默认插槽 -->
<Card><p>内容</p></Card>

<!-- 具名插槽 -->
<Card>
  <template #header>标题</template>
  <template #default>正文</template>
</Card>
```

**slot 与 props 的分界**：传"数据"用 props，传"结构/组件"用 slot。

### 生命周期（组合式 API）

| 选项式 | 组合式 | 时机 |
| --- | --- | --- |
| `beforeCreate`/`created` | setup 函数体 | 实例创建 |
| `beforeMount`/`mounted` | `onBeforeMount`/`onMounted` | 挂载前后 |
| `beforeUpdate`/`updated` | `onBeforeUpdate`/`onUpdated` | 更新前后 |
| `beforeUnmount`/`unmounted` | `onBeforeUnmount`/`onUnmounted` | 卸载前后 |

**关键**：卸载钩子必须用来清理副作用（定时器、监听、请求），这是内存泄漏的主要来源。

### 性能相关的三个开关

```js
defineOptions({ inheritAttrs: false });   // 不透传属性到根节点
// v-memo="[dep]"                          // 依赖不变就跳过子树更新
// v-once                                  // 只渲染一次
```

## 二、动手：一个可控的输入组件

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

```vue
<!-- 使用 -->
<ScoreInput v-model="score" :max="120" @change="save" />
```

**观察点**：约束逻辑放在子组件里（值域），持久化放在父组件（`@change`）——**子组件不直接写库、不直接发请求**，这是可复用组件的分界线。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 警告 "props is readonly" | 子组件直接改 props | 改 emit 让父改 |
| v-model 不生效 | 缺 `update:modelValue` emit | 事件名拼写 |
| 组件卸载后定时器还在跑 | 未清理 | `onUnmounted` |
| 深层组件拿不到数据 | 未 provide / 层级断 | `provide` 键名 |
| 父传对象子改了父也变 | 对象按引用传递 | 传不可变副本或只读约定 |
| 列表渲染卡 | 大列表全量更新 | `v-memo`、拆分组件 |

## 四、五个坑

1. **把 props 里的对象当自己的状态改**：父子共享引用，隐蔽的跨组件写。
2. **emit 事件名随意改**：父组件静默失效，无类型提示。
3. **在 setup 里做重活**：每次创建都跑，应该放 onMounted 或懒加载。
4. **`v-model` 绑到 props**：编译期就报错。
5. **卸载不清理 watch**：`watch` 返回的 stop 要调用。

## 五、检查清单

```
[ ] props 只读，修改一律走 emit
[ ] v-model 组件实现 `modelValue` + `update:modelValue`
[ ] 卸载钩子里清理定时器/监听/请求
[ ] 跨层共享用 provide 或 Pinia，不逐层传
[ ] 组件不直接访问全局状态与网络
```
