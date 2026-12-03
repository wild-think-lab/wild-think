---
title: SSH 证书认证：用 CA 替代 authorized_keys 分发
description: 从 authorized_keys 逐台分发的痛点出发，讲清 SSH CA 的签发模型、TrustedUserCAKeys 与 principals 授权、host 证书与 KRL 吊销，以及证书有效期与自动化签发流程。
date: 2025-07-07
tags: [SSH,安全,权限]
---

### 起因：每加一个人，就要把公钥拷到三十台机器上

团队从三五台涨到三十台机器时，authorized_keys 分发模式的问题集中冒出来：新人入职要逐台 `ssh-copy-id`，有人离职要逐台删公钥，哪台漏改了就留下一个还能登录的入口；机器重装、轮换密钥之后，又要重新同步一遍。这种"每台机器各自持有一份信任列表"的做法，规模一大就管不住。SSH 证书认证换了一个思路：不把每个人的公钥放到目标机器上，而是由一把 CA 给公钥签一张短期证书，目标机器只信任 CA 公钥本身。

### CA 模型：一把离线 CA，签出用户证书

CA 密钥只负责签发，不直接登录任何机器，平时离线保管。先在受控的签发机上生成 ed25519 CA 密钥：

```bash
# 在签发机上生成 CA 密钥对（ca 为私钥，ca.pub 为公钥）
ssh-keygen -t ed25519 -f ca -C "ssh-ca-2026"

# 用 CA 给用户公钥签名，-I 为证书身份标识，-n 为允许的 principals，-V 为有效期
ssh-keygen -s ca -I "alice-2026" -n alice,deploy -V +52w ~/.ssh/id_ed25519.pub
# 生成与公钥同名、后缀 -cert.pub 的证书：id_ed25519-cert.pub
```

证书里绑定了用户公钥、身份标识、principals 列表和有效期。登录时客户端同时出示私钥与证书，服务端用 CA 公钥验签，不再需要把用户公钥写进 authorized_keys。`-V +52w` 表示五十二个周后过期；更短的有效期（比如几天到几周）配合自动续期，离职或密钥泄露后的暴露窗口更小。有效期的具体格式以 `ssh-keygen` 手册为准。

### 服务端信任：TrustedUserCAKeys 与 principals 授权

目标机器不需要认识每个人，只需要信任 CA 公钥。在 sshd_config 里指定 CA 公钥文件：

```conf
# /etc/ssh/sshd_config
TrustedUserCAKeys /etc/ssh/ca_user.pub
AuthorizedPrincipalsFile /etc/ssh/auth_principals/%u
```

`AuthorizedPrincipalsFile` 可选。不配置时，证书的 principals 只要包含目标本地用户名即可登录；配置后，每个用户名下的 principals 文件才决定该证书在这台机器上能用哪个身份进入。例如 `/etc/ssh/auth_principals/alice` 里写 `deploy`，就表示这张带 `deploy` principal 的证书能以 alice 的身份登录。

| 对比项 | authorized_keys 模式 | SSH CA 模式 |
| --- | --- | --- |
| 信任对象 | 每台机器持有用户公钥列表 | 每台机器只持有 CA 公钥 |
| 人员入职 | 逐台拷贝公钥 | 签发一张证书即可 |
| 人员离职 | 逐台删除公钥 | 吊销证书或等其过期 |
| 轮换密钥 | 重新同步所有机器 | 重新签发证书 |
| 授权粒度 | 公钥级别 | principals 级别，可按机器映射 |

改完配置先 `sshd -t` 校验语法，保留一条已登录会话再 reload，避免把自己锁在门外。

### host 证书与 @cert-authority：别再手动确认主机指纹

用户证书解决"人能不能进来"，host 证书解决"机器是不是真的"。把各主机的公钥用 CA 签成 host 证书，证书 principals 写主机名；客户端在 known_hosts 里用 `@cert-authority` 声明信任这把主机 CA：

```
# ~/.ssh/known_hosts
@cert-authority *.example.com ssh-ed25519 AAAA...主机CA公钥...
```

这样客户端第一次连入时，校验主机证书的签发者即可，不需要逐台核对或盲目接受指纹。host 证书的签发主体与用户 CA 应分开保管，一把 CA 同时签人和签机器，权限边界会混在一起。

### 吊销：RevokedKeys、KRL 与有效期

证书还没过期但需要作废时，走吊销机制。简单做法是把公钥加入 `RevokedKeys` 文件；规模更大时用 KRL（密钥吊销列表）二进制格式：

```bash
# 生成空 KRL，再追加要吊销的公钥
sudo ssh-keygen -k -f /etc/ssh/revoked.krl
sudo ssh-keygen -k -f /etc/ssh/revoked.krl -u ~/.ssh/id_ed25519.pub

# 查询某公钥是否在吊销列表中
ssh-keygen -Qf /etc/ssh/revoked.krl ~/.ssh/id_ed25519.pub
```

sshd_config 里用 `RevokedKeys /etc/ssh/revoked.krl` 指向列表。吊销列表不在线分发，需要人工同步到各台机器，这也是证书有效期不能设太长的原因：过期证书天然失效，不必依赖吊销机制及时送达。

### 自动化签发：有效期、审批与流转

手工 `ssh-keygen -s` 适合实验环境，生产环境要把签发收口成流程：员工在自助平台申请短期证书，审批通过后由后端用 CA 签名，绑定 principals、有效期与申请人标识；CA 私钥放在受控的签发服务或密钥保管设施里，不直接下发给个人。principals 可以进一步对接 sudo 授权：把证书 principal 与 `sudoers` 规则映射，登录身份决定能执行哪些命令，而不是拿到 shell 就等于全权。

落地顺序建议是：先在少量测试机上开 `TrustedUserCAKeys` 跑通签发与登录，验证 principals 映射和过期行为，再分批替换 authorized_keys；存量公钥保留一段时间作为回退路径，确认证书链路稳定后再清理。

### 本章要点

- SSH CA 用"信任一把 CA 公钥"替代"逐台分发用户公钥"，解决入职、离职、密钥轮换的同步成本
- 签发命令核心是 `-s` 指定 CA、`-I` 身份标识、`-n` principals、`-V` 有效期，证书以 `-cert.pub` 形式随私钥使用
- 服务端通过 `TrustedUserCAKeys` 信任 CA，`AuthorizedPrincipalsFile` 把 principal 按机器映射到本地用户
- host 证书配合 `@cert-authority` 解决主机身份校验，用户 CA 与主机 CA 应分开保管
- 吊销走 `RevokedKeys` 或 KRL，且需要同步到各机器；短有效期是比吊销更可靠的兜底
- 生产环境把签发收进审批与自助流程，CA 私钥离线或受控保存，principals 再对接 sudo 授权
