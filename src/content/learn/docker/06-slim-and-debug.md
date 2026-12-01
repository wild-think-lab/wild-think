---
title: 第 6 章 · 镜像瘦身与容器排障：把 Docker 真正用明白
module: 入门篇
summary: 用多阶段构建与镜像选型压缩体积，掌握进容器、查状态、看资源的排障手段，会处理容器内缺工具。
minutes: 40
---

## 一、先弄懂它是什么

把镜像想成搬家打包的纸箱：装得越满，搬运越慢、越容易混进不该带的东西；瘦身就是只把必需品装箱，编译器、测试文件、缓存都留在打包现场。排障则像检修一间上锁的房间：先从外面看状态和日志，再想办法进去看内部，工具不够时从宿主侧或临时补工具入手。

一句话定义：本章做两件事——用多阶段构建、基础镜像选型和清理缓存把镜像体积压下来；用 exec、inspect、stats 等命令定位容器起不来、访问不通、资源打满等问题。边界：镜像安全基线与资源限额策略在第 8 章展开，本章聚焦体积与排障动作。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 多阶段构建 | Dockerfile 分多个阶段，编译产物拷进精简运行阶段，构建工具不进最终镜像 |
| 基础镜像选型 | 在 alpine、slim、distroless、完整发行版之间按体积与排障工具取舍 |
| 构建缓存 | 构建过程中可复用的层与中间产物，清掉后下次构建全量重来 |
| exec | 在运行中的容器里执行命令，`-it` 分配交互终端进入容器 |
| inspect | 读取容器或镜像的完整配置与状态，以 JSON 或格式化字段输出 |
| stats | 实时查看各容器 CPU、内存、网络与磁盘 IO 占用 |
| nsenter | 从宿主进入指定进程的命名空间，用于容器内缺排障工具时排查 |

## 二、动手：拆镜像找体积，再按症状排障

**Step 1｜先看清镜像里每层装了什么**

为什么先量再砍：瘦身不能凭感觉，`docker history` 逐层列出体积，最大的那层通常就是答案；先定位再动手，避免把排障工具也删掉。

```bash
docker image ls
# 预期：列出本地镜像与大小
docker history --no-trunc app:v1 | head -20
# 预期：逐层显示指令与体积；体积最大的行优先处理
docker run --rm -it --entrypoint sh app:v1
# 预期：用 shell 进入镜像，手动查看目录占用；退出后容器自动删除
```

镜像里没有 `sh`（distroless 类），`--entrypoint sh` 会直接失败；这类镜像排障要换临时调试镜像或从宿主侧进入，见 Step 5。

**Step 2｜用多阶段构建把编译环境留在构建阶段**

为什么分阶段：编译需要编译器、依赖源码和工具链，运行只需要产物二进制。把构建放在 builder 阶段，最终镜像只拷贝产物，编译器和包管理器都不进运行镜像。

```dockerfile
# 阶段一：构建
FROM golang:1.22 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/app .

# 阶段二：运行，只拷贝产物
FROM alpine:3.20
COPY --from=build /out/app /app/app
ENTRYPOINT ["/app/app"]
```

```bash
docker build -t app:slim .
# 预期：最终镜像不含编译器，体积远小于把构建环境直接当运行镜像
```

Node 项目同理：在 builder 阶段 `npm ci` 并 `npm run build`，只把 `dist` 拷进 nginx 镜像；Java 项目在构建阶段打出 jar，运行镜像只放 JRE 与 jar。

**Step 3｜按取舍选基础镜像**

为什么要选型：体积和排障便利性是一对矛盾。alpine 最小但用 musl libc，个别二进制跑不起来；slim 保留 glibc 且体积适中；distroless 无 shell、攻击面小但难进容器；完整发行版工具全但体积最大。

| 基础镜像 | 大致体积 | 适用场景 | 代价 |
| --- | --- | --- | --- |
| alpine:3.20 | 约 5MB 起 | 静态二进制、体积敏感的服务 | musl libc，个别库不兼容，工具少 |
| python:3.12-slim 类 | 约百 MB 级 | Python、Node 等需要 glibc 的运行时 | 仍带部分发行版工具 |
| distroless 类 | 数 MB 到二十 MB | 生产首选，只放运行所需文件 | 无 shell，不能直接进容器调试 |
| ubuntu 类完整发行版 | 八十 MB 以上 | 需要完整工具链的调试镜像 | 体积大、攻击面大 |

```bash
docker images --format '{{.Repository}}:{{.Tag}} {{.Size}}'
# 预期：对比不同基础镜像打出的体积差异
```

选 alpine 后程序报与 libc 相关的错误，先怀疑 musl 兼容问题，换回 slim 或完整发行版验证。

**Step 4｜用 exec、inspect、stats 定位运行问题**

为什么从外到内：先看状态字段和资源占用，再进容器内部验证；inspect 读配置与退出原因，stats 看实时资源，exec 进容器执行命令。

```bash
docker inspect web --format '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}'
# 预期：打印状态、退出码与是否被 OOM 杀死
docker stats --no-stream
# 预期：一次性打印各容器 CPU、内存占用与限额
docker exec -it web sh
# 预期：进入容器终端；镜像无 sh 时换 /bin/sh 或按 Step 5 处理
```

退出码 137 且 `OOMKilled=true`，是内存超限被内核回收；143 是收到正常终止信号。`stats` 里内存逼近限额，先查内存泄漏或调大限额，不要盲目重启。

**Step 5｜容器里没有 ps、netstat 时怎么办**

为什么会缺工具：精简镜像刻意不带排障命令，`ps`、`netstat`、`nc` 可能都不存在。两条替代路径：从宿主侧用 nsenter 进入容器命名空间；或临时在容器里装工具，用完删掉，不写进最终镜像。

```bash
# 路径一：宿主侧进入容器命名空间
PID=$(docker inspect web --format '{{.State.Pid}}')
sudo nsenter -t "$PID" -m -u -i -n -p
# 预期：进入容器的 mount、UTS、IPC、网络、进程命名空间，可在宿主工具集下排查

# 路径二：临时装工具（以 Debian 系镜像为例，用完不保留）
docker exec -it web sh -c 'apt-get update && apt-get install -y iproute2 procps'
# 预期：临时装上 ss、ps；排查完重建容器回到干净镜像，不要把工具写进 Dockerfile
```

nsenter 需要宿主上有对应工具且有 root 权限；进入后看到的进程与网络属于容器视角。临时装工具只用于排查，最终镜像应保持精简，工具依赖固化在 Dockerfile 里会把体积重新涨回去。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 镜像体积上 GB | 基础镜像过大，或构建工具、缓存留在最终镜像 | `docker history --no-trunc` 找最大层，改多阶段构建 |
| 改一行代码构建仍很慢 | 依赖层被源码改动打穿，或缓存未命中 | 检查 COPY 顺序，先拷依赖清单再拷源码 |
| 容器 Exited 1 | 启动命令路径错、配置错或缺环境变量 | `docker logs 容器名 --tail 50` 看退出前报错 |
| 退出码 137、OOMKilled 为 true | 内存超限被内核 OOM 回收 | `docker stats --no-stream` 看内存占用，核对 memory 限额 |
| 一直 restarting | 启动即失败被重启策略反复拉起 | `docker events --filter container=名 --since 10min` 看 die 与 start 循环 |
| 容器内敲 ps、ss 报命令不存在 | 基础镜像精简，未带排障工具 | 宿主 nsenter 进入，或临时装工具排查后重建 |

## 四、五个坑

1. **把构建工具链留在运行镜像里**：编译器、源码、包管理器都打进最终镜像，体积涨到几百 MB，攻击面也随之变大。后果是拉取慢、仓库空间紧张；应走多阶段构建，运行阶段只拷贝产物。
2. **清理缓存写在另一条 RUN 里**：分多条 `RUN` 时，删掉的文件仍留在上一层，体积不会下降。后果是镜像看着做了清理却没变小；装包与清理缓存必须合并在同一条 `RUN` 内完成。
3. **只看 `docker ps` 就判断服务正常**：容器 Up 只代表主进程在跑，不代表接口可用。后果是对外不通还以为服务健康；要结合 healthcheck、日志和容器内自测判断就绪状态。
4. **在精简镜像里硬找排障命令**：distroless、alpine 类镜像默认没有 `ps`、`netstat`，反复 `exec` 试命令浪费时间。后果是排障卡住；缺工具时走宿主 nsenter，或临时装工具排查后重建干净镜像。
5. **随手清构建缓存导致下次全量构建**：构建缓存占空间但能显著加速重复构建，盲目全清后每次发版都要重新拉依赖、装依赖。后果是流水线变慢；先 `docker system df` 看占用，优先清悬空镜像和已退出容器，再决定是否清构建缓存。

## 五、检查清单

```text
[ ] 会用 docker history 逐层查看体积，指出最大层来自哪条指令
[ ] 理解多阶段构建：builder 阶段编译，运行阶段只拷产物，工具链不进最终镜像
[ ] 能按体积与排障需求在 alpine、slim、distroless、完整发行版之间选型
[ ] 会用 docker exec -it 进容器，用 inspect 读状态与退出码，用 stats 看资源占用
[ ] 知道 137 配合 OOMKilled 判断内存超限，143 为收到正常终止信号
[ ] 容器内缺 ps、ss 时，会用宿主 nsenter 或临时装工具排查，再重建干净镜像
[ ] 会按 system df 区分镜像、容器、卷、构建缓存占用，按安全顺序清理
[ ] 练习镜像可随意删除重建，排障过程不把临时工具固化进 Dockerfile
```
