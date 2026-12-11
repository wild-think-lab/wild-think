---
title: 第 8 章 · 虚拟环境与依赖管理（手把手）
module: 熟练篇
summary: 从"为什么不能全局装包"讲起，逐步建 venv、锁 requirements、换台机器复原、处理多版本冲突，最后用 pip-tools 与国内镜像把流程做顺。
minutes: 80
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

- **Python 3.10+**：`python3 -V`
- **`venv` 模块**：Ubuntu 的 `python3-venv` 是单独包，不装会报 `ensurepip is not available`
- **网络**：能访问 PyPI（慢的话配国内镜像）
- **工作目录**：`mkdir -p ~/py-lab && cd ~/py-lab`

```bash
cd ~/py-lab
python3 -V
python3 -c "import venv; print('venv ok')"
# 预期：Python 3.10+ 与 venv ok
```

**装 Python 与 venv：**

```bash
# Ubuntu / Debian（python3-venv 必须单独装）
sudo apt update && sudo apt install -y python3 python3-venv python3-pip

# Rocky / Alma 9
sudo dnf install -y python3.12 python3.12-pip

# CentOS 7 自带 3.6，太旧
sudo yum install -y centos-release-scl && sudo yum install -y rh-python38
scl enable rh-python38 bash && python3 -V
```

## 一、先弄懂：为什么必须用虚拟环境

系统 Python 是**操作系统的**：`dnf`、`apt`、云厂商 agent 都依赖它。你 `sudo pip install` 装一个包，可能把系统工具依赖的版本覆盖掉，最惨的结果是包管理器本身坏掉。

虚拟环境解决三件事：

1. **隔离**：每个项目一个 `site-packages`，互不污染；
2. **可复现**：`requirements.txt` 锁版本，换机器照样装；
3. **可丢弃**：项目删了直接 `rm -rf .venv`，不留垃圾。

### venv 里到底有什么

```text
.venv/
├── bin/
│   ├── python -> /usr/bin/python3    # 软链到基础解释器
│   ├── pip
│   └── activate                      # 激活脚本
└── lib/python3.x/site-packages/      # 装的包都在这
```

**`.venv` 不进 git**：它包含绝对路径与平台相关二进制，提交了别人也用不了。

### 依赖锁定的三种粒度

| 方式 | 文件 | 特点 |
| --- | --- | --- |
| 手写 | `requirements.txt` | 简单，容易漏间接依赖 |
| 冻结 | `pip freeze` | 精确到间接依赖，但难读 |
| 分层 | `requirements.in` + `pip-compile` | 人写直接依赖，工具算全量 |

**生产推荐分层**：`requirements.in` 只写 `flask`、`requests`，`pip-compile` 生成带全部版本的 `requirements.txt`。

## 二、动手 A：建环境、装包、锁版本

### 第 1 步：创建并激活

```bash
cd ~/py-lab
python3 -m venv .venv
source .venv/bin/activate

which python
# 预期：/home/你的用户/py-lab/.venv/bin/python

python -V
pip -V
# 预期：pip 指向 .venv 里的路径
```

**Windows**：`py -3 -m venv .venv`，激活 `.venv\Scripts\activate`，命令里 `python3` 换成 `python`。

**激活失败的常见原因**：

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| `ensurepip is not available` | Ubuntu 没装 `python3-venv` | `apt install python3-venv` |
| `Permission denied` | 在系统目录建 venv | 换到家目录 |
| 激活后 `which python` 还是系统路径 | 用了 `sh` 不是 `bash`/`zsh` | 换 shell 或 `. .venv/bin/activate` |
| Windows PowerShell 禁止脚本 | 执行策略限制 | `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` |

### 第 2 步：装几个包

```bash
pip install requests==2.31.0
pip install "flask>=3.0,<4"

pip list
# 预期：Flask、requests 及其依赖（click、jinja2、urllib3…）都在
```

**版本约束写法**：

| 写法 | 含义 |
| --- | --- |
| `==2.31.0` | 精确 |
| `>=2.31,<3` | 范围 |
| `~=2.31` | 兼容（≥2.31, <3.0） |
| 不写 | 最新，最危险 |

### 第 3 步：冻结依赖

```bash
pip freeze > requirements.txt
cat requirements.txt
# 预期：每行 包名==版本，包含间接依赖（如 blinker、itsdangerous）
```

```bash
# 换台机器复原（模拟）
python3 -m venv /tmp/test-venv
source /tmp/test-venv/bin/activate
pip install -r requirements.txt
python -c "import flask, requests; print('deps ok')"
deactivate
# 预期：deps ok
```

**`pip freeze` 的坑**：它会把当前环境里所有包都写进去，包括你随手装的调试工具。干净做法是先 `pip list --not-required` 看顶层依赖，或者用 pip-tools。

### 第 4 步：分层依赖（pip-tools）

```bash
pip install pip-tools

cat > requirements.in <<'EOF'
flask>=3.0,<4
requests==2.31.0
EOF

pip-compile requirements.in
# 预期：生成 requirements.txt，带 "# via" 注释说明每个包被谁依赖
head -20 requirements.txt
```

```bash
pip-sync requirements.txt
# 预期：环境被同步成与文件完全一致（多删少补）
```

**`pip-sync` 会删掉不在文件里的包**，别在有手工安装的环境里随便跑。

### 第 5 步：国内镜像加速

```bash
pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple
pip config list
# 预期：global.index-url='https://pypi.tuna.tsinghua.edu.cn/simple'

pip install --dry-run requests
# 预期：能快速解析，不超时
```

配置写在 `~/.config/pip/pip.conf`（Linux）或 `%APPDATA%\pip\pip.ini`（Windows），**不要写进项目**，除非团队统一。

## 三、动手 B：三个真实故障与处置

### 第 1 步：`externally-managed-environment`

Ubuntu 23.04+ / Debian 12 直接 `pip install` 会报：

```text
error: externally-managed-environment
× This environment is externally managed
```

**正确处置**：用 venv（本章做法）。**错误处置**：`--break-system-packages`，会把系统 Python 搞乱。

```bash
# 验证：在 venv 里装就不报错
source ~/py-lab/.venv/bin/activate
pip install requests
# 预期：成功
```

### 第 2 步：版本冲突

```bash
pip install "urllib3<2"
pip install requests==2.31.0
# 预期：可能报 ResolutionImpossible 或把 urllib3 升级/降级

pip check
# 预期：列出不兼容的依赖关系，如 "requests 2.31.0 requires urllib3<3,>=1.21.1, but you have urllib3 1.26.18"
```

处置顺序：

1. `pip check` 看谁和谁冲突；
2. 优先放宽间接依赖的约束，而不是硬压版本；
3. 实在解不开，用 `pip-compile` 让它算一个可行组合。

### 第 3 步：包名与 import 名不一致

```bash
pip install python-dateutil
python -c "import dateutil; print(dateutil.__version__)"
# 预期：能导入，但包名是 python-dateutil，import 名是 dateutil
```

**排查**：`pip show 包名` 看 `Name`，或 `python -c "import 模块; print(模块.__file__)"` 确认来源。

## 四、动手 C：把项目做成"换机即跑"

### 第 1 步：标准项目结构

```bash
mkdir -p ~/py-lab/demo-app && cd ~/py-lab/demo-app
cat > app.py <<'EOF'
import requests
from flask import Flask

app = Flask(__name__)

@app.get("/")
def index():
    return {"status": "ok", "requests": requests.__version__}

if __name__ == "__main__":
    app.run(host="0.0.0.0", port=8000)
EOF

cat > requirements.in <<'EOF'
flask>=3.0,<4
requests==2.31.0
EOF

cat > .gitignore <<'EOF'
.venv/
__pycache__/
*.pyc
.env
EOF
```

### 第 2 步：从零复原并运行

```bash
cd ~/py-lab/demo-app
python3 -m venv .venv && source .venv/bin/activate
pip install pip-tools
pip-compile requirements.in
pip-sync requirements.txt
python app.py
# 预期：Running on http://0.0.0.0:8000
```

另开终端：

```bash
curl -sS http://127.0.0.1:8000/
# 预期：{"requests":"2.31.0","status":"ok"}
```

### 第 3 步：锁定 Python 版本

`requirements.txt` 锁不住解释器版本。在 `README.md` 或 `.python-version` 里写清：

```text
Python 3.11（3.10 也可，3.8 不支持 flask 3）
```

多人协作可以用 `uv`（更快）或 `pyenv` 管版本，但原则不变：**解释器版本 + 依赖版本都要写死**。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `ModuleNotFoundError` | 没激活 venv / 装到别的环境 | `which python`、`pip -V` |
| `externally-managed-environment` | 系统 Python 被保护 | 用 venv，别加 `--break-system-packages` |
| `ensurepip is not available` | 缺 `python3-venv` | `apt install python3-venv` |
| `pip install` 很慢/超时 | 没配镜像 | `pip config set global.index-url ...` |
| `ResolutionImpossible` | 版本约束互斥 | `pip check`，放宽约束或用 pip-compile |
| 换机器装完跑不起来 | 没锁版本 / Python 版本不同 | 对比 `pip freeze` 与 `python -V` |
| `pip-sync` 删了包 | 文件里没有它 | 先补进 `requirements.in` 再 sync |
| 提交了 `.venv` | `.gitignore` 没写 | 加 `.venv/` 并从 git 移除 |

## 六、五个坑

1. **`sudo pip install`**
   现象：某天 `apt` 或 `dnf` 报 Python 依赖错误。
   原因：覆盖了系统 site-packages。
   怎么避免：永远在 venv 里装；系统级只用发行版包管理器。

2. **不锁版本**
   现象：今天能跑，下周重装就报 API 变了。
   原因：`pip install flask` 装到了新大版本。
   怎么避免：`requirements.txt` 精确到版本，提交进 git。

3. **提交 `.venv`**
   现象：仓库巨大，别人 clone 下来路径全错。
   原因：venv 不可移植。
   怎么避免：`.gitignore` 加 `.venv/`，只提交依赖文件。

4. **`pip freeze` 当唯一依赖源**
   现象：混进了调试工具，生产装一堆没用的包。
   原因：freeze 导出整个环境。
   怎么避免：`requirements.in` 写直接依赖，`pip-compile` 生成锁定文件。

5. **`--break-system-packages` 硬上**
   现象：系统工具链坏掉，重装系统才恢复。
   原因：绕过 PEP 668 保护。
   怎么避免：用 venv；容器里也建 venv 或直接用镜像的包管理。

## 七、本章要点与练习

**要点**

- 每个项目一个 `.venv`，不进 git；
- `pip freeze` 能锁但会混入无关包，生产用 `pip-compile` 分层；
- Ubuntu 的 `python3-venv` 要单独装；
- `externally-managed-environment` 的正确解法是 venv，不是 `--break-system-packages`；
- 可复现 = 解释器版本 + 依赖版本都写死。

**练习**

1. 建两个 venv，分别装 `requests==2.31.0` 与 `requests==2.28.0`，验证互不影响。
2. 用 `pip-compile` 生成锁定文件，删掉 venv 后从零复原并跑通 `demo-app`。
3. 故意 `pip install "urllib3<2"` 制造冲突，用 `pip check` 定位并解决。
4. 在 `.gitignore` 里加 `.venv/`，`git status` 确认它不再出现。
5. 把 pip 镜像配好，记录安装 10 个包前后的耗时差异。
