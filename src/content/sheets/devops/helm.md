---
title: Helm 速查
summary: chart 结构与安装升级回滚，values 分层覆盖与调试，依赖锁定、模板常用函数，升级前比对与排障五个坑。
group: 交付与自动化
order: 2
tags: [Helm, Kubernetes]
---

### chart 结构与常用命令

一个 chart 是一份带模板的打包：`Chart.yaml` 写版本与元信息，`values.yaml` 放默认值，`templates/` 放渲染清单，`charts/` 存依赖子 chart。日常操作围绕安装、升级、回滚、查看实际值展开。

```bash
helm create mychart                    # 生成 chart 骨架
helm lint ./mychart                    # 校验 chart 语法与值引用
helm template ./mychart -f values-prod.yaml   # 只渲染不安装，先看产出清单
helm install app ./mychart -n app --create-namespace
helm install app ./mychart -f values-prod.yaml -n app
helm upgrade app ./mychart -f values-prod.yaml -n app
helm upgrade --install app ./mychart -n app   # 幂等：不存在则装，存在则升级
helm list -n app
helm status app -n app
helm history app -n app                # 版本历史，回滚依据
helm rollback app 3 -n app             # 回滚到第 3 个修订版本
helm uninstall app -n app --keep-history
```

`install` 与 `upgrade --install` 的区别在幂等性：脚本化部署优先用后者，避免重复执行报已存在。`helm template` 不连集群，纯本地渲染，是改完 chart 第一步要过的关。`history` 每个修订版本号对应一次 install/upgrade，`rollback` 按版本号回退，不是按时间。

### values 分层覆盖与调试

values 按层叠加：chart 内置 `values.yaml` 最底层，`-f` 指定的文件按出现顺序覆盖，命令行 `--set` 优先级最高。覆盖不生效时，先确认文件顺序与实际生效值。

```bash
helm show values ./mychart             # 看 chart 自带默认值
helm get values app -n app             # 集群里该 release 实际生效的值
helm get manifest app -n app          # 渲染后的最终清单
helm get all app -n app                # 值、清单、钩子一并看
helm diff upgrade app ./mychart -n app # 需装 helm-diff 插件，升级前比对差异
```

排查"渲染结果不对"的标准顺序：先 `helm template` 本地看渲染，再 `helm get values` 确认集群生效值，最后 `helm get manifest` 看清单。`--set` 只适合临时覆盖少量值，环境差异多的用 `-f` 文件管理，避免命令行串成一长串难以复核。values 文件按环境分层：默认值进 chart，环境差异进独立 values 文件，不要把生产值写进默认文件。

### 依赖管理

子 chart 依赖在 `Chart.yaml` 的 `dependencies` 声明，安装前要拉取并锁定版本，否则别人拉到的依赖版本可能不一致。

```bash
helm dependency update ./mychart       # 拉依赖并生成 Chart.lock
helm dependency build ./mychart       # 按 lock 锁定版本安装
```

```yaml
# Chart.yaml
dependencies:
- name: redis
  version: 20.x.x
  repository: https://charts.bitnami.com/bitnami
  condition: redis.enabled
```

`Chart.lock` 记录解析后的具体版本，应纳入版本控制；`condition` 允许通过 values 开关关闭子 chart。依赖仓库需要先 `helm repo add` 并 `helm repo update`，离线环境把依赖 vendor 进 `charts/`。升级子 chart 版本时先在测试环境跑通，再改主 chart。

### 模板常用写法与函数

模板用 Go 模板语法，常用动作是取值、判空、条件、循环与缩进。下面片段覆盖日常 80% 的写法。

```yaml
{{ .Values.image.tag | default "1.0.0" }}          # 缺省兜底
{{ required "image.repository required" .Values.image.repository }}  # 必填校验
{{ include "app.labels" . | nindent 4 }}           # 复用公共标签块并缩进
{{ toYaml .Values.resources | nindent 6 }}         # 整块 Yaml 嵌入
{{ if .Values.ingress.enabled }}...{{ end }}       # 条件块
{{ range .Values.hosts }}...{{ end }}              # 循环列表
```

| 函数 | 用途 |
| --- | --- |
| `default` / `required` | 缺省兜底 / 必填值缺失时报错 |
| `quote` / `upper` / `lower` | 加引号 / 大小写转换 |
| `nindent` / `indent` / `trim` | 缩进 / 去空白 |
| `toYaml` / `fromYaml` | 对象与 YAML 互转 |
| `b64enc` | Base64 编码（Secret 场景） |
| `sha256sum` | 算 checksum，用于配置变更触发重建 |

`include` 引用命名模板后要接缩进函数，否则块顶格顶到父级层级。`toYaml` 出来的内容也要 `nindent` 补缩进。模板里访问嵌套值注意路径层级，`.Values` 下的键名与 values 文件保持一致。

### 常用组合

```bash
# ① 改完 chart 先本地渲染，确认清单再上集群
helm lint ./mychart
helm template app ./mychart -f values-prod.yaml | less

# ② 升级前比对差异，避免不可预期变更（需 diff 插件）
helm diff upgrade app ./mychart -f values-prod.yaml -n app

# ③ 线上行为与预期不符：拿集群实际值和清单对照
helm get values app -n app
helm get manifest app -n app | grep -A5 image:

# ④ 升级失败回滚：看 history 定位版本，再 rollback
helm history app -n app
helm rollback app <previous-revision> -n app

# ⑤ 依赖或版本问题：先锁定依赖，再核对 chart 与 K8s 版本兼容
helm dependency build ./mychart
helm show chart ./mychart
```

现场顺序：本地 template 过关 → 有 diff 先比对 → 升级后看 status 与事件 → 异常则按 history 回滚。不要跳过渲染直接 install 到集群，模板错误会在集群侧才暴露。

### 输出怎么读

`helm list` 的 `STATUS` 列反映 release 健康度：`deployed` 正常，`failed` 本次升级失败，`pending-upgrade` 正在处理中。`helm status` 给出最近部署状态与关联资源。`history` 里每个修订带状态与时间，回滚选上一个 `deployed` 版本。

| 命令 | 看什么 |
| --- | --- |
| `helm list` | 各 release 的状态与版本 |
| `helm history` | 修订序号、状态、时间，回滚依据 |
| `helm get values` | 集群实际生效值，排查覆盖不生效 |
| `helm get manifest` | 最终渲染清单，排查模板产出 |

release 名在同一命名空间内唯一；`uninstall --keep-history` 保留历史便于后续对照。渲染出的资源再用 `kubectl get`、`describe` 核对真实状态，Helm 只管理清单生成，不替代资源排障。

### 判据表

| 现象 | 原因方向 | 处置 |
| --- | --- | --- |
| values 覆盖不生效 | `-f` 顺序错或文件没对上 | 用 `helm get values` 核对实际值 |
| 渲染失败 | 模板缩进或值未定义 | `template` 本地定位报错行，补 required |
| upgrade 报 immutable | selector/labels 等不可变字段被改 | 回滚原字段，不可变项不随 upgrade 变更 |
| 依赖缺失 | 未 `dependency build` | 拉依赖并锁定 lock 文件 |
| 见不到实际值 | 只看了 chart 默认 values | 用 `helm get values` 读集群生效值 |

### 五个坑

1. **绕过 template 直接 install**：模板语法错误、未定义值要到集群侧才暴露；先 `lint` + `template` 本地过关再部署。
2. **values 覆盖顺序记错**：后写的 `-f` 覆盖先写的，`--set` 最高；覆盖不生效先查文件顺序，而不是怀疑模板。
3. **改了不可变字段触发 immutable 报错**：Deployment selector、Service 类型等字段不可随 upgrade 变更，需要改得先删旧资源或重建。
4. **依赖版本不锁定**：不带 `Chart.lock` 或不 `dependency build`，每次拉到的子 chart 版本可能漂移；lock 要入库并随 chart 一起发布。
5. **直接改集群里的清单**：手工 `kubectl edit` 改的资源下次 upgrade 会被覆盖回去；配置变更走 chart 版本与 values，保持 GitOps 一致。
