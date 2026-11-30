---
title: 测试与质量：组件测试边界与 e2e 取舍
module: 进阶篇
summary: 按测试金字塔分层：纯函数单测、组件测试边界、异步更新断言，以及 Playwright/Cypress 取舍。
minutes: 50
---

## 一、先弄懂它是什么

**测试金字塔在 Vue 项目里落成三层：纯逻辑最该测，组件测试次之，e2e 少而精只覆盖关键路径。**

```
        e2e          数量最少：跨页流程、真实浏览器
      组件测试        数量中等：单个组件的行为与事件
    单元测试          数量最多：纯函数、composable、store、工具方法
```

越往下，执行越快、定位越准、维护成本越低；越往上，越接近真实用户路径，但反馈慢、环境依赖重、用例容易不稳定。把细粒度断言都压到 e2e 层，是测试成本失控的主要原因。

### 最适合单测的部分

```
纯函数 / 工具方法      输入确定、输出确定，不需要挂载组件
composable            直接调用函数，断言返回的状态与方法
store 的 getter/action 脱离组件实例即可验证
校验 / 格式化函数      边界值与异常输入逐条覆盖
```

这些代码不碰 DOM，在 vitest 里毫秒级跑完，是性价比最高的一层；组件测试只补纯函数覆盖不到的渲染与交互部分。

### 组件测试：测行为，不测实现

`@vue/test-utils` 提供两种挂载方式：

| 方式 | 行为 | 适用 |
| --- | --- | --- |
| `mount` | 渲染完整父子组件链 | 需要子组件真实交互、验证集成 |
| `shallowMount` | 子组件打桩为占位 | 专注本组件行为，隔离外部依赖 |

行为断言看用户能感知的东西：可见文本、按钮状态、触发的事件、输入输出；实现断言看内部细节：私有方法被调用几次、内部 class 名、组件实例上的字段。测实现的代价是重构内部结构就大面积变红，测试变成改动的阻力而不是安全网。

### 异步更新必须等刷新

Vue 的视图更新是批量异步的：触发状态变更后，DOM 不会同步刷新。断言更新后的内容前，要 `await nextTick`，或用 `flushPromises` 等待异步链路跑完；事件触发用 `await wrapper.get('button').trigger('click')`。忘记等待，断言读到的还是旧 DOM，表现为偶发失败。

### e2e 的价值与成本

e2e 在真实浏览器里走完跨页流程，覆盖单元和组件测试碰不到的集成裂缝：路由跳转、登录态、表单串联、第三方接入。成本同样明确：用例不稳定（动画、等待时机、测试数据残留）、环境依赖重、反馈周期长。因此 e2e 只覆盖关键业务路径，分支细节留给组件测试。

### Playwright 与 Cypress 的取舍

| 维度 | Playwright | Cypress |
| --- | --- | --- |
| 浏览器矩阵 | 多浏览器、多引擎 | 以 Chromium 系为主，兼容覆盖有限 |
| 多标签/跨域 | 支持较好 | 多标签与跨域场景受限 |
| 网络拦截 | 内置路由拦截能力 | 支持拦截，能力边界不同 |
| 调试体验 |  trace、截图、录屏 | 交互式调试体验成熟 |
| 并行与规模 | 并行调度能力强 | 中小项目上手快 |

选择判据：需要多浏览器矩阵、多标签流程、强网络隔离时倾向 Playwright；团队规模小、追求开发期快速反馈、流程以单页内交互为主时 Cypress 也够用。具体能力以当前版本文档为准。

### 快照测试什么时候害人

快照适合结构稳定的展示组件：渲染结果长期不变，改动会被快照差异拦下。组件样式、文案、布局频繁变动时，快照会产生大量误报，团队逐渐忽略快照差异；给易变组件存过大快照，等于把测试变成维护负担。

**三条判据**：第一，组件测试的隔离需要决定 `mount` 还是 `shallowMount`，子组件本身有测试覆盖时优先打桩；第二，e2e 断言走语义选择器（role、label、文本），不要绑死 class 和 DOM 层级；第三，时间、随机数、外部请求在测试里必须固定或 mock，否则用例结果不可复现。

## 二、动手：给带 props 与 emit 的组件写 vitest 用例，再写一条 Playwright 登录流程骨架

```vue
<!-- components/CounterButton.vue -->
<script setup>
import { ref, computed } from 'vue'

const props = defineProps({
  initial: { type: Number, default: 0 },
})
const emit = defineEmits(['change'])

const count = ref(props.initial)
const label = computed(() => `当前计数：${count.value}`)

function increment() {
  count.value += 1
  emit('change', count.value)
}
</script>

<template>
  <p>{{ label }}</p>
  <button type="button" @click="increment">加一</button>
</template>
```

```js
// components/CounterButton.spec.js
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import CounterButton from '@/components/CounterButton.vue'

describe('CounterButton', () => {
  it('初始展示 props 传入的计数', () => {
    const wrapper = mount(CounterButton, { props: { initial: 3 } })
    expect(wrapper.text()).toContain('当前计数：3')
  })

  it('点击后计数加一并触发 change 事件', async () => {
    const wrapper = mount(CounterButton, { props: { initial: 0 } })

    await wrapper.get('button').trigger('click')

    expect(wrapper.text()).toContain('当前计数：1')
    expect(wrapper.emitted('change')).toEqual([[1]])
  })
})
```

```js
// tests/login.spec.js（Playwright 骨架，地址为文档保留占位）
import { test, expect } from '@playwright/test'

test('登录成功后进入控制台首页', async ({ page }) => {
  await page.goto('https://app.lab/login')

  await page.getByLabel('用户名').fill('demo')
  await page.getByLabel('密码').fill('secret')
  await page.getByRole('button', { name: '登录' }).click()

  await expect(page).toHaveURL(/dashboard/)
  await expect(page.getByRole('heading', { name: '控制台' })).toBeVisible()
})
```

```bash
npm install -D vitest @vue/test-utils @playwright/test
npx playwright install

npx vitest run
npx playwright test
```

**观察点**：组件测试毫秒级跑完，断言可见文本与 `emitted('change')`，改交互逻辑才会变红；e2e 打开真实浏览器走完登录跳转，断言 URL 落在 dashboard 且控制台标题可见。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 断言读到旧 DOM、测试偶发失败 | 未等待异步更新 | 是否 await nextTick / flushPromises |
| 子组件报错连带本组件测试挂掉 | 未隔离子组件 | 该用例是否改 shallowMount |
| 重构内部方法名后测试大面积变红 | 测试耦合了实现而非行为 | 断言的是私有方法还是可见输出 |
| e2e 偶发失败，重试就通过 | 等待时机、动画或数据未稳定 | 是否用显式可见性断言代替固定 sleep |
| 快照每次都产生差异 | 测了易变组件或快照过大 | 该组件是否适合存快照 |
| 测试结果受接口或时间影响 | 外部请求、时间、随机数未固定 | 是否 mock 请求并固定时间 |
| 用例找不到元素 | 选择器绑死 class 或层级 | 是否改用 role/label/文本语义选择器 |

## 四、五个坑

1. **在组件测试里断言内部私有方法调用次数**：耦合实现，重构必红，应断言对外行为与事件。
2. **忘记 await 异步触发就断言**：DOM 还没刷新，读到旧状态，用例时过时不过。
3. **e2e 铺得过细，所有分支都走浏览器**：反馈慢、维护重，细粒度断言应下沉到组件测试。
4. **用固定 sleep 等待代替显式断言**：环境一慢就失败，应等待元素可见或状态稳定。
5. **给频繁改动的大组件存快照**：快照差异淹没真正的回归告警，只保留稳定展示组件的快照。

## 五、检查清单

```text
[ ] 纯函数、composable、store 优先写单元测试
[ ] 组件测试按隔离需要选择 mount 或 shallowMount
[ ] 异步更新前 await nextTick 或 flushPromises
[ ] 断言行为（文本、事件、URL），不断言内部实现
[ ] e2e 只覆盖关键业务路径，使用语义选择器
[ ] 外部依赖、时间、随机数在测试中固定或 mock
[ ] 快照只用于结构稳定的展示组件
```
