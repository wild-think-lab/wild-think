---
title: 第 3 章 · Dockerfile：把应用打成镜像
module: 入门篇
summary: 理解构建指令分工、镜像分层与缓存顺序，会写忽略清单文件并查看分层历史，看懂镜像构成。
minutes: 40
---

## 一、先弄懂它是什么

把 Dockerfile 想成一份给打包师傅的操作单：单子从上往下写，第一步拿什么底座、第二步拷什么文件、第三步装什么依赖、最后启动什么命令，师傅严格按单子执行一遍，就得到一张可以到处复制的光盘（镜像）。换台机器只要有这张光盘，跑出来的环境和你这里一致。

一句话定义：Dockerfile 是一份按行描述镜像构建步骤的文本文件，每条指令生成一层；`docker build` 照着它把应用和依赖打包成可分发的镜像。边界：Dockerfile 只负责"打成什么镜像"，不负责容器怎么起、数据放哪、服务怎么编排，那些分别在第 4、5 章。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 基础镜像 | Dockerfile 第一条 `FROM` 指定的底座，自带运行所需的库与系统文件 |
| 镜像层（layer） | 每条指令对应一层，层只读，多层叠起来构成镜像 |
| 层缓存 | 构建时某层及其上层未变化就直接复用旧层，避免重复执行 |
| CMD | 容器启动时默认执行的命令，可被 `docker run 镜像 命令` 覆盖 |
| ENTRYPOINT | 容器的固定入口程序，`docker run` 后面跟的参数会追加为它的参数 |
| .dockerignore | 构建上下文里排除文件的清单，类似 .gitignore |
| 构建上下文 | `docker build` 命令最后那个路径，会被打包发给守护进程 |

## 二、动手：写一个能构建的 Python 应用镜像

**Step 1｜准备练习目录与依赖清单**

为什么先把依赖清单单独放前面：后面讲层缓存时会看到，先拷清单、再装依赖，改代码不会触发依赖重装。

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

文件不在当前目录，先 `pwd` 核对路径；`requirements.txt` 拼写或换行有误，后面 `pip install` 会先报错。

**Step 2｜写第一版 Dockerfile**

为什么按这个顺序排：`FROM` 定底座，`WORKDIR` 定工作目录，先拷依赖清单并安装，再拷源码，最后给启动命令。指令分工如下：`FROM` 选基础镜像，`WORKDIR` 设置后续指令的工作目录，`COPY` 把宿主文件拷进镜像，`RUN` 构建时执行命令装依赖，`CMD` 给默认启动命令。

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
# 预期：逐行打印每条指令的执行过程，最后出现 Successfully tagged app:v1
```

构建报 `COPY requirements.txt: not found`，多半是构建上下文路径写错；`pip install` 失败先看清单里的包名与版本，再确认基础镜像能访问包源。

**Step 3｜用 docker history 看清分层**

为什么要看分层：镜像不是一整块，每条指令一层、层只读；容器启动时在最上面加一层可写层。`docker history` 按层列出每条指令和体积，最大的那层通常就是瘦身要处理的地方。

```bash
docker history app:v1
# 预期：从上到下列出各层对应的指令、体积与创建信息
docker history --no-trunc app:v1
# 预期：不截断指令全文，便于看清每层到底执行了什么
```

某层体积异常大，回到 Dockerfile 找对应指令：往往是 `RUN` 装了没清理的缓存，或 `COPY . .` 把不该进镜像的文件带了进去。

**Step 4｜理解 CMD 与 ENTRYPOINT 的组合语义**

为什么要分清两者：`CMD` 给默认命令，可以被覆盖；`ENTRYPOINT` 固定入口程序，运行参数追加在后面。常见组合是 `ENTRYPOINT` 写可执行文件，`CMD` 写默认参数，需要临时改参数时用 `docker run 镜像 新参数` 覆盖 CMD 部分。

```dockerfile
# 组合写法：ENTRYPOINT 固定程序，CMD 给默认参数
ENTRYPOINT ["python", "-m", "uvicorn"]
CMD ["main:app", "--host", "0.0.0.0", "--port", "8000"]
```

```bash
docker run --rm --entrypoint python app:v1 --version
# 预期：打印 Python 版本号；--entrypoint 临时覆盖固定入口，用于排查环境
```

只用 `CMD` 时，`docker run 镜像 sh` 会整条替换默认命令；用了 `ENTRYPOINT`，同样写 `sh` 只会变成传给程序的参数。分不清时先 `docker inspect 镜像 --format '{{json .Config.Entrypoint}} {{json .Config.Cmd}}'` 看两者各是什么。

**Step 5｜加 .dockerignore，再改一行代码观察缓存**

为什么要排除无关文件：`COPY . .` 会把构建上下文里所有文件带进镜像；不加清单，`.git`、依赖目录、日志都会被塞进层里。层缓存按指令顺序失效：前面的层没变就复用，某一层变了，它之后的层全部重建。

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

把 `COPY . .` 放到 `RUN pip install` 之前，改一行代码就会让依赖层失效、重装一遍；这就是"变化少的指令放前面"的原因。第二次构建仍全量重装，先检查两条 `COPY` 的先后顺序。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `COPY requirements.txt: not found` | 构建上下文或文件名写错 | `pwd` 与 `ls` 核对文件位置，构建命令末尾的上下文路径 |
| 每次构建都重装依赖 | 源码 COPY 在依赖安装之前，源码改动打穿依赖层 | 把依赖清单 COPY 与安装放在源码 COPY 之前 |
| 镜像里多出 .git、日志等无关文件 | 缺少 .dockerignore | 在上下文根目录补 .dockerignore，排除 .git、日志、依赖目录 |
| `docker history` 某层体积异常大 | 该指令装了未清理的缓存或拷入了大文件 | 对照 history 指令行，检查 RUN 清理与 COPY 来源 |
| `docker run 镜像 sh` 没有进入 shell | ENTRYPOINT 固定了程序，sh 被当成参数追加 | `docker inspect` 看 Entrypoint；临时用 `--entrypoint sh` 覆盖 |
| 容器启动立刻退出 | CMD/ENTRYPOINT 的程序路径或参数写错 | `docker logs 容器名` 看报错，核对可执行文件路径与参数 |

## 四、五个坑

1. **把变化频繁的源码放在依赖安装前面**：层缓存按顺序失效，`COPY . .` 一旦包含源码，后面的装依赖层每次都得重建。后果是构建时间长、缓存形同虚设；固定顺序应为先拷依赖清单、装依赖，再拷源码。
2. **一个 `RUN` 拆成多行却不清理缓存**：分开写的多条 `RUN` 各成一层，即使下一层删掉文件，文件仍留在上一层里占体积。后果是镜像越滚越大；装包和清理缓存必须写在同一条 `RUN` 里，最后清掉包列表与临时文件。
3. **把密钥写进镜像**：`ENV` 里放密码、`COPY .env` 进镜像，这些内容会留在历史层中，别人拉到镜像就能翻出来。后果是密钥泄露且难以彻底清除；密钥走运行时环境变量或密钥管理，不进镜像。
4. **混淆 CMD 与 ENTRYPOINT 的覆盖范围**：以为 `docker run 镜像 参数` 能换掉固定入口，实际参数只追加给 ENTRYPOINT。后果是临时调试命令不生效；需要换程序时用 `--entrypoint` 覆盖，日常默认参数交给 CMD。
5. **依赖清单与代码一起拷，缓存永远命中不了**：改代码时清单没变，理想情况是依赖层复用；若清单文件本身每次都被重写或带本地路径，缓存照样失效。后果是构建慢、排查方向全错；先看 `docker history` 哪一层开始重建，再往上找第一个变化的指令。

## 五、检查清单

```text
[ ] 能说清 FROM、WORKDIR、COPY、RUN、CMD、ENTRYPOINT 各自分工
[ ] 理解 CMD 可被覆盖、ENTRYPOINT 为固定入口，以及两者组合时参数怎么追加
[ ] 会用 docker history 逐层查看指令与体积，指出最大层来自哪条指令
[ ] 知道层只读、容器层可写，理解层缓存按指令顺序失效的规则
[ ] 能把依赖清单 COPY 与安装放在源码 COPY 之前，改代码只重建最后几层
[ ] 会写 .dockerignore 排除 .git、依赖目录、日志与密钥文件
[ ] 构建前能用 docker build 打出带明确 tag 的镜像，并跑起来自测
[ ] 练习目录独立，改坏 Dockerfile 后能删镜像重新构建
```
