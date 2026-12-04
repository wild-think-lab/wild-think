---
title: GitHub Actions 流水线速查
summary: 触发条件、依赖缓存、矩阵测试、权限与密钥、产物跨任务传递、复用与调试，附推镜像无权限与缓存不命中五个坑。
group: 交付与自动化
order: 3
tags: [ci, github-actions, devops]
---

### 基础结构与触发

```yaml
name: CI
on:
  push:
    branches: [main]
  pull_request:

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
          cache: npm
      - run: npm ci
      - run: npm test
```

```yaml
on:
  push:
    branches: [main]
    paths: ['src/**', 'package.json']    # 只在相关文件变更时触发
  pull_request:
    types: [opened, synchronize]
  schedule:
    - cron: '0 2 * * *'                  # cron 用 UTC，北京 10:00 = UTC 02:00
  workflow_dispatch:                     # 手动触发
    inputs:
      env:
        description: '环境'
        required: true
        default: staging
```

`paths` 过滤只在对应路径变更时跑流水线；`types` 限定 PR 事件类型。定时任务是 UTC 时间，换算北京时间要加 8 小时。`workflow_dispatch` 支持表单输入，手动发布或跑集成测试时用。

### 常用组合

```yaml
# ① 缓存依赖：key 带锁文件 hash，restore-keys 提供前缀回退
- uses: actions/cache@v4
  with:
    path: |
      ~/.npm
      ~/.cache/go-build
      ~/go/pkg/mod
    key: ${{ runner.os }}-${{ hashFiles('**/package-lock.json', 'go.sum') }}
    restore-keys: |
      ${{ runner.os }}-

# ② 矩阵多版本测试：一个失败不取消其他组合
strategy:
  fail-fast: false
  matrix:
    os: [ubuntu-latest, windows-latest]
    node: [18, 20]
    exclude:
      - os: windows-latest
        node: 18
```

```yaml
# ③ 最小权限登录推镜像
permissions:
  contents: read
  packages: write
steps:
  - uses: docker/login-action@v3
    with:
      registry: ghcr.io
      username: ${{ github.actor }}
      password: ${{ secrets.GITHUB_TOKEN }}

# ④ 只在主干推送时部署，产物跨 job 用 artifact 传递
- name: Deploy
  if: github.ref == 'refs/heads/main' && github.event_name == 'push'
  run: ./deploy.sh
- uses: actions/upload-artifact@v4
  with:
    name: dist
    path: dist/
    retention-days: 7

# ⑤ 本地复现调试
# act -j test -s GITHUB_TOKEN=dummy
```

### 输出怎么读

流水线日志按 step 分段，失败步骤会标红并给出退出码；先看失败 step 的最后二十行，再往上找是命令报错还是环境缺依赖。每个 job 跑在全新 runner 上，job 之间不共享文件系统，上一步产物留在本地，下个 job 必须通过 artifact 上传下载才能拿到。

`GITHUB_TOKEN` 是内置临时令牌，权限由 `permissions` 块控制；没给 `packages: write` 推镜像就报 `Permission denied`。`secrets.X` 是仓库或组织配置的密钥，`pull_request` 来自 fork 时拿不到 secrets，这是安全设计，不是配置丢失。

缓存命中与否看步骤日志里的 Cache hits / Miss：key 完全命中才恢复依赖；`restore-keys` 前缀回退只能拿到部分匹配。key 里若混入每次都变的值（时间戳、分支名），缓存会一直 miss。

### 权限、密钥与复用

| 方式 | 用途 |
| --- | --- |
| `secrets.X` | 仓库/组织密钥 |
| `GITHUB_TOKEN` | 内置令牌，权限受 `permissions` 控制 |
| OIDC（`id-token: write`） | 免长期密钥的云厂商认证，推荐 |

```yaml
# 复用别的仓库工作流
uses: org/repo/.github/workflows/build.yml@main
with:
  node-version: 20

# 本地 composite action
- uses: ./.github/actions/setup
```

第三方 action 要固定到 commit SHA，不要只跟 `@main`，避免上游被篡改或改版。跨仓库复用工作流时，输入参数在 `with` 里显式声明，不要隐式依赖默认分支最新状态。云厂商认证优先用 OIDC 换取短期凭证，减少长期访问密钥的泄露面。

### 调试与安全

```yaml
- name: Debug
  run: |
    echo "ref=${{ github.ref }}"
    echo "event=${{ github.event_name }}"
    env | sort | grep -i 'CI\|GITHUB'
```

需要更详细日志时，在仓库 Secrets 加 `ACTIONS_STEP_DEBUG=true` 打开调试日志；排查环境变量和上下文，先打印 `github.ref`、`github.event_name` 和当前 `env`。`pull_request_target` 能拿到 secrets，但会带来外部 PR 注入风险，非必要不用；敏感发布 job 配 environment 保护规则，需要人工批准才能执行。

### 上下文与常用判断

```yaml
# 按分支、事件、标签选择是否执行步骤
if: github.ref == 'refs/heads/main'
if: github.event_name == 'push'
if: startsWith(github.ref, 'refs/tags/v')
if: matrix.os == 'ubuntu-latest'
```

常用上下文变量：`github.ref` 是分支或标签引用，`github.event_name` 是触发事件，`github.sha` 是提交哈希，`matrix.*` 取矩阵维度值。条件表达式里字符串比较要加引号，`github.ref` 完整值带 `refs/heads/` 前缀，不要只写分支名。多 job 之间要用 `needs` 声明依赖顺序，被依赖 job 失败时下游默认不跑，需要继续可配 `if: always()`。

runner 环境每次全新，预置常用语言和构建工具；需要特定版本就用对应 setup action 安装，不要假设镜像里已经装好。工作目录默认是仓库检出根路径，相对路径都基于这里；跨 job 或跨工作流共享产物仍走 artifact 或外部存储。缓存只在同一仓库、同一分支上下文间恢复，跨分支依赖变化时 key 前缀要留出让步空间。

### 五个坑

1. **推镜像报权限不足**：`permissions` 没给 `packages: write`，或用了权限不足的内置令牌；按 job 单独收敛权限，必要时改用 PAT 或 OIDC。
2. **产物跨 job 找不到**：job 间文件系统不共享，没走 artifact 上传下载就会 `No such file or directory`；产物先 `upload-artifact`，下游 `download-artifact`。
3. **缓存一直 miss**：key 含每次变化的值导致无法命中；key 以锁文件 hash 为主，`restore-keys` 只做前缀回退，不要拼时间戳。
4. **fork PR 拿不到 secrets**：这是安全设计，不是漏配；要在不可信 PR 里访问密钥须走 `pull_request_target`，并严格审查脚本注入面。
5. **定时任务被自动停用**：仓库长期无活动时 schedule 会被 GitHub 停用，到点不跑；保持提交或手动 `workflow_dispatch` 触发一次恢复。
