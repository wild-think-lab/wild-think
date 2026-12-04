---
title: 前端
en: FRONTEND
desc: 布局、事件循环、框架原理与性能，前端面试的主干题。
order: 13
icon: grid
accent: '#f7768e'
---

## 盒模型与 BFC

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">原理</span></p>

**结论：盒模型决定 width 到底包不包含 padding 和 border；BFC 是一块独立渲染区域，内部布局不影响外部，也能阻隔相邻块的外边距塌陷。**

| 盒模型 | width 包含范围 | 切换方式 |
| --- | --- | --- |
| content-box（标准） | 只含 content | box-sizing: content-box |
| border-box | content + padding + border | box-sizing: border-box |

```css
* { box-sizing: border-box; }   /* 全局统一：宽度含 padding/border */
.box { width: 200px; padding: 16px; border: 2px solid #333; }
```

BFC 触发条件：

```
① overflow 不为 visible（auto / scroll / hidden）
② float 不为 none
③ position 为 absolute 或 fixed
④ display 为 flex、grid、inline-block、table-cell 等
```

**外边距塌陷**：相邻块级元素垂直外边距会合并成较大的那个；给一方创建 BFC 后各自独立、不再合并。**清除浮动**：子元素全浮动后父元素高度塌陷，给父元素创建 BFC（如 `overflow: hidden`）即可包住浮动子元素。全局用 border-box，组件按外宽设计，按内容宽度计算的场景再单独切回 content-box。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：BFC 阻隔外边距塌陷在真机上怎么验证？</b>相邻两个块级元素的垂直外边距没有合并成较大的那个，开发者工具盒子模型图示里上下间距各自生效，即说明隔离成立；可分别设 20px 和 40px 边距，看合并后是 40px 还是各自保留。</li>
<li><b>追问二：项目里盒模型怎么统一，避免组件宽度对不上？</b>全局布局容器采用 border-box，组件内只算 content 时再显式切换；设计稿与组件尺寸按同一盒模型核对，避免 padding、border 把宽度撑出预期。</li>
</ul>
</div>

**速记**：content-box 只算内容，border-box 连 padding/border 一起算；BFC 隔离布局与塌陷。

## 事件循环与微任务

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">原理</span></p>

**结论：JS 单线程按"同步执行完 → 清空微任务队列 → 取一个宏任务 → 再清微任务"循环，await 之后的代码进入微任务队列。**

```
① 同步代码进调用栈，依次执行
② 栈空后清空微任务：Promise.then、queueMicrotask、await 后续、MutationObserver
③ 取一个宏任务执行：setTimeout、setInterval、I/O、UI 渲染
④ 宏任务结束再回到 ②；微任务里再抛微任务会一直插队
```

```js
console.log('sync-1');
Promise.resolve().then(() => console.log('micro-1'));
setTimeout(() => console.log('macro-1'), 0);
console.log('sync-2');
// 输出：sync-1 → sync-2 → micro-1 → macro-1
```

几个默认值：`setTimeout(fn, 0)` 并非立刻执行，嵌套超过 5 层后最小延迟钳制到 4ms；宏任务之间浏览器才有机会渲染，微任务连续跑完会阻塞下一帧。`requestAnimationFrame` 适合动画逐帧更新，`requestIdleCallback` 把非紧急任务放到空闲时段。

真实场景：长列表滚动掉帧，Performance 面板看到单个 Task 约 180ms，超过 50ms 长任务阈值；渲染拆成分片分次处理后，单条任务降到 20ms 左右。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：微任务持续插队导致页面卡顿怎么定位？</b>用 PerformanceObserver 观察 longtask 条目，单条长任务超过 50ms 即视为影响交互；在微任务回调里拆分耗时逻辑，避免队列一次性清不掉。</li>
<li><b>追问二：怎么确认一段代码哪些进了微任务、哪些进了宏任务？</b>Promise.then、queueMicrotask、await 后续、MutationObserver 属微任务；setTimeout、setInterval、I/O 属宏任务；可在回调里打时间戳核对实际执行顺序。</li>
</ul>
</div>

**速记**：同步先跑，微任务清完再取宏任务；await 后续算微任务。

## 闭包与 this 指向

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">原理</span></p>

**结论：闭包是函数加上它引用的词法作用域，函数退出后作用域不释放；this 由调用方式决定，箭头函数没有自己的 this。** 闭包让内部函数能访问外层变量，外层函数返回后这些变量仍被引用；this 不看函数定义在哪，看函数怎么被调用。

| this 绑定 | 触发方式 | this 指向 |
| --- | --- | --- |
| 默认绑定 | 普通函数直接调用 | 严格模式 undefined，否则全局对象 |
| 隐式绑定 | 对象方法调用 | 调用该方法的对象 |
| 显式绑定 | call / apply / bind | 指定的第一个参数 |
| new 绑定 | 构造函数 new 调用 | 新创建的实例 |

```js
function Counter() {
  let count = 0;                 // 被闭包持有，外部读不到但能通过方法访问
  this.inc = () => ++count;
  this.get = () => count;
}
const c = new Counter();
c.inc(); c.inc();
console.log(c.get());            // 2
```

**箭头函数**：this 继承定义时外层作用域，不能被 call/apply 改，也不能当构造函数。定时器、事件回调里用箭头函数，常用来保住外层 this；但需要动态 this 的回调就不能用箭头函数，否则拿到的是外层对象。

常见泄漏方向：定时器或事件回调长期引用一个大对象，回调没注销，对象就一直被闭包持有，无法被 GC 回收。排查时对比多次内存快照，找反复留存、注销后仍不回落的大对象，确认回调已移除、多余引用已断开。取舍上，闭包用来封装私有状态很合适，但不要在全局闭包里缓存大列表，需要时再取、用完释放。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：闭包导致的内存泄漏怎么定位到具体引用？</b>对比多次快照中的对象数量，被定时器或事件回调长期持有、注销后仍无法回收的大对象即嫌疑对象；确认回调已注销、移除多余引用后，再看该对象是否回落到基线。</li>
<li><b>追问二：箭头函数的 this 在回调场景下踩坑怎么判断？</b>需要动态 this 的回调不能用箭头函数；回调里读不到预期对象时，先排查是否误用箭头函数继承了外层作用域，而不是在调用侧反复改绑定。</li>
</ul>
</div>

**速记**：闭包 = 函数 + 词法作用域；this 看调用方式，箭头函数继承外层。

## Vue3 响应式原理

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">原理</span></p>

**结论：Vue3 用 Proxy 代理整个对象，get 时收集依赖、set 时触发更新；相比 Vue2 的 defineProperty，能监听新增属性与数组下标变化；基本类型用 ref，模板外取值记得 .value。**

```
track（收集）：读取属性时，把当前 effect 记入该属性的依赖集合
trigger（触发）：写入属性时，遍历依赖集合重新执行 effect
响应式流程：模板渲染跑 effect → 读属性收集依赖 → 数据变更触发重渲染
```

```js
import { reactive, ref } from 'vue';
const state = reactive({ list: [] });   // 对象走 reactive，Proxy 代理
const count = ref(0);                    // 基本类型走 ref
count.value++;                           // 模板外取值得 .value，模板里自动解包
```

| 对比项 | Vue2 defineProperty | Vue3 Proxy |
| --- | --- | --- |
| 新增属性 | 需 $set 或重定义 | 原生支持 |
| 数组下标/长度 | 需重写方法拦截 | 原生支持 |
| 监听粒度 | 逐个属性递归定义 | 代理整个对象，惰性监听 |

Proxy 只能代理对象，基本类型用 ref 包一层；解构响应式对象后基本类型会脱离代理，要用 `toRefs` 保持引用；替换整个对象时新对象也要经 reactive 包裹。常见故障：新增属性后视图不更新，多半是对象没被 Proxy 代理，或误把普通对象当响应式用。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：依赖收集有没有漏掉，怎么验证响应式生效？</b>改数据后视图按预期更新即为生效；若新增属性或数组下标变更不触发更新，检查对象是否经过 Proxy 代理、是否误用了脱离响应式的普通对象。</li>
<li><b>追问二：响应式对象在哪些场景会失去响应性？</b>解构后基本类型脱离代理需用 ref 或 toRefs；直接替换整个对象要保证新对象仍是响应式；模板外访问 ref 记得取 .value，否则拿到的不是渲染用的值。</li>
</ul>
</div>

**速记**：Proxy 代理对象，get 收集、set 触发；ref 管基本类型，对比 Vue2 补了新增属性与数组。

## CORS 与预检请求

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">场景</span></p>

**结论：跨域由浏览器拦截响应，服务端通过响应头放行；不满足简单请求条件就先发 OPTIONS 预检；application/json、带 Authorization 等自定义头都会触发预检。**

```
① 方法为 GET / HEAD / POST
② 头仅限 Accept、Accept-Language、Content-Language 等少数字段
③ Content-Type 为 text/plain、multipart/form-data、x-www-form-urlencoded
```

| 响应头 | 作用 |
| --- | --- |
| Access-Control-Allow-Origin | 允许的源，带凭证时不能写 * |
| Access-Control-Allow-Headers | 允许的自定义请求头 |
| Access-Control-Allow-Credentials | 是否允许携带 Cookie 等凭证 |

触发预检的常见情况：`Content-Type: application/json`、携带 `Authorization` 等自定义头、PUT/DELETE 等非简单方法。预检是独立 OPTIONS 请求，服务端要响应其请求头和方法；OPTIONS 没放行，正式请求不会发出。

带 Cookie 的跨域：`Allow-Origin` 不能是通配符 `*`，必须回具体源；同时回 `Allow-Credentials: true`，前端也要开启携带凭证。排障先看控制台缺哪个头。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：预检 OPTIONS 被拦，怎么判断问题出在哪一层？</b>浏览器控制台报跨域错误时，看请求是否发出 OPTIONS、响应里是否回了 Access-Control-Allow-Origin 与 Allow-Headers；服务端未返回放行头即服务端配置问题，不是前端代码问题。</li>
<li><b>追问二：带 Cookie 的跨域请求在配置上有什么硬约束？</b>Access-Control-Allow-Origin 不能写通配符 *，必须回具体源；同时要返回 Allow-Credentials 为 true，前端请求也要开启携带凭证，两侧缺一不可。</li>
</ul>
</div>

**速记**：简单请求直接发，复杂请求先 OPTIONS；凭证场景 Allow-Origin 不能用通配符。

## 首屏性能 LCP 与 CLS 怎么优化

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">场景</span></p>

**结论：LCP 盯主内容什么时候出来，CLS 盯布局有没有乱跳；前者压资源加载与渲染链路，后者给元素留好位置再渲染。**

| 指标 | 含义 | 主要手段 |
| --- | --- | --- |
| LCP | 最大内容元素渲染完成时间 | 关键资源 preload、CDN、首图优先、减少长任务 |
| CLS | 非预期布局偏移总分 | 图片/视频显式宽高、字体 display: swap、动态内容预留占位 |

```
LCP 补充：SSR 或静态预渲染缩短 JS 解析执行；首屏接口并行请求
CLS 补充：广告与弹窗位提前预留尺寸，避免插入元素挤开下方内容
```

真实阈值按 P75 分位判断：LCP 超过 2.5s 视为不达标，CLS 超过 0.1 视为偏多。取数用 `PerformanceObserver` 监听条目，不只看单次采样。

```js
new PerformanceObserver((list) => {
  for (const e of list.getEntries()) console.log(e.startTime, e.value);
}).observe({ type: 'largest-contentful-paint', buffered: true });
```

LCP 优化：关键字体和首图 preload，静态资源走 CDN 并压缩，首屏 JS 拆包减少解析执行，首屏接口并行请求。CLS 优化：图片视频写宽高比，广告弹窗预留占位，字体用 `font-display: swap`；偏移能在 `sources` 里定位到节点，补全尺寸占位后再看分数回落。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：LCP 与 CLS 怎么取真实用户数据，达标阈值口径是什么？</b>用 PerformanceObserver 监听 largest-contentful-paint 与 layout-shift 条目；LCP 超过 2.5s 视为不达标，CLS 超过 0.1 视为偏多，按 P75 分位判断而不是单次采样。</li>
<li><b>追问二：布局偏移怎么定位到具体元素？</b>layout-shift 条目的 sources 里能看到发生偏移的节点；图片视频未给宽高、动态插入占位不足是常见来源，补全尺寸与占位后再观察偏移分数是否回落。</li>
</ul>
</div>

**速记**：LCP 快在资源与链路，CLS 稳在占位与尺寸；长任务拆分，关键资源预加载。

## flex 和 grid 怎么选

<p class="q-tags"><span class="q-tag">进阶</span><span class="q-tag">对比</span></p>

**结论：flex 是一维布局，沿一行或一列排，内容驱动；grid 是二维布局，行列同时控制，结构驱动。** 选型先看要排的是一条线还是一个面：导航条、按钮组、卡片横向排列这类单方向排布用 flex；页面骨架、表单网格、仪表盘分区这种要同时规划行列的用 grid，两者也可以嵌套组合。

| 维度 | flex | grid |
| --- | --- | --- |
| 方向 | 一维（主轴 + 交叉轴） | 二维（行 + 列） |
| 适合 | 导航条、按钮组、卡片横向排列 | 页面骨架、表单网格、仪表盘分区 |
| sizing | 按内容伸缩为主 | 按轨道定义行列尺寸 |
| 上手 | 简单直观 | 规则多，适合整块布局 |

```css
/* flex：一行均分，间距自适应 */
.nav { display: flex; gap: 12px; align-items: center; }
.nav .item { flex: 1; }

/* grid：三列固定轨道，行高由内容决定 */
.panel { display: grid; grid-template-columns: 200px 1fr 1fr; gap: 16px; }
```

flex 的核心概念是主轴和交叉轴，`justify-content` 管主轴对齐，`align-items` 管交叉轴；`flex: 1` 是放大、收缩和基准宽度的简写。grid 用轨道定义行列，`grid-template-columns` 写列轨道，`fr` 按比例分配剩余空间，`gap` 统一控制间距。

取舍上：方向单一、元素宽度随内容变化时 flex 更省心；要做对齐严格的二维表格布局时，grid 写轨道比一堆 flex 嵌套清晰。一个常见坑是用 flex 硬拼二维网格，列对齐和换行都难控制；反过来简单的一行按钮用 grid 也能做，但概念更重。判断标准是看布局有没有同时受行和列两个方向约束。

**速记**：一维选 flex，二维选 grid；内容伸缩用 flex，轨道划分用 grid。

## z-index 与层叠上下文

<p class="q-tags"><span class="q-tag">进阶</span><span class="q-tag">原理</span></p>

**结论：z-index 只在同一个层叠上下文内比较；先看谁形成了层叠上下文，再在上下文内部按层叠规则排，脱离上下文比 z-index 没有意义。** 很多"z-index 已经很大还是压不住"的问题，根因是父元素形成了层叠上下文，子元素的层级被锁在父级范围内。

```
形成层叠上下文的常见条件：
① 根元素；position 非 static 且设了 z-index
② opacity < 1、transform、filter、will-change 等属性
③ flex / grid 子项且 z-index 不为 auto
```

层叠顺序（同上下文内，自下而上）：背景与边框 → 负 z-index → 块级盒 → 浮动 → 行内盒 → z-index:0/auto → 正 z-index。

```css
.modal { position: fixed; z-index: 100; }
/* 父级若带 transform 或 opacity<1，会自成上下文，modal 的 100 只在父级内部生效 */
.card { transform: translateY(0); position: relative; }
```

排查层级问题先沿父链往上找：有没有元素带 `opacity`、`transform`、`filter`、`will-change`，或定位加了 z-index，这些都会形成新上下文。父级上下文的堆叠等级低于另一个兄弟元素时，内部子元素 z-index 再大也翻不出父级。常见故障是弹窗被另一块带 transform 的卡片盖住，调弹窗自身 z-index 无效，要回到父级上下文层级去比较。

取舍上，不要为了压层级不断把 z-index 堆到几千；先理清上下文边界，再在同一上下文内分配合理层级。需要常驻顶层的弹层、抽屉，尽量挂在层级独立的节点上，避免被业务组件的上下文困住。

**速记**：先分层叠上下文，再比 z-index；父级上下文锁死子级层级范围。

## v-model 的本质

<p class="q-tags"><span class="q-tag">进阶</span><span class="q-tag">原理</span></p>

**结论：v-model 是语法糖，组件上等于绑定 modelValue 属性 + 监听 update:modelValue 事件；原生表单元素上等于 value + input 事件。** 它不是双向绑定的魔法，父级把值传下来，子组件通过事件把新值抛回去，状态仍由父级持有。

```vue
<!-- 写法 -->
<Child v-model="text" />

<!-- 等价展开 -->
<Child :modelValue="text" @update:modelValue="text = $event" />
```

```js
// 子组件接收值并抛回新值，不能直接改 prop
const props = defineProps(['modelValue']);
const emit = defineEmits(['update:modelValue']);
function onInput(e) { emit('update:modelValue', e.target.value); }
```

扩展点：组件可以自定义绑定名与修饰符；多个 v-model 分别指定参数，如 `v-model:title`。子组件不能直接修改传入的 prop，否则违反单向数据流，控制台会告警；正确做法是内部维护事件或计算属性，把新值通过 `update:modelValue` 抛给父组件更新。

一个常见故障：表单组件改了输入但父级状态不更新，多半是子组件直接改了 prop，或事件名没对上约定的 `update:modelValue`。原生输入框上 v-model 监听的是 input 事件，复选框、下拉等场景绑定值和事件名有对应差异，要按元素类型核对。取舍上，复杂表单可以拆成受控组件，值和回调都由父级管，子组件只负责展示和抛事件。

**速记**：v-model = 属性绑定 + 更新事件；子组件靠 emit 回传，不直接改 prop。

## history 路由刷新为什么 404

<p class="q-tags"><span class="q-tag">进阶</span><span class="q-tag">场景</span></p>

**结论：history 模式用 pushState 改地址栏但不向服务器请求；刷新时浏览器按当前路径去服务器要文件，静态服务器没有对应资源就返回 404。** 前端路由只在浏览器内工作，第一次打开和刷新都要经过服务器，服务器认不出前端路径就会落空。

```
① 前端跳转：pushState / replaceState 只改浏览器历史记录，不发请求
② 刷新页面：浏览器向服务器请求当前路径，如 /user/profile
③ 服务器只认 index.html 等静态文件，找不到该路径 → 404
```

**解决口径**：在服务器或托管平台配置 SPA fallback，把未命中静态文件的路径都回退到 index.html，再由前端路由接管。

```nginx
# Nginx 示例：未命中真实文件时回退到 index.html
location / {
  try_files $uri $uri/ /index.html;
}
```

hash 模式（`#/user/profile`）不会把 `#` 后部分发给服务器，天然没有这个问题，但 URL 带井号，不够美观。history 模式要处理三类环境：开发服务器通常内置了 fallback；生产 Nginx、Apache 配 `try_files` 或等价规则；对象存储托管（如静态站点）要配 404 错误页指向 index.html。

一个真实故障：部署后首页正常，刷新二级页面就 404，原因是 CDN 或网关没配 fallback，把 `/user/profile` 当成真实静态资源回源；补上回退规则后恢复。排查顺序：先确认是刷新才 404 还是直接访问就 404，再看服务器对该路径返回的是文件还是 404，最后定位是 Web 服务器、CDN 还是对象存储配置缺失。

**速记**：history 改地址不请求，刷新才找服务器；配 SPA fallback 回退 index.html。

## 前端侧怎么防 XSS

<p class="q-tags"><span class="q-tag">进阶</span></p>

**结论：XSS 防御的核心是不让不可信数据被当成脚本执行，输出转义为主，CSP 与 HttpOnly 兜底；前端校验只改善体验，不能当安全边界。** 攻击面分存储型、反射型和 DOM 型，前端能做的是渲染时转义、避开危险 API、过滤富文本，服务端仍要做输入校验和输出编码。

| 手段 | 做法 |
| --- | --- |
| 输出转义 | 按上下文转义 HTML、属性、JS、URL 中的特殊字符 |
| 避免危险 API | 不把用户输入直接塞进 innerHTML、eval、document.write |
| 富文本过滤 | 白名单标签与属性，剥离 script、事件属性、javascript: 链接 |
| CSP | 内容安全策略限制脚本来源，禁止内联脚本与 eval |
| Cookie 防护 | 敏感 Cookie 设 HttpOnly，减少脚本窃取 |

```js
// 危险写法：用户输入直接进 innerHTML，可注入脚本
// el.innerHTML = userComment;
// 安全写法：框架默认转义，或用 textContent 插入纯文本
el.textContent = userComment;
```

不同上下文转义规则不同：HTML 正文、标签属性、JS 字符串、URL 参数要分别处理，不能一套转义通用。富文本不能简单转义掉所有标签，要用白名单保留 `<p>、<b>、<a>` 等，剥离 `<script>`、`onclick` 这类事件属性和 `javascript:` 协议链接。

**避坑**：前端做的长度、字符校验可以被绕过，真正的过滤与转义要在渲染输出和服务端两侧都做。CSP 通过响应头或 meta 限制脚本来源，禁止内联脚本和 eval；敏感 Cookie 加 HttpOnly 后前端 JS 读不到，即使被注入也偷不走会话。DOM 型 XSS 不走服务端，重点查 `location.hash`、`document.referrer` 等不可信源有没有被直接写进 DOM。

**速记**：转义优先、少用危险 API、富文本白名单、CSP 加 HttpOnly 兜底。

## 构建体积怎么压

<p class="q-tags"><span class="q-tag">场景</span></p>

**结论：先分析包体积找到大头，再按"少加载、拆得细、压得小"三步压：路由懒加载、按需引入、压缩与资源优化。** 不要一开始就盲目换库，先用分析工具定位真正占体积的依赖和重复打包，再决定动哪里。

```
分析：bundle 分析工具看各依赖占比，定位超大库与重复打包
拆分：路由级懒加载，图表/编辑器等重模块按需引入，替换轻量库
```

| 手段 | 作用 |
| --- | --- |
| tree-shaking + ESM | 剔除未使用的导出 |
| gzip / brotli 压缩 | 传输体积减小，服务器侧开启 |
| sourcemap 分离 | 不把映射文件打进线上包 |
| 图片压缩与 WebP | 减小静态资源体积，按需加载 |

```js
// 路由级懒加载：首屏不加载该页面代码
const Editor = () => import('./views/Editor.vue');
```

tree-shaking 依赖 ESM 模块和无副作用标记，CommonJS 产物摇不掉；注意依赖是否被全量引入，组件库按需注册。gzip/brotli 在服务器或 CDN 侧开启压缩，前端构建产物本身不一定变小，但传输体积明显下降。sourcemap 单独上传到错误监控平台，不打进线上包，避免暴露源码。

一个常见取舍：图表、编辑器这类重模块体积大、首屏用不到，拆成懒加载在进入对应路由时再下载；如果首屏就依赖，则考虑换更轻的实现。图片资源压缩并转 WebP，配合尺寸合理的懒加载。压完要看构建产物体积和首屏实际加载量两个口径，包小不等于首屏快，路由拆分和资源优先级同样影响 LCP。

分析时顺带排查重复打包：同一依赖被多个 chunk 打进多份，提升公共依赖版本或抽成共享 chunk 能去掉重复体积。构建配置上关闭线上 sourcemap、生产环境去掉调试代码和冗余 locale 包，都是不改变功能就能减体积的手段。

**速记**：先分析定位大头，懒加载与按需引入减代码，压缩和资源优化压体积；别只盯包大小。
