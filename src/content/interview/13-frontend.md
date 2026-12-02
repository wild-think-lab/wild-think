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

```
① overflow 不为 visible（auto / scroll / hidden）
② float 不为 none
③ position 为 absolute 或 fixed
④ display 为 flex、grid、inline-block、table-cell 等
```

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：BFC 阻隔外边距塌陷在真机上怎么验证？</b>相邻两个块级元素的垂直外边距没有合并成较大的那个，开发者工具盒子模型图示里上下间距各自生效，即说明隔离成立。</li>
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
④ 宏任务结束再回到 ②；微任务里再抛微任务会一直插队，警惕阻塞渲染
```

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

**结论：闭包是函数加上它引用的词法作用域，函数退出后作用域不释放；this 由调用方式决定，箭头函数没有自己的 this。**

| this 绑定 | 触发方式 | this 指向 |
| --- | --- | --- |
| 默认绑定 | 普通函数直接调用 | 严格模式 undefined，否则全局对象 |
| 隐式绑定 | 对象方法调用 | 调用该方法的对象 |
| 显式绑定 | call / apply / bind | 指定的第一个参数 |
| new 绑定 | 构造函数 new 调用 | 新创建的实例 |

```
常见泄漏：定时器/事件回调长期引用大对象；排查回调是否注销、是否持有多余引用
```

**箭头函数**：this 继承定义时外层作用域，不能被 call/apply 改，也不能当构造函数。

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

| 对比项 | Vue2 defineProperty | Vue3 Proxy |
| --- | --- | --- |
| 新增属性 | 需 $set 或重定义 | 原生支持 |
| 数组下标/长度 | 需重写方法拦截 | 原生支持 |
| 监听粒度 | 逐个属性递归定义 | 代理整个对象，惰性监听 |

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
③ Content-Type 为 text/plain、multipart/form-data、application/x-www-form-urlencoded
```

| 响应头 | 作用 |
| --- | --- |
| Access-Control-Allow-Origin | 允许的源，带凭证时不能写 * |
| Access-Control-Allow-Headers | 允许的自定义请求头 |
| Access-Control-Allow-Credentials | 是否允许携带 Cookie 等凭证 |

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
| LCP | 最大内容元素渲染完成时间 | 关键资源 preload、CDN、图片懒加载之外的首图优先、减少长任务 |
| CLS | 非预期布局偏移总分 | 图片/视频显式宽高、字体 display: swap、动态内容预留占位 |

```
LCP 补充：服务端渲染或静态预渲染，缩短 JS 解析执行；首屏接口并行请求
CLS 补充：广告与弹窗位提前预留尺寸，避免插入元素把下方内容挤开
```

**避坑**：字体加载晚导致文字闪隐，也是 CLS 来源；用 font-display: swap 并预加载关键字体。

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

**结论：flex 是一维布局，沿一行或一列排，内容驱动；grid 是二维布局，行列同时控制，结构驱动。**

| 维度 | flex | grid |
| --- | --- | --- |
| 方向 | 一维（主轴 + 交叉轴） | 二维（行 + 列） |
| 适合 | 导航条、按钮组、卡片横向排列 | 页面骨架、表单网格、仪表盘分区 |
| sizing | 按内容伸缩为主 | 按轨道定义行列尺寸 |
| 上手 | 简单直观 | 规则多，适合整块布局 |

**选型口径**：一条线排一排用 flex；要同时规划行列网格用 grid，两者也可以嵌套组合。

**速记**：一维选 flex，二维选 grid；内容伸缩用 flex，轨道划分用 grid。

## z-index 与层叠上下文

<p class="q-tags"><span class="q-tag">进阶</span><span class="q-tag">原理</span></p>

**结论：z-index 只在同一个层叠上下文内比较；先看谁形成了层叠上下文，再在上下文内部按层叠规则排，脱离上下文比 z-index 没有意义。**

```
形成层叠上下文的常见条件：
① 根元素；position 非 static 且设了 z-index
② opacity < 1、transform、filter、will-change 等属性
③ flex / grid 子项且 z-index 不为 auto
```

**层叠顺序（同上下文内，自下而上）**：背景与边框 → 负 z-index → 块级盒 → 浮动 → 行内盒 → z-index:0/auto → 正 z-index。

**避坑**：父元素形成层叠上下文后，子元素 z-index 再大也压不出父级的层级范围；调层级先查父链。

**速记**：先分层叠上下文，再比 z-index；父级上下文锁死子级层级范围。

## v-model 的本质

<p class="q-tags"><span class="q-tag">进阶</span><span class="q-tag">原理</span></p>

**结论：v-model 是语法糖，组件上等于绑定 modelValue 属性 + 监听 update:modelValue 事件；原生表单元素上等于 value + input 事件。**

```vue
<!-- 写法 -->
<Child v-model="text" />

<!-- 等价展开 -->
<Child :modelValue="text" @update:modelValue="text = $event" />
```

**扩展点**：组件可自定义绑定名与修饰符；多个 v-model 可分别指定参数，如 v-model:title。

**避坑**：子组件不能直接改 prop，要通过 emit 事件把新值抛给父组件，由父级更新状态。

**速记**：v-model = 属性绑定 + 更新事件；子组件靠 emit 回传，不直接改 prop。

## history 路由刷新为什么 404

<p class="q-tags"><span class="q-tag">进阶</span><span class="q-tag">场景</span></p>

**结论：history 模式用 pushState 改地址栏但不向服务器请求；刷新时浏览器按当前路径去服务器要文件，静态服务器没有对应资源就返回 404。**

```
① 前端跳转：pushState / replaceState 只改浏览器历史记录，不发请求
② 刷新页面：浏览器向服务器请求当前路径，如 /user/profile
③ 服务器只认 index.html 等静态文件，找不到该路径 → 404
```

**解决口径**：在服务器或托管平台配置 SPA fallback，把未命中静态文件的路径都回退到 index.html，再由前端路由接管。

**避坑**：hash 模式（#/user/profile）不会把 # 后部分发给服务器，天然没这个问题，但 URL 带井号。

**速记**：history 改地址不请求，刷新才找服务器；配 SPA fallback 回退 index.html。

## 前端侧怎么防 XSS

<p class="q-tags"><span class="q-tag">进阶</span></p>

**结论：XSS 防御的核心是不让不可信数据被当成脚本执行，输出转义为主，CSP 与 HttpOnly 兜底；前端校验只改善体验，不能当安全边界。**

| 手段 | 做法 |
| --- | --- |
| 输出转义 | 按上下文转义 HTML、属性、JS、URL 中的特殊字符 |
| 避免危险 API | 不把用户输入直接塞进 innerHTML、eval、document.write |
| 富文本过滤 | 白名单标签与属性，剥离 script、事件属性、javascript: 链接 |
| CSP | 内容安全策略限制脚本来源，禁止内联脚本与 eval |
| Cookie 防护 | 敏感 Cookie 设 HttpOnly，减少脚本窃取 |

**避坑**：前端做的长度、字符校验可以被绕过，真正的过滤与转义要在渲染输出和服务端两侧都做。

**速记**：转义优先、少用危险 API、富文本白名单、CSP 加 HttpOnly 兜底。

## 构建体积怎么压

<p class="q-tags"><span class="q-tag">场景</span></p>

**结论：先分析包体积找到大头，再按"少加载、拆得细、压得小"三步压：路由懒加载、按需引入、压缩与资源优化。**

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

**速记**：先分析定位大头，懒加载与按需引入减代码，压缩和资源优化压体积；别只盯包大小。
