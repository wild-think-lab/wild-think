---
title: 布局底盘：盒模型、flex、grid 与层叠
module: 入门篇
summary: 为什么高度不生效、为什么 z-index 设了没用、为什么 flex 子元素撑不回去，这三个问题的根都在"格式化上下文"。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「frontend」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**CSS 布局的所有"诡异"，基本都能回到一件事：元素被放进了哪种格式化上下文。** 这一章讲盒模型与 `box-sizing`、flex 与 grid 的分工、外边距塌陷与 BFC、响应式断点；首屏性能指标在前端性能那一章，这里不展开。

```
盒模型：content → padding → border → margin，四层从内到外
flex  一维布局：一行或一列，解决"排列与对齐"
grid  二维布局：行列同时控制，解决"区域划分"
BFC   块级格式化上下文：内部布局不影响外部，外边距不塌陷
```

这解释了三件事：设了宽度再加 padding 导致元素变宽，是 `box-sizing` 的问题；两个垂直块上下间距叠成一份，是外边距塌陷；`z-index` 不生效，多半是元素没进同一个层叠上下文。

### 盒模型与 box-sizing

```
content-box（默认）：宽高只算 content，padding/border 额外加在外面
border-box：宽高包含 content+padding+border，改内边距不撑破外层
```

```css
*, *::before, *::after { box-sizing: border-box; }
.box { width: 200px; padding: 16px; border: 1px solid #ccc; }
```

判据：元素实际占位超出预期，先在 DevTools 盒模型图里看宽度落点；全局用 `border-box` 最省心，老项目再逐处核对。

### flex 与 grid 怎么分工

```
flex：主轴 + 交叉轴，适合导航条、卡片横排、单方向上的均分与对齐
grid：显式行列，适合页面骨架、仪表盘多块区域、二维不等分网格
```

一个常见误区：flex 子元素想固定宽度却被压缩，根因是 `flex-shrink` 默认不为 0；子元素要保留原宽，显式设 `flex-shrink: 0`。另一个高频问题是子项长文本把行撑破，需要 `min-width: 0` 让出收缩空间。

### 外边距塌陷与 BFC

垂直相邻块的上下外边距会取较大值，而不是相加，这叫外边距塌陷。触发新的 BFC 可以隔断塌陷：

```
overflow: hidden（非 visible）
display: flow-root
float: 非 none
display: inline-block / flex / grid 容器
```

判据：两个上下排列的块间距比预期小，先判断是不是塌陷；需要各自独立间距，给其中一方建 BFC。父子之间的 margin 也会塌陷，父元素用 `display: flow-root` 隔断最干净。

### 层叠上下文与 z-index

`z-index` 只在定位元素（`position` 非 static）或层叠上下文子项上生效；父元素形成层叠上下文后，子元素的 `z-index` 被锁在父层级内，跨容器比较无意义。`transform`、`opacity<1`、`filter`、`will-change` 都可能意外创建层叠上下文。判据：`z-index` 设成大值仍被压住，先查父级是否创建了层叠上下文。

### 响应式断点

```
移动优先：先写窄屏样式，再用 min-width 向上叠加
断点选择：跟随内容宽度变化，而不是跟随设备型号
常见区间：640 / 768 / 1024 / 1280，按站点内容定
```

一套合格的布局理解与一套不合格的，差别在盒模型、上下文、分工三件事能对上 DevTools：

- 合格：`box-sizing` 明确，flex/grid 按方向选，塌陷与层叠上下文能定位，断点跟随内容。
- 不合格：宽度被 padding 撑破，flex 子元素莫名压缩，z-index 无效就盲目加大值，断点抄设备表。

**底线：宽高口径先定 box-sizing；一维用 flex、二维用 grid；间距塌陷先查 BFC；z-index 先查层叠上下文；断点跟随内容。**

## 二、动手：三个布局的最小验证

1. 验证盒模型宽度：写一个带 padding 与 border 的盒子，切两种 `box-sizing` 对比占位：

```css
.box { width: 200px; padding: 16px; border: 1px solid #ccc; box-sizing: border-box; }
/* 把 border-box 改成 content-box 再对比外边界 */
```

在 DevTools 盒模型图里看：`border-box` 下外边界固定 200px；改成 `content-box` 后 content 200px，外加 32px padding 与 2px border，外边界变为 234px。预期：宽度落点与盒模型口径一致，元素不再意外溢出。

2. 验证 flex 子元素不被压缩：

```css
.row { display: flex; gap: 12px; }
.row .side { width: 120px; flex-shrink: 0; }
.row .main  { flex: 1 1 auto; min-width: 0; }
.long { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
```

预期：`.side` 保持 120px 不被挤窄，`.main` 占满剩余空间；删掉 `min-width: 0` 后，长文本不再省略而是把侧栏挤窄，这就是默认 `min-width: auto` 的作用。

3. 验证外边距塌陷与 BFC：

```css
.a { margin-bottom: 20px; }
.b { margin-top: 30px; }
.bfc { overflow: hidden; }
```

预期：`.a` 与 `.b` 直接相邻时间距取 30px（塌陷）；给 `.b` 加 `.bfc` 隔断后，上下间距按 20px + 30px 叠加。DevTools 选中元素查看 `margin` 区域，确认间距落点。

4. 验证层叠顺序：两个定位元素各带 `z-index`，把其中一个套进创建了层叠上下文的父级：

```css
.parent { position: relative; z-index: 1; }
.child  { position: relative; z-index: 999; }
.other  { position: relative; z-index: 10; }
```

预期：`.child` 虽写 999，但被锁在 `.parent` 的层级内，整体仍由 `.parent` 的 `z-index: 1` 与 `.other: 10` 比较；要让它上浮，先解除父级层叠上下文或调整父级层级。

**演练要求**：盒模型口径在 DevTools 核对过；flex 主轴/交叉轴分工明确；塌陷能用 BFC 隔断；z-index 无效先查父级层叠上下文；断点跟随内容而非设备型号。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 设了宽度的元素整体变宽 | padding/border 算在宽外 | box-sizing 是否为 content-box |
| flex 子元素被挤窄 | flex-shrink 默认不为 0 | 子项 flex-shrink 与 min-width |
| 上下块间距比预期小 | 垂直外边距塌陷 | 是否相邻块、可否建 BFC 隔断 |
| z-index 设很大仍被压住 | 父级创建了层叠上下文 | 祖先元素 position 与 z-index |
| 一行内容把容器撑破 | 长单词/长链接不可断 | overflow-wrap 与 min-width: 0 |
| grid 行列对不齐 | 轨道定义与内容尺寸冲突 | grid-template 与 minmax 设置 |
| 移动端横向滚动 | 元素固定宽度超出视口 | 宽度是否写死、断点是否覆盖窄屏 |
| 浮动元素撑不开父级 | 父级未清浮动 | clear 或父级 BFC |

## 四、五个坑

1. **全局默认 content-box 混用**
   现象：加 padding 后布局错位、横向溢出。
   原因：宽度只算 content，内边距额外撑出外边界。
   怎么避免：统一 `box-sizing: border-box`，老项目逐处核对宽高口径。

2. **flex 子元素不设 flex-shrink**
   现象：侧边栏被压缩到比内容还窄。
   原因：默认 `flex-shrink: 1`，空间不足时子项一起收缩。
   怎么避免：要保留原宽的子项写 `flex-shrink: 0`，剩余项 `min-width: 0`。

3. **z-index 无效就一味加大值**
   现象：z-index 写到 9999 仍在下层。
   原因：父级层叠上下文把子层级锁在内部。
   怎么避免：先沿祖先链查层叠上下文，调父级层级或解除锁定。

4. **断点照抄设备型号表**
   现象：平板或小屏浏览器宽度下布局错乱。
   原因：断点按设备定，不跟内容实际换行点。
   怎么避免：在 DevTools 调宽度找到内容开始换行的位置，再落断点。

5. **不建 BFC 硬改 margin 间距**
   现象：反复调 margin 数值，间距仍忽大忽小。
   原因：塌陷让相邻外边距取大值，单独改一方不解决问题。
   怎么避免：需要独立间距时给一方建 BFC，再分别设 margin。

## 五、检查清单

```
[ ] 全局 box-sizing 口径明确
[ ] 盒模型宽度在 DevTools 核对过
[ ] 一维排列用 flex，二维区域用 grid
[ ] 固定宽度的 flex 子项设 flex-shrink: 0
[ ] 长文本容器有 min-width: 0 与换行规则
[ ] 外边距塌陷能识别并用 BFC 隔断
[ ] z-index 问题先查祖先层叠上下文
[ ] 浮动父级已清浮动或建 BFC
[ ] 断点跟随内容宽度而非设备型号
[ ] 窄屏下无固定宽度导致的横向滚动
```
