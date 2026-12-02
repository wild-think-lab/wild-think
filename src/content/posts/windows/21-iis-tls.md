---
title: IIS 证书与 TLS 加固
description: 从证书导入绑定、SNI 与续期重绑，到 SCHANNEL 协议版本与套件加固，理清 IIS 上 HTTPS 合规的落地步骤。
date: 2026-02-03
tags: [Windows, IIS, TLS, 加固]
---

### 起因：浏览器能开，部分客户端却握手失败

一次合规扫描指出某台 Web 服务器仍允许 TLS 1.0 协商，另一处现象是 Chrome 能打开站点，但老版本的 Java 客户端报证书链不可信。这两件事分属两侧：证书侧管"客户端凭什么信任这张证书"，协议侧管"双方用什么版本和套件加密这次通信"。本篇只讲这两件事，不涉及应用程序池回收、503 这类站点运行时故障。

### 证书导入与绑定

PFX 文件里同时带证书和私钥，导入本机存储后才能被 IIS 取用。以管理员身份打开 PowerShell：

```powershell
Import-PfxCertificate -FilePath C:\certs\site.pfx -CertStoreLocation Cert:\LocalMachine\My
```

执行时会提示输入 PFX 密码。导入成功后，证书出现在 `Cert:\LocalMachine\My`（即 IIS 管理器里的"服务器证书"）。绑定环节在 IIS 管理器中完成：选中站点 → 绑定 → 添加或编辑 HTTPS 绑定，端口 443，选定证书。一台主机上挂多个 HTTPS 站点时，必须勾选"需要服务器名称指示（SNI）"并填写主机名；否则不同证书的站点会共用一个默认证书，访问域名与证书不匹配。

命令行查看当前 SSL 绑定，不用逐个站点点开：

```powershell
netsh http show sslcert
```

输出按 IP:端口 列出 `Certificate Hash`、`Application ID`、`Host Name` 等字段。`Host Name` 为空说明这是不带 SNI 的默认绑定；多个站点挤在同一 IP:443 上而没有 SNI，第二个站点的证书根本不会被使用。

### 续期后必须重新绑定的坑

证书到期替换时，只把新 PFX 导入存储并不够：IIS 绑定记录的是旧证书的指纹（thumbprint），新证书导入后绑定仍指向旧证书。正确顺序是先导入新证书，再编辑站点绑定把证书切换到新条目，最后用 `netsh http show sslcert` 核对指纹已更新。

常见漏网场景：旧证书过期前站点访问正常，过期后浏览器报错，而管理员在证书存储里能看到一张"新证书"，却没意识到绑定还指着旧的那张。排查时先比对绑定里的指纹与新证书指纹是否一致，再谈协议版本问题。

### 协议版本加固

SCHANNEL 是 Windows 的 TLS 栈，协议版本通过注册表按客户端/服务端两个方向分别控制。禁用服务端 TLS 1.0 的路径如下：

```powershell
$base = 'HKLM:\SYSTEM\CurrentControlSet\Control\SecurityProviders\SCHANNEL\Protocols\TLS 1.0\Server'
New-Item -Path $base -Force | Out-Null
New-ItemProperty -Path $base -Name Enabled -Value 0 -PropertyType DWord -Force
New-ItemProperty -Path $base -Name DisabledByDefault -Value 1 -PropertyType DWord -Force
```

TLS 1.1 按同样路径操作，只把协议名换掉。改完后重启 HTTP 服务或整机，新的协商策略才生效。支持的密码套件用 `Get-TlsCipherSuite` 列出；需要启用某个套件时用 `Enable-TlsCipherSuite`，需要调整顺序则把套件名称传入 cmdlet 后按偏好排列。

```powershell
Get-TlsCipherSuite
Enable-TlsCipherSuite -Name TLS_AES_256_GCM_SHA384
```

IISCrypto 这类工具只是把注册表路径和套件顺序做成图形化界面，工具生成的策略仍要自己复核：它不是加固方案本身，真正落地的是 SCHANNEL 注册表项与绑定配置。只跑一遍工具而不核查禁用了哪些协议、留了哪些套件，等于把加固决策交给第三方默认值。

### HSTS、重定向与证书链完整性

对外站点在 HTTPS 可用之后，应加上 HTTP 到 HTTPS 的永久重定向，并在响应中下发 HSTS 头，明确告知浏览器后续只走 HTTPS。证书链不完整的典型表现是：本机浏览器因为缓存了中间证书而能正常打开，另一台全新系统或移动端、嵌入式客户端却报证书链不受信。原因是签发链上的中间证书没有随站点一起下发，或导入 PFX 时中间链没有被一并带入。

判断链是否完整，用另一台没有缓存过该站点证书的设备访问，或用独立的证书链检测工具复核。浏览器地址栏的锁标只证明当前设备信任，不代表所有客户端信任。

### 判断表：站点协议口径怎么定

| 站点类型 | 协议口径 | 说明 |
| --- | --- | --- |
| 对外门户、登录系统、交易接口 | 仅保留 TLS 1.2 及以上，禁用 1.0/1.1 | 涉及认证与个人信息，按合规基线收紧 |
| 对接外部 API 的集成站点 | 与外部调用方确认最低版本后再收紧 | 老调用方不支持 1.2 时先排期改造，不要长期留在 1.0 |
| 纯内网、只读、无认证的测试站点 | 可暂缓禁用旧版本，但应纳入整改清单 | 暂缓不是永久保留，避免长期暴露在旧协议上 |
| 一台主机多 HTTPS 站点 | 全部启用 SNI 并核对主机名 | 无 SNI 的默认绑定只应留一个站点使用 |
| 续期后的站点 | 重新绑定新证书并核对指纹 | 导入新证书不等于绑定已切换 |

### 本章要点

- 证书导入本机存储后，还要在站点绑定中选定并配置 SNI，多证书共存时缺一不可
- `netsh http show sslcert` 用来核对绑定指纹、IP:端口 与 Host Name，比逐站点点开更可靠
- 续期换证书必须重新绑定，绑定记录的是指纹，新证书不会自动接替旧绑定
- 协议版本在 SCHANNEL 注册表按 Server/Client 方向分别禁用，改完重启生效
- 证书链不完整会出现本机能开、新设备或其他客户端报错，需在干净环境下复核
- 对外与涉认证站点收紧到 TLS 1.2+，内网站点暂缓但要列入整改，IISCrypto 只作辅助工具
