---
title: 第 12 章 · 供应链与依赖安全：镜像、依赖和 CI 凭据
module: 进阶篇
summary: 你用的每一个基础镜像、开源包、CI Token 都是"别人给你的代码"，这一章讲怎么把它们管成可审计的输入。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「security-basics」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

供应链安全指的是：**你构建产物里每一份外部输入（基础镜像、语言依赖、构建脚本、CI 凭据）是否可信、是否可追溯、是否被固定过。** 这一章讲依赖与构建链怎么钉死；签名机制的工程落地在 DevOps 专题，这里不展开。

它和打补丁不是一回事。补丁管"已知漏洞修没修"，供应链管"这个东西到底是谁给的、有没有被换过"。真实攻击里最常见的手法不是打穿防火墙，而是在上游做手脚：

| 攻击手法 | 长什么样 | 防线 |
| --- | --- | --- |
| 依赖投毒 | 发布与热门包名极像的包（少一个字母、多一个横线） | 锁文件 + 内部代理仓 + 白名单 |
| 版本漂移 | `latest` 标签被重新推送，今天拉到的和昨天不同 | 用 digest 而不是 tag |
| 构建机被控 | CI Token 能推镜像、改仓库，泄露即失守 | 最小权限、短生命周期凭据、环境隔离 |
| 恶意安装脚本 | 安装时执行 postinstall 脚本做挖矿或后门 | 关闭脚本执行、私服白名单包 |
| 仓库劫持 | 原作者账号被盗，正常包被塞后门 | 校验签名、比对 digest、延迟升级 |

关键认知：**tag 是可变的，digest 不可变**。`nginx:1.25` 今天和下周可能指向不同镜像层；`nginx@sha256:xxxx` 永远指向同一份内容。

### 锁文件与版本钉死

```
锁文件：记录每个依赖解析到的确切版本与完整性哈希
钉死版本：生产安装用锁文件，禁止 latest、^、~ 范围动态解析
哈希校验：安装时比对包哈希，防止同名包被换内容
```

判据：同一 commit 两次构建产物不一致，先查依赖是否走了锁文件、基础镜像是否用 tag 而非 digest。

### SBOM 解决什么问题

SBOM（软件物料清单）列出产物里的组件、版本与来源。它真正有用的场景是：某组件爆出漏洞时，能快速反查哪些服务用了它、版本是否受影响，而不是逐台翻依赖文件。SBOM 要存进可检索的地方，不只是合规附件。

### 构建环境隔离

```
构建机只承担构建，不存生产凭据；产物推送走独立机器人账号
多阶段构建：final 阶段不带编译器、包管理器与源码
安装脚本不在 CI 里 curl | bash，外部脚本先审再入仓
```

### CI 凭据怎么收口

```
每仓库独立、只读 Token，不用全域 admin
Token 短有效期、用完轮换
生产发布凭据只在发布 Job 可见
镜像仓库只允许 CI 机器人推送，人工账号只读
```

一套合格的供应链理解与一套不合格的，差别在输入可追溯、版本钉死、凭据收口：

- 合格：镜像用 digest，依赖走锁文件加哈希，SBOM 可反查，CI 凭据最小权限隔离。
- 不合格：tag 漂移不察觉，生产用动态版本，SBOM 压箱底，全域 Token 明文存在流水线。

**底线：tag 可变、digest 不可变；依赖走锁文件加哈希；扫描进门禁；SBOM 可检索；CI 凭据按仓库隔离、短有效期最小权限。**

## 二、动手：把一条构建链钉死

1. 审计语言依赖漏洞，分前端与 Python 两侧：

```
$ npm audit --omit=dev
# npm audit report
lodash  <4.17.21
Severity: High
Prototype Pollution in lodash
fix available via `npm audit fix`

$ pip-audit
[+] Responsible Disclosure: pyyaml 5.3.1
    CVE-2020-14343: Arbitrary code execution in PyYAML
    Fixed: 5.4
```

预期：列出可升级或需替换的组件；High/Critical 进入门禁处理，无法升级的评估缓解与排期。

2. 依赖走锁文件并校验哈希：

```
$ npm ci
added 1287 packages in 12s

$ pip install -r requirements.txt --require-hashes
Installing collected packages: pyyaml==5.4
Successfully installed pyyaml-5.4
```

预期：`npm ci` 严格按 lock 文件安装，不解析新范围；`--require-hashes` 比对包哈希，哈希不符直接拒绝安装。生产不用 `npm install` 现解析。

3. 基础镜像用 digest 固定，多阶段构建：

```dockerfile
FROM eclipse-temurin:17-jre@sha256:9f2c... AS build
# 编译阶段：仅此处有编译器与源码

FROM eclipse-temurin:17-jre@sha256:9f2c... AS runtime
COPY --from=build /app/target/app.jar /app/app.jar
# final 阶段无 gcc、无包管理器、无源码
```

预期：两次构建拉到同一镜像层；`docker history` 检查 final 层不含构建工具链。

4. 出 SBOM 并验签：

```
$ trivy image --format cyclonedx --output sbom.json app:${GIT_SHA}
$ cosign verify --key cosign.pub registry.example/app:${GIT_SHA}
Verification for registry.example/app:${GIT_SHA} --
The following checks were performed on each of these signatures:
  - The cosign claims were validated
  - The signatures were verified against the specified public key
```

预期：SBOM 随构建归档可按组件反查；验签通过才允许部署；签名缺失或公钥不匹配的镜像阻断。

**演练要求**：依赖漏洞扫过并分级；锁文件加哈希校验；镜像 digest 固定、多阶段构建；SBOM 可检索；镜像可验签；CI 凭据按仓库隔离最小权限。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 同一 commit 两次构建镜像 digest 不同 | 基础镜像 tag 漂移或带入不确定步骤 | Dockerfile 用 tag 还是 digest、有无 update 类步骤 |
| 扫描昨天干净今天一片 High | 漏洞库更新或基础镜像被重推 | 两次 digest 对比与漏洞引入路径 |
| 私有依赖拉不下来 | 代理仓未配或锁文件指向公网 | .npmrc / pip.conf 源地址 |
| 构建机资源被莫名占满 | postinstall 脚本跑恶意程序 | 安装阶段子进程与构建日志 |
| 镜像里出现不该有的工具 | 单阶段构建保留了工具链 | 是否多阶段、docker history 看层 |
| 安装包哈希校验失败 | 同名包被换内容或缓存损坏 | 私服包来源与锁文件哈希 |
| 依赖名与热门包近似 | 疑似投毒包抢注 | 包名拼写、发布者与下载量 |
| 流水线能拿到生产凭据 | 凭据未按 Job 隔离 | 凭据可见范围与账号权限 |

## 四、五个坑

1. **只升 tag 不升 digest**
   现象：以为锁了版本，上游重推一次 tag 产物就变了。
   原因：tag 指向可变，digest 才固定内容。
   怎么避免：基础镜像与第三方镜像用 `@sha256:` 固定，升级时显式换 digest。

2. **扫描只出报告不做门禁**
   现象：High 漏洞攒到几百个，谁也不敢修，报告没人看。
   原因：缺分级阻断机制。
   怎么避免：新增 High/Critical 阻断合并，存量按季度清偿，漏洞台账可跟踪。

3. **把 SBOM 当合规附件存档**
   现象：组件爆出 0day 时查不到哪些服务受影响。
   原因：SBOM 没有进可检索的清单库。
   怎么避免：SBOM 随构建归档入库，支持按组件名与版本反查服务。

4. **CI 里 curl | bash 装脚本**
   现象：安装脚本来自网络、无校验，以 CI 身份执行。
   原因：外部脚本未经审查就在构建机运行。
   怎么避免：脚本先审入仓，CI 只跑仓内脚本，不直接执行网络内容。

5. **私服只做缓存不做准入**
   现象：投毒包一样被拉进构建。
   原因：代理仓不做白名单或首次引入审计。
   怎么避免：私服配包名白名单，或记录每个包的首次引入与审批。

## 五、检查清单

```
[ ] 基础镜像全部用 digest 固定，注明来源与升级方式
[ ] 语言依赖走锁文件 + 哈希校验，禁止 latest/^/~ 上生产
[ ] 多阶段构建，运行镜像无编译器、包管理器与源码
[ ] 依赖扫描进 CI 门禁，新增 High/Critical 阻断合并
[ ] SBOM 随每次构建归档，可按组件反查受影响服务
[ ] CI Token 按仓库隔离、短有效期、最小权限
[ ] 镜像仓库推送权限只给 CI 机器人，人工只读
[ ] 私服/代理仓开启准入或首次引入审计
[ ] 外部安装脚本先审入仓，不在 CI 执行网络脚本
[ ] 每月巡检基础镜像与关键依赖版本、digest
```
