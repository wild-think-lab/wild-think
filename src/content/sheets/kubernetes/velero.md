---
title: Velero 速查
summary: 备份恢复定时迁移命令，卷快照与包含排除资源，备份详情核查，恢复映射与 CRD 顺序，云插件依赖与演练五个坑。
group: 容器与 K8s
order: 2
tags: [Velero, 备份]
---

### 安装与存储位置

Velero 由控制器对接对象存储保存集群资源，卷数据靠快照插件或文件备份。安装时指定 provider、插件镜像、bucket 与凭证，存储位置配置按后端对象存储填写。

```bash
velero install \
  --provider aws \
  --plugins velero/velero-plugin-for-aws:v1.9.0 \
  --bucket velero-backup \
  --secret-file ./credentials-velero \
  --use-volume-snapshots=false \
  --backup-location-config region=cn-north-1,s3ForcePathStyle="true",s3Url=http://minio:9000
```

`--provider` 与插件镜像要对应云厂商或兼容 S3 的后端；MinIO 等自建存储用 S3 兼容配置并开 path-style。凭证文件含访问密钥，按秘钥管理妥善存放，不要提交进仓库。`--use-volume-snapshots` 决定是否启用卷快照；本地盘、hostPath 这类不支持快照的卷要走文件备份方式。安装后确认 Velero Pod 运行、备份位置可读。

### 备份命令

备份按命名空间、资源类型、标签选择范围，卷数据按需包含。

```bash
velero backup create <name>
velero backup create <name> --include-namespaces app
velero backup create <name> --include-volumes
velero backup create <name> --exclude-namespaces kube-system,monitoring
velero backup create <name> --include-resources deployments,configmaps,secrets
velero backup create <name> --selector team=core
```

`--include-namespaces` 限定命名空间，`--exclude-namespaces` 排除；`--include-resources` 只备份指定资源类型，`--selector` 按标签选工作负载。`--include-volumes` 才会处理卷数据，不加则只存资源清单。默认排除部分系统资源，跨命名空间引用的对象要核对是否被漏掉。备份 TTL 控制保留时长，过期自动清理。

### 查看备份

备份状态与资源错误从 describe 与 logs 看，不要只看备份是否完成。

```bash
velero backup get
velero backup describe <name>
velero backup describe <name> --details    # 看资源与卷错误明细
velero backup logs <name>
```

`velero backup get` 列出状态：Completed、PartiallyFailed、Failed。`--details` 展开每个资源与卷的处理结果，`PartiallyFailed` 通常是某些资源权限不足或被 finalizer 卡住。`logs` 查具体报错堆栈。备份完成不代表卷数据都备到，要单独核对卷部分。

### 恢复命令

恢复从备份还原资源，可按命名空间映射、排除资源、是否恢复卷。

```bash
velero restore create --from-backup <name>
velero restore create --from-backup <name> --include-namespaces app --restore-volumes=true
velero restore create --from-backup <name> --namespace-mappings old:new
velero restore create --from-backup <name> --exclude-resources pods,deployments,services
velero restore get
velero restore describe <name> --details
```

`--namespace-mappings` 把源命名空间映射到新命名空间；`--restore-volumes=true` 才还原卷数据。恢复顺序先 CRD 再自定义资源，Velero 有内置依赖排序，但 CRD 没随备份恢复时对应资源会报 no matches for kind。恢复前确认目标集群存储类、API 版本与源集群兼容。

### 定时与跨集群迁移

定时备份用 Schedule，按周期自动创建备份；跨集群迁移走"源备份 → 新集群接同一 bucket → 恢复"。

```bash
velero schedule create daily --schedule "0 2 * * *" --include-volumes
velero schedule get
```

建议两条策略：daily-res 每天备份资源清单（不含卷），weekly-full 每周含卷全量。迁移到新集群的步骤：源集群 `backup create full --include-volumes`；新集群装 Velero 指向同一 bucket；新集群预建与源同名的 StorageClass；`backup get` 能看到备份后再 `restore create --from-backup full`。

### 卷数据核查

"备份了但没备到卷"是最常见问题，必须在备份详情里核对卷部分，而不是只看资源清单成功。

```bash
# 备份里到底有没有卷数据
velero backup describe <name> --details | grep -i volume

# 备份存储对象数量（MinIO/S3 后端）
mc ls -r myminio/velero-backup/backups/<name>/ | wc -l
```

卷能否备份取决于后端与卷类型：云盘支持快照插件时走快照；本地卷、hostPath 不支持快照，只能走文件备份插件（如 restic/kopia，以所装版本支持为准）。后端对象数量为 0 或卷部分标失败，说明卷数据没备上。恢复后 PVC Pending 先查目标集群 StorageClass 是否存在、名字是否一致。

### 常用组合

现场按场景串命令，先定位问题环节，再对照判据表下结论；前一步结果确认后再走下一步。

```bash
# ① 备份没备到卷：先看备份详情里的卷段，再回查存储位置与插件
velero backup describe <backup> --details | grep -i volume
velero backup get
velero backup describe <backup>          # 确认存储位置读得到、卷段有无失败

# ② 恢复到新命名空间：先预建同名 StorageClass，再做映射并看部分失败
kubectl get sc
velero restore create --from-backup <backup> --namespace-mappings old:new
velero restore describe <restore> --details

# ③ 迁移演练：源端含卷备份，新集群接同一 bucket，确认备份可见后再恢复
velero backup create full --include-volumes
velero backup get                        # 新集群能列出该备份才算接上同一对象存储
velero restore create --from-backup full

# ④ 定时备份没按时跑：看 schedule 最近备份时间，再查控制器日志
velero schedule get
kubectl -n velero logs deploy/velero     # 看 schedule 触发情况与报错堆栈
```

组合使用要点：卷段失败先回到插件与卷类型核对，不要只重跑备份；跨集群迁移务必先在隔离环境演练，资源清单与卷数据都核对通过后再对生产切流。

### 判据表

| 现象 | 首查 | 结论方向 |
| --- | --- | --- |
| restore 后 PVC Pending | StorageClass 存在与命名 | 类不存在或名字不同，需预建同名类 |
| restore 报 no matches for kind | CRD 是否先恢复 | 自定义资源缺 CRD，先恢复 CRD |
| 卷数据为空 | 是否含卷、卷类型支持 | 未加 `--include-volumes`，或 hostPath 不支持快照 |
| 备份 PartiallyFailed | 资源权限与 finalizer | 部分资源被卡或权限不足，看 details |
| 备份很慢 | 卷数据量与备份方式 | 无快照走文件上传，量大耗时长 |

### 五个坑

1. **以为备份自动含卷**：不加 `--include-volumes` 只存资源清单，卷数据为空；有状态数据备份必须显式包含卷并核查卷部分。
2. **快照缺云厂商插件**：云盘快照依赖对应 provider 插件，没装插件快照不生效；本地卷、hostPath 不支持快照，只能走文件备份插件，能力边界以官方文档为准。
3. **恢复不做命名空间与存储类映射**：跨集群或换命名空间时不映射，PVC 找不到对应类；恢复前预建同名 StorageClass，必要时配 namespace-mappings。
4. **Velero 替代不了 etcd 快照**：Velero 备份集群资源与卷，etcd 数据库仍需独立快照与恢复演练；两套备份各司其职，不能互相替代。
5. **不做恢复演练**：备份成功不等于能恢复；唯一验收标准是定期从备份实际还原到隔离环境，核对资源、卷数据与服务可用性，备份 TTL 与存储故障域也要定期复核。
