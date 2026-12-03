---
title: 镜像分层、写时复制与存储驱动：为什么容器磁盘会悄悄涨
description: 镜像分层与存储：层结构和占用判读，层来源查看，缓存失效的复制顺序与包管理写法，目录迁移与清理边界。
date: 2026-03-12
tags: [容器,镜像,云原生]
---

### 起因：删掉容器和镜像，磁盘空间却没回来

构建机磁盘告警，删掉一批退出容器和用不到的镜像后，df 可用空间几乎没涨。排查发现镜像层被多镜像共享，删标签未必删底层层；占用大头是构建缓存和悬空层；Dockerfile 里 apt update 与安装分层，清缓存没真正减薄镜像。可写层和镜像层混在一起，光看容器数判断不出去向。本篇从层结构讲起，用 df -v 和 history 判读空间归属，分析缓存失效原因、数据目录迁移与清理边界。

### overlay2 目录结构与 docker system df -v 判读

容器存储默认用 overlay2：镜像分层以只读层叠加，容器启动时在最上挂一层可写层，写时复制（CoW）把要改的文件从下层复制到可写层再改。理解目录结构才能定位占用。

```bash
# 总体占用：镜像、容器、卷、构建缓存各占多少
docker system df

# 详细视图：逐镜像/容器/卷列出可回收空间与大小
docker system df -v
```

`docker system df` 输出分 Images、Containers、Local Volumes、Build Cache 四段。Images 行看 `Size` 与 `Shared Size`：共享层被多个镜像复用，单独删一个标签不会释放共享部分；Containers 看可写层大小，已退出容器的可写层默认保留；Volumes 是数据卷，删除镜像不会动卷；Build Cache 是构建过程缓存，失效后仍可能占空间。`-v` 视图逐条列出，回收前先确认是哪一段在涨，不要一上来全清。底层目录通常在 `/var/lib/docker/overlay2`，每个层一个目录，含 `diff`（层内容）、`work`（工作目录）和指向父层的标记，但日常排障以 docker 命令为准，不直接改底层目录。

### docker history 看每一层的来源

镜像由 Dockerfile 指令逐层堆叠，`history` 能看到每层大小和对应指令，是定位"镜像为什么这么大"的入口。

```bash
# 逐层查看指令、大小与创建方式
docker history <image> --no-trunc --format '{{.Size}}\t{{.CreatedBy}}'

# 只看大层，按大小排序（示例配合 sort）
docker history <image> --format '{{.Size}} {{.CreatedBy}}' | head -20
```

判读要点：每层只在该指令新增的内容上计大小，基础层是继承来的；`COPY`、`ADD` 带入的文件层常是大头，`RUN` 里下载的安装包如果没在同层清理，会留在该层。`history` 显示的虚拟大小不等于磁盘实占，共享层会被重复计算，要结合 `df -v` 的共享尺寸看。常见误判是看到某层很大就想删历史层，镜像层不可单独删除，只能通过优化 Dockerfile 重建减薄。

还要注意"删除文件不减层"的 CoW 特性：在某层删除一个来自下层的大文件，只读层里的文件仍在，可写层只记录删除标记，磁盘空间不会真正释放；想减薄必须在引入该文件的同一层清理，或者重写 Dockerfile 重建。多阶段构建是隔离构建依赖的有效手段：编译阶段的工具和中间产物不进入最终镜像，最终镜像只保留运行所需。排障时先区分占用来自镜像层、容器可写层还是数据卷：卷内数据不会因删镜像而释放，容器日志写满可写层则要限制日志驱动和大小。

### 缓存失效的真实原因：COPY 顺序与分层写法

镜像构建缓存按层从上到下匹配：某一层失效，其下所有层都要重建。缓存失效最常见不是网络问题，而是层顺序和指令写法把容易变的内容放在了前面。

```dockerfile
# 反例：先 COPY 全部源码，依赖层排在后面；代码一变依赖层全重建
COPY . /app
RUN npm install

# 正例：先拷依赖清单并安装（这层稳定），再拷经常变动的源码
COPY package*.json /app/
RUN npm install
COPY . /app/
```

另一个典型是包管理器缓存：`RUN apt-get update` 与 `apt-get install` 分开写，update 产生的索引留在独立层，后续即使安装清理，索引层仍占空间；正确做法是在同一个 RUN 内 update、install、清理缓存串联执行。同样，下载的安装包、日志、临时文件要在产生它们的同一条 RUN 里删掉，跨层清理不会真正回收上一层的文件。`.dockerignore` 排除无需进镜像的本地文件、`.git`、构建产物，避免这些被 COPY 进层。判断缓存是否命中：重新构建时看哪一层开始 `CACHED`，第一个未命中的层就是失效点，再往上找是什么文件变动触发的。

### data-root 迁移：把存储目录挪到大盘

默认 data-root 在系统盘，磁盘告急时需要迁到独立大盘。迁移不是简单改配置，要先停 Docker、搬数据、改配置、再启动并核对。

```bash
# 1. 停 Docker 与相关容器
systemctl stop docker docker.socket

# 2. 迁移现有数据（保留权限与符号链接）
rsync -aX /var/lib/docker/ /mnt/data/docker/

# 3. 修改 data-root，指向新目录
# /etc/docker/daemon.json:  "data-root": "/mnt/data/docker"

# 4. 启动并核对镜像、容器、卷是否齐全
systemctl start docker
docker system df
```

迁移后常见问题：新目录所在文件系统不支持存储驱动所需特性，容器启动失败；rsync 漏了扩展属性导致权限异常；旧目录没清理又被其他配置引用。迁移前确认目标盘挂载稳定、空间充足，daemon.json 语法校验通过；迁移期间业务要停容器，安排在维护窗口。不要在 Docker 运行中直接挪动 `/var/lib/docker` 目录，会导致层与容器状态不一致。

### prune 的破坏性边界

清理命令能回收空间，但各自删除范围不同，误删会丢掉还在用的数据，必须先看清边界。

| 命令 | 删除范围 | 风险边界 |
| --- | --- | --- |
| `docker container prune` | 已停止容器 | 其可写层一并删除，未持久化数据丢失 |
| `docker image prune` | 悬空镜像（无标签） | 加 `-a` 会删除所有未被容器使用的镜像 |
| `docker volume prune` | 未被容器挂载的卷 | 数据库卷可能因此被删，优先避开 |
| `docker builder prune` | 构建缓存 | 清理后下次构建变慢，不影响已有镜像 |
| `docker system prune` | 停止容器、悬空镜像、无用卷、缓存 | 加 `-a --volumes` 范围最大，需逐条确认 |

执行任何 prune 前先跑 `docker system df -v` 看清单，卷清理尤其要先确认没有遗留容器依赖；生产环境不建议直接 `system prune --volumes`。回收效果要在清理后再 `df` 和 `system df` 复核，确认释放量符合预期；若空间仍未降，多半是共享层、在用卷或底层大文件占用，需要进一步定位而不是反复 prune。

### 本章要点

- overlay2 只读层叠加可写层，写时复制；用 `docker system df -v` 区分镜像共享层、容器可写层、数据卷与构建缓存。
- `docker history --no-trunc` 定位大层，虚拟大小结合共享尺寸看，镜像层不能单独删，只能优化 Dockerfile 重建。
- 易变内容放依赖层之后，包管理器 update/install/清理在同一 RUN 内，配合 `.dockerignore` 减小进层文件。
- 缓存命中看第一个未命中层，从该层往上找触发变动的文件；顺序错了依赖层会随代码改动全量重建。
- 迁 data-root 先停 Docker、rsync 保留属性、改 daemon.json 再启动核对，不在运行中挪动目录。
- prune 前用 `-v` 看清单，卷清理先确认无遗留依赖，`--volumes` 与 `-a` 范围最大，生产慎用。
