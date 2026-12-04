---
title: 第 7 章 · 镜像仓库：从 push 到私有 Harbor
module: 熟练篇
summary: 掌握镜像命名与推送拉取流程，完成私有仓库登录推送，理解未加密仓库边界与标签、保留策略治理。
minutes: 45
---

## 一、先弄懂它是什么

把镜像仓库想成公司内部的图纸档案室：本地打好的镜像要交给团队共用，就得登记归档到档案室；档案室分公共开架和内部专柜，内部专柜要刷卡进门即登录，还规定旧图纸定期清理、版本号不可覆盖。镜像仓库 registry 是集中存放和分发镜像的服务，私有仓库在团队内保存自有镜像并做权限、扫描与留存管理。本章讲镜像怎么命名、怎么推上去、怎么拉下来，以及私有仓库该怎么管；多节点调度时镜像如何分发到各节点，属于编排平台范畴。

### 镜像名三段式与标签

完整格式为仓库地址/命名空间/镜像名:标签。不写仓库地址段时，客户端按默认公共仓库处理；私有仓库必须写全地址，含端口。tag 是镜像版本标识，如 1.4.2、v1，同一镜像可打多个 tag。namespace 是仓库内的项目或用户分组，用于组织和隔离镜像。推送失败最常见的原因就是镜像名没写全仓库地址。

### push、pull 与 login

push 是推送镜像到仓库，pull 是从仓库拉取镜像到本地。login 是向私有仓库认证身份，凭据保存在本地客户端配置中。推送需要认证；docker tag 给本地镜像再起一个符合私有仓库命名的名字，原镜像不动。登录成功后仍 403，多为账号没有该项目的推送权限。

### digest 与不可变版本

digest 是镜像内容的哈希摘要，按 digest 部署可避免同名 tag 被覆盖。同名 tag 内容变化时 digest 会变。推送成功不等于对端可用，从另一路径拉取并核对 digest，才能确认镜像内容一致。生产部署优先按 digest 锁定镜像内容，避免被同名 tag 的新版本悄悄替换。

### insecure registry 边界

未走 TLS 的仓库属于 insecure registry，仅适合内网测试，生产必须启用 TLS。insecure 模式下凭据与镜像内容明文传输，只能用于隔离内网的临时验证；对外或跨网段使用必须上 TLS，否则推送内容可被窃听或篡改。地址未登记为 insecure 列表时，推送会报 TLS 相关错误。

### Harbor 能力与镜像治理

裸 Registry 只有存取能力；Harbor 提供项目成员权限 RBAC、镜像漏洞扫描、多机房复制、保留策略与审计日志。治理上要给 tag 定规则：用可追溯的版本号或提交摘要，避免只打 latest。每个仓库保留最近若干个 tag，生产在用版本按部署记录保留；定期清理旧 tag，否则存储持续增长。

### 保留策略与存储回收

保留策略是自动清理旧镜像 tag 的规则，按数量、时间或在用版本保留。只保留 latest 会导致出问题时无法回滚到上一个确定版本。定期清理未被任何 tag 引用的镜像层，否则存储持续增长直至写满。基础镜像也要定期重建，带上安全补丁后重新推送。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 镜像名三段式 | 仓库地址/命名空间/镜像名:标签，缺省段按规则推导 |
| tag | 镜像版本标识，同一镜像可打多个 tag |
| namespace | 仓库内项目或用户分组，组织隔离镜像 |
| push / pull | 推送镜像到仓库 / 拉取镜像到本地 |
| login | 向私有仓库认证身份，凭据存本地客户端配置 |
| insecure registry | 未走 TLS 的仓库，仅内网测试 |
| 保留策略 | 自动清理旧 tag，按数量时间或在用版本保留 |
| digest | 镜像内容哈希摘要，按摘要部署避免覆盖 |

合格仓库使用与推错地方的差别在命名完整、认证到位、版本可追溯、通道加密、留存可控：

- 合格：镜像名写全私有仓库地址，先登录再 tag 推送，核对 digest，版本号或摘要发版，私有仓库 TLS 加 RBAC，配保留策略清理旧 tag。
- 不合格：漏写仓库地址推到公共仓，只用 latest 发版，内网仓库不认证开放推送，insecure 用到生产，不设保留策略存储爆满。

**底线：私有仓库镜像名第一段必须是仓库地址；先 login 认证再 tag 再 push；按 digest 或版本号部署，latest 只作临时别名；insecure 仅限内网测试，生产一律 TLS；Harbor 用 RBAC、扫描、复制、保留策略治理；旧 tag 与未引用镜像定期回收。**

## 二、动手：命名、打标签、推送并拉回私有仓库

1. 看懂镜像名三段式：

```text
registry.example.com/app/api:1.4.2
└─ 仓库地址 ─┘ └命名空间┘ └镜像名┘ └标签┘

harbor.example.com/team/order:v1
```

```bash
docker images
# 预期：本地镜像列表里，未带仓库地址的镜像默认归属公共仓库命名空间
```

2. 登录私有仓库并打标签：

```bash
docker login harbor.example.com -u deploy -p "$TOKEN"
docker tag app:1.4.2 harbor.example.com/team/order:1.4.2
docker images harbor.example.com/team/order
# 预期：Login Succeeded；本地多出同名 tag 指向同一镜像层
```

3. 推送、拉取并验证 digest：

```bash
docker push harbor.example.com/team/order:1.4.2
docker pull harbor.example.com/team/order:1.4.2
docker inspect harbor.example.com/team/order:1.4.2 --format '{{index .RepoDigests 0}}'
# 预期：逐层上传打印 digest；拉取核对 RepoDigests 摘要一致
```

4. 起最小 Registry 做内网测试：

```bash
docker run -d --name registry -p 5000:5000 -v /data/registry:/var/lib/registry registry:2
docker tag app:v1 192.0.2.20:5000/app:v1
docker push 192.0.2.20:5000/app:v1
```

```json
// /etc/docker/daemon.json
{
  "insecure-registries": ["192.0.2.20:5000"]
}
```

```bash
sudo systemctl restart docker
# 预期：配置生效后再推送；生产禁止 insecure，必须 TLS 证书
```

5. 扫描镜像漏洞：

```bash
trivy image --severity HIGH,CRITICAL harbor.example.com/team/order:1.4.2
# 预期：列出高危与严重漏洞；严重项修复或记录豁免
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| push 报 401 Unauthorized | 未登录或凭据错误 | 重新 login 仓库地址，核对用户名与令牌 |
| push 报 403 Forbidden | 账号无该项目推送权限 | 检查 Harbor 项目成员角色与命名空间 |
| push 报 manifest unknown | 仓库或 tag 名不存在、拼写有误 | 核对三段式与 tag，确认项目已创建 |
| 推送未 TLS 仓库报证书错误 | 地址未登记为 insecure registry | 内网测试时在 daemon.json 登记地址后重启 Docker |
| pull 报 no such image | tag 不存在或已被保留策略清理 | images 核对本地，到仓库页面查可用 tag |
| 镜像体积在仓库反复增长 | 无保留策略，旧 tag 无限堆积 | 配置按数量或时间保留策略，定期清理未引用镜像 |
| 令牌特殊字符登录失败 | 命令行转义出错 | 用环境变量传入令牌，避免直接拼命令行 |

## 四、五个坑

1. **镜像名漏写仓库地址就推送**
   现象：镜像推错地方或报找不到仓库。
   原因：私有仓库地址段缺失，客户端按默认公共仓库处理。
   怎么避免：推送前按三段式核对第一段是不是私有仓库地址。

2. **只用 latest 标签发版**
   现象：部署记录无法追溯具体内容，出问题回滚不到上一版。
   原因：latest 指向随新推送变化。
   怎么避免：生产用版本号或提交摘要，latest 只作临时别名。

3. **内网仓库不开认证就开放推送**
   现象：恶意镜像进入部署链路，存在被投毒风险。
   原因：无认证仓库任何人都能推镜像。
   怎么避免：私有仓库必须登录认证，配合 RBAC 限制谁能推哪个项目。

4. **把 insecure registry 用到生产**
   现象：凭据泄露、镜像被替换。
   原因：未加密通道传输凭据与镜像内容，可被窃听篡改。
   怎么避免：insecure 仅限隔离内网测试，生产一律配置 TLS 证书。

5. **不设保留策略导致存储爆满**
   现象：仓库磁盘持续增长直至写满，推送拉取失败。
   原因：每次发版留一个 tag，旧镜像无人清理。
   怎么避免：按保留最近 N 个 tag 与在用版本定期清理，定期重建基础镜像。

## 五、检查清单

```
[ ] 能写出镜像名三段式，说清缺省仓库地址段的推导规则
[ ] 会用 docker tag 给本地镜像改打私有仓库标签，原镜像保持不变
[ ] 会用 docker login 认证私有仓库，知道凭据文件要限制权限
[ ] 会用 push、pull 推送拉取，并核对 RepoDigests 摘要
[ ] 理解 insecure registry 仅用于内网测试，生产必须启用 TLS
[ ] 知道 Harbor 在权限、扫描、复制、保留策略、审计上补充裸 Registry
[ ] 会用扫描工具查看高危与严重漏洞，严重项修复或记录豁免
[ ] 能说出保留策略与按 digest 部署的意义，不把 latest 当生产版本
[ ] 知道推送报 401/403/manifest unknown 分别先查什么
[ ] 有练习仓库，敢起最小 Registry 验证推送拉取链路
```
