---
title: 第 3 章 · Dockerfile：把应用打成镜像
module: 入门篇
summary: 理解构建指令分工、镜像分层与缓存顺序，会写忽略清单文件并查看分层历史，看懂镜像构成。
minutes: 40
---

## 一、先弄懂它是什么

把 Dockerfile 想成一份给打包师傅的操作单：单子从上往下写，第一步拿什么底座、第二步拷什么文件、第三步装什么依赖、最后启动什么命令，师傅严格按单子执行一遍，就得到一张可以到处复制的光盘（镜像）。换台机器只要有这张光盘，跑出来的环境和你这里一致。Dockerfile 是一份按行描述镜像构建步骤的文本文件，每条指令生成一层；docker build 照着它把应用和依赖打包成可分发的镜像。Dockerfile 只负责打成什么镜像，容器怎么起、数据放哪、服务怎么编排另有章节。本章讲指令分工、镜像分层与缓存顺序、忽略清单与分层历史查看。

### 基础镜像与镜像层

基础镜像由第一条 FROM 指定，自带运行所需的库与系统文件。镜像层是每条指令对应的一层，层只读，多层叠起来构成镜像；容器启动时在最上面加一层可写层。选基础镜像要匹配运行时与架构，slim 或 alpine 类轻量镜像体积更小，但缺的工具与库要按需补。

### 常用指令分工

FROM 选基础镜像，WORKDIR 设置后续指令的工作目录，COPY 把宿主文件拷进镜像，RUN 构建时执行命令装依赖，EXPOSE 声明监听端口，CMD 给默认启动命令，ENTRYPOINT 固定入口程序。指令顺序就是构建执行顺序，先拷什么、后拷什么直接决定缓存命中与最终分层。

### 层缓存与失效顺序

层缓存指构建时某层及其上层未变化就直接复用旧层，避免重复执行。缓存按指令顺序失效：前面的层没变就复用，某一层变了，它之后的层全部重建。所以变化少的指令放前面，变化频繁的源码放后面；先拷依赖清单、装依赖，再拷源码，改代码不会触发依赖重装。

### CMD 与 ENTRYPOINT 组合语义

CMD 给默认命令，可被 docker run 镜像 命令整条覆盖；ENTRYPOINT 固定入口程序，docker run 后面跟的参数会追加为它的参数。常见组合是 ENTRYPOINT 写可执行文件，CMD 写默认参数，需要临时改参数时用运行参数覆盖 CMD 部分。分不清时先 inspect 看两者各是什么。

### 构建上下文与 .dockerignore

构建上下文是 docker build 命令最后那个路径，会被打包发给守护进程。COPY . . 会把上下文里所有文件带进镜像；.dockerignore 是排除文件的清单，类似 .gitignore。不加清单，.git、依赖目录、日志、本地环境文件都会被塞进层里，既增大体积又可能带入敏感内容。

### 分层历史与瘦身入口

docker history 按层列出每条指令和体积，最大那层通常就是瘦身要处理的地方。某层体积异常大，回到 Dockerfile 找对应指令：往往是 RUN 装了没清理的缓存，或 COPY 把不该进镜像的文件带了进去。多条 RUN 各成一层，下一层删掉文件后文件仍留在上一层占体积。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 基础镜像 | FROM 指定的底座，自带运行所需库与系统文件 |
| 镜像层 | 每条指令对应一层，层只读，多层叠起构成镜像 |
| 层缓存 | 某层及上层未变化就复用旧层，避免重复执行 |
| CMD | 容器启动默认命令，可被运行命令覆盖 |
| ENTRYPOINT | 容器固定入口程序，运行参数追加为它的参数 |
| .dockerignore | 构建上下文里排除文件的清单 |
| 构建上下文 | build 命令末尾路径，会被打包发给守护进程 |

合格 Dockerfile 与随手写的差别在指令顺序、缓存命中、可写层边界与忽略清单：

- 合格：依赖清单先拷先装再拷源码，RUN 内清缓存，忽略清单排除无关文件，history 能指出最大层来源。
- 不合格：源码 COPY 在依赖安装前，多条 RUN 不清缓存，密钥进镜像，CMD 与 ENTRYPOINT 覆盖范围混淆。

**底线：先依赖后源码的顺序；装包与清理写在同一条 RUN；密钥走运行时不进镜像；ENTRYPOINT 固定程序 CMD 给默认参数；构建上下文用 .dockerignore 收敛；改坏能删镜像重建。**

## 二、动手：写一个能构建的 Python 应用镜像

1. 准备练习目录与依赖清单：

先把依赖清单单独放前面；先拷清单、再装依赖，改代码不会触发依赖重装。

```bash
mkdir -p ~/lab/app && cd ~/lab/app
printf 'fastapi==0.115.0\nuvicorn==0.30.6\n' > requirements.txt
cat > main.py <<'EOF'
from fastapi import FastAPI
app = FastAPI()

@app.get("/")
def hello():
    return {"msg": "hello from image"}
EOF
ls -1
# 预期：目录里有 requirements.txt 与 main.py 两个文件
```

文件不在当前目录先 pwd 核对路径；requirements 拼写或换行有误，后面 pip install 会先报错。

2. 写第一版 Dockerfile：

按顺序排：FROM 定底座，WORKDIR 定工作目录，先拷依赖清单并安装，再拷源码，最后给启动命令。

```dockerfile
# ~/lab/app/Dockerfile
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
EXPOSE 8000
CMD ["python", "-m", "uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
```

```bash
docker build -t app:v1 .
# 预期：逐行打印每条指令执行过程，最后 Successfully tagged app:v1
```

构建报 COPY requirements.txt not found，多半是构建上下文路径写错；pip install 失败先看清单包名版本，再确认基础镜像能访问包源。

3. 用 history 看清分层：

镜像不是一整块，每条指令一层、层只读；容器启动时在最上面加一层可写层。history 按层列指令和体积，最大那层通常就是瘦身要处理的地方。

```bash
docker history app:v1
# 预期：从上到下列出各层对应指令、体积与创建信息
docker history --no-trunc app:v1
# 预期：不截断指令全文，看清每层到底执行了什么
```

某层体积异常大，回 Dockerfile 找对应指令：往往是 RUN 装了没清理的缓存，或 COPY 把不该进镜像的文件带了进去。

4. 理解 CMD 与 ENTRYPOINT 组合：

CMD 给默认命令可被覆盖；ENTRYPOINT 固定入口程序，运行参数追加在后面。常见组合是 ENTRYPOINT 写可执行文件，CMD 写默认参数。

```dockerfile
# ENTRYPOINT 固定程序，CMD 给默认参数
ENTRYPOINT ["python", "-m", "uvicorn"]
CMD ["main:app", "--host", "0.0.0.0", "--port", "8000"]
```

```bash
docker run --rm --entrypoint python app:v1 --version
# 预期：打印 Python 版本号；--entrypoint 临时覆盖固定入口用于排查
```

只用 CMD 时，docker run 镜像 sh 会整条替换默认命令；用了 ENTRYPOINT，同样写 sh 只会变成传给程序的参数。

5. 加忽略清单并观察缓存：

COPY . . 会把构建上下文里所有文件带进镜像；不加清单，.git、依赖目录、日志都会被塞进层里。层缓存按指令顺序失效。

```text
# ~/lab/app/.dockerignore
.git
__pycache__
*.log
.env
tests
```

```bash
docker build -t app:v2 .
# 预期：依赖层命中缓存，只重建 COPY 源码与之后的层
# 改一行 main.py 后再次构建
docker build -t app:v3 .
# 预期：pip install 层直接复用缓存，只重新拷贝源码，构建明显变快
```

把 COPY . . 放到 RUN pip install 之前，改一行代码就会让依赖层失效重装；第二次构建仍全量重装，先检查两条 COPY 的先后顺序。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| COPY requirements.txt not found | 构建上下文或文件名写错 | pwd 与 ls 核对文件位置，build 命令末尾上下文路径 |
| 每次构建都重装依赖 | 源码 COPY 在依赖安装之前，源码改动打穿依赖层 | 把依赖清单 COPY 与安装放在源码 COPY 之前 |
| 镜像里多出 .git、日志等无关文件 | 缺少 .dockerignore | 在上下文根目录补忽略清单，排除无关文件 |
| history 某层体积异常大 | 该指令装了未清理缓存或拷入大文件 | 对照 history 指令行，检查 RUN 清理与 COPY 来源 |
| docker run 镜像 sh 没进 shell | ENTRYPOINT 固定了程序，sh 被当成参数追加 | inspect 看 Entrypoint，临时用 --entrypoint sh 覆盖 |
| 容器启动立刻退出 | CMD/ENTRYPOINT 程序路径或参数写错 | docker logs 看报错，核对可执行文件路径与参数 |
| 依赖层缓存总不命中 | 清单文件每次被重写或带本地路径 | 看 history 哪层开始重建，往上找第一个变化指令 |

## 四、五个坑

1. **把变化频繁的源码放在依赖安装前面**
   现象：改一行代码依赖层就失效重装，构建时间长、缓存形同虚设。
   原因：层缓存按顺序失效，COPY . . 一旦包含源码，后面装依赖层每次重建。
   怎么避免：固定顺序为先拷依赖清单、装依赖，再拷源码。

2. **一个 RUN 拆成多行却不清理缓存**
   现象：镜像越滚越大，history 里多条 RUN 各占体积。
   原因：分开写的多条 RUN 各成一层，下一层删文件后文件仍留在上一层。
   怎么避免：装包和清理缓存写在同一条 RUN 里，最后清掉包列表与临时文件。

3. **把密钥写进镜像**
   现象：密钥留在历史层，别人拉到镜像就能翻出来，难以彻底清除。
   原因：ENV 放密码、COPY .env 进镜像，内容进入构建历史层。
   怎么避免：密钥走运行时环境变量或密钥管理，不参与镜像构建。

4. **混淆 CMD 与 ENTRYPOINT 的覆盖范围**
   现象：临时调试命令不生效，运行参数被当成程序参数追加。
   原因：ENTRYPOINT 固定入口，参数只追加给它，不能换掉程序本身。
   怎么避免：需要换程序时用 --entrypoint 覆盖，日常默认参数交给 CMD。

5. **依赖清单与代码一起拷缓存永远命中不了**
   现象：改代码时清单没变，依赖层却仍每次重建，排查方向全错。
   原因：清单文件本身每次被重写或带本地路径，导致缓存判定失效。
   怎么避免：先看 history 哪一层开始重建，再往上找第一个变化的指令。

## 五、检查清单

```text
[ ] 能说清 FROM、WORKDIR、COPY、RUN、CMD、ENTRYPOINT 各自分工
[ ] 理解 CMD 可被覆盖、ENTRYPOINT 为固定入口，以及组合时参数怎么追加
[ ] 会用 docker history 逐层查看指令与体积，指出最大层来自哪条指令
[ ] 知道层只读、容器层可写，理解层缓存按指令顺序失效的规则
[ ] 能把依赖清单 COPY 与安装放在源码 COPY 之前，改代码只重建最后几层
[ ] 会写 .dockerignore 排除 .git、依赖目录、日志与密钥文件
[ ] 装包与清理缓存写在同一条 RUN，不在多条 RUN 间留残留文件
[ ] 密钥不进镜像，走运行时环境变量或密钥管理注入
[ ] 构建前能用 build 打出带明确 tag 的镜像，并跑起来自测
[ ] 练习目录独立，改坏 Dockerfile 后能删镜像重新构建
```
