---
title: Terraform 常用命令速查
summary: 标准流程、state 操作与备份、接管已有资源、强制替换、远端后端加锁，附计划要删库止损五个坑。
group: 交付与自动化
order: 4
tags: [terraform, IaC, 云]
---

### 基础命令

```bash
terraform init                    # 下载 provider、初始化后端与模块
terraform fmt -recursive          # 格式化全部 .tf 文件
terraform validate                # 语法与内部引用校验，不查远端
terraform plan -out=tf.plan       # 生成执行计划并落盘
terraform apply tf.plan            # 按已审过的计划执行
terraform destroy                 # 销毁全部受管资源（危险）
```

`-out` 落盘的意义是：apply 用的就是你刚才审过的那份计划，执行过程中远端资源若发生变化，也不会重新算一遍，避免"看的计划和实际做的不一样"。日常先 `fmt` 再 `validate`，两者都过了再出 `plan`，把语法问题挡在计划阶段。

```bash
terraform workspace new prod       # 新建工作区
terraform workspace select prod    # 切换工作区
terraform workspace list           # 列出所有工作区
terraform state list               # 列出当前 state 管理的资源
terraform state show aws_instance.web   # 看某个资源的当前状态
terraform state mv a.b c.d          # 重命名资源（重构模块时）
terraform state rm aws_instance.web # 从 state 移除，不再管理但不删除资源
terraform state pull > backup.tfstate  # 导出当前 state 做备份
```

### 常用组合

```bash
# ① 新环境首次落地：初始化 → 格式化校验 → 出计划复核 → 执行
terraform init
terraform fmt -recursive
terraform validate
terraform plan -out=tf.plan
terraform apply tf.plan

# ② plan 显示要删数据库：先暂停，逐条看标记再决定
terraform plan                     # 重点读 -/+ 与 destroy 行
terraform state show aws_db_instance.main
terraform graph | dot -Tpng > g.png   # 看依赖关系定位谁牵动了它

# ③ 接管一台已存在的云主机：import 后生成配置并确认无差异
terraform import aws_instance.web i-0123456789abcdef0
terraform plan -generate-config-out=generated.tf
terraform apply

# ④ 重构模块前先备份 state，再做 mv 调整引用
terraform state pull > backup.tfstate
terraform state mv old.module.aws_instance.web new.aws_instance.web
terraform plan

# ⑤ 强制重建某个实例：旧版 taint，新版用 -replace
terraform apply -replace=aws_instance.web
terraform plan                    # 确认只有这一个资源被替换
```

### 输出怎么读

`plan` 输出里每个资源前有动作标记：`+` 新建、`-` 销毁、`~` 原地改配置、`-/+`（或 `±`）先销毁再重建。出现重建标记时要特别警惕：有状态的数据库、磁盘一旦被判定重建，数据会随实例一起销毁。读计划先扫一遍有没有 `-` 和 `-/+`，再看被重建资源是不是有状态服务。

- `Plan: N to add, M to change, K to destroy`：先看 K（destroy）是否为 0；非 0 就要逐条核对。
- `state` 里某个资源在云端还在、但 Terraform 不认，常见于 state 被删或后端没指向；`state list` 对不上时先查后端配置和工作区。
- `state lock` 报错说明上次异常退出留下了锁；确认没有其他人或进程在操作后，再用 `force-unlock`。
- provider 版本漂移时计划里会冒出大量无关改动；`.terraform.lock.hcl` 要提交到仓库，锁定 provider 版本。
- `apply` 中途部分资源已创建、部分失败：修完问题直接重新 `apply`，Terraform 会跳过已存在的资源续做，不需要手动回滚。

### 环境隔离与后端

```bash
# 独立目录隔离 dev/prod，state 天然分开
# environments/
#   dev/   main.tf backend.tf
#   prod/  main.tf backend.tf
```

独立目录比单仓库多 workspace 更稳：每个目录指向各自的 state 文件，误在 prod 目录跑命令也碰不到 dev。多人协作时后端要放远端并带锁。

```hcl
terraform {
  backend "s3" {
    bucket         = "tf-state-prod"
    key            = "prod/terraform.tfstate"
    region         = "ap-east-1"
    dynamodb_table = "tf-lock"
    encrypt        = true
  }
}
```

S3 存 state、DynamoDB 记锁，是常见组合；本地后端只适合单人实验。state 文件包含敏感值，不要提交进代码仓库，也不要放在可公开访问的存储桶。

### 防删库的三道保险

```hcl
resource "aws_db_instance" "main" {
  lifecycle {
    prevent_destroy = true        # 销毁时直接报错，必须人工改代码
    ignore_changes  = [password]   # 忽略手工改过的密码字段
  }
}
```

第一，`prevent_destroy` 让任何销毁该资源的计划在 apply 阶段报错兜底；第二，`ignore_changes` 避免外部手工调整的字段（如密码）被 plan 判定成要重建；第三，远端 state 加锁，避免多人同时 apply 互相覆盖。有状态资源（数据库、块存储、对象桶）建议都加上第一层保护。

### 变量、输出与调试

```hcl
variable "region" {
  type    = string
  default = "ap-east-1"
}

output "web_ip" {
  value = aws_instance.web.public_ip
}
```

```bash
terraform output                          # 查看所有输出值
terraform output web_ip                   # 只取某个输出
TF_LOG=DEBUG terraform plan 2> tf.log     # 打开详细日志排错
terraform providers                       # 看 provider 来源与版本约束
terraform graph | dot -Tpng > g.png       # 依赖关系图
```

变量通过 `-var region=xxx` 或 `terraform.tfvars` 传入；敏感变量（密码、密钥）不要写进默认值，用环境变量或密钥管理注入。`output` 方便部署后直接拿到 IP、地址等结果，不必再登控制台查。`TF_LOG=DEBUG` 输出量大，只在排查 provider 报错时临时开，日志文件记得事后清理。

模块复用与多人协作时，公共模块放独立仓库或本地路径，版本用来源约束固定；模块输入输出边界清晰，避免把环境差异硬编码进模块内部。新接手仓库先 `init`、`plan` 对照现有 state，确认计划干净（无意外销毁或重建）再考虑 apply。

### 五个坑

1. **本地 state 与远端不一致**：后端没配或各用各的本地 state，同一资源在不同人机器上被重复创建；团队环境必须用远端后端，`init` 时确认 state 路径指向正确。
2. **没看 plan 就直接 apply**：`apply -auto-approve` 跳过复核，重建或销毁标记被带过；生产环境保留 plan 复核环节，有状态资源先人工审。
3. **`-/+` 重建没识别出有状态损失**：改了会触发替换的参数（如实例类型、可用区标签），数据库磁盘会被销毁；改动前先看 lifecycle 注释和资源是否带持久卷。
4. **锁残留就强解**：`state lock` 报错时若另一同事正在操作，`force-unlock` 会让两边并发改同一 state；先确认无人操作、state 无冲突再解锁。
5. **provider 版本没锁定**：缺少 `.terraform.lock.hcl` 或锁文件被忽略，不同机器拉到不同 provider 版本，计划出现莫名漂移；锁文件随代码提交，升级 provider 走显式版本更新。
