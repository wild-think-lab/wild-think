---
title: Jenkins 共享库：把 Jenkinsfile 抽成可复用的模块
description: vars/src/resources 目录分工、@Library 版本锁定、全局变量与类的取舍、参数化默认值、JenkinsPipelineUnit 单测与灰度升级风险控制。
date: 2024-09-12
tags: [CI/CD,自动化,工程化]
---

### 起因：八个仓库的 Jenkinsfile 复制粘贴，改个镜像地址要改八处

团队早期每个仓库各写一份 Jenkinsfile，构建步骤大体相同，只是命令和镜像标签不同。一次基础镜像升级，要在八个仓库里逐份改；改漏一个，CI 用的还是旧镜像。共享库解决的就是这种重复：把稳定的流水线骨架抽到独立仓库，各仓库 Jenkinsfile 只留业务参数。

### 目录结构：vars、src、resources 各管什么

```
shared-lib/
├── vars/            # 对外暴露的全局变量，一个文件对应一个 step
│   └── standardPipeline.groovy
├── src/             # 编译期 Groovy 类，放工具类与复杂逻辑
│   └── org/example/Utils.groovy
└── resources/       # 随库分发的静态文件，脚本/模板/配置
    └── scripts/deploy.sh
```

| 目录 | 放什么 | 调用方式 |
| --- | --- | --- |
| vars/ | 流水线步骤、可被 Jenkinsfile 直接调用的函数 | `standardPipeline(...)` |
| src/ | 普通 Groovy 类、纯逻辑工具 | 在 vars 或类里 import 后实例化 |
| resources/ | shell 脚本、配置模板等文件 | `libraryResource('scripts/deploy.sh')` |

vars 下的文件名就是全局步骤名，文件内通常定义一个 `call` 方法；src 里的类不经过脚本绑定，适合放不依赖 Jenkins 上下文的纯逻辑。resources 里的文件随库一起分发，运行时通过 `libraryResource` 读取文本内容；二进制文件不适合放这个目录，按需用制品仓库或对象存储分发。

### @Library 与版本锁定

仓库 Jenkinsfile 顶部声明引用共享库：

```groovy
// 跟随默认分支（在 Jenkins 全局库配置里指定）
@Library('shared-lib') _
// 锁定到标签或分支
@Library('shared-lib@v1.3.0') _
standardPipeline(agent: 'docker', testCmd: 'make test')
```

版本策略上，生产流水线建议锁定标签或 commit，避免共享库主干一次改动让所有仓库同时受影响；开发联调阶段再引用分支。库的默认分支、拉取行为在 Manage Jenkins 的 Global Pipeline Libraries 里配置，是否在构建时拉取以实际配置为准。共享库仓库本身也要走代码评审，合并权限收紧，不能谁都能直接推主干。

### 全局变量还是类：取舍原则

vars 里的 `call` 闭包适合直接编排流水线阶段，能访问 steps、环境变量；逻辑复杂、需要单元测试、不依赖 Jenkins 上下文的部分下沉到 src 的 Groovy 类。

```groovy
// vars/standardPipeline.groovy
def call(Map config = [:]) {
  def agentLabel = config.agent ?: 'docker'
  pipeline {
    agent { label agentLabel }
    options { timeout(time: 30, unit: 'MINUTES') }
    stages {
      stage('Test') {
        steps { sh config.testCmd ?: 'make test' }
      }
    }
  }
}
```

判断标准：一段代码要调 `sh`、`checkout`、`withCredentials` 这类 Jenkins 步骤，放 vars；只是字符串处理、数据校验、计算，放 src。vars 步骤里不要堆复杂分支逻辑，否则既难测又难复用，复杂度下沉到 src 类里处理。

### 参数化与默认值

入口用 Map 收参，每个参数给默认值，调用方只覆盖差异项：

- 必填参数（如仓库名、部署命令）在缺省时直接报错，不要静默跑默认行为。
- 可选参数（agent 标签、超时时间、缓存路径）给安全默认值。
- 参数类型在文档里写清：字符串、闭包还是列表；Groovy 弱类型，传错类型往往到运行阶段才暴露。

共享库改动会影响所有引用方，参数要向后兼容：新增参数给默认值，不要改已有参数的含义或必填性。参数名保持稳定，废弃参数先标注过渡期，再在下一个主版本移除。

### 单元测试：JenkinsPipelineUnit

共享库是代码，也该有测试。JenkinsPipelineUnit 这类框架可以在 JVM 里模拟 Jenkins 上下文，对 vars 步骤和 src 类做单元测试；具体依赖坐标与版本以框架官方仓库 README 为准。

测试重点是分支逻辑：参数缺省走默认命令、必填参数缺失时报错、不同环境走不同阶段。流水线本身的连通性靠 CI 上的真实构建验证，单测不替代集成检查。src 里的纯逻辑类优先测透，这部分不依赖模拟上下文，测试成本最低。

### 灰度升级与风险控制

共享库升级影响面大，发布要分步：

1. 先在一两个非核心仓库试用新版本，观察构建与日志。
2. 确认稳定后再批量切换；保留旧版本标签，出问题能快速回退引用版本。
3. 破坏性改动走新库版本或新步骤名，不要在同名步骤里改语义。
4. 库内变更记录写清改动点，调用方知道为什么要升级。

不要在共享库里塞业务专属逻辑：通用骨架沉淀进库，业务命令通过参数传入；否则库会变成第二个难以维护的大泥球。库的使用方反馈问题要走 issue 或评审记录，避免私下改库影响其他团队。

### 本章要点

- 共享库分 vars（全局步骤）、src（Groovy 类）、resources（静态文件）三层，按是否依赖 Jenkins 上下文分工。
- `@Library` 可锁定标签或 commit，生产流水线不要跟随主干裸奔，库仓库本身也要评审和限权。
- 调 Jenkins 步骤的逻辑放 vars，纯逻辑放 src；入口用 Map 收参并给默认值，参数向后兼容。
- 用 JenkinsPipelineUnit 覆盖分支逻辑，src 纯逻辑优先测透，单测不替代真实构建验证。
- 升级先在少量仓库灰度，保留旧版本可回退；业务专属逻辑不进共享库。
