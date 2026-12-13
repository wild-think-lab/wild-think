---
title: 供应链与依赖安全：镜像、依赖和 CI 凭据（手把手）
module: 进阶篇
summary: 从"引了一个包，postinstall 把环境变量发走了"讲起，先讲清镜像、开源依赖、构建流水线三处入口的风险，再动手锁定依赖版本、校验下载、扫描依赖清单、收敛 CI 凭据，并写一份可执行的供应链检查单。
minutes: 170
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 不需要外网**：全章用 Python 标准库模拟与本地文件；哈希校验用 `sha256sum`（RHEL/Debian 都有）。

| 系统 | pip（可选） | sha256sum |
| --- | --- | --- |
| Rocky 9/8 | `python3-pip` | 自带 |
| CentOS 7 | `python3-pip` | 自带 |
| Ubuntu/Debian | `python3-pip` | 自带 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 实验 |
| 200MB 空间 | 造镜像层示意 |

```bash
python3 -V; sha256sum --version | head -1
mkdir -p ~/cn-lab/sec12 && cd ~/cn-lab/sec12
# 预期：Python 3.9+；sha256sum 可用
```

### 装法与发行版差异（审计 / 防火墙 / 完整性校验）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 审计 | `yum install -y audit`，`systemctl enable --now auditd` | `dnf install -y audit` | `apt install -y auditd`，`systemctl enable --now auditd` | 同 Ubuntu |
| 防火墙 | firewalld：`firewall-cmd --add-port=8080/tcp --permanent` | firewalld 同上 | ufw：`ufw allow 8080/tcp` | nftables：`nft add rule inet filter input tcp dport 8080 accept` |
| 文件完整性 | `yum install -y aide` | `dnf install -y aide` | `apt install -y aide` | 同 Ubuntu |
| 加固检查 | `yum install -y openscap-scanner` | `dnf install -y openscap-scanner` | `apt install -y libopenscap8` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 的 firewalld 版本较老，`--add-rich-rule` 部分语法不支持；Ubuntu 默认没开 ufw，`ufw status` 显示 `inactive` 时要先 `ufw enable`，否则规则不生效。

## 一、先弄懂：三处入口

### 三处入口

| 入口 | 风险 | 控制点 |
| --- | --- | --- |
| 基础镜像 | 自带漏洞/后门 | 固定 digest + 最小镜像 |
| 开源依赖 | 恶意包/漏洞/typosquatting | 锁版本 + 校验 + 扫描 |
| CI/CD | Token 泄露、构建被投毒 | 最小权限 + 短时凭据 |

### 三个"看起来没事"的事实

```text
1 latest 标签今天和明天可能不是同一个镜像
2 依赖的依赖（传递依赖）才是漏洞大头
3 CI 里的长期 Token 一旦泄露，等于代码仓库被接管
```

### 四个不可协商项

| 项 | 要求 |
| --- | --- |
| 镜像 | 用 digest 固定 |
| 依赖 | 有 lock 文件并提交 |
| 校验 | 下载校验哈希/签名 |
| 凭据 | 短时、最小权限、可撤销 |

## 二、动手 A：依赖锁定与校验

### 第 1 步：看清"不锁版本"的后果

```bash
cat > deps_loose.txt <<'EOF'
requests
flask>=2.0
pyyaml
EOF
cat > deps_locked.txt <<'EOF'
requests==2.32.3 --hash=sha256:70761cfe03c773ceb22aa2f671b4757976145175cdfca038c02654d061d6dcc6
flask==3.0.3 --hash=sha256:0a5e6f4d5b6a1c0c2a0f5f3c9b3e0b8f0b0c1b1a2c3d4e5f60718293a4b5c6d7
pyyaml==6.0.2 --hash=sha256:9c0e1e0e5b8b2b0e5c5b8a0f2b8a3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d
EOF
echo "宽松声明：$(grep -vc '==' deps_loose.txt) 个未锁版本"
echo "锁定声明：$(grep -c '==' deps_locked.txt) 个已锁版本，含哈希"
# 预期：宽松声明无版本无哈希；锁定声明带哈希
```

| 做法 | 风险 |
| --- | --- |
| `requests` | 任意新版本 |
| `requests>=2.0` | 任意 ≥2.0 |
| `requests==2.32.3` | 固定版本 |
| `== + --hash` | 固定且防篡改 |

### 第 2 步：本地校验一个下载包

```bash
# 造一个"发布包"并计算哈希，模拟校验流程
head -c 200000 /dev/urandom > pkg.tar.gz
sha256sum pkg.tar.gz | tee pkg.tar.gz.sha256
# 下载后校验
sha256sum -c pkg.tar.gz.sha256
# 篡改后校验
printf 'x' | dd of=pkg.tar.gz bs=1 seek=50 conv=notrunc 2>/dev/null
sha256sum -c pkg.tar.gz.sha256 2>&1 | tail -2
# 预期：第一次 OK；第二次 FAILED
```

### 第 3 步：扫描依赖清单（无需联网）

```bash
cat > scan_deps.py <<'PY'
import json, re

# 模拟一份"依赖 + 已知漏洞"的数据库
VULN_DB = {
    'flask': {'<2.3.0': ['CVE-2023-30861']},
    'requests': {'<2.31.0': ['CVE-2023-32681']},
    'pyyaml': {'<6.0.1': ['CVE-2023-44271']},
}

def parse_req(path):
    out = []
    for line in open(path):
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        m = re.match(r'([A-Za-z0-9_.\-]+)==([\d.]+)', line)
        if m:
            out.append((m.group(1), m.group(2)))
    return out

def cmp_ver(a, b):
    ta = tuple(int(x) for x in a.split('.'))
    tb = tuple(int(x) for x in b.split('.'))
    return (ta > tb) - (ta < tb)

deps = parse_req('deps_locked.txt')
print('解析依赖:', deps)
for name, ver in deps:
    rules = VULN_DB.get(name, {})
    for cond, cves in rules.items():
        limit = cond.lstrip('<')
        if cmp_ver(ver, limit) < 0:
            print(f'⚠️ {name} {ver} 命中 {cond}: {cves}')
print('扫描完成')
PY
python3 scan_deps.py
# 预期：按模拟库给出命中（版本高于阈值则不命中）
```

> 真实项目用 `pip-audit`、`npm audit`、`trivy fs`、`grype` 等做同样的事；关键是**把结果接进 CI 并阻断**。

## 三、动手 B：镜像与构建

### 第 1 步：为什么必须用 digest

```bash
cat > image_policy.md <<'MD'
# 镜像引用规范
❌ nginx:latest
❌ nginx:1.25
✅ nginx@sha256:6b1f2c...（固定 digest）

理由：tag 可变，digest 不可变；审计时能证明"当时用的是哪个镜像"
MD
cat image_policy.md
# 预期：三种写法的差别
```

### 第 2 步：最小镜像与多阶段

```bash
cat > Dockerfile.good <<'DOCKER'
# 第一阶段：构建
FROM golang:1.22-alpine@sha256:0000000000000000000000000000000000000000000000000000000000000000 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/app ./cmd/app

# 第二阶段：运行（无编译工具、无包管理器）
FROM gcr.io/distroless/static-debian12@sha256:1111111111111111111111111111111111111111111111111111111111111111
COPY --from=build /out/app /app
USER 65532:65532
ENTRYPOINT ["/app"]
DOCKER
cat Dockerfile.good
# 预期：两阶段、固定 digest、非 root、无 shell
```

| 做法 | 收益 |
| --- | --- |
| 多阶段构建 | 运行镜像不含编译器 |
| distroless/alpine | 攻击面小 |
| 非 root | 提权难度高 |
| `go mod verify` | 依赖未被篡改 |

### 第 3 步：镜像扫描与准入

| 阶段 | 动作 |
| --- | --- |
| 构建时 | 扫 OS 包与语言依赖，高危阻断 |
| 推送时 | 签名（cosign） |
| 部署时 | 准入控制只允许已签名镜像 |
| 运行时 | 只读根文件系统、无特权 |

```bash
cat > admission.md <<'MD'
# 准入规则（示意）
- 镜像必须来自内部仓库
- 必须有签名且签名者在白名单
- 不允许 latest 标签
- 不允许 privileged / hostPath 敏感路径
- 不允许 root 用户运行
MD
cat admission.md
# 预期：五条可直接落成策略
```

## 四、动手 C：CI 凭据与检查单

### 第 1 步：CI Token 的三条红线

| 红线 | 说明 |
| --- | --- |
| 不用长期个人 Token | 用工作负载身份/短期凭据 |
| 不放到能被 PR 读取的环境 | fork PR 不给密钥 |
| 权限最小 | 只给当前流水线需要的仓库/命名空间 |

```bash
cat > ci_rules.md <<'MD'
# CI 凭据规范
1 优先 OIDC 联合身份（云厂商短期凭据），不落长期 AK
2 密钥按环境隔离（dev/staging/prod 不共用）
3 流水线日志禁止打印密钥（用掩码变量）
4 所有密钥有轮换周期与撤销流程
5 第三方 Action/插件固定到 commit SHA，不用 @main
MD
cat ci_rules.md
# 预期：五条，含"固定到 commit SHA"
```

### 第 2 步：检查流水线配置的五处

| 检查 | 不合格示例 |
| --- | --- |
| Action 版本 | `uses: actions/checkout@main` |
| 权限声明 | `permissions: write-all` |
| 密钥注入 | 明文写在 yml |
| 缓存投毒 | 缓存 key 可被 PR 控制 |
| 制品 | 未签名、可被覆盖 |

```bash
cat > ci_badgood.yml <<'YAML'
# ❌ 差
# uses: actions/checkout@main
# permissions: write-all
# env: { TOKEN: ghp_xxx }

# ✅ 好（示意）
name: build
on: [push]
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@8e8c483db84b4bee98b60c0593521ed34d9990e8  # 固定 SHA
      - run: make test
YAML
cat ci_badgood.yml
# 预期：对比清晰
```

### 第 3 步：供应链检查单（上线前）

```bash
cat > supply_chain.md <<'MD'
## 镜像
- [ ] 基础镜像固定 digest，非 latest
- [ ] 运行镜像最小化（无编译器/无包管理器）
- [ ] 非 root 运行
- [ ] 高危漏洞为 0（或已书面接受）

## 依赖
- [ ] 有 lock 文件且提交
- [ ] 下载校验哈希/签名
- [ ] 传递依赖已扫描
- [ ] 新增依赖经过评审（谁引入、为什么）

## 流水线
- [ ] Action/插件固定版本（SHA）
- [ ] 权限最小化
- [ ] 无长期密钥；使用短期凭据
- [ ] 制品签名并可追溯

## 运行时
- [ ] 只读根文件系统
- [ ] 无特权、无 hostPath
- [ ] 出网受控（白名单）
MD
cat supply_chain.md
# 预期：四组共 15 项
```

### 第 4 步：出一份 SBOM（概念 + 本地演示）

```bash
cat > sbom_demo.py <<'PY'
import json, hashlib, os, datetime

# 极简 SBOM：记录你交付物里有什么
artifacts = ['pkg.tar.gz']
sbom = {
    'created': datetime.datetime.now(datetime.timezone.utc).isoformat(),
    'components': [],
}
for a in artifacts:
    if os.path.exists(a):
        h = hashlib.sha256(open(a, 'rb').read()).hexdigest()
        sbom['components'].append({'name': a, 'sha256': h, 'size': os.path.getsize(a)})

json.dump(sbom, open('sbom.json', 'w'), ensure_ascii=False, indent=1)
print(json.dumps(sbom, ensure_ascii=False, indent=1)[:400])
print('用途：出事时能快速回答"这个版本里到底有什么"')
PY
python3 sbom_demo.py
# 预期：生成 sbom.json 记录组件与哈希
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 同一 tag 行为变了 | 镜像被覆盖 | 是否用 digest |
| 构建突然失败 | 依赖被下架/篡改 | 是否 lock + hash |
| CI 密钥泄露 | 长期 Token 明文 | 是否短期凭据 |
| 漏洞总扫不完 | 传递依赖未管 | SBOM + 扫描 |
| 生产跑了非预期代码 | 制品未签名 | 准入控制 |

## 六、五个坑

1. **用 `latest`**
   现象：不可复现、不可审计。
   怎么避免：digest。

2. **只锁直接依赖**
   现象：传递依赖漂移。
   怎么避免：lock 文件含全树。

3. **`go get`/`npm i` 不校验**
   现象：供应链投毒。
   怎么避免：`go mod verify`、`npm ci`、hash。

4. **CI 用个人长期 Token**
   现象：离职/泄露即失控。
   怎么避免：OIDC 短期凭据。

5. **Action 用 `@main`**
   现象：上游改了你跟着变。
   怎么避免：固定 SHA。

## 七、本章要点与练习

**要点**

- 三处入口：基础镜像、开源依赖、CI 凭据；
- 镜像用 digest，依赖用 lock + hash；
- 传递依赖才是漏洞大头；
- CI 用短期凭据、最小权限、固定 Action 版本；
- SBOM 让"里面有什么"可回答。

**练习**

1. 用 `scan_deps.py` 扫你项目依赖并列出命中项。
2. 把 `deps_loose.txt` 改成带哈希的锁定形式。
3. 给你项目的 Dockerfile 加多阶段 + 非 root。
4. 检查你 CI 配置的五处风险并列出整改项。
5. 用 `supply_chain.md` 做一次上线前自评。
