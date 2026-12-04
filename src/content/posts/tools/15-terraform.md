---
title: Terraform 实战：把基础设施写成能 review 的代码
description: 云基础设施代码四件套写法、远程状态与锁、变更计划符号读法、批量资源与模块化、存量接管和销毁风险评估。
date: 2024-08-07
tags: [IaC,DevOps,云计算]
---

### 起因：手工改云资源，交接时没人说得清谁动过什么

基础设施最初靠控制台手工创建，几轮改动后没人记得哪台机器、哪个安全组是谁加的；有人在页面上改了配置，其他人不知情，下次部署又被覆盖。要让资源变更可回滚、可交接，就得把基础设施写成代码：声明期望状态，由工具比对真实资源并生成变更计划。本文按四件套、状态管理、计划读法、模块化、存量接管与销毁风险展开。

### provider、resource、variable、output 四件套

Terraform 配置由四类基础构件组成。provider 对接云厂商或服务的 API，声明来源与版本；resource 定义一个具体资源，比如一台实例、一条 VPC、一个安全组；variable 是模块输入参数，把可调整的部分暴露出来；output 是模块对外返回的值，供其他模块引用或在 apply 后查看。四者分工明确：资源描述现实对象，变量承接差异，输出传递结果。

```hcl
variable "vpc_cidr" {
  type    = string
  default = "10.0.0.0/16"
}

resource "aws_vpc" "main" {
  cidr_block = var.vpc_cidr
}

output "vpc_id" {
  value = aws_vpc.main.id
}
```

变量要有类型与默认值，输出接口保持稳定。模块内部可以随意重构，只要 outputs 不变，上层引用就不受影响。敏感值不写进变量默认值，改从环境变量或密钥管理系统传入。

### state：远程后端与锁

state 记录 Terraform 已创建资源与代码的对应关系，是判断要不要创建、更新、删除的依据。state 丢失，工具会以为资源不存在，可能重新创建并产生冲突；state 与真实不一致，plan 结果就不可信。因此 state 必须远程存储、加密，并加锁防止两个人同时 apply 互相覆盖，还要定期备份。

```hcl
terraform {
  backend "s3" {
    bucket         = "my-tf-state"
    key            = "prod/network/terraform.tfstate"
    region         = "ap-northeast-1"
    dynamodb_table = "tf-locks"
    encrypt        = true
  }
}
```

```bash
terraform state list
terraform state show aws_instance.web
```

并发锁由后端提供，例如 DynamoDB 表；多团队共用远程 state 时，按环境与业务目录区分 key。不要把 state 文件提交进 Git，里面可能包含敏感属性。漂移巡检定期跑 plan，比对代码与真实资源，发现控制台手工改动并决定收回代码还是记录例外。

### plan 必读：+、-、~、-/+ 符号含义

apply 前必须先看 plan，不同符号对应不同动作。`+` 表示创建新资源；`-` 表示删除；`~` 表示原地修改，资源身份不变；`-/+` 表示先删后建，`<=/>` 表示先建后删，后者需要 create_before_destroy。最危险的是替换类符号：资源被删掉重建，数据可能丢失、固定 IP 可能变化，生产环境必须逐个确认。

| plan 符号 | 动作含义 | 注意事项 |
| --- | --- | --- |
| `+` | 创建新资源 | 核对配额、IP 段与命名是否符合预期 |
| `-` | 删除资源 | 先确认是否有数据、是否被其他资源依赖 |
| `~` | 原地修改 | 关注不可变属性改动是否被工具误判为重建 |
| `-/+` | 先删后建 | 数据与固定标识可能丢失，生产须重点确认 |
| `<=/>` | 先建后删 | 需配置 create_before_destroy，避免中断 |

意外替换常见原因：改了不可变属性、改名或改标签被当作重建、provider 版本升级改变默认行为。plan 输出贴到评审记录，apply 使用同一份保存的 plan 文件，保证执行的就是审查过的那一份，不直接在生产用 `-auto-approve`。

### for_each 与模块化

同类资源批量管理时优先用 for_each 而不是 count。count 按下标编号，删掉中间一项后后面全部重新编号，容易触发整批重建；for_each 按 key 索引，删哪个只动哪个，其余资源身份保持稳定。模块把一组相关资源封装起来，输入变量收窄、输出接口固定，环境目录调用模块，各自持有独立变量与 state。

```hcl
resource "aws_instance" "web" {
  for_each = toset(["a", "b", "c"])
  instance_type = "m5.large"
}
```

```text
modules/        可复用模块，不含环境信息
  network/
  rds/
envs/           每个环境一份调用
  dev/
  prod/
```

模块接口要窄：只暴露必须调整的参数，默认值收进模块内部。环境差异通过变量传入，不在模块里写死特定环境地址。provider 版本用 required_providers 锁定，并提交 lock 文件，保证不同机器与 CI 上行为一致。

### import 接管存量的顺序与 destroy 前的风险

接管云上已有资源时，不能直接写好 resource 就 apply，否则会被当成新建。正确顺序是：先在代码里写出与存量一致的资源定义，用 `terraform import` 把真实资源关联进 state，再逐字段比对 plan，把差异修正到代码与真实资源一致。导入后每次 plan 应只有预期变更，不再出现大量陌生创建或删除。

```bash
terraform import aws_vpc.main vpc-0abc1234
terraform plan
```

销毁操作前必须看清风险：哪些资源带持久数据，哪些被其他资源引用，网络与固定标识是否会释放。`destroy` 前先 plan 列出将删除的对象，确认没有误纳的数据库、存储桶或共享资源；高危环境加保护规则与人工确认。临时手工改动要尽快同步回代码，避免下一次 apply 时被统一回收。

provider 需要声明来源与版本约束，初始化后下载对应插件；resource 的参数映射云资源属性，引用其他资源时用依赖表达式保证创建顺序。variable 加类型校验与默认值，output 供上层模块引用或在 apply 后查看。模块化时把环境无关的资源收进 modules，环境目录只负责调用与传入变量。

state 与真实资源出现漂移时，先核对是控制台手工改动还是代码遗漏；能收回代码的补进配置，确认为例外的记录在案。远程 state 的访问权限按团队最小授权，避免多人随意改写；state 历史版本定期备份，误操作时可回退到上一份状态。

评审 plan 时先看删改与替换，再看创建；删除前确认数据与依赖，替换前确认固定标识是否会变。provider 升级前在预发环境跑 plan，对比新旧版本差异；lock 文件随代码提交，保证 CI 与本地使用同一插件版本。

import 只建立代码与资源的关联，不校验配置是否一致；导入后必须逐字段 plan 比对。destroy 计划先导出关键数据与依赖关系，高危资源加保护标记，确认没有被共享引用后再执行。

模块化后用变量输入环境差异，模块内部不写死地址与账号；输出接口稳定后，内部资源调整不影响上层调用，评审时重点看变量与输出边界是否清晰。

代码评审同时看资源命名、标签与权限边界，保证新建资源可识别、可回收，环境之间不共用同一套身份与密钥。

### 本章要点

- provider 对接 API，resource 描述对象，variable 承接输入，output 传递结果，模块接口保持稳定。
- state 记录代码与真实资源对应关系，必须远程存储、加密、加锁并备份，不提交 Git。
- plan 符号区分创建、删除、原地修改与替换，替换类动作在生产必须逐个确认。
- 批量资源用 for_each 按 key 索引，避免 count 序号漂移；模块化收窄接口、按环境独立 state。
- 存量资源先写定义再 import 关联，destroy 前核对数据、依赖与标识风险。
