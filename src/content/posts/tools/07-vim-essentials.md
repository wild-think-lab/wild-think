---
title: Neovim 与 LSP：把 Vim 配成能补全的编辑器
description: 从纯 Vim 的操作清单跳到带 LSP 的编辑器：lazy.nvim 插件管理、nvim-lspconfig 与 mason 的分工、treesitter 高亮、诊断与跳转键位，以及用 --startuptime 衡量启动性能。
date: 2023-01-01
tags: [工具,命令行,工程化]
---

### 起因：改 Go 代码想跳到函数定义，只能全局 grep 猜位置

纯 Vim 用熟了编辑动作很快，但缺一样东西：语言感知。函数定义在哪、有哪些引用、参数类型是什么、当前文件有没有未处理的报错，编辑器并不知道，只能靠人记和 grep。Neovim 配 LSP（语言服务器）之后，编辑器才能完成跳转定义、查找引用、补全与诊断，从"能改文本的编辑器"变成"认识代码的编辑器"。

### 版本前提：0.10 与 0.11 的 API 差别

先说版本，避免照抄网上过时配置。Neovim 0.11 起把 LSP 配置收进核心 API：`vim.lsp.config()` 定义或修改配置，`vim.lsp.enable()` 激活对应语言服务器。Neovim 0.10 及更早版本没有这套核心 API，等价能力来自 `nvim-lspconfig` 插件的 `require('lspconfig').setup()`。网上配置混着两种写法，先确认自己的版本再选用哪一套。

```bash
nvim --version    # 先看版本号，再决定配置写法
```

配好之后用 `:checkhealth` 检查 LSP 与对应语言服务器是否被 Neovim 识别、二进制是否在 PATH 上；补全或跳转不生效时，先排除"服务器根本没起来"，再去查配置字段，顺序反了容易在键位映射上空转。

### 插件分层：lazy.nvim、mason、lspconfig、treesitter

一套能补全的 Neovim 通常分四层，各管一件事：

| 层 | 角色 | 代表插件 |
| --- | --- | --- |
| 插件管理器 | 下载、加载、延迟启用插件 | lazy.nvim |
| 工具安装 | 安装 LSP 服务器、格式化工具、调试器 | mason |
| LSP 配置 | 提供各语言服务器的默认启动配置 | nvim-lspconfig（或核心 API） |
| 语法解析 | 代码结构解析与高亮 | nvim-treesitter |

mason 负责把语言服务器二进制装好，lspconfig 负责告诉 Neovim 怎么启动它；两者之间常用 mason-lspconfig 做桥接。treesitter 解决语法高亮和文本对象，和 LSP 是两套独立能力，不要混为一谈。

### 一份最小可用 Lua 配置

配置目录在 `~/.config/nvim/`。下面以 0.11 核心 API 写法为例，结构按自己版本调整：

```lua
-- ~/.config/nvim/init.lua
-- 语言服务器默认配置
vim.lsp.config('gopls', {
  settings = { gopls = { gofumpt = true } },
})
vim.lsp.enable({ 'gopls', 'lua_ls', 'pyright' })

-- treesitter 高亮（经 lazy.nvim 加载时写在插件 spec 里）
require('nvim-treesitter.configs').setup({
  ensure_installed = { 'go', 'lua', 'python' },
  highlight = { enable = true },
})
```

lazy.nvim 把每个插件写成一个 spec 文件，指定加载条件与依赖关系；延迟加载是控制启动速度的主要手段。插件 spec 里可以按文件类型设置加载条件，比如 Go 相关插件只在打开 Go 文件时启用，能进一步压低启动开销。具体键位与字段名以所装插件的 README 为准，插件版本更新后 API 可能调整。

### 诊断与跳转键位

LSP 生效后，常用动作围绕定义、引用、诊断展开：

- `gd`：跳到定义；`gD`：跳到声明；`gI`：跳到实现。
- `gr`：查找引用（0.11 默认映射，旧版本需自行绑定 `vim.lsp.buf.references`）。
- `<C-]>`：按 tag 跳转，LSP 挂上 tagfunc 后也能走到定义。
- `K`：悬停查看签名与文档；诊断列表在缓冲区里以符号标出，配合 `vim.diagnostic` 的跳转命令上下切换。

补全由 LSP 协议提供，插入模式下可走 `<C-X><C-O>` 调用 omnifunc，或接补全插件管理候选列表。第一次打开项目时语言服务器要加载索引，大型仓库会有一段预热时间，属正常现象。

### 启动性能：--startuptime 定位慢插件

插件装多了，Neovim 启动会明显变慢。用内置启动计时定位耗时环节：

```bash
nvim --startuptime /tmp/nvim-start.log +q
# 查看日志按耗时排序的条目
sort -k2 -nr /tmp/nvim-start.log | head
```

日志里每条记录插件或配置块的加载耗时。优化方向是把非启动必需的插件改成按需加载、减少启动时自动执行的命令、避免在配置顶层做重型计算。如果某台机器上 Neovim 卡顿，先看启动日志和语言服务器 CPU 占用，区分是编辑器慢还是 LSP 慢。

除了启动耗时，日常卡顿还要分开看：语言服务器在后台跑索引、单条补全响应慢，属于 LSP 侧；输入本身有延迟、界面刷新卡，才是编辑器侧。两者调优手段不同，混在一起判断会浪费时间。

### 本章要点

- LSP 让编辑器具备语言感知：跳转定义、查找引用、诊断与补全，纯 Vim 操作清单解决不了这一层
- 核心 `vim.lsp.config`/`vim.lsp.enable` 在 0.11 落地，0.10 及更早走 nvim-lspconfig，照抄配置前先核对版本
- 插件分四层：lazy.nvim 管理、mason 装工具、lspconfig 给启动配置、treesitter 做语法解析，职责不要混
- 常用跳转 `gd`/`gD`/`gI`，引用 `gr`，悬停 `K`，诊断走 `vim.diagnostic` 跳转
- 补全走 LSP 协议，大型仓库首次打开有索引预热期
- 启动慢用 `--startuptime` 定位耗时节流，优先把非必需插件改成按需加载
