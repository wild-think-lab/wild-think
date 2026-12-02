---
title: Go 配置管理：flag、环境变量、文件三层优先级
description: 命令行 flag 最高、环境变量次之、文件兜底，讲清显式设置判断、合并顺序与 fail fast 校验。
date: 2024-07-04
tags: [Go, 配置, 工程化]
---

### 起因：默认值和"没传"被混为一谈

配置读取最常见的坑是把"代码里的默认值"和"用户显式给的值"当成一回事。环境变量里设了一个地址，命令行又传了覆盖；配置文件里写了超时，部署时用环境变量临时调高。如果只看最终取值，没法判断这个值来自哪一层，排查时既不知道是文件改的，也不知道是环境变量盖的。

清晰的优先级是三层：配置文件兜底，环境变量覆盖文件，命令行 flag 再覆盖环境变量。启动时按这个顺序合并，缺什么补什么，缺到必填项时直接失败。

### 三层优先级：谁后写谁生效

合并顺序从低到高：先读配置文件得到基线，再用环境变量覆盖能取到的项，最后用命令行 flag 覆盖被显式设置的项。这样本地开发靠文件给默认值，部署靠环境变量注入，临时排查靠命令行覆盖，三层互不打架。

```go
type Config struct {
	Addr    string
	Timeout time.Duration
	Debug   bool
}
```

### 判断 flag 是否被显式设置：用 flag.Visit

不能拿"当前值不等于默认值"判断用户有没有传参——用户传的值恰好等于默认值时会被漏掉。`flag.Visit` 只遍历命令行上实际出现过的参数，遍历到的才是显式设置。

```go
set := map[string]bool{}
flag.Visit(func(f *flag.Flag) {
	set[f.Name] = true
})
```

`flag.Visit` 遍历已设置的；`flag.VisitAll` 遍历所有参数，包括默认值。需要区分"命令行给过"和"参数存在"时，用前者。

### 环境变量：os.Getenv 与 os.LookupEnv 的差别

`os.Getenv` 取值，未设置时返回空字符串，没法区分"没设"和"设成空串"。`os.LookupEnv` 返回值和布尔标记，标记为 false 才是变量不存在。需要判断变量是否存在时用后者。

```go
if v, ok := os.LookupEnv("APP_ADDR"); ok {
	cfg.Addr = v
}
```

时长值从环境变量取到字符串后，用 `time.ParseDuration` 解析，`10s`、`2m` 这种写法直接可用；解析失败要按配置错误处理，不要静默回退到默认值。

### 配置文件：JSON 不引依赖，YAML 要引第三方

文件格式按代价选。`encoding/json` 是标准库，读进来反序列化到结构体即可；YAML 需要引入 `gopkg.in/yaml.v3`，多一个外部依赖和版本跟随成本。内部工具、容器环境能拿到 JSON 就优先 JSON；对接既有 YAML 配置时再用 yaml.v3。

```go
data, err := os.ReadFile("config.json")
if err != nil {
	return err
}
if err := json.Unmarshal(data, &cfg); err != nil {
	return err
}
```

文件不存在在三层模型里不一定是错误——环境变量或命令行可以完全提供配置；但必填项在合并结束后仍为空，必须启动即失败。

### 合并代码：文件 → 环境变量 → flag

下面这段按顺序取值：结构体先由文件填充，环境变量存在则覆盖，命令行显式设置再覆盖。

```go
func Load(path string) (*Config, error) {
	cfg := &Config{Timeout: 5 * time.Second}

	if data, err := os.ReadFile(path); err == nil {
		if err := json.Unmarshal(data, cfg); err != nil {
			return nil, err
		}
	}

	if v, ok := os.LookupEnv("APP_ADDR"); ok {
		cfg.Addr = v
	}
	if v, ok := os.LookupEnv("APP_TIMEOUT"); ok {
		d, err := time.ParseDuration(v)
		if err != nil {
			return nil, err
		}
		cfg.Timeout = d
	}

	addr := flag.String("addr", cfg.Addr, "监听地址")
	timeout := flag.Duration("timeout", cfg.Timeout, "超时")
	debug := flag.Bool("debug", cfg.Debug, "调试模式")
	flag.Parse()

	explicit := map[string]bool{}
	flag.Visit(func(f *flag.Flag) { explicit[f.Name] = true })
	if explicit["addr"] {
		cfg.Addr = *addr
	}
	if explicit["timeout"] {
		cfg.Timeout = *timeout
	}
	if explicit["debug"] {
		cfg.Debug = *debug
	}

	if cfg.Addr == "" {
		return nil, errors.New("addr is required")
	}
	return cfg, nil
}
```

三层在命令行上的实际生效顺序可以这样验证：先只给文件启动，再注环境变量，最后用 flag 临时覆盖。

```bash
# 基线：只读 config.json
./app

# 环境变量覆盖文件中的 APP_ADDR
APP_ADDR=10.0.0.20:8080 ./app

# 命令行 flag 再覆盖环境变量，临时调高超时
APP_ADDR=10.0.0.20:8080 ./app --addr 127.0.0.1:9090 --timeout 30s
```

### 校验：fail fast，启动前把缺项挡住

合并完成后集中校验必填项、取值范围（超时不能为负、端口在合理区间）。校验失败直接返回错误并退出，不带着残缺配置进入运行时。运行中再发现配置缺失，已经是故障而非排障。

### 判断表：配置从哪一层来

| 情形 | 放置层 | 判据 |
| --- | --- | --- |
| 本机开发默认值 | 配置文件 | 可提交进仓库，团队一致 |
| 部署环境差异（地址、密钥） | 环境变量 | 随容器注入，不写进镜像 |
| 临时排查覆盖某个参数 | 命令行 flag | 一次性生效，不改动环境 |
| 区分"变量没设"与"设为空" | `os.LookupEnv` | Getenv 取不到存在性 |
| 结构简单、内部交付 | JSON | 标准库可解析，无外部依赖 |
| 对接既有 YAML 体系 | `gopkg.in/yaml.v3` | 接受第三方依赖与版本维护 |
| 必填项为空或越界 | 启动即失败 | 不带着残缺配置运行 |

### 本章要点

- 优先级从低到高：配置文件、环境变量、命令行 flag，后层覆盖前层
- 判断 flag 是否显式设置用 `flag.Visit`，不要拿默认值反推
- `os.LookupEnv` 能区分未设置与空串，取值需要存在性判断时用它
- 时长字符串用 `time.ParseDuration` 解析，失败按配置错误处理
- JSON 走标准库，YAML 需引 yaml.v3，按既有体系权衡依赖成本
- 合并后集中校验必填项与范围，fail fast，缺项在启动阶段挡住
