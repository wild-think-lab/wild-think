---
title: 第 7 章 · 镜像仓库：从 push 到私有 Harbor
module: 熟练篇
summary: 掌握镜像命名与推送拉取流程，完成私有仓库登录推送，理解未加密仓库边界与标签、保留策略治理。
minutes: 45
---

## 一、先弄懂它是什么

把镜像仓库想成公司内部的图纸档案室：本地打好的镜像（光盘）要交给团队共用，就得登记归档到档案室；档案室分公共开架和内部专柜，内部专柜要刷卡进门（登录），还规定旧图纸定期清理、版本号不可覆盖。本章讲镜像怎么命名、怎么推上去、怎么拉下来，以及私有仓库该怎么管。

一句话定义：镜像仓库（registry）是集中存放和分发镜像的服务，私有仓库在团队内保存自有镜像并做权限、扫描与留存管理。边界：本章讲单机到私有仓库的推送拉取与治理原则；多节点调度时镜像如何分发到各节点，属于编排平台的范畴。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 镜像名三段式 | 「仓库地址/命名空间/镜像名:标签」，缺省段按规则推导 |
| tag（标签） | 镜像版本标识，如 `1.4.2`、`v1`；同一镜像可打多个 tag |
| namespace | 仓库内的项目或用户分组，用于组织和隔离镜像 |
| push / pull | 推送镜像到仓库 / 从仓库拉取镜像到本地 |
| login | 向私有仓库认证身份，凭据保存在本地客户端配置中 |
| insecure registry | 未走 TLS 的仓库，仅适合内网测试，生产必须启用 TLS |
| 保留策略 | 自动清理旧镜像 tag 的规则，按数量、时间或在用版本保留 |
| digest | 镜像内容的哈希摘要，按 digest 部署可避免同名 tag 被覆盖 |

## 二、动手：命名、打标签、推送并拉回私有仓库

**Step 1｜看懂镜像名三段式**

为什么先搞懂命名：推送失败最常见的原因是镜像名没写全仓库地址。完整格式为「仓库地址/命名空间/镜像名:标签」；不写仓库地址段时，客户端按默认公共仓库处理；私有仓库必须写全地址，含端口。

```text
registry.example.com/app/api:1.4.2
└─ 仓库地址 ─┘ └命名空间┘ └镜像名┘ └标签┘

harbor.example.com/team/order:v1
```

```bash
docker images
# 预期：本地镜像列表里，未带仓库地址的镜像默认归属公共仓库命名空间
```

私有仓库推送时镜像名第一段必须是仓库地址；地址写错或漏写端口，push 会推到错误的目标或报找不到仓库。

**Step 2｜登录私有仓库并打标签**

为什么先登录再打标签：推送需要认证；`docker tag` 给本地镜像再起一个符合私有仓库命名的名字，原镜像不动。凭据存放在本地客户端配置文件里，注意该文件权限不要对外开放。

```bash
docker login harbor.example.com -u deploy -p "$TOKEN"
# 预期：打印 Login Succeeded；401 表示凭据错误或未登录
docker tag app:1.4.2 harbor.example.com/team/order:1.4.2
# 预期：本地多出一个同名 tag 指向同一镜像层
docker images harbor.example.com/team/order
# 预期：确认新标签已生成
```

登录报 401，先核对用户名、令牌与仓库地址；登录成功后仍 403，多为账号没有该项目的推送权限。令牌含特殊字符时用环境变量传入，避免命令行转义出错。

**Step 3｜推送、拉取并验证 digest**

为什么推完要能拉回验证：推送成功不等于对端可用；从另一路径拉取并核对 digest，确认镜像内容一致。digest 是镜像内容的哈希，同名 tag 内容变化时 digest 会变。

```bash
docker push harbor.example.com/team/order:1.4.2
# 预期：逐层上传，最后打印 digest 与标签
docker pull harbor.example.com/team/order:1.4.2
# 预期：本地已存在则显示 up to date，否则逐层拉取
docker inspect harbor.example.com/team/order:1.4.2 --format '{{index .RepoDigests 0}}'
# 预期：打印含 digest 的完整引用，可用于按摘要部署
```

push 报网络或证书错误，先核对仓库地址与端口、本机能否连通；拉取报 manifest unknown，检查 tag 是否存在、拼写是否一致。

**Step 4｜搭一个最小 Registry 做内网测试**

为什么先跑通最小实现：官方 `registry:2` 镜像可快速起一个无界面的私有仓库，验证推送拉取链路；正式团队使用再上 Harbor 这类带权限和扫描的服务。未启用 TLS 的仓库属于 insecure registry，只允许内网测试使用。

```bash
docker run -d --name registry -p 5000:5000 \
  -v /data/registry:/var/lib/registry \
  registry:2
# 预期：registry 容器在 5000 端口提供服务
docker tag app:v1 192.0.2.20:5000/app:v1
docker push 192.0.2.20:5000/app:v1
# 预期：未配置 insecure 列表时推送报 TLS 相关错误，需在守护进程配置中登记该地址
```

```json
// /etc/docker/daemon.json
{
  "insecure-registries": ["192.0.2.20:5000"]
}
```

```bash
sudo systemctl restart docker
# 预期：配置生效后再推送；生产环境禁止使用 insecure 仓库，必须配置 TLS 证书
```

insecure 模式下凭据与镜像内容明文传输，只能用于隔离内网的临时验证；对外或跨网段使用必须上 TLS，否则推送内容可被窃听或篡改。

**Step 5｜理解 Harbor 的能力与镜像治理**

为什么团队要用 Harbor：裸 Registry 只有存取能力；Harbor 提供项目成员权限（RBAC）、镜像漏洞扫描、多机房复制、保留策略与审计日志。治理上要给 tag 定规则：用可追溯的版本号或提交摘要，避免只打 `latest`。

```bash
# 扫描镜像中的高危漏洞（示例工具 trivy）
trivy image --severity HIGH,CRITICAL harbor.example.com/team/order:1.4.2
# 预期：列出命中的高危与严重漏洞；严重项必须修复或记录豁免
```

治理要点：每个仓库保留最近若干个 tag，生产在用版本按部署记录保留；定期清理旧 tag，否则存储持续增长。只保留 `latest` 会导致出问题时无法回滚到上一个确定版本；生产部署优先按 digest 锁定镜像内容。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| push 报 401 Unauthorized | 未登录或凭据错误 | 重新 `docker login 仓库地址`，核对用户名与令牌 |
| push 报 403 Forbidden | 账号无该项目推送权限 | 检查 Harbor 项目成员角色与命名空间是否正确 |
| push 报 manifest unknown | 仓库或 tag 名不存在、拼写有误 | 核对镜像名三段式与 tag，确认项目已创建 |
| 推送未 TLS 仓库报证书错误 | 地址未登记为 insecure registry | 仅内网测试时在 daemon.json 登记地址后重启 Docker |
| pull 报 no such image | tag 不存在或已被保留策略清理 | `docker images` 核对本地，到仓库页面查可用 tag |
| 镜像体积在仓库里反复增长 | 无保留策略，旧 tag 无限堆积 | 配置按数量或时间的保留策略，定期清理未引用镜像 |

## 四、五个坑

1. **镜像名漏写仓库地址就推送**：私有仓库地址段缺失时，客户端按默认公共仓库处理，推不到内部仓库。后果是镜像推错地方或报找不到仓库；推送前先按三段式核对第一段是不是私有仓库地址。
2. **只用 `latest` 标签发版**：`latest` 指向会随新推送变化，部署记录无法追溯具体内容，出问题也回滚不到上一版。后果是线上故障定位困难；生产用版本号或提交摘要，`latest` 只作临时别名。
3. **内网仓库不开认证就开放推送**：无认证仓库任何人都能推镜像，存在被投毒的风险。后果是恶意镜像进入部署链路；私有仓库必须登录认证，配合 RBAC 限制谁能推哪个项目。
4. **把 insecure registry 用到生产**：未加密通道传输凭据与镜像内容，可被窃听和篡改。后果是凭据泄露、镜像被替换；insecure 仅限隔离内网测试，生产一律配置 TLS 证书。
5. **不设保留策略导致存储爆满**：每次发版都留一个 tag，旧镜像无人清理，仓库磁盘持续增长直至写满。后果是推送拉取失败；按保留最近 N 个 tag、保留在用版本的策略定期清理，并定期重建基础镜像。

## 五、检查清单

```text
[ ] 能写出镜像名三段式，说清缺省仓库地址段的推导规则
[ ] 会用 docker tag 给本地镜像改打私有仓库标签，原镜像保持不变
[ ] 会用 docker login 认证私有仓库，知道凭据文件要限制权限
[ ] 会用 docker push、docker pull 推送拉取，并能核对 RepoDigests 摘要
[ ] 理解 insecure registry 仅用于内网测试，生产必须启用 TLS
[ ] 知道 Harbor 在权限、扫描、复制、保留策略、审计上补充裸 Registry 的能力
[ ] 会用扫描工具查看高危与严重漏洞，严重项修复或记录豁免
[ ] 能说出保留策略与按 digest 部署的意义，不把 latest 当生产版本
```
