---
title: 第 28 章 · 部署 AWX 自动化平台
module: 进阶篇
summary: Operator 部署 AWX，建好项目、清单、凭据与作业模板，跑通调度并备份。
minutes: 45
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **系统**：Rocky Linux 9 / Ubuntu 22.04 及以上，能 `sudo`
- **网络**：能访问软件源（内网源也行）
- **前置章节**：第 2 章（弄一台能随便折腾的机器）、第 6 章（软件包管理）

**两条路线，任选一条**：

- **路线 A（推荐，本章按这条写）**：裸机或虚拟机，用 `dnf`/`apt` 直接装服务，`systemctl` 管理。
- **路线 B（用容器练）**：先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker，用 `docker run` 起同样的服务。**注意：容器里没有 systemd**，凡是 `systemctl` 的步骤要改成 `docker run`/`docker restart`，本章会逐处标注。

> 不会 Docker 不影响学习：路线 A 是主线，路线 B 只是给已有 Docker 的人省事。

## 一、先弄懂它是什么

把 AWX 想成运维调度室：playbook 是作业指导书，存在 Git；Inventory 是当班机组名单；Credential 是加密保管的门禁钥匙；Job Template 是把指导书、名单、钥匙拼成的派工单。每次派工的过程与结果都留档，还能按钟点自动派工。

一句话定义：AWX 是 Ansible 的运行平台，把 playbook、主机清单、凭据集中托管，把每次执行变成可审计、可定时的作业。边界：本章讲 Operator 部署、四类核心对象、模板与调度、幂等写法，不讲企业版订阅、多副本扩容与外部 LDAP 集成。

### 容器化部署与 Operator 取舍

AWX 由 Web、任务执行、数据库等组件组成，裸机逐个装要维护依赖与版本耦合，生产上常见两条路：官方容器化清单打包镜像拉起；awx-operator 把安装、升级、恢复写成控制器，用一条 AWX 自定义资源描述实例。差别在后续维护：清单路径要自己跟踪版本与组件顺序，Operator 路径升级改 CR 字段或镜像版本即可。小规模验证可用清单快速拉起，长期运行、要做版本演进的环境优先 Operator。

### 四类核心对象怎么拼出一次作业

Project 指向 Git 仓库里的 playbook 集合，模板从这里挑剧本，不要直接改服务器副本。Inventory 是主机清单，支持分组与组变量，定义作业触达哪些机器。Credential 是 SSH 私钥、密码或 Vault 密码，加密存储、按角色授权。Job Template 把四者与 playbook 路径拼成一次可执行的作业定义。缺项目没有剧本，缺清单不知道打哪，缺凭据连不上机，缺模板就只是零散配置。Schedule 挂在模板上按周期触发。

### 凭据与角色的授权边界

凭据在平台侧加密保存，明文不进 playbook、不进 Git。授权按团队与角色切分：能执行作业不代表能查看凭据内容。把全网私钥挂给所有成员等于丢掉权限边界；凭据按用途分组，机器、SCM、云凭据分开授权。轮换私钥或密码后要在对应凭据里更新，旧凭据及时失效，避免遗留可登录的钥匙。

### 执行环境 EE 与幂等写法

EE 是装着 ansible、依赖与集合的镜像，作业在其中运行，保证执行环境可复现。playbook 用到的模块、集合、Python 依赖都要在 EE 里有对应版本，否则跑到一半报缺模块。playbook 要写成幂等：跑多次结果一致，用声明式模块（systemd、copy、template、uri）而不是裸 shell。裸 shell 每次执行都可能产生 changed，也难判断真实状态；声明式模块先比对期望与现状，一致就不动，不一致才改。

### 调度触发与作业历史留档

周期性作业必须建 Schedule，到点自动跑，平台才不会退回人工点按。Schedule 要核对平台时区与周期规则，模板被禁用时调度不触发。每次作业从 Pending 到 Running 再到 Successful 或 Failed，详情保留每台主机的 changed、failed 统计与完整日志，出事能追溯到哪次作业、哪台机、什么结果。作业历史与配置都落在平台数据库，只清界面不导出等于没有留档。

### 备份、升级与回滚边界

备份要覆盖内置 PostgreSQL 数据库（清单、模板、凭据材料、历史）、Project 的 Git 仓库、EE 镜像清单与配置文件。升级前先完整备份并确认能还原；实例损坏或升级失败时，先保留 PVC，删除 CR 按同版本重建，再还原数据库导出。凭据丢失无法从配置反推明文，只能靠备份恢复。回滚后核对清单、模板与 Schedule 仍在，再跑测试作业。

## 二、动手：用 Operator 拉起 AWX 并跑通第一条作业

1. 确认集群前提与命名空间：

Operator 依赖 Kubernetes 或兼容集群；先确认节点就绪、命名空间建好，Operator 清单已在本机下载。

```bash
kubectl get nodes
# 预期：节点 Ready，版本与 Operator 要求兼容
kubectl create namespace awx --dry-run=client -o yaml | kubectl apply -f -
```

节点 NotReady 先查容器运行时与网络插件；kubectl 连不上先核对 kubeconfig 指向。

2. 安装 Operator，声明 AWX 实例并配持久化：

Operator 先装进集群，再用 AWX 自定义资源描述实例；`awx.ansible.com/v1beta1` 是 CR 的 API 组与版本号，不是网址。数据库与任务数据必须挂持久卷，否则 Pod 重建后历史与配置丢失。

```bash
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
# 预期：主 Pod、任务 Pod 与 PostgreSQL Pod 依次 Running
```

Pod 一直 Pending，先看 PVC 是否绑定、存储类是否存在；镜像拉取失败，核对仓库地址与节点受信配置。

3. 登录平台，建 Credential、Inventory 与 Project：

三件套是作业输入；凭据加密存储，清单分组管理主机，Project 从 Git 拉剧本。

```bash
kubectl get secret awx-admin-password -n awx -o jsonpath='{.data.password}' | base64 -d
# 预期：输出初始密码，登录后立即改密
```

```text
# 平台操作路径：Credential 建机器凭据；Inventory 建清单分组；Project 指向内部 Git 仓库
```

Project 同步失败先核对仓库地址、凭据与分支；主机连不通检查解析、SSH 端口与解释器变量。

4. 建 Job Template 与 Schedule，跑幂等 playbook：

一个模板对应一类作业；Schedule 让周期性作业自动跑。playbook 用声明式模块保证幂等。

```yaml
# Git 仓库中的 playbook：逐台滚动重启 app 服务
- hosts: app
  serial: 1
  tasks:
    - name: 停止服务
      systemd: { name: app, state: stopped }
    - name: 等待健康检查通过
      uri:
        url: "http://127.0.0.1:8080/healthz"
        status_code: 200
      retries: 10
      delay: 3
    - name: 启动服务
      systemd: { name: app, state: started }
```

```text
# 平台操作路径：Template 绑定三件套与 playbook；Schedule 建周期规则，如每 30min 一次
```

作业等待执行看任务 Pod 副本与队列；缺依赖检查 EE 镜像集合；并发被限流调小 forks。

5. 端到端验收、回滚与备份：

验收真跑一条作业并在日志看到成功；备份覆盖数据库、仓库与凭据配置；回滚靠数据库还原与实例重建。

```bash
# 点执行模板或等 Schedule 触发；状态从 Pending 变 Successful
# 预期：详情里看到每台主机 changed/failed 统计，日志可追溯
```

```bash
# 1. 导出内置 PostgreSQL 数据库（清单、模板、凭据材料、历史）
# 2. 备份 Git 仓库、EE 镜像清单、awx.yml 与 Operator 清单
sudo tar -czf awx-config.tar.gz ./awx.yml ./awx-operator/
```

恢复后凭据解不开多半备份不完整；Project 与 Git 不一致触发一次同步即可，不要改平台文件副本。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| AWX Pod 一直 Pending | PVC 未绑定或存储类不存在 | `kubectl get pvc -n awx`，核对 storage_class 与可用卷 |
| Project 同步失败 | 仓库地址、凭据或分支写错 | Project 同步日志看报错，核对 Git 凭据与分支名 |
| 作业连不上目标主机 | 解析失败，或 SSH 用户无权限 | Inventory 变量核对地址与用户，检查 Python 解释器变量 |
| 作业报缺模块或集合 | EE 镜像没装对应依赖 | 核对 EE 镜像内容，必要时换含所需集合的执行容器 |
| Schedule 到点不触发 | 模板被禁用，或时区规则配错 | 模板开关与 Schedule 详情，核对平台时区与周期表达式 |
| 重复执行仍报 changed | playbook 用裸 shell 而非声明式模块 | 检查任务是否应换成 systemd、copy、template 等幂等模块 |
| 恢复后凭据不可用 | 数据库备份不完整，加密材料丢失 | 核对数据库导出是否覆盖 awx 相关库，凭据只能从备份恢复 |

## 四、五个坑

1. **playbook 直接改生产服务器文件**
   现象：嫌同步慢，登录目标机手改剧本，Git 与平台副本分叉。
   原因：把平台文件副本当成可编辑工作区，没有走版本库单一来源。
   怎么避免：剧本一律走 Git，Project 只做拉取同步；改动先提交回仓库再同步。

2. **凭据权限不分级**
   现象：普通执行者也能查看并使用全网私钥，权限边界形同虚设。
   原因：凭据默认全量挂给成员，没有按团队与角色切分授权。
   怎么避免：机器、SCM、云凭据分开分组，能执行不等于能查看明文；定期清点归属。

3. **高危作业没有审批与分批**
   现象：删库、重启网关这类模板也能一键直跑，误触即影响生产。
   原因：模板没有分级，serial 与失败即停缺失，缺少审批环节。
   怎么避免：高危模板加审批，配 `serial` 逐台执行与失败即停，先小范围验证。

4. **只靠人工触发不建 Schedule**
   现象：到点手动点执行，出现漏跑、忘跑。
   原因：周期性作业没落到调度规则，平台退回人工流程。
   怎么避免：周期性作业建 Schedule，核对时区与周期；告警与历史留在平台侧。

5. **日志不保留、不备份数据库**
   现象：跑完清历史、数据库不导出，出事查不到是哪次作业引起。
   原因：历史与配置依赖数据库持久化，没有定期导出与还原演练。
   怎么避免：定期导出数据库并做一次还原演练，备份含清单、模板、凭据材料与历史。

## 五、检查清单

```text
[ ] Operator 与 AWX 实例 Pod 全部 Running，数据库与项目卷已持久化绑定
[ ] 初始密码已改，Credential 加密存储，私钥密码没写进 playbook 或 Git
[ ] Inventory 分组与主机变量正确，Project 能从内部 Git 同步成功
[ ] Job Template 绑定项目、清单、凭据三件套，playbook 用声明式模块
[ ] 重复执行同一 playbook 结果一致，没有裸 shell 造成的无谓 changed
[ ] 周期性作业已建 Schedule，触发时间与平台时区核对过
[ ] 端到端验过：作业 Successful，日志可追溯主机、changed 与 failed 统计
[ ] 备份含数据库导出、Git 仓库与 EE 镜像清单、awx.yml 配置包
[ ] 知道回滚路径：保留 PVC 删除 CR 按同版本重建，还原数据库再跑测试作业
[ ] 凭据按角色授权，轮换后旧凭据已失效，成员无法越权查看明文
```
