---
title: 第 19 章 · Operator：把运维知识写成控制器代码（手把手）
module: 高阶篇
summary: 从"人肉扩缩容、人肉备份"讲起，先弄清声明式与调谐循环，再用 kubebuilder 从零写一个最小 Operator（CRD + 控制器），本地跑起来、部署进集群、验证"改 CR 就改现实"，最后讲生产要补的四件事。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky 用 `dnf`，Ubuntu/Debian 用 `apt`；**Go 官方包在 CentOS 7 老源里没有**，需从官网下 tar.gz 或换源。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 版本 | 说明 |
| --- | --- | --- |
| Kubernetes | 1.26+ | kind 即可 |
| Go | 1.21+ | Operator 用 Go 写 |
| `kubebuilder` | 3.14+ | 脚手架 |
| `controller-gen` | 随 kubebuilder | 生成 CRD/代码 |
| `docker` | 可用 | 构建镜像 |

### 第 0 步：环境自检

```bash
go version
# 预期：go1.21 或更高

kubectl version --client 2>/dev/null | head -1

# 装 kubebuilder（二进制方式，最稳）
curl -L -o /tmp/kb.tar.gz https://go.kubebuilder.io/dl/latest/$(go env GOOS)/$(go env GOARCH)
sudo tar -xzf /tmp/kb.tar.gz -C /usr/local/bin --strip-components=2 kubebuilder/bin/kubebuilder 2>/dev/null \
  || (mkdir -p /tmp/kb && tar -xzf /tmp/kb.tar.gz -C /tmp/kb && sudo install -m0755 /tmp/kb/kubebuilder/bin/* /usr/local/bin/)
kubebuilder version
# 预期：Version: 3.x
```

**拉不到**：直接用 kind 自带镜像里的工具，或先 `go install sigs.k8s.io/kubebuilder/v4/cmd@latest`（v4 与 v3 命令略有差异，本章按 v3/v4 通用写法）。

## 一、先弄懂：Operator = CRD + 控制器

| 组件 | 作用 | 类比 |
| --- | --- | --- |
| CRD | 定义一种新资源（如 `WebApp`） | 给 k8s 加一张新表 |
| CR | 这张表的一行数据 | 一条"我要 3 副本"的声明 |
| 控制器 | 反复对比"期望"与"现实"并修正 | 一个不会累的运维 |
| Reconcile | 一次对比-修正 | 一个心跳 |

### 调谐循环（必须理解的图）

```
watch 事件 → 取 CR → 读现实 → 不一致？ → 修正 → 更新 status → 结束
                     ↑                                    │
                     └──────── 下次事件/定时重排 ──────────┘
```

**三条铁律**：

1. Reconcile 必须**幂等**（跑一百遍结果一样）；
2. 不假设事件顺序，**每次从集群真实状态出发**；
3. **修改对象后返回**，不要在一次循环里改两次同一对象。

### CRD 与 RBAC 的关系

控制器要读写 Deployment，就必须有对应 RBAC；否则日志里是 `forbidden`。

## 二、动手 A：脚手架与 CRD

### 第 1 步：初始化项目

```bash
mkdir -p ~/op-lab && cd ~/op-lab
kubebuilder init --domain demo.local --repo example.com/webapp-operator
# 预期：生成 go.mod、config/、Makefile、cmd/main.go
```

### 第 2 步：创建 API（CRD + 控制器骨架）

```bash
kubebuilder create api --group apps --version v1 --kind WebApp --resource --controller
# 预期：生成 api/v1/webapp_types.go 与 internal/controller/webapp_controller.go
```

### 第 3 步：定义 Spec 与 Status

```bash
# 编辑 api/v1/webapp_types.go 的结构体部分
```

```go
type WebAppSpec struct {
	// 副本数，1~10
	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:validation:Maximum=10
	Replicas int32 `json:"replicas"`

	// 容器镜像
	// +kubebuilder:validation:Required
	Image string `json:"image"`

	// 容器端口
	// +kubebuilder:default=80
	Port int32 `json:"port,omitempty"`
}

type WebAppStatus struct {
	// 当前可用副本
	AvailableReplicas int32 `json:"availableReplicas,omitempty"`
	// 条件列表
	Conditions []metav1.Condition `json:"conditions,omitempty"`
	// 观测到的 generation
	ObservedGeneration int64 `json:"observedGeneration,omitempty"`
}
```

```bash
make generate && make manifests
ls config/crd/bases/
# 预期：apps.demo.local_webapps.yaml
```

**`+kubebuilder:` 注释会变成 OpenAPI 校验**，这是 CRD 免费送的"参数校验"。

### 第 4 步：把 CRD 装进集群

```bash
make install
kubectl get crd | grep webapps
# 预期：webapps.apps.demo.local

kubectl explain webapp.spec | head -20
# 预期：能列出 replicas/image/port 及约束
```

## 三、动手 B：写 Reconcile

### 第 1 步：看清骨架里的 TODO

```bash
grep -n "TODO" internal/controller/webapp_controller.go | head
# 预期：Reconcile 里有两处 TODO（找不到资源时返回、写业务逻辑）
```

### 第 2 步：实现"CR → Deployment + Service"

```go
func (r *WebAppReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	log := logf.FromContext(ctx)

	var app appsv1.WebApp
	if err := r.Get(ctx, req.NamespacedName, &app); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}

	// 期望的 Deployment
	desired := desiredDeployment(&app)
	if err := controllerutil.SetControllerReference(&app, desired, r.Scheme); err != nil {
		return ctrl.Result{}, err
	}

	var existing appsv1.Deployment
	err := r.Get(ctx, types.NamespacedName{Name: desired.Name, Namespace: desired.Namespace}, &existing)
	switch {
	case apierrors.IsNotFound(err):
		if err := r.Create(ctx, desired); err != nil {
			return ctrl.Result{}, err
		}
		log.Info("created deployment", "name", desired.Name)
	case err != nil:
		return ctrl.Result{}, err
	default:
		if *existing.Spec.Replicas != app.Spec.Replicas || existing.Spec.Template.Spec.Containers[0].Image != app.Spec.Image {
			existing.Spec.Replicas = &app.Spec.Replicas
			existing.Spec.Template.Spec.Containers[0].Image = app.Spec.Image
			if err := r.Update(ctx, &existing); err != nil {
				return ctrl.Result{}, err
			}
			log.Info("updated deployment")
		}
	}

	// 回写 status
	app.Status.AvailableReplicas = existing.Status.AvailableReplicas
	app.Status.ObservedGeneration = app.Generation
	if err := r.Status().Update(ctx, &app); err != nil {
		return ctrl.Result{}, err
	}
	return ctrl.Result{}, nil
}
```

> 注意：上面引用了 `desiredDeployment`，需要自己写一个构造 Deployment 的函数（含 labels、container、resources）。完整项目里通常放在 `internal/controller/deployment.go`。

### 第 3 步：把 RBAC 标在代码上

```go
// +kubebuilder:rbac:groups=apps.demo.local,resources=webapps,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=apps.demo.local,resources=webapps/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=apps,resources=deployments,verbs=get;list;watch;create;update;patch;delete
```

```bash
make manifests
grep -A3 "deployments" config/rbac/role.yaml | head -8
# 预期：出现 deployments 的 verbs
```

**忘写 RBAC 的典型日志**：`deployments.apps is forbidden: User "system:serviceaccount:..."`。

### 第 4 步：本地跑起来（不进集群）

```bash
kubectl create ns demo 2>/dev/null || true
make run
# 预期：日志出现 Starting Controller / Starting workers
```

另开一个终端：

```bash
cat > /tmp/webapp.yaml <<'EOF'
apiVersion: apps.demo.local/v1
kind: WebApp
metadata:
  name: shop
  namespace: demo
spec:
  replicas: 2
  image: nginx:1.25-alpine
  port: 80
EOF
kubectl apply -f /tmp/webapp.yaml
kubectl -n demo get deploy,rs,pod
# 预期：出现 shop 的 Deployment，2 个 pod
```

### 第 5 步：验证"改 CR 就改现实"

```bash
kubectl -n demo patch webapp shop --type merge -p '{"spec":{"replicas":4}}'
sleep 15
kubectl -n demo get pod --no-headers | wc -l
# 预期：4

kubectl -n demo get webapp shop -o jsonpath='{.status.availableReplicas}{"\n"}'
# 预期：最终为 4
```

```bash
# 删掉一个 pod，看是否被拉回
pod=$(kubectl -n demo get pod -o name | head -1); kubectl -n demo delete "$pod"
sleep 20; kubectl -n demo get pod --no-headers | wc -l
# 预期：仍为 4（由 Deployment 负责，Operator 无需干预）
```

## 四、动手 C：打包部署与生产补齐

### 第 1 步：构建镜像并部署

```bash
make docker-build docker-push IMG=demo.local/webapp-operator:v1
kind load docker-image demo.local/webapp-operator:v1 2>/dev/null || \
  docker save demo.local/webapp-operator:v1 | kind load image-archive /dev/stdin
make deploy IMG=demo.local/webapp-operator:v1
kubectl -n webapp-operator-system get pod
# 预期：controller-manager pod Running
```

### 第 2 步：验证集群内也能调谐

```bash
kubectl -n demo patch webapp shop --type merge -p '{"spec":{"image":"nginx:1.27-alpine"}}'
sleep 20
kubectl -n demo get deploy shop -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'
# 预期：nginx:1.27-alpine
```

### 第 3 步：看清"生产必须补的四件事"

| 事项 | 为什么 | 怎么做 |
| --- | --- | --- |
| 幂等 | 事件会重复 | 每次读现状再决策 |
| 条件与事件 | 用户要知道进度 | `metav1.Condition` + `r.Recorder.Event` |
| Finalizer | 删除时要清理外部资源 | 加 finalizer，清理完再移除 |
| 限速重排 | 失败不要打爆 apiserver | `return ctrl.Result{RequeueAfter: 5*time.Second}` |

### 第 4 步：加一个 finalizer 的小演示

```go
const finalizer = "apps.demo.local/finalizer"

// Reconcile 开头
if app.DeletionTimestamp != nil {
	if controllerutil.ContainsFinalizer(&app, finalizer) {
		// 这里做清理：删外部负载均衡、备份等
		controllerutil.RemoveFinalizer(&app, finalizer)
		if err := r.Update(ctx, &app); err != nil {
			return ctrl.Result{}, err
		}
	}
	return ctrl.Result{}, nil
}

if !controllerutil.ContainsFinalizer(&app, finalizer) {
	controllerutil.AddFinalizer(&app, finalizer)
	if err := r.Update(ctx, &app); err != nil {
		return ctrl.Result{}, err
	}
}
```

```bash
make run   # 重启控制器后用 kubectl delete webapp shop 观察
kubectl -n demo get webapp
# 预期：加过 finalizer 的对象删除时会被"拦住"直到清理完成
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| CR 建了但没 Deployment | Reconcile 报错/未触发 | `kubectl -n <ns> logs deploy/controller-manager` |
| `forbidden` | RBAC 缺权限 | `kubectl auth can-i` |
| CRD 不认新字段 | 没 `make manifests`+`install` | `kubectl explain` |
| status 不更新 | 用了 Update 而非 Status().Update | 看代码 + `kubectl get -o yaml` |
| 反复重建 | 未设 OwnerReference | 看 rs ownerReferences |
| 删不掉 CR | finalizer 未移除 | `kubectl patch ... -p '{"metadata":{"finalizers":null}}'` |
| 镜像拉不到 | 未 load 进 kind | `kind load docker-image` |

## 六、五个坑

1. **Reconcile 里写死"创建"逻辑**
   现象：已存在时反复报 AlreadyExists。
   怎么避免：先 Get，IsNotFound 才 Create。

2. **一次循环改两个对象**
   现象：resourceVersion 冲突。
   怎么避免：改一个就返回，下次再改下一个。

3. **忘 RBAC**
   现象：日志 forbidden，但代码看着没问题。
   怎么避免：改代码就 `make manifests` 并 `deploy`。

4. **不写 status**
   现象：`kubectl get webapp` 全是空的。
   怎么避免：`Status().Update` + `ObservedGeneration`。

5. **在 Reconcile 里做长耗时操作**
   现象：队列堆积。
   怎么避免：交给 Job，控制器只 watch Job 状态。

## 七、本章要点与练习

**要点**

- Operator = CRD（定义）+ Controller（调谐）；
- Reconcile 三铁律：幂等、从现状出发、改一个就返回；
- `+kubebuilder:` 注释同时生成校验与 RBAC；
- status 用 `Status().Update`，并记录 `ObservedGeneration`；
- 生产四补：幂等、条件、finalizer、限速重排。

**练习**

1. 用 kubebuilder 建 `WebApp`，让改 replicas 能改现实。
2. 给 `Port` 加默认值注解，验证不填也能创建。
3. 故意删掉 RBAC 注释，复现 forbidden 并修好。
4. 加 finalizer，验证删除被拦住再放行。
5. 把"创建 Service"也加进 Reconcile，并保证幂等。
