---
title: 第 28 章 · 部署 AWX 自动化平台
module: 进阶篇
summary: Operator 部署 AWX，建好项目、清单、凭据与作业模板，跑通调度并备份。
minutes: 45
---

## 一、先弄懂它是什么

把 AWX 想成运维团队的调度室：playbook 是作业指导书（存在 Git 仓库），Inventory 是当班机组名单，Credential 是门禁钥匙（加密保管），Job Template 是把指导书、名单、钥匙拼成的一张派工单；每次派工的执行过程与结果都在调度室留档，还能按钟点自动派工。

一句话定义：AWX 是 Ansible 的运行平台，把 playbook、主机清单、凭据集中托管，把每次执行变成可审计、可定时的作业。边界：本章讲 Operator 方式部署、四类核心对象、模板与调度、幂等写法，不讲 AWX 企业版 Galaxy 订阅、集群多副本扩容与外部 LDAP 集成。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| Operator | 打包了应用部署、升级、恢复逻辑的控制器，按自定义资源 CR 管理 AWX 实例 |
| Project | 指向 Git 仓库的 playbook 集合，模板从这里挑剧本；不要直接改服务器上的副本 |
| Inventory | 主机清单，支持分组与组变量，定义作业要触达哪些机器 |
| Credential | 凭据对象，SSH 私钥、密码或 Vault 密码加密存储，按角色授权使用 |
| Job Template | 把 Project、Inventory、Credential 与 playbook 拼成的一次可执行作业定义 |
| Schedule | 作业定时规则，按周期自动触发模板，替代人工点执行 |
| EE 执行容器 | 装着 ansible、依赖与集合的镜像，作业在其中运行，保证执行环境可复现 |
| 幂等 | 同一个 playbook 跑多次结果一致；用声明式模块而不是裸 shell 命令来达成 |
| 角色 Role | 资源上的授权集合，能执行作业不代表能查看凭据内容 |

## 二、动手：用 Operator 拉起 AWX 并跑通第一条作业

**Step 1｜确认前提：集群就绪、Operator 清单在本机**

为什么：AWX Operator 依赖 Kubernetes 或兼容集群；先确认节点就绪、命名空间建好，Operator 安装清单已在本机下载，不从外部地址拉取。

```bash
kubectl get nodes
# 预期：节点状态 Ready，版本与 Operator 要求兼容
kubectl create namespace awx --dry-run=client -o yaml | kubectl apply -f -
# 预期：awx 命名空间创建成功
```

偏差排查：节点 NotReady，先查容器运行时与网络插件；kubectl 连不上，先核对 kubeconfig 指向。

**Step 2｜安装 Operator，声明 AWX 实例并配持久化**

为什么：Operator 先装在集群里，再用 AWX 自定义资源描述实例；`awx.ansible.com/v1beta1` 是自定义资源的 API 组与版本号，不是访问网址。数据库与任务数据必须挂持久卷，否则 Pod 重建后作业历史与配置丢失。安装清单在本机已下载，按官方清单顺序 apply。

```bash
# Operator 清单本机已下载到 ./awx-operator/ 目录，按命名空间与 CRD 顺序安装
kubectl apply -f ./awx-operator/
kubectl get pods -n awx
# 预期：awx-operator Pod 运行，状态 Running
```

```yaml
# awx.yml
apiVersion: awx.ansible.com/v1beta1
kind: AWX
metadata:
  name: awx
  namespace: awx
spec:
  service_type: clusterip
  ingress_type: none
  persistent_volumes:
    - capacity: 20Gi
      storage_class: local
      name: awx-postgres-volume
    - capacity: 20Gi
      storage_class: local
      name: awx-projects-volume
```

```bash
kubectl apply -f awx.yml
kubectl get pods -n awx -w
# 预期：awx 主 Pod、任务 Pod 与 PostgreSQL Pod 依次 Running；首次拉起耗时较长
```

偏差排查：Pod 一直 Pending，先看 PVC 是否绑定、存储类是否存在；镜像拉取失败，核对仓库地址与节点受信配置。

**Step 3｜登录平台，建 Credential、Inventory 与 Project**

为什么：三件套是作业的输入；凭据加密存储不进 playbook，清单分组管理主机，Project 从 Git 拉剧本。先建好这三样，模板才有东西可拼。

```bash
# 取初始 admin 密码
kubectl get secret awx-admin-password -n awx -o jsonpath='{.data.password}' | base64 -d
# 预期：输出初始密码，浏览器经入口地址登录后立即改密
```

```text
# 平台操作路径
# 1. Credential：新建机器凭据，类型 Machine，填 SSH 用户与私钥或密码
# 2. Inventory：新建清单 app，在里面加入目标主机组与主机变量
# 3. Project：指向内部 Git 仓库的 playbook 目录，更新方式选手动或定时同步
```

偏差排查：Project 同步失败，先核对仓库地址、凭据与分支；Inventory 主机连不通，检查主机名解析、SSH 端口与 `ansible_python_interpreter` 变量。

**Step 4｜建 Job Template 与 Schedule，用幂等 playbook 跑一次**

为什么：一个模板对应一类作业，不要把条件分支全塞一个模板；Schedule 让该定时的作业自动跑，平台才不退回人工点按。playbook 用声明式模块保证幂等，重复执行结果一致。

```yaml
# Git 仓库中的 playbook：逐台滚动重启 app 服务
- hosts: app
  serial: 1
  tasks:
    - name: 停止服务
      systemd:
        name: app
        state: stopped
    - name: 等待健康检查通过
      uri:
        url: "http://127.0.0.1:8080/healthz"
        status_code: 200
      retries: 10
      delay: 3
    - name: 启动服务
      systemd:
        name: app
        state: started
```

```text
# 平台操作路径
# 1. Job Template：选 Project、Inventory、Credential 与上面的 playbook
# 2. 串行策略保持 serial: 1，失败即停；必要时勾选 privilege 选项按最小权限开
# 3. Schedule：为模板新建周期规则，如每 30min 跑一次，记录触发时间
```

偏差排查：作业一直等待执行，看任务 Pod 副本与队列；模块报缺依赖，检查 EE 镜像是否包含所需集合；并发被目标机限流，调小 forks 或分批 serial。

**Step 5｜端到端验收、回滚与备份**

为什么：验收要真跑一条作业并在日志里看到成功；备份覆盖平台数据库、项目仓库与凭据配置；回滚靠数据库还原与实例重建，凭据轮换后要同步更新平台。

端到端验收：

```bash
# 在平台点执行模板，或等 Schedule 触发；作业状态从 Pending 变 Successful
# 预期：作业详情里能看到每台主机的 changed/failed 统计，日志可追溯到哪台机、什么结果
```

备份与回滚：

```bash
# 1. 导出 AWX 内置 PostgreSQL 数据库（含清单、模板、凭据加密材料、作业历史）
# 2. 备份 Project 对应的 Git 仓库与 EE 镜像清单
# 3. 备份 awx.yml 与 Operator 安装清单
sudo tar -czf awx-config-日期.tar.gz ./awx.yml ./awx-operator/
# 预期：备份目录有数据库导出、仓库与镜像清单、配置包三件套
```

回滚：实例损坏或升级失败时，先保留 PVC，删除 AWX CR 并按同版本 Operator 重建，再还原数据库导出；凭据丢失无法从配置反推明文，必须依赖数据库备份恢复。回滚后重新登录，核对清单、模板与 Schedule 仍在，再跑一条测试作业。

偏差排查：恢复后凭据解不开，多半数据库备份不完整；Project 内容与 Git 不一致，触发一次 Project 同步即可，不要直接改平台上的文件副本。

## 三、判据表

这张表左边是屏幕上真实会出现的现象，中间是最可能的根因，右边是先敲的命令或先查的检查点。

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| AWX Pod 一直 Pending | PVC 未绑定或存储类不存在 | `kubectl get pvc -n awx`，核对 storage_class 与可用卷 |
| Project 同步失败 | 仓库地址、凭据或分支写错 | Project 同步日志看报错，核对 Git 凭据与分支名 |
| 作业连不上目标主机 | 主机名解析失败，或 SSH 用户无权限 | Inventory 变量核对地址与用户，检查 `ansible_python_interpreter` |
| 作业报缺模块或集合 | EE 镜像没装对应依赖 | 核对 EE 镜像内容，必要时换含所需集合的执行容器 |
| Schedule 到点不触发 | 模板被禁用，或时区/周期规则配错 | 模板开关与 Schedule 详情，核对平台时区与规则表达式 |
| 作业重复执行仍报 changed | playbook 用裸 shell 而非声明式模块 | 检查任务是否应换成 systemd、copy、template 等幂等模块 |
| 恢复后凭据不可用 | 数据库备份不完整，加密材料丢失 | 核对数据库导出是否覆盖 awx 相关库，凭据只能从备份恢复 |

## 四、五个坑

1. **playbook 直接改生产服务器文件**：嫌 Project 同步慢，登录目标机手改剧本。后果是 Git 与平台副本分叉，下次同步覆盖手工改动，故障无记录；剧本一律走 Git，Project 只做拉取与同步。
2. **凭据权限不分级**：把全网 SSH 私钥挂给所有成员。后果是普通执行者也能对任意机器操作，等于丢掉平台的权限边界；凭据按团队与角色授权，能执行作业不等于能查看凭据内容。
3. **高危作业没有审批与分批**：删库、重启网关这类模板也能一键直接跑。后果是误触即影响生产；高危模板应加审批流程，配 `serial` 逐台执行与失败即停，先在小范围验证。
4. **只靠人工触发不建 Schedule**：平台装完还是有人到点手动点执行。后果是漏跑、忘跑，平台退回手工；周期性作业必须建 Schedule，告警与作业历史留在平台侧。
5. **执行日志不保留、不备份数据库**：作业跑完就清历史，数据库也没导出。后果是出事查不到是哪次作业、哪台机引起的；作业历史与配置依赖数据库持久化，必须定期导出并做过一次还原演练。

## 五、检查清单

```text
[ ] Operator 与 AWX 实例 Pod 全部 Running，PostgreSQL 与项目卷已持久化绑定
[ ] 初始密码已改，Credential 加密存储，未把私钥密码写进 playbook 或 Git
[ ] Inventory 分组与主机变量正确，Project 能从内部 Git 同步成功
[ ] Job Template 绑定三件套，playbook 用声明式模块，重复执行结果一致
[ ] 周期性作业已建 Schedule，触发时间与平台时区核对过
[ ] 端到端验过：作业状态 Successful，日志可追溯主机、changed 与 failed 统计
[ ] 备份含数据库导出、Git 仓库与 EE 镜像清单、awx.yml 配置包
[ ] 知道回滚路径：保留 PVC 删除 CR 按同版本重建，再还原数据库并跑测试作业
```
