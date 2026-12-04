---
title: 第 5 章 · Docker Compose：一套服务一个文件
module: 入门篇
summary: 用一份编排文件组织多服务，掌握起停与变量注入，分清依赖只管先后、就绪靠健康检查。
minutes: 35
---

## 一、先弄懂它是什么

把 Compose 想成一张多工位排班表：一个应用往往由前端、接口、数据库、缓存几个容器组成，手写一串 docker run 又长又容易漏参数；Compose 把起哪些服务、用什么镜像、挂哪些卷、连哪个网络、给什么环境变量全写进一个 YAML 文件，一条命令整组起停。Docker Compose 是单机多容器编排工具，用 compose.yaml 声明整套服务的拓扑，配合 docker compose 命令统一管理生命周期。Compose 解决单机内多容器的起停与联动；多台机器调度、滚动升级属于编排平台范畴，不在本章；生产环境的限额、日志轮转、分环境 profiles 等生产化手法见第 13 章。

### services、volumes、networks 三段结构

services 是 compose 文件里定义的各个服务，每个服务对应一个或一类容器，逐个声明镜像、环境、挂载、端口与依赖。volumes 声明命名卷的区域，供各服务挂载，删除 compose 时默认保留。networks 声明自定义网络，同网内容器可按容器名互访。三段分工清楚：服务拓扑在 services，持久数据在 volumes，通信通道在 networks。

### depends_on 只管先后，就绪靠健康检查

depends_on 声明服务间启动先后顺序，只保证容器启动，不保证服务就绪。数据库进程起来了不代表已经能接受连接。healthcheck 在容器内定期检查服务是否真的可用，给出 healthy 或 unhealthy 状态。要等就绪，给被依赖方配 healthcheck，并在 depends_on 里写 condition: service_healthy。只写 depends_on: [db] 等价于只等容器启动，下游抢跑后仍可能连不上库；兜底手段是应用代码里做连接重试。

### environment 与 env_file 注入

env_file 从外部文件批量注入环境变量，避免把敏感值写进 YAML。environment 段直接写服务内变量。容器内 environment 段覆盖 env_file；文件插值时 shell 变量优先于 .env。数据库密码这类值放 .env 文件，占位符 ${DB_PASS:?提示} 在变量缺失时直接报错退出，避免用空密码起数据库。.env 不要提交进版本库。

### build 与 image 二选一

一个服务要么用现成镜像（image），要么从本地 Dockerfile 构建（build），二者不要在同一服务上混用导致语义不清。build 指向构建上下文，compose up 时按上下文构建镜像；image 是直接拉取或使用已有镜像。写 build 时可同时给 image 命名构建产物，便于重复使用。第 3 章讲 Dockerfile 指令与分层写法，本章只讲 compose 里怎么引用。

### up、logs、down 的副作用

up -d 在后台拉起全部服务；ps 看状态，logs -f 跟踪日志；exec 进入容器执行命令。down 停掉并删除容器和网络，命名卷默认保留；加 -v 才连卷一起删，属于危险操作。环境变量、挂载写在容器创建参数里，改 YAML 后旧容器不会自动套用，需 force-recreate 重建。

### 变量插值与目录约定

在别的目录执行 docker compose 读不到 .env，先 pwd 确认站在 compose 文件所在目录。docker compose config 是排查变量为什么没生效的第一命令，渲染后检查占位符是否被替换成真实值；端口号等数值加引号避免类型误解析。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| services | compose 文件里定义的各个服务，每个对应一个或一类容器 |
| volumes | 声明命名卷区域供各服务挂载，删除 compose 时默认保留 |
| depends_on | 声明服务间启动先后，只保证容器启动不保证服务就绪 |
| healthcheck | 容器内定期检查是否可用，给出 healthy 或 unhealthy 状态 |
| env_file | 从外部文件批量注入环境变量，避免敏感值写进 YAML |
| 环境变量优先级 | environment 段覆盖 env_file；插值时 shell 变量优先于 .env |

合格 compose 用法与凭手感写 run 串的差别在结构清晰、依赖就绪分清、变量外置、清理边界明确：

- 合格：三段组织文件，depends_on 配 service_healthy，密码走 .env 占位符拦截空值，down 不加 -v 保留卷，改配置后重建容器。
- 不合格：以为 depends_on 等就绪，密码写死 YAML，随手 down -v 删卷，错误目录执行串项目，改完配置不重建。

**底线：services/volumes/networks 三段组织；先后与就绪分开，就绪配 healthcheck；敏感值外置并用 :? 拦截；image 与 build 按用途选；down 默认留卷，-v 先确认废弃；改配置必须重建容器。**

## 二、动手：写一份四服务的 compose.yaml 并起停

1. 准备练习目录与变量文件：

数据库密码这类值不写死 YAML，放到 .env；占位符缺失时直接报错退出。

```bash
mkdir -p ~/lab/shop && cd ~/lab/shop
cat > .env <<'EOF'
DB_PASS=Str0ngPass
EOF
# 预期：目录里生成 .env 文件；该文件不要提交进版本库
```

2. 写完整 compose.yaml：

按 services、volumes、networks 三段组织；services 逐个声明镜像、环境、挂载、端口与依赖。

```yaml
name: shop
services:
  db:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: ${DB_PASS:?need DB_PASS}
      POSTGRES_DB: shop
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres"]
      interval: 10s
      retries: 5
    restart: unless-stopped
  redis:
    image: redis:7-alpine
    command: ["redis-server", "--appendonly", "yes"]
    volumes:
      - redisdata:/data
    restart: unless-stopped
  api:
    image: app:v1
    environment:
      DB_HOST: db
      DB_PASS: ${DB_PASS:?need DB_PASS}
      REDIS_HOST: redis
    depends_on:
      db:
        condition: service_healthy
      redis:
        condition: service_started
    ports:
      - "127.0.0.1:8000:8000"
    restart: unless-stopped
  web:
    image: nginx:1.27
    ports:
      - "127.0.0.1:8080:80"
    depends_on:
      - api
volumes:
  pgdata:
  redisdata:
networks:
  default:
    name: shopnet
```

```bash
docker compose config
# 预期：渲染出最终配置；变量未注入或 YAML 语法有错在这里报出
```

3. 整组启动、查看状态与日志：

up -d 在后台拉起全部服务，ps 看状态，logs -f 跟踪日志；健康检查未通过显示 unhealthy。

```bash
docker compose up -d
# 预期：拉取镜像并按依赖顺序启动，各服务进入运行状态
docker compose ps
# 预期：列出 db、redis、api、web；db 的 STATUS 应出现 healthy
docker compose logs -f api
# 预期：跟踪打印 api 日志，按 Ctrl+C 退出跟踪（不会停掉容器）
```

api 一直重启，先看 logs db 是否初始化失败；库还没接受连接时 api 可能先连上失败。

4. 理解 depends_on 与健康检查边界：

depends_on 只控制谁先起谁后起，不等候服务真正就绪。

```bash
docker compose exec db pg_isready -U postgres
# 预期：数据库就绪返回 accepting connections；未就绪继续等待或重试
```

只写 depends_on: [db] 等价只等容器启动；兜底是应用代码连接重试。

5. 停止、清理与重建：

down 停掉并删除容器和网络，命名卷默认保留；加 -v 才连卷一起删。

```bash
docker compose down
# 预期：停止并删除容器与网络，pgdata、redisdata 卷保留
docker compose down -v
# 预期：连命名卷一起删除；确认没有要保留的数据再执行
```

改了镜像要重建用 up -d --build；改环境变量需 force-recreate 重建后生效。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 启动时报 need DB_PASS | .env 缺失或变量未导出 | 在 compose 目录下核对 .env，或先导出 shell 变量再执行 |
| config 占位符没替换 | 变量文件没被加载，或键名拼错 | 核对当前目录、.env 文件名与占位符写法 |
| api 抢跑连不上 db | depends_on 只等启动不等就绪 | 给 db 配 healthcheck，api 用 condition: service_healthy |
| 服务一直 restarting | 主进程启动失败或被反复拉起 | compose logs 服务名 --tail 50 看退出前报错 |
| down -v 后数据库数据丢失 | 命名卷被一并删除 | 执行前确认卷用途；重要数据先备份卷 |
| 改了 .env 没生效 | 容器未重建，环境变量不会热更新 | up -d --force-recreate 服务名 重建后生效 |

## 四、五个坑

1. **以为 depends_on 会等数据库就绪**
   现象：api 抢跑连接失败、反复重启。
   原因：depends_on 只控制容器启动顺序，进程刚起来还在初始化就放行下游。
   怎么避免：配合 healthcheck 与 condition: service_healthy，或在代码里做连接重试。

2. **把密码写死进 YAML**
   现象：敏感值随仓库一起扩散，凭据泄露。
   原因：直接把口令落在 compose 文件里。
   怎么避免：密码放 .env 或密钥管理，.env 不提交版本库，用 ${变量:?提示} 防止空值启动。

3. **随手跑 down -v**
   现象：命名卷里数据库数据不可恢复。
   原因：加 -v 会连卷一起删。
   怎么避免：日常停止用 down，只有确认废弃环境时才加 -v。

4. **在错误目录执行 compose**
   现象：服务串项目、变量为空。
   原因：Compose 按当前目录找 compose.yaml 和 .env，站在别的目录读到别的项目。
   怎么避免：执行前先 pwd，必要时用 -f 指定文件路径。

5. **改完配置不重建容器**
   现象：以为配置没生效。
   原因：环境变量、挂载写在容器创建参数里，改 YAML 后旧容器不自动套用。
   怎么避免：需要 up -d --force-recreate 或 down 后重新 up -d。

## 五、检查清单

```text
[ ] 能说出 compose.yaml 里 services、volumes、networks 三段各管什么
[ ] 会用 up -d、ps、logs -f、exec、down 完成整组起停与查看
[ ] 理解 depends_on 只管启动顺序，服务就绪靠 healthcheck 加 condition: service_healthy
[ ] 会给服务写 healthcheck，并用 pg_isready 这类命令判断是否就绪
[ ] 知道 env_file 与 environment 覆盖关系，shell 变量优先于 .env 插值
[ ] 分得清 down 与 down -v 差别，知道加 -v 会删除命名卷
[ ] 知道 build 与 image 二选一，不混用导致语义不清
[ ] 改环境变量或挂载后会 force-recreate 重建容器
[ ] 执行前确认当前目录与 compose.yaml、.env 位置一致
[ ] 练习项目目录独立，敢 down 重建，重要数据先备份卷
```
