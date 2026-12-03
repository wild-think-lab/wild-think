---
title: Neovim 与 LSP：把 Vim 配成能补全的编辑器
description: 插件分层与最小配置挂上语言服务器，跳转重命名格式化与诊断，语法解析边界，以及空配置与语言信息分层排查方法。
date: 2023-01-01
tags: [工具,命令行,工程化]
---

### 起因：改 Go 代码想跳定义，只能全局 grep 猜位置

纯编辑器文本动作很快，但缺语言感知：定义在哪、有哪些引用、参数类型、未处理报错，编辑器都不知道，只能靠全局 grep。Neovim 配上语言服务器后，才能跳转定义、查引用、重命名与看诊断，从能改文本变成认识代码。这篇先压缩讲基础模式动作作铺垫，主体讲插件分层、最小配置、挂语言服务器、跳转重命名格式化诊断、语法解析边界，以及空配置与语言信息分层排查。

### 基础动作铺垫：模式与最小动作集

先把最小编辑动作练熟，再谈插件与 LSP。编辑器用模式区分移动光标和输入文本，普通模式负责移动与命令，插入模式负责输入，可视模式负责选中，命令行模式负责执行命令。

```text
i / a    进入插入模式（光标前 / 后）
Esc      回到普通模式
v / V    可视 / 行可视
:wq      保存退出，:q! 放弃退出
```

普通模式下 `h j k l` 上下左右，`w` 跳词，`0`/`$` 到行首尾，`dd` 删行，`yy` 复制，`p` 粘贴。这一层解决"能在终端里改文件"的问题；补全、跳转、诊断这些语言能力，要等 LSP 挂上之后才出现。不确定当前模式时按 Esc 回普通模式，是安全起点。基础替换、寄存器与宏录制属于编辑器通用技能，本篇不展开，重点放在如何把 Neovim 配成带语言感知的编辑器。

### 插件分层：lazy、mason、lspconfig、treesitter

一套能补全的 Neovim 通常分四层，各管一件事，混在一起配容易出问题。

| 层 | 角色 | 代表插件 |
| --- | --- | --- |
| 插件管理器 | 下载、加载、延迟启用插件 | lazy.nvim |
| 工具安装 | 安装语言服务器、格式化工具、调试器 | mason |
| LSP 配置 | 提供各语言服务器默认启动配置 | nvim-lspconfig（或核心 API） |
| 语法解析 | 代码结构解析与高亮 | nvim-treesitter |

mason 负责把语言服务器二进制装好，lspconfig 负责告诉 Neovim 怎么启动它，两者之间常用 mason-lspconfig 做桥接。treesitter 解决语法高亮和文本对象选择，和 LSP 是两套独立能力：treesitter 不懂类型与引用，LSP 才负责跳转定义与诊断。版本先确认：0.11 起 LSP 配置收进核心 API，0.10 及更早走 `nvim-lspconfig` 插件，网上配置混着两种写法，照抄前先 `nvim --version` 核对。

### 最小 Lua 配置：挂一个语言服务器

配置目录在 `~/.config/nvim/`。下面以 nvim-lspconfig 写法为例，用 gopls 与 pyright 各挂一个语言服务器；lazy.nvim 把每个插件写成 spec，指定加载条件与依赖。

```lua
-- ~/.config/nvim/init.lua
local lspconfig = require('lspconfig')

lspconfig.gopls.setup({
  settings = { gopls = { gofumpt = true } },
})

lspconfig.pyright.setup({})
```

lazy.nvim 的插件 spec 里可以按文件类型设置加载条件，Go 相关插件只在打开 Go 文件时启用，压低启动开销。语言服务器二进制要在 PATH 上，mason 装好后用 `:checkhealth` 检查 LSP 是否被 Neovim 识别。补全或跳转不生效时，先排除"服务器根本没起来"，再去查配置字段，顺序反了容易在键位映射上空转。具体字段名以所装插件 README 为准，版本更新后 API 可能调整。

### LSP 能力：跳转、重命名、格式化与诊断

LSP 生效后，常用动作围绕定义、引用、重命名与诊断展开。这些动作由语言服务器提供，需要 buffer 已附着 LSP 客户端。

```lua
vim.keymap.set('n', 'gd', vim.lsp.buf.definition)
vim.keymap.set('n', 'gr', vim.lsp.buf.references)
vim.keymap.set('n', 'rn', vim.lsp.buf.rename)
vim.keymap.set('n', 'K', vim.lsp.buf.hover)
vim.keymap.set('n', '<leader>f', vim.lsp.buf.format)
vim.keymap.set('n', '[d', vim.diagnostic.goto_prev)
vim.keymap.set('n', ']d', vim.diagnostic.goto_next)
vim.cmd('lua vim.diagnostic.setloclist()')
```

`gd` 跳到定义，`gr` 查找引用，`rn` 重命名符号（改所有引用处），`K` 悬停看签名与文档，`<leader>f` 格式化当前 buffer。诊断由 `vim.diagnostic` 管理：缓冲区里以符号标出报错与警告，用诊断跳转命令上下切换，也可以把诊断列表收进位置列表。

第一次打开项目时语言服务器要加载索引，大型仓库有一段预热期，属正常现象。重命名前确认所有引用都被 LSP 识别，跨文件改动提交前通读一遍。格式化按项目风格接对应格式化工具，LSP 的 format 能力与独立格式化插件不要重复挂两套。

### treesitter 的作用边界

treesitter 解析代码结构，提供准确的语法高亮、缩进和文本对象（比如选中一个函数、一个参数），它不做类型检查、不查引用、也不提供补全。把高亮和语言感知分开看：颜色乱了多半是 treesitter 或配色问题；跳不到定义、找不到引用，才是 LSP 侧问题。

```lua
require('nvim-treesitter.configs').setup({
  ensure_installed = { 'go', 'lua', 'python' },
  highlight = { enable = true },
})
```

新增语言时同时确认两件事：treesitter 装对应语法包解决高亮，lspconfig 挂对应语言服务器解决跳转诊断。两者缺一不可，只装 treesitter 不会有补全和定义跳转，只装 LSP 也可能高亮不够准。文本对象选择依赖 treesitter 解析当前语言，未安装语法包时回退到基础文本动作。

### 分层排查：空配置与 LspInfo

编辑器出现卡顿、跳转不生效或键位异常时，分层判断是编辑器本体、配置还是 LSP 的问题。先用空配置启动，跳过 vimrc 与插件：

```bash
nvim -u NONE file.txt
```

空配置下基础模式与移动正常，说明本体没坏，问题出在自定义配置或插件。再查 LSP 这一层：用 `:LspInfo` 看当前 buffer 附着了哪个语言服务器、二进制路径与启动状态；`checkhealth` 核对服务器是否安装、是否在 PATH。`LspInfo` 显示没有客户端附着，先查文件类型与 lspconfig 配置；客户端已附着但跳转无反应，再查服务器日志与项目索引状态。

二分排查时先只保留基础设置，确认启动与编辑正常，再一批批加回插件，哪批引入问题就缩小到单个插件。启动慢与编辑卡分开判断：启动慢看初始化加载了什么，输入卡顿可能是语言服务器在后台跑索引。键位冲突用 `:map` 查看当前映射，确认目标键被哪个插件占用。排查保留最小复现步骤：打开什么文件、按什么键、出现什么异常，便于对照配置段定位。

### 本章要点

- 基础模式动作先练熟，语言感知是 LSP 挂上之后才有的能力，两者分层理解
- 插件分四层：lazy.nvim 管理、mason 装工具、lspconfig 给启动配置、treesitter 做语法解析
- lspconfig 按语言挂服务器，二进制要在 PATH，先 checkhealth 确认服务器起来再查键位
- LSP 提供定义跳转、引用查找、重命名、悬停与格式化，诊断走 vim.diagnostic 跳转与位置列表
- treesitter 只管高亮与文本对象，不做类型检查与引用查找，别和 LSP 混为一谈
- 异常先 `-u NONE` 空配置判本体，再用 LspInfo 与 checkhealth 定位语言服务器层
