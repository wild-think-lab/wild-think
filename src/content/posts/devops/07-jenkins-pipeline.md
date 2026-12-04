---
title: Jenkins 流水线：把 Jenkinsfile 写成别人能接手的样子
description: 声明式流水线骨架与阶段拆分、凭据绑定、收尾清理通知、并行任务与资源锁，以及外置脚本和共享库的判断。
date: 2022-11-16
tags: [CI/CD,DevOps,工具]
---

### 起因：流水线复制粘贴八份，改一处要动八处

多个仓库各存一份 Jenkinsfile，构建、测试、推送、发布步骤几乎一样，改个镜像地址或通知方式要逐个文件改，新人接手还分不清哪段是通用流程、哪段是项目特有逻辑。要把流水线写成别人能接手的样子，骨架要清晰、阶段职责单一、凭据不外泄、失败可定位；通用能力逐步外置，项目流程留在流水线里。共享库内部写法另由专题展开。

### 声明式 pipeline 骨架：agent、stage、when 拆分

一条可维护的声明式流水线从 `pipeline` 块开始，顶层配置 agent、options、parameters、environment，再用 stages 组织阶段。agent 限定执行节点标签，options 设超时、日志保留与并发限制；每个 stage 只承担一类动作，例如检出、构建、测试、打包、部署。`when` 控制阶段是否执行，配合 `beforeAgent true` 先判断条件再分配 executor，避免跳过的阶段也占用构建节点。

```groovy
pipeline {
  agent { label 'docker && linux' }
  options {
    timestamps()
    timeout(time: 30, unit: 'MINUTES')
    disableConcurrentBuilds()
  }
  environment {
    IMAGE = "registry.example.com/order-svc"
    TAG = "${env.GIT_COMMIT.take(7)}"
  }
  stages {
    stage('Checkout') { steps { checkout scm } }
    stage('Build') { steps { sh 'make build' } }
    stage('Test') {
      when { expression { !params.SKIP_TEST } }
      steps { sh 'make test-unit' }
    }
    stage('Deploy') {
      when { beforeAgent true; expression { params.ENV != 'dev' } }
      steps { sh "./deploy.sh ${params.ENV} ${TAG}" }
    }
  }
}
```

阶段命名要能从日志看出在做什么，步骤过厚就继续拆。镜像标签用 commit sha 而不是 latest，便于追溯到具体构建；同一分支禁止并发构建，避免两次发布互相覆盖。超时必须设置，否则卡住的步骤会长期占着 executor。

### environment 与凭据绑定 withCredentials

environment 放可公开的派生变量，如镜像名、标签、路径；密码、令牌、密钥不能写进 parameters 或明文环境变量。凭据存在 Jenkins 凭据库，通过 `withCredentials` 绑定到变量，只在块内可见，块外不留痕迹。日志中凭据值会被打码，但在双引号里拼接进其他字符串时有泄漏风险，优先用单引号脚本加 shell 变量传递。

```groovy
withCredentials([usernamePassword(
  credentialsId: 'registry',
  usernameVariable: 'RU',
  passwordVariable: 'RP'
)]) {
  sh '''
    echo "$RP" | docker login registry.example.com -u "$RU" --password-stdin
    docker build -t "$IMAGE:$TAG" .
    docker push "$IMAGE:$TAG"
  '''
}
```

```groovy
withCredentials([string(credentialsId: 'sonar-token', variable: 'SONAR_TOKEN')]) {
  sh 'sonar-scanner -Dsonar.login=$SONAR_TOKEN'
}
```

凭据 ID 在配置里引用，不把密钥提交进 Git。轮换凭据时只改凭据库，流水线代码不动；调试日志里发现明文输出，先排查是否在双引号字符串中拼接了敏感变量。

### post 段做清理与通知

`post` 段按构建结果执行收尾动作：`success`、`failure`、`always` 分别处理成功通知、失败通知与无条件清理。`always` 里清理 workspace，避免构建节点磁盘被历史工作区逐步填满；失败时先保留日志与产物，再做清理，不能一刀切删掉排障材料。构建结果推送到即时消息或邮件，带构建号与链接。

```groovy
post {
  success { sh './notify.sh success' }
  failure {
    archiveArtifacts artifacts: 'build-failure.log', allowEmptyArchive: true
    sh './notify.sh failure'
  }
  always { cleanWs(deleteDirs: true, notFailBuild: true) }
}
```

失败归档的日志与产物用于定位问题；清理策略保留缓存目录与必要产物，`cleanWs` 可配置排除项。通知内容说明阶段、分支、结果与链接，不只发一句"失败"。阶段计时纳入可观测，找出真正瓶颈而不是凭感觉优化。

### parallel 并行与资源锁冲突

可独立的测试阶段用 `parallel` 并行执行，缩短流水线时长；共享同一测试环境、数据库或部署资源的阶段不能简单并行，否则两个构建互相踩数据。这类场景用 `lock` 独占资源，限制同时进入集成环境的构建数量，必要时设置排队等待。

```groovy
stage('Integration') {
  options { lock resource: 'integration-env', quantity: 1 }
  steps { sh './run-integration.sh' }
}
```

| 环节 | 写法要点 | 常见坑 |
| --- | --- | --- |
| agent 与 stage | 按标签选节点，阶段职责单一 | 跳过阶段仍占 executor，步骤堆在一个 stage |
| 凭据 | withCredentials 块内绑定，用单引号传参 | 明文写密钥，双引号拼接导致日志泄漏 |
| post 收尾 | 失败先归档再清理，结果推送通知 | 无差别 cleanWs 删掉排障日志与产物 |
| parallel 与 lock | 独立任务并行，共享环境加锁 | 不加锁导致集成测试互相踩数据 |
| 缓存 | 依赖缓存放 workspace 并配置排除清理 | 每次从零拉依赖，构建越来越慢 |

并行拆分前确认各阶段无共享状态；资源锁等待时间也要纳入超时考虑，避免流水线卡在排队。

### 逻辑外置到脚本与共享库的判断

外置的判断标准是复用广度与稳定性。多项目一致的构建推送、通知打点、环境部署固定流程适合抽到外部脚本或共享库；单个项目特有的分支逻辑、临时例外留在 Jenkinsfile 里。共享库提供能力，流水线描述流程，不要把整条流水线塞进一个通用调用方法，否则改一处影响所有项目，流水线反而变成不可读的黑盒。

```groovy
// vars/buildImage.groovy
def call(String image, String tag) {
  sh """
    docker build -t ${image}:${tag} .
    docker push ${image}:${tag}
  """
}
```

外置前先观察重复出现的步骤是否稳定：频繁变动的项目逻辑过早抽象，后续每次调整都要改库；横切且稳定的动作再沉淀。脚本与库自身要有测试与版本锁定，升级灰度推进。Jenkinsfile 保留业务流程骨架，让人能顺着 stage 读懂整条发布链路。

### 本章要点

- 声明式骨架分清 agent、options、environment 与 stages，阶段单一职责，when 先判断再分配节点。
- 凭据只在 withCredentials 块内可见，用单引号与 shell 变量传递，不把密钥写进 Git。
- post 按结果做通知与清理，失败先归档日志产物，always 清理 workspace 并保留缓存。
- 独立测试阶段并行，共享集成环境用 lock 独占，避免构建互相踩数据。
- 稳定横切逻辑外置到脚本或共享库，项目特有流程留在流水线，库提供能力、流程描述业务。
