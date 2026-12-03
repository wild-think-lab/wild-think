---
title: GitLab CI 流水线实验：从 commit 到镜像进仓库
description: 一次 push 跑通构建、测试、扫描、推送四阶段，验证依赖关系、缓存制品、规则与镜像推送及重试超时配置。
date: 2025-07-04
tags: [实验,CI/CD,构建]
---

### 目标：一次 push 跑完 build、test、scan、push 四个阶段

这个实验在一个示例服务仓库里配出一条完整流水线：提交代码后自动编译构建、跑测试、做镜像安全扫描，最后把镜像推送到镜像仓库。通过判据是一次 `git push` 触发的流水线四个阶段顺序跑通，scan 发现高危漏洞时任务失败且不进入 push 阶段；依赖关系清晰，改动一个阶段能看出谁被牵动。通用流水线模板与常见报错另文整理，这里按实验步骤把配置项和行为逐个验证清楚。GitLab CI 的字段语义以对应版本官方文档和 CI 配置参考为准。

### 环境与 runner executor 选择

实验需要一个已注册的 GitLab Runner。executor 决定任务在什么环境里执行：`shell` 直接跑在 runner 主机上，简单但环境脏、依赖要提前装好；`docker` 每次任务起一个干净容器，按镜像声明依赖，隔离性好，是实验和生产最常用的方式；`docker-compose` 适合需要多服务联调的集成测试。本实验选 `docker` executor，构建与测试在声明的镜像里完成，镜像推送阶段再登录私有 registry。先确认 runner 在线、标签与流水线 `tags` 匹配，否则任务一直挂在 pending。

```bash
# 查看 runner 注册状态与标签（runner 主机上执行）
gitlab-runner list
gitlab-runner verify
```

### stage 与 needs：阶段顺序和显式依赖

`.gitlab-ci.yml` 里 `stages` 定义阶段顺序，同名 `stage` 的作业默认按阶段排队，前一阶段全部成功才进下一阶段。`needs` 则是显式声明依赖：作业可以不等整个阶段结束，只在指定作业完成后启动，适合缩短流水线。实验先按隐式阶段依赖写 build → test → scan → push，跑通后再把某个作业改成 `needs:` 直连前置作业，对比流水线总时长。依赖关系要表达清楚：push 只依赖 scan 通过，scan 依赖 test，test 依赖 build，避免出现绕过扫描直接推镜像的路径。

### cache 与 artifacts 的区别，rules 替代 only/except

`cache` 用于加速重复构建：把依赖目录（如 `node_modules`、`.m2`）缓存下来，跨作业甚至跨流水线复用，内容不保证可持久，主要省下载和安装时间。`artifacts` 是作业产物归档：把构建出的二进制、测试报告、扫描结果打包传给后续作业，是流水线里要流转的交付物。两者不要混用：依赖用 cache，产物用 artifacts。

触发规则上，`only/except` 是早期写法，新项目用 `rules`：按分支、标签、变更文件、流水线变量决定作业是否执行、何时手动执行。实验给 push 阶段加规则：只在主干分支打标签时推送正式镜像，其他分支只构建不推送。

### 镜像构建、registry 登录与失败重试超时

镜像推送阶段先登录 registry，再 `docker build` 并 `docker push`。registry 的地址、账号密码不写明文，通过 CI/CD 变量注入，密码型变量在日志里被遮蔽。作业可配 `retry` 应对网络抖动等偶发失败，`timeout` 限制单作业最长运行时间，防止卡死任务占住 runner。扫描阶段要把高危结果判为失败：任务退出码非零即阻断后续 push。

```yaml
stages:
  - build
  - test
  - scan
  - push

build:
  stage: build
  image: golang:1.22
  script:
    - go build -o app ./cmd/server
  artifacts:
    paths: [app]
  cache:
    paths: [.go-cache]

test:
  stage: test
  image: golang:1.22
  needs: [build]
  script:
    - go test ./...
  retry: 2

scan:
  stage: scan
  image: aquasec/trivy:latest
  needs: [build]
  script:
    - trivy image --exit-code 1 --severity HIGH,CRITICAL app-image:local
  timeout: 10m

push:
  stage: push
  image: docker:24
  needs: [scan]
  rules:
    - if: '$CI_COMMIT_BRANCH == "main"'
  script:
    - docker login -u "$REGISTRY_USER" -p "$REGISTRY_PASS" registry.example.com
    - docker build -t registry.example.com/wild/app:$CI_COMMIT_SHORT_SHA .
    - docker push registry.example.com/wild/app:$CI_COMMIT_SHORT_SHA
```

### 实验记录：一次完整跑通与一处失败回滚

第一轮在主干 push，四阶段依次变绿，镜像出现在 registry 仓库，标签为提交短 SHA。第二轮故意在代码里引入一个依赖已知高危漏洞，scan 阶段按退出码失败，push 被跳过，流水线状态为 failed，符合阻断预期。回滚时确认失败产物没有被推送到正式仓库；分支流水线只跑到 build/test，push 规则未命中。实验记录每阶段耗时、runner 执行环境、缓存命中与否，作为后续优化并行度和缓存策略的基线。

| 概念 | 作用 | 常见误用 |
| --- | --- | --- |
| stage | 定义阶段顺序，同阶段作业排队 | 把有依赖的作业放进同一阶段，绕过前置校验 |
| needs | 显式声明前置作业，提前启动 | 依赖写错导致未构建就跑测试，或漏声明产物依赖 |
| cache | 复用依赖目录，加速重复构建 | 把要交付的构建产物放进 cache，结果不可靠 |
| artifacts | 归档产物传给后续作业 | 上传不必要的大文件，拖慢制品传递 |
| rules | 按分支、标签、变量控制执行 | 仍用 only/except 堆叠复杂条件，可读性差 |
| retry / timeout | 偶发失败重试与作业时限 | 对必然失败的任务反复重试，超时不设上限占住 runner |

### 本章要点

- 流水线按 build、test、scan、push 串联，push 必须在 scan 通过后执行，阻断高危镜像出仓库
- `needs` 是显式依赖，可缩短流水线；隐式 stage 依赖保证整阶段通过后再进下一阶段
- cache 存可重建的依赖，artifacts 存要流转的产物，两者用途不可互换
- 触发条件用 `rules` 按分支、标签、变量判断，凭证走 CI/CD 变量不写明文
- 偶发失败用 `retry` 兜底，单作业配 `timeout` 防卡死；扫描高危以非零退出码阻断后续阶段
