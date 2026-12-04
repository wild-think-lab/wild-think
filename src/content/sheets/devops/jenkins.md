---
title: Jenkins 速查
summary: 流水线语法、常用 step、凭据与 agent 配置、排错要点，以及 Jenkins 慢的四个原因。
group: 交付与自动化
order: 1
tags: [jenkins, ci, 流水线]
---

### 架构与流水线骨架

```
Jenkins Controller（调度、UI、配置）
  ├── Agent（执行机，按 label 匹配）
  └── 凭据（Credentials Store）
```

```bash
/var/lib/jenkins                # JENKINS_HOME 常见路径
config.xml                      # 全局配置
jobs/<name>/config.xml          # 任务配置
credentials.xml                 # 凭据（加密）
plugins/                        # 插件
```

```groovy
pipeline {
  agent { label 'docker' }

  options {
    timeout(time: 20, unit: 'MINUTES')
    timestamps()
    buildDiscarder(logRotator(numToKeepStr: '30'))
    disableConcurrentBuilds()
  }

  environment {
    IMAGE = "registry.example.com/app"
    TAG = "${env.GIT_COMMIT.take(7)}"
  }

  stages {
    stage('Checkout') { steps { checkout scm } }
    stage('Lint')     { steps { sh 'make lint' } }
    stage('Test') {
      steps { sh 'make test' }
      post { always { junit 'reports/**/*.xml' } }
    }
    stage('Build Image') {
      steps { sh "docker build -t $IMAGE:$TAG . && docker push $IMAGE:$TAG" }
    }
    stage('Deploy') {
      when { branch 'main' }
      input { message "部署到生产?"; ok "确认" }
      steps {
        withCredentials([sshUserPrivateKey(credentialsId: 'deploy-key',
                                           keyFileVariable: 'KEY')]) {
          sh 'ssh -i "$KEY" deploy@prod "cd /srv && ./deploy.sh"'
        }
      }
    }
  }

  post {
    success { echo "构建成功 ${env.BUILD_URL}" }
    failure { echo "构建失败 ${env.BUILD_URL}" }
    always { cleanWs() }
  }
}
```

### 常用 step 与凭据

```groovy
sh 'make build'
sh script: 'echo $X', returnStdout: true

archiveArtifacts artifacts: 'dist/**', fingerprint: true
junit '**/TEST-*.xml'

// 用户名密码凭据注入环境变量，日志自动打码
withCredentials([usernamePassword(credentialsId: 'docker-hub',
                                  usernameVariable: 'U', passwordVariable: 'P')]) {
  sh 'echo $P | docker login -u $U --password-stdin'
}

// 参数、并行、重试
parameters {
  string(name: 'BRANCH', defaultValue: 'main')
  choice(name: 'ENV', choices: ['dev', 'staging', 'prod'])
}
stage('Tests') {
  parallel {
    stage('unit') { steps { sh 'make test-unit' } }
    stage('integration') { steps { sh 'make test-integration' } }
  }
}
retry(3) { sh './flaky.sh' }
```

| 凭据类型 | 用途 |
| --- | --- |
| Secret text | token、密码字符串 |
| Username with password | 基础认证 |
| SSH Username with private key | SSH 部署 |
| Secret file | kubeconfig、证书 |
| Certificate | PKCS#12 |

安全要点：不在 Groovy 字符串里拼接密码（会显示在日志）；用 `withCredentials` 注入环境变量；凭据定期轮换。

### agent 配置

```groovy
agent any
agent { label 'linux && docker' }

// 单 stage 指定执行机
stage('Build') { agent { label 'builder' }; steps { /* ... */ } }

// 容器内执行
agent {
  docker { image 'golang:1.21'; args '-v /var/run/docker.sock:/var/run/docker.sock'; reuseNode true }
}

// Kubernetes 动态 agent：每个构建起一个 Pod，用完就删
agent {
  kubernetes {
    yaml '''
      spec:
        containers:
        - name: build
          image: golang:1.21
          command: [sleep]
          tty: true
    '''
  }
}
```

### 常用组合

```groovy
// ① 排查"慢"：先看排队时间还是构建时间，再查依赖缓存、controller 负载、历史构建
// ② 失败定位：No such DSL method 查插件；NotSerializableException 加 @NonCPS；凭据 ID 核对作用域
@NonCPS
def parseJson(String s) { new groovy.json.JsonSlurper().parseText(s) }
```

```bash
# ③ 备份：整目录停服打包；配置备份要带上 secret.key，否则凭据不可用
systemctl stop jenkins
tar czf jenkins-backup.tar.gz /var/lib/jenkins
systemctl start jenkins
tar czf cfg.tar.gz /var/lib/jenkins/{config.xml,jobs,credentials.xml,users}
```

### 输出怎么读

- **Executor 与 Agent**：Agent 是执行机节点，Executor 是节点上的并发槽位；一台 agent 可配多个 executor。排队是等 executor 空闲，不是等新机器。
- **Pending 队列**：任务一直 `Pending` 说明没有匹配 label 的空闲 agent；先核对 label 表达式与在线节点。
- **`NotSerializableException`**：流水线 CPS 序列化要求，在 `@NonCPS` 方法里用不可序列化对象（如 JsonSlurper）即可，别在主线程直接持有。
- **日志打码**：`withCredentials` 注入的变量在日志里显示为 `****`；若密码出现在明文日志，说明是在 Groovy 字符串里拼了凭据。
- **构建历史拖慢 UI**：默认保留全部构建，磁盘涨且页面卡；用 `buildDiscarder` 限制保留条数与产物数。

### 触发与共享库

```
GitHub/GitLab → Jenkins：装 Git/GitHub 插件，任务勾 hook 触发，仓库配 webhook
内网收不到公网 webhook：走带鉴权的反代，或用 pollSCM 轮询（延迟约 1 分钟）
```

```groovy
// 共享库：把标准流程固化成 vars/*.groovy，各项目复用
@Library('my-shared-lib') _
buildImage(image: 'app', tag: env.GIT_COMMIT.take(7))
```

### 判据表

| 现象 | 先看什么 | 结论 |
| --- | --- | --- |
| 任务一直排队 | 队列与 agent label | 无匹配空闲 executor，不是构建本身慢 |
| 命令退出码 1 | 步骤前面的输出 | 脚本失败，先看具体报错再谈重试 |
| 凭据找不到 | credentialsId 与作用域 | ID 拼错或凭据限定了别的范围 |
| 构建占满 controller | 内置节点上的步骤 | 构建必须下放到 agent，controller 只调度 |
| 依赖每次重装 | workspace/缓存卷 | 挂缓存卷或 `reuseNode`，别每次全新拉依赖 |

### 五个坑

1. **Controller 上跑构建**：内置节点执行重步骤会让 UI 与调度一起卡；Controller 只做调度，构建一律走 agent。
2. **executor 与 agent 混淆**：扩容要分清是加执行机（agent）还是加并发槽（executor）；单 agent 多 executor 能提并发，但受机器资源上限约束。
3. **Groovy 拼凭据进日志**：把密码写进字符串会被记录到构建日志；必须用 `withCredentials` 注入，且定期轮换泄露风险高的凭据。
4. **备份漏 `secret.key`**：`credentials.xml` 里的密文依赖 `$JENKINS_HOME/secret.key`，只备凭据文件不带密钥，恢复后凭据全部不可用。
5. **`@NonCPS` 用错位置**：不可序列化对象只在 `@NonCPS` 方法内使用；在流水线主线程直接持有会抛 `NotSerializableException`，不要靠关序列化校验绕过。
