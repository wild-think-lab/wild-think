---
title: 第 5 章 · Docker Compose：一套服务一个文件
module: 入门篇
summary: 用一份编排文件组织多服务，掌握起停与变量注入，分清依赖只管先后、就绪靠健康检查。
minutes: 35
---

## 一、先弄懂它是什么

把 Compose 想成一张多工位排班表：一个应用往往由前端、接口、数据库、缓存几个容器组成，手写一串 `docker run` 又长又容易漏参数；Compose 把起哪些服务、用什么镜像、挂哪些卷、连哪个网络、给什么环境变量全写进一个 YAML 文件，一条命令整组起停。

一句话定义：Docker Compose 是单机多容器编排工具，用 `compose.yaml` 声明整套服务的拓扑，配合 `docker compose` 命令统一管理生命周期。边界：Compose 解决单机内多容器的起停与联动；多台机器调度、滚动升级属于编排平台的范畴，不在本章。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| services | compose 文件里定义的各个服务，每个服务对应一个或一类容器 |
| volumes | 声明命名卷的区域，供各服务挂载，删除 compose 时默认保留 |
| depends_on | 声明服务间启动先后顺序，只保证容器启动，不保证服务就绪 |
| healthcheck | 在容器内定期检查服务是否真的可用，给出 healthy 或 unhealthy 状态 |
| env_file | 从外部文件批量注入环境变量，避免把敏感值写进 YAML |
| 环境变量优先级 | 容器内 environment 段覆盖 env_file；文件插值时 shell 变量优先于 .env |

## 二、动手：写一份四服务的 compose.yaml 并起停

**Step 1｜准备练习目录与变量文件**

为什么先准备变量文件：数据库密码这类值不写死在 YAML 里，放到 `.env` 文件；占位符 `${DB_PASS:?提示}` 在变量缺失时直接报错退出，避免用空密码起数据库。

```bash
mkdir -p ~/lab/shop && cd ~/lab/shop
cat > .env <<'EOF'
DB_PASS=Str0ngPass
EOF
# 预期：目录里生成 .env 文件；该文件不要提交进版本库
```

在别的目录执行 `docker compose` 读不到 `.env`，先 `pwd` 确认站在 compose 文件所在目录；变量含特殊字符时在 `.env` 里加引号。

**Step 2｜写完整 compose.yaml**

为什么按 services、volumes、networks 三段组织：services 逐个声明镜像、环境、挂载、端口与依赖；volumes 声明命名卷；networks 声明自定义网络。下面这份文件可整体粘贴使用；其中 `api` 用的 `app:v1` 是第 3 章构建出的本地镜像，db、redis、web 直接拉取官方镜像。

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
# 预期：渲染出最终配置；变量未注入或 YAML 语法有错会在这里报出来
```

`docker compose config` 是排查"变量为什么没生效"的第一命令。渲染后检查 `${DB_PASS}` 是否被替换成真实值；YAML 缩进错会报解析错误，端口号等数值要加引号避免类型误解析。

**Step 3｜整组启动、查看状态与日志**

为什么先起后台再观察：`up -d` 在后台拉起全部服务，`ps` 看状态，`logs -f` 跟踪日志；健康检查未通过的服务会显示 unhealthy，而不是简单的 running。

```bash
docker compose up -d
# 预期：拉取镜像并按依赖顺序启动，各服务进入运行状态
docker compose ps
# 预期：列出 db、redis、api、web；db 的 STATUS 应出现 healthy
docker compose logs -f api
# 预期：跟踪打印 api 日志，按 Ctrl+C 退出跟踪（不会停掉容器）
```

api 一直重启，先看 `docker compose logs db` 数据库是否初始化失败；`depends_on` 只保证启动顺序，数据库还没接受连接时 api 可能先连上失败。

**Step 4｜理解 depends_on 与健康检查的边界**

为什么要单独讲：`depends_on` 只控制谁先起、谁后起，不等候服务真正就绪；数据库进程起来了不代表已经能接受连接。要等就绪，给被依赖方配 `healthcheck`，并在 `depends_on` 里写 `condition: service_healthy`，即上面 api 对 db 的写法。

```bash
docker compose exec db pg_isready -U postgres
# 预期：数据库就绪时返回 accepting connections；未就绪时继续等待或重试
```

只写 `depends_on: [db]` 等价于只等容器启动，api 抢跑后仍可能连不上库。兜底手段是应用代码里做连接重试，或启动脚本里轮询端口直到通。

**Step 5｜停止、清理与多文件覆盖**

为什么分清停止层级：`down` 停掉并删除容器和网络，命名卷默认保留；加 `-v` 才连卷一起删，属于危险操作。

```bash
docker compose down
# 预期：停止并删除容器与网络，pgdata、redisdata 卷保留
docker compose down -v
# 预期：连命名卷一起删除；确认没有要保留的数据再执行
```

`down -v` 会删掉数据库数据，生产执行前先确认卷里没有要备份的内容。改了镜像要重建时用 `docker compose up -d --build`；只拉新镜像用 `docker compose pull` 后再 `up -d`。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 启动时报 `need DB_PASS` | `.env` 缺失或变量未导出 | 在 compose 目录下核对 `.env`，或先导出 shell 变量再执行 |
| `docker compose config` 占位符没替换 | 变量文件没被加载，或键名拼错 | 核对当前目录、`.env` 文件名与占位符写法 |
| api 抢跑连不上 db | depends_on 只等启动、不等就绪 | 给 db 配 healthcheck，api 用 condition: service_healthy |
| 服务一直 restarting | 主进程启动失败或被反复拉起 | `docker compose logs 服务名 --tail 50` 看退出前报错 |
| `down -v` 后数据库数据丢失 | 命名卷被一并删除 | 执行前确认卷用途；重要数据先备份卷（第 4 章） |
| 改了 `.env` 没生效 | 容器未重建，环境变量不会热更新 | `docker compose up -d --force-recreate 服务名` 重建后生效 |

## 四、五个坑

1. **以为 depends_on 会等数据库就绪**：它只控制容器启动顺序，进程刚起来还在初始化时就放行下游。后果是 api 抢跑连接失败、反复重启；必须配合 `healthcheck` 与 `condition: service_healthy`，或在代码里做连接重试。
2. **把密码写死进 YAML**：敏感值直接落在 compose 文件里，随仓库一起扩散。后果是凭据泄露；密码放 `.env` 或密钥管理，`.env` 不提交版本库，并用 `${变量:?提示}` 防止空值启动。
3. **随手跑 `down -v`**：命名卷是数据库数据的存放处，加 `-v` 会连卷一起删。后果是数据不可恢复；日常停止用 `down`，只有确认废弃环境时才加 `-v`。
4. **在错误目录执行 compose**：Compose 按当前目录找 `compose.yaml` 和 `.env`，站在别的目录执行会读到别的项目或读不到变量。后果是服务串项目、变量为空；执行前先 `pwd`，必要时用 `-f` 指定文件路径。
5. **改完配置不重建容器**：环境变量、挂载这类配置写在容器创建参数里，改 YAML 后旧容器不会自动套用。后果是以为配置没生效；需要 `up -d --force-recreate` 或 `down` 后重新 `up -d`。

## 五、检查清单

```text
[ ] 能说出 compose.yaml 里 services、volumes、networks 三段各管什么
[ ] 会用 docker compose up -d、ps、logs -f、exec、down 完成整组起停与查看
[ ] 理解 depends_on 只管启动顺序，服务就绪要靠 healthcheck 加 condition: service_healthy
[ ] 会给服务写 healthcheck，并用 pg_isready 这类命令判断是否就绪
[ ] 知道 env_file 与 environment 的覆盖关系，以及 shell 变量优先于 .env 插值
[ ] 分得清 down 与 down -v 的差别，知道加 -v 会删除命名卷
[ ] 练习项目目录独立，敢 down 重建，重要数据先备份卷
```
