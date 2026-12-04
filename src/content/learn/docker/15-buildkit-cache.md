---
title: 第 15 章 · 构建加速：BuildKit 与缓存清理维护
module: 进阶篇
summary: 用缓存挂载与跨机缓存加速构建，分清各级 prune 的边界与卷数据不可恢复风险。
minutes: 45
---

## 一、先弄懂它是什么

把镜像构建想成厨房备菜：每次开火都从零洗菜、切菜、找调料，出餐必然慢；BuildKit 就是把洗净切好的配菜和调料存起来，下次直接取用。缓存能提速，但占地方，时间久了要清理；清理又分层次：配菜缓存丢了能重做，冰箱里的食材（数据卷）丢了就找不回来。本章讲用 BuildKit 与 buildx 加速构建：缓存挂载复用依赖目录、registry 做跨机器缓存、多架构并行构建，以及用 system df 看清占用、按边界执行 builder、image、volume 各级 prune 并认识不可恢复风险。

### BuildKit 与 buildx

BuildKit 是新一代构建引擎，支持并行执行、缓存挂载与更细的层管理。buildx 是 Docker 扩展的构建命令，支持多架构、多平台与缓存后端配置，把构建变成可并行、可挂缓存、可对接外部后端的流水线。

### 缓存挂载复用依赖目录

cache mount 是构建时挂载的缓存目录，依赖下载结果跨构建保留，不写进镜像层。挂成缓存后下载结果留在构建机缓存区，最终镜像不含这份目录；target 必须与工具真实缓存目录一致，路径写错等于缓存没接上。

### 跨机器 registry 缓存

registry 缓存把镜像中间层推到仓库作为缓存后端，供其他机器拉取复用。CI 机器每次都是干净环境，本地缓存带不过去；构建时先 cache-from 拉取命中，再 cache-to 回填，避免每次从零下载依赖。mode=max 缓存所有中间层，更省构建时间但占仓库空间；默认模式只缓存最终层。缓存后端仓库要纳入清理策略，避免缓存镜像无限堆积。

### 多架构构建

同一镜像要在 amd64 与 arm64 机器上运行，需要各自架构的镜像。buildx 的 --platform 一次产出多架构清单，拉取时按机器架构自动选择；基础镜像必须支持目标架构，否则构建失败。通过模拟方式构建 arm64 会明显变慢，能交叉编译就走交叉编译；多架构并行构建也吃内存，单机资源不足时分开构建。

### 查看占用与各级 prune

system df 汇总镜像、容器、卷与构建缓存的占用及可回收空间。prune 是清理未使用对象的命令族，按 builder、image、volume 分级别。builder 缓存丢了能重新生成，风险低；镜像未使用要先确认无环境引用；卷里是业务数据，删除不可恢复。“未使用”不等于“可删除”，备用环境、回滚版本可能仍在引用。

### 悬空镜像与清理顺序

悬空镜像指无标签、无容器引用的中间镜像，通常可安全回收。清理顺序是先 builder 缓存，再未使用镜像，最后才评估卷。system prune 默认清未使用容器、悬空镜像、构建缓存；加 -a 清未使用镜像，加 --volumes 清未使用卷。涉及卷的参数务必先核对数据备份情况，业务数据一旦删除无法从 Docker 侧找回。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| BuildKit | 新一代构建引擎，支持并行执行、缓存挂载与细粒度层管理 |
| buildx | Docker 扩展构建命令，支持多架构、多平台与缓存后端配置 |
| cache mount | 构建时挂载的缓存目录，依赖结果跨构建保留不进镜像层 |
| registry 缓存 | 中间层推到仓库作缓存后端，供其他机器拉取复用 |
| 多架构 | 一次构建产出不同 CPU 架构的镜像清单 |
| system df | 汇总镜像、容器、卷与构建缓存占用及可回收空间 |
| prune | 清理未使用对象的命令族，按 builder、image、volume 分级 |
| 悬空镜像 | 无标签无容器引用的中间镜像，通常可安全回收 |

合格加速与盲目清理的差别在先测量后优化、缓存路径核对、清理分级与数据备份：

- 合格：plain 日志找最慢两步，cache mount 路径对齐，跨机缓存配 cache-from/cache-to，先 df 分级，卷清理前先备份确认引用。
- 不合格：凭感觉优化，缓存挂载点写错，CI 从零下载，磁盘满了直接全清，卷数据被误删不可恢复。

**底线：先量耗时再优化；cache mount target 对齐真实目录；跨机缓存纳入仓库清理；多架构优先交叉编译；先 df 分级再 prune；builder 缓存可重生、镜像先核引用、卷不可恢复。**

## 二、动手：量耗时、配缓存、按边界清理

1. 度量构建耗时找瓶颈：

提速不能凭感觉。用 --progress=plain 输出每步耗时，找出最慢的两步再优化；先留一份耗时基线，后续改动才能对比是否真的变快。

```bash
DOCKER_BUILDKIT=1 docker build --progress=plain -t app:1.4.2 . 2>&1 | tail -30
# 预期：每步指令与耗时逐项打印；耗时最长的两步优先分析
```

某一步一直在下载依赖，说明缓存没接上；某一步在复制大量文件，先查构建上下文是否过大。基线记录镜像大小与构建时间，防止优化后体积回涨。

2. 用缓存挂载保留依赖目录：

依赖下载目录默认留在构建层里，既增大镜像又不能跨构建复用。--mount=type=cache 把依赖目录挂成缓存，下载结果跨构建保留，且不写进最终镜像层。

```dockerfile
# syntax=docker/dockerfile:1
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY . .
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    go build -o /out/app ./cmd/app
```

```bash
docker build --progress=plain -t app:1.4.2 .
# 预期：第二次构建依赖下载步骤命中缓存，耗时明显下降
```

target 必须与工具真实缓存目录一致；源码改动不会让依赖缓存失效，清单文件要先于源码拷贝，否则依赖层照样被打穿。

3. 配置跨机器 registry 缓存：

CI 机器每次都是干净环境，本地缓存带不过去。把中间层推到 registry 作为缓存后端，其他机器构建时先拉取命中，再回填。

```bash
docker buildx create --name ci --driver docker-container --use
# 预期：创建并切换到支持缓存后端的 buildx 构建器
docker buildx build \
  --cache-from type=registry,ref=registry.example.com/app:cache \
  --cache-to type=registry,ref=registry.example.com/app:cache,mode=max \
  -t registry.example.com/app:1.4.2 --push .
# 预期：缓存中间层写入仓库；下次其他机器构建可先拉取复用
```

mode=max 缓存所有中间层更省时间但占仓库空间；缓存后端仓库要纳入清理策略，避免缓存镜像无限堆积。

4. 按需做多架构构建：

同一镜像要在 amd64 与 arm64 机器上运行，需要各自架构镜像。buildx 的 --platform 一次产出多架构清单，拉取时按机器架构自动选择。

```bash
docker buildx build --platform linux/amd64,linux/arm64 \
  -t registry.example.com/app:1.4.2 --push .
# 预期：合并多架构清单推送到仓库；manifest inspect 可查看包含架构
```

模拟方式构建 arm64 明显变慢，能交叉编译就走交叉编译；多架构并行构建吃内存，单机资源不足时分开构建。

5. 查看占用并按边界清理：

磁盘紧张时不能直接全清。system df 先分类看镜像、容器、卷、构建缓存各占多少、可回收多少，再决定清哪一级。

```bash
docker system df
# 预期：按 Images、Containers、Local Volumes、Build Cache 列出占用与可回收量

docker builder prune
# 预期：清掉未使用的构建缓存；正在使用的缓存不受影响

docker image prune -a
# 预期：释放未引用镜像；执行前先确认没有环境还在拉取这些版本

docker volume prune
# 预期：删除未使用卷；执行前先备份卷内数据并确认无环境引用
```

```bash
docker system prune
# 预期：按边界回收空间；涉及卷的参数务必先核对数据备份情况
```

正在被容器使用的镜像、卷不会被默认删除；未使用不等于可删除，备用环境或回滚版本可能仍在引用。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 改一行代码依赖全部重装 | 拷贝顺序打穿依赖层，源码先于清单拷贝 | 调整 COPY 顺序：清单与依赖在前，源码在后 |
| 每次构建都从零下载依赖 | 未配 cache mount，依赖目录不跨构建保留 | 给依赖下载步骤加 type=cache 挂载 |
| CI 干净机器构建特别慢 | 未接 registry 跨机缓存 | 配 cache-from 与 cache-to 复用中间层 |
| 构建上下文传到几个 GB | 未配忽略清单，依赖目录与版本库被打包 | 核对忽略清单，排除 node_modules、.git、产物 |
| 磁盘占用上涨不知是谁占的 | 没用 system df 分类查看 | 先跑 system df 分清镜像、容器、卷、缓存 |
| 清理后数据库数据丢失 | volume prune 或 system prune --volumes 删了未使用卷 | 执行卷清理前先备份并确认无环境引用 |
| 第二次构建缓存仍不命中 | cache mount target 路径与工具真实目录不一致 | 核对工具实际缓存路径，观察下载步骤是否命中 |

## 四、五个坑

1. **调试时加了 --no-cache 事后忘记删**
   现象：流水线每次全量重来，重新下载依赖、重新编译，时间被白白吃掉。
   原因：强制不命中缓存后，每次构建都绕开已有缓存层。
   怎么避免：发布构建去掉该参数，--no-cache 仅在排查缓存问题时临时使用。

2. **缓存 target 路径与工具真实目录不一致**
   现象：以为接了缓存其实没接上，缓存目录一直是空的。
   原因：挂载点写错，依赖下载结果写进普通层。
   怎么避免：核对工具实际缓存路径，第二次构建观察下载步骤是否命中。

3. **盲目 system prune 删掉未使用卷**
   现象：业务数据不可恢复，prune 不区分废弃与暂时未挂载。
   原因：卷里存的是数据库或文件数据，未被容器引用不代表可删。
   怎么避免：卷清理前先备份，确认没有备用环境或回滚流程在引用。

4. **基础镜像 tag 变动导致层缓存失效**
   现象：上游层内容变了，下游所有层跟着重建，缓存命中率骤降。
   原因：基础标签被覆盖，同 tag 内容随上游发布改变。
   怎么避免：基础镜像固定 digest 或稳定版本号，升级时显式更新。

5. **用模拟构建硬撑多架构把机器拖慢**
   现象：构建排队、CI 超时，内存占用过高。
   原因：跨架构模拟执行比原生编译慢很多，并行多架构又吃内存。
   怎么避免：能交叉编译就交叉编译，多架构分开构建并控制并发。

## 五、检查清单

```text
[ ] 会用 --progress=plain 度量各步耗时，先找最慢两步再优化
[ ] 理解 cache mount 作用，target 路径与工具真实缓存目录一致
[ ] 会配 registry 跨机缓存的 cache-from 与 cache-to，理解 mode=max 取舍
[ ] 知道 --platform 多架构前提：基础镜像支持目标架构，模拟构建偏慢
[ ] 会用 docker system df 分类查看镜像、容器、卷、构建缓存占用
[ ] 能说清 builder prune、image prune -a、volume prune 的边界与可回收性
[ ] 理解卷清理不可恢复，执行前先备份并确认无环境引用
[ ] 基础镜像固定 digest 或稳定版本号，不依赖浮动 tag
[ ] 发布构建不带 --no-cache，调试参数用完即删
[ ] 练习目录独立，敢清理本地构建缓存并观察下次构建命中情况
```
