---
title: CMake 与工程构建：从单文件到可发布项目
module: 进阶篇
summary: CMake 到底在解决什么、target 为什么要优于全局变量、Debug 与 Release 差在哪，讲清再写一份能上 CI 的 CMakeLists。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「cpp」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

直接敲 `g++` 编译，文件少的时候还行；一旦多目录、多依赖、要在不同机器出包，命令行很快失控。CMake 用一份 `CMakeLists.txt` 描述工程，再生成对应平台的构建脚本（Makefile、Ninja 或 VS 工程）。这一章讲从最小工程到可发布项目的结构、target 上的依赖传播、构建类型与编译选项、安装打包，以及常见构建命令的坑。语言基础在前面章节，这里只讲构建组织。

### 从五行到多目录结构

最小工程只需指定版本、项目名、可执行目标与源文件。工程变大后按目录拆子目录，每个子目录放自己的 `CMakeLists.txt`，用 `add_subdirectory` 引入。公共代码抽成库目标，主程序链接该库，而不是把所有源文件堆进一个目标。

### target 优于全局命令

早期写法用全局 `include_directories`、`link_directories`，会作用到之后所有目标，依赖关系说不清。现代写法把编译选项、头文件路径、链接库都挂到具体 target 上（`target_include_directories`、`target_link_libraries`），依赖随目标传播，谁依赖谁一目了然。

### PUBLIC / PRIVATE / INTERFACE 传播

```
PRIVATE：只当前 target 自己用，不传给链接它的人
PUBLIC：当前 target 用，且传给链接它的人
INTERFACE：自己不用，只传给链接它的人
```

判断标准：头文件里 include 了依赖，对外暴露就要 PUBLIC；只在实现文件里用，用 PRIVATE。标注错传播方向，下游编译时会找不到头文件。

### 构建类型与编译选项

`CMAKE_BUILD_TYPE` 区分 Debug 与 Release：Debug 带调试信息、不优化；Release 开优化、去调试信息。编译选项按 target 加，设置警告标准语言版本。跨平台时用 CMake 提供的抽象变量，不手写编译器专有参数。

### install 与 CPack 出包

`install` 定义安装时可执行文件、头文件、库与配置文件放哪；CPack 依据安装规则生成压缩包或系统安装包。开发期先跑通 install 规则，再打包，避免发布时才发现文件没装全。

### 构建命令的常见坑

在源目录里直接生成构建产物会污染源码树；正确做法是建单独的 build 目录，在里面 `cmake ..` 配置、`cmake --build .` 编译。改了 CMakeLists 要重新配置；`-j` 控制并行编译，但并行下编译错误信息交错，定位问题时可先降并发。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| target | 可执行文件或库的构建目标 |
| 依赖传播 | 头路径与链接库随链接关系传给下游 |
| PRIVATE | 依赖仅当前目标使用 |
| PUBLIC | 当前目标用并传给下游 |
| INTERFACE | 只传给下游，自己不编译进去 |
| Debug/Release | 调试信息与优化开关的构建类型 |
| install | 定义安装时各文件的落点 |
| CPack | 按安装规则生成发布包 |

合格工程与凑出来的，差别在依赖挂 target、传播方向标对、构建目录隔离、安装规则先跑通：

- 合格：选项头路径链接库挂 target，PUBLIC/PRIVATE 按头文件暴露判断，build 目录隔离，install 先验证再打包。
- 不合格：全局目录命令到处加，传播方向乱标，源目录里编译，发布时才发现文件没装。

**底线：依赖挂 target 不用全局；头文件暴露用 PUBLIC、实现自用 PRIVATE；构建类型分清调试与优化；产物放独立 build 目录；install 跑通再 CPack。**

## 二、动手：一份可用的 CMakeLists

1. 最小可执行工程：

```cmake
cmake_minimum_required(VERSION 3.16)
project(demo LANGUAGES CXX)

add_executable(demo main.cpp)
target_compile_features(demo PRIVATE cxx_std_17)
```

先确认版本、项目名、目标与语言标准；缺源文件或标准版本会在配置阶段报错。

2. 建库目标并链接：

```cmake
add_library(utils utils.cpp utils.h)
target_include_directories(utils PUBLIC ${CMAKE_CURRENT_SOURCE_DIR})

add_executable(app main.cpp)
target_link_libraries(app PRIVATE utils)
```

utils 头文件对外暴露，include 目录标 PUBLIC；app 只链接使用，标 PRIVATE。

3. 标注传播方向：

```cmake
# utils.h 里 #include 了第三方头文件 → 该依赖 PUBLIC
# 仅 utils.cpp 里用到 → 标 PRIVATE
target_link_libraries(utils PUBLIC Threads::Threads)
```

下游链接 utils 时，PUBLIC 的依赖会跟着传下去；标成 PRIVATE 下游编译会缺头文件。

4. 配置、编译与安装：

```bash
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build -j4
cmake --install build --prefix ./out
# 预期：独立 build 目录配置，并行编译，产物按 install 规则落到 out
```

改 CMakeLists 后重新配置；安装目录先本地验证文件齐全，再交给 CPack 打包。

5. 加安装规则与打包：

```cmake
install(TARGETS app RUNTIME DESTINATION bin)
install(FILES config/app.conf DESTINATION etc)
```

```bash
cpack --config build/CPackConfig.cmake
# 预期：按安装规则生成发布包；缺文件先回到 install 规则补全
```

打包前先 `--install` 跑一遍；包内缺可执行文件或配置，多半是 install 规则漏写。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 下游链接后找不到头文件 | 依赖标成 PRIVATE，没传给下游 | 头文件暴露的依赖改 PUBLIC |
| 全局目录命令影响到无关目标 | 用了全局 include/link 目录 | 依赖改挂具体 target |
| 源目录里混进编译产物 | 没隔离 build 目录 | 建独立 build 目录配置编译 |
| 改了 CMakeLists 不生效 | 未重新配置 | 重新 cmake 配置后再 build |
| Release 下仍带调试信息或未优化 | 构建类型未设对 | 核对 CMAKE_BUILD_TYPE 与编译选项 |
| 编译错误信息交错难定位 | 并行编译输出混在一起 | 降并发重编，逐个看错误 |
| 发布包里缺配置文件 | install 规则漏写 | 先本地 install 核对落点，再打包 |
| 链接报未定义引用 | 库目标未链接或顺序缺失 | 检查 target_link_libraries 是否挂上对应库 |

## 四、五个坑

1. **依赖用全局命令到处加**
   现象：无关目标也被加上头路径，依赖关系说不清。
   原因：沿用全局 include/link_directories 写法。
   怎么避免：头路径与链接库挂到具体 target，按目标管理依赖。

2. **PUBLIC/PRIVATE 标反**
   现象：下游编译缺头文件，或不该暴露的依赖泄露出去。
   原因：没按头文件是否暴露判断传播方向。
   怎么避免：头文件 include 的依赖 PUBLIC，实现文件自用 PRIVATE。

3. **在源目录直接编译**
   现象：源码树混入 .o 与构建产物，清理困难。
   原因：没建独立 build 目录。
   怎么避免：`-S . -B build` 隔离产物，源码树保持干净。

4. **改完 CMakeLists 不重新配置**
   现象：新增源文件或选项没生效。
   原因：构建系统仍用上次配置。
   怎么避免：改动描述文件后重新 cmake 配置，再 build。

5. **打包前没验证 install**
   现象：CPack 出的包缺文件。
   原因：只看编译通过，没跑安装规则。
   怎么避免：先 `--install` 本地核对落点与文件齐全，再打包。

## 五、检查清单

```
[ ] 看得懂最小 CMakeLists 的版本、项目、目标与源文件
[ ] 会按目录拆子目录并用 add_subdirectory 组织工程
[ ] 知道头路径与链接库应挂 target，不用全局目录命令
[ ] 分得清 PRIVATE、PUBLIC、INTERFACE 的传播范围
[ ] 会按头文件是否暴露判断依赖标注 PUBLIC 还是 PRIVATE
[ ] 理解 Debug 与 Release 在调试信息和优化上的差别
[ ] 会用独立 build 目录配置、并行编译
[ ] 会写 install 规则并本地验证安装落点
[ ] 知道 CPack 依据安装规则出包，缺文件先补 install
[ ] 有练习目录，敢把一个单文件工程拆成主程序加库目标
```
