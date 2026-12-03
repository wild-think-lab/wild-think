---
title: SBOM 与镜像签名：供应链安全的两个抓手
description: syft 出 SBOM 清单，cosign 按 digest 签名验证，grype 扫漏洞，准入校验与密钥管理。
date: 2026-02-27
tags: [安全,镜像,工程化]
---

### 起因：新 CVE 复现时，花两天才查清哪些镜像受影响

一次高危组件漏洞通告发布后，团队要回答：线上哪些镜像用了受影响版本。没有物料清单时，只能逐个拉镜像、翻 jar 包和 npm 依赖，两天才圈出范围，期间只能靠临时 WAF 规则兜底。复盘看出两个缺口：一是没有 SBOM，出事时不知道"用了什么"；二是镜像构建后没有签名与准入校验，部署时拉到的镜像是不是本流水线构建、有没有被改动，无法在集群侧自动判定。SBOM 和签名正是补这两个缺口的抓手。

### 两个抓手：SBOM 回答"用了什么"，签名回答"是不是我构建的"

SBOM（软件物料清单）列出镜像或制品里的操作系统包、语言依赖及其版本，回答"里面有什么"；签名证明这个镜像是授权流水线构建、未经中途篡改，回答"来源是否可信"。两者配合：SBOM 用于快速定位受影响范围，签名用于部署准入时拒绝未授权制品。

只有扫描没有清单，出事时只能全量重扫；只有清单没有签名，无法阻止别人用一份"干净清单"配一个被改过的镜像。两者在构建环节一起产出，入库时一起存储，准入时一起校验。常见割裂是 SBOM 由安全团队事后补扫，签名由 CI 单独做，两边对不上 digest，事后追溯时无法把清单和镜像一一对应。

### 生成 SBOM：syft 两种格式与制品绑定

`syft` 可以从镜像、目录或文件系统生成清单，输出 SPDX 或 CycloneDX 两种主流格式，两者都能被下游扫描器消费。推荐在构建流水线内生成，与具体镜像 digest 绑定，而不是事后补扫。

```bash
# 生成 SPDX JSON 清单
syft registry.example.com/app:1.4.2 -o spdx-json > sbom.spdx.json

# 生成 CycloneDX JSON 清单
syft registry.example.com/app:1.4.2 -o cyclonedx-json > sbom.cdx.json

# 查看清单收录了哪些组件类型（OS 包 / 语言依赖）
syft registry.example.com/app:1.4.2 -o table | head -30
```

常见漏扫：只收录系统包，没扫语言生态依赖；基础镜像里的组件没有被继承进清单。生成后核对组件类型覆盖是否完整，SBOM 与镜像 digest 一起存放到制品仓库或对象存储，镜像被删除后清单仍可追溯。格式选择上，SPDX 与 CycloneDX 都被主流扫描器支持，团队内统一一种即可，避免两种格式长期并存导致消费口径不一。

### 消费 SBOM：CVE 爆发时怎么定位影响面

新 CVE 出现后，先在 SBOM 库里按组件名与版本检索，得到包含该组件的镜像清单，再按是否对外、是否在运行、资产重要性排优先级，最后走升级、重建或替换。相比每次 CVE 全量重扫镜像，查清单更快也可离线完成。

```bash
# 用 grype 直接扫 SBOM 清单（不重新拉镜像，速度快、可离线）
grype sbom:sbom.spdx.json

# 只看高危及以上，便于先圈定 P0/P1 范围
grype sbom:sbom.spdx.json --severity high,critical
```

清单要能反查：某个组件版本出现在哪些镜像、哪些命名空间、哪些部署。这要求 SBOM 入库时打上镜像 digest、标签、环境等元数据，而不是存成一堆无人索引的 JSON 文件。版本匹配要注意范围：CVE 影响区间是"小于某版本"，检索时不能只比对精确版本号，否则会漏掉受影响的旧版本。

### 镜像签名与验证：cosign 按 digest 操作

签名用 `cosign`，关键原则是按 digest 签名而不是按 tag。tag 会被覆盖移动，digest 不可变；对 tag 签名后一旦 tag 指向新镜像，签名就失去对应关系。

```bash
# 生成密钥对（私钥离线保管，公钥随准入策略分发）
cosign generate-key-pair

# 按 digest 签名：先取 digest，再对 digest 签
cosign sign --key cosign.key registry.example.com/app@sha256:abc123...

# 准入或巡检时验证签名与完整性
cosign verify --key cosign.pub registry.example.com/app@sha256:abc123...
```

验证链路要落到准入层。集群侧用策略引擎校验镜像签名与仓库白名单，未签名或签名不匹配的镜像在调度前被拒绝；只在 CI 里签、部署时不验，等于没签。

```yaml
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: verify-image-signature
spec:
  validationFailureAction: Enforce
  rules:
  - name: check-signature
    match:
      any:
      - resources: { kinds: [Pod] }
    verifyImages:
    - imageReferences: ["registry.example.com/*"]
      attestors:
      - entries:
        - keys:
            publicKeys: |-
              -----BEGIN PUBLIC KEY-----
              公钥内容
              -----END PUBLIC KEY-----
```

`validationFailureAction` 要设为 Enforce 而不是 Audit；Audit 只记录不拦截，等于签名校验没有约束力。策略上线前先以 Audit 跑一段时间观察误拦，再切 Enforce。

### 漏洞扫描：grype 扫清单与运行时准入

扫描要同时覆盖 OS 包与语言依赖，应用层干净但基础镜像藏着大量漏洞是常见情况。扫描结果不能只告警不阻断：高危及以上在合并与发布流水线阻断，基础镜像定期重建，避免老组件长期累积。

| 环节 | 命令或动作 | 失败表现与后果 |
| --- | --- | --- |
| 生成清单 | `syft` 出 SPDX/CycloneDX，绑定 digest | 事后补扫或清单未存，镜像删除后无法追溯 |
| 漏洞消费 | `grype sbom:` 离线扫清单 | 每次 CVE 全量重扫，慢且容易漏在运行实例 |
| 签名 | `cosign sign` 按 digest | 按 tag 签，tag 被覆盖后签名对应失效 |
| 准入验证 | 策略引擎 `verifyImages` Enforce | 只签不验，未授权镜像仍可部署 |
| 基础镜像 | 定期重建并重新签名 | 应用层干净，基础镜像漏洞长期累积 |

### 供应链攻击面与签名密钥管理

供应链攻击面不只在镜像：被污染的依赖包、被篡改的基础镜像、CI 凭据泄露、构建缓存被投毒、第三方制品仓库不可信。对应做法是依赖来源固定到可信仓库、锁定版本与校验和、CI 凭据最小权限并定期轮换、构建环境可复现。

签名密钥是整条链的根信任，管理要单独对待：私钥离线或存入专用密钥管理系统，不进 Git 仓库和流水线变量明文；签名身份按环境或仓库隔离，泄露后能快速吊销并轮换；公钥分发到各集群准入策略。密钥一旦泄露，之前签过的镜像都要重新评估，轮换流程必须事先演练过。还要区分签名身份：CI 构建身份、发布身份、应急回滚身份不要共用一把钥匙，缩小单把钥匙泄露的影响面。

除镜像外，Helm Chart、制品包、构建脚本同样可以纳入签名与校验；下载第三方依赖时核对校验和与来源仓库，避免从镜像仓库或包代理被投毒后直接进入构建链。

### 本章要点

- SBOM 回答"用了什么"，签名回答"是否授权构建且未篡改"，两者在构建环节一起产出
- 用 syft 出 SPDX 或 CycloneDX，与镜像 digest 绑定并随制品入库，覆盖 OS 包与语言依赖
- CVE 爆发先查 SBOM 库圈定受影响镜像，再按对外性与资产重要性排优先级，版本按区间匹配
- cosign 按 digest 签名与验证，tag 可变而 digest 不可变；准入层 Enforce 校验签名与仓库白名单
- 扫描覆盖基础镜像与语言依赖，高危在流水线阻断，基础镜像定期重建重签
- 签名私钥离线托管、按环境隔离、可吊销轮换，供应链还要管依赖来源、CI 凭据与构建缓存
