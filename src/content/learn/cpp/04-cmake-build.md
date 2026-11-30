---
title: CMake 与工程构建：从单文件到可发布项目
module: 进阶篇
summary: CMake 到底在解决什么、target 为什么要优于全局变量、Debug 与 Release 差在哪，讲清再写一份能上 CI 的 CMakeLists。
minutes: 55
---

## 一、先弄懂它是什么

**CMake 不直接编译代码，它生成"构建系统"（Makefile / Ninja / VS 工程）。**

```
CMakeLists.txt → cmake 配置（生成 build 系统）→ 构建系统执行编译链接
```

**这解释了两件事**：

```
① 为什么改 CMakeLists 要重新 cmake（配置阶段产物变了）
② 为什么 build 目录不能提交（里面是生成物，且绑定了本机路径）
```

### 现代 CMake 的核心思想：一切围绕 target

```
target = 可执行 / 库，它自己带着"包含路径、编译选项、依赖"
别的 target 只需 target_link_libraries(app PRIVATE mylib)
```

| 旧写法（全局） | 现代写法（target） | 差别 |
| --- | --- | --- |
| `include_directories(include)` | `target_include_directories(mylib PUBLIC include)` | 全局污染 vs 精确传播 |
| `add_definitions(-DFOO)` | `target_compile_definitions(mylib PUBLIC FOO)` | 同上 |
| `link_libraries(foo)` | `target_link_libraries(app PRIVATE foo)` | 同上 |

**PUBLIC / PRIVATE / INTERFACE 是三种传播方式**：

```
PRIVATE   只自己用，不传播给依赖者
PUBLIC    自己用，也传播给依赖者
INTERFACE 自己不用，只传播给依赖者（头文件库常用）
```

**判据**：别人编译时报"找不到某个头文件" → 你的库把私有包含路径写成了 PUBLIC/INTERFACE 但路径不对。

### Debug 与 Release 的真实差别

```
Debug   -O0 -g          可调试、体积大、性能差
Release -O3 -DNDEBUG    优化、去断言
RelWithDebInfo -O2 -g   优化 + 保留符号（线上排障推荐）
```

```
CMAKE_BUILD_TYPE 只在单配置生成器（Makefile/Ninja）有效
多配置生成器（VS/Xcode）用 --config Debug 指定
```

### 依赖管理

```
find_package(fmt REQUIRED)        # 系统/CONFIG 包
FetchContent 或 CPM              # 源码拉取（小型项目方便）
vcpkg / Conan                    # 跨平台包管理器
```

**判据**：CI 里"本机能编、CI 不能编" → 依赖声明不全或者依赖系统安装。

## 二、动手：一份可用的 CMakeLists

```
project/
├── CMakeLists.txt
├── include/app/util.h
├── src/util.cpp
└── src/main.cpp
```

```cmake
cmake_minimum_required(VERSION 3.16)
project(wt_app LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)   # 给 clangd 用

if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
  set(CMAKE_BUILD_TYPE RelWithDebInfo CACHE STRING "" FORCE)
endif()

# 公共告警选项
add_library(wt_warnings INTERFACE)
target_compile_options(wt_warnings INTERFACE
  $<$<CXX_COMPILER_ID:GNU,Clang>:-Wall -Wextra -Wpedantic>)

# 静态库
add_library(wt_util STATIC src/util.cpp)
target_include_directories(wt_util PUBLIC include)
target_link_libraries(wt_util PRIVATE wt_warnings)

# 可执行
add_executable(wt_app src/main.cpp)
target_link_libraries(wt_app PRIVATE wt_util)

# 测试
enable_testing()
add_executable(wt_test tests/test_util.cpp)
target_link_libraries(wt_test PRIVATE wt_util)
add_test(NAME util_basic COMMAND wt_test)
```

构建与验证：

```bash
cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build build -j
ctest --test-dir build --output-on-failure
ldd build/wt_app | head
```

**观察点**：`CMAKE_EXPORT_COMPILE_COMMANDS=ON` 会生成 `build/compile_commands.json`，clangd/编辑器靠它跳转——**这是新人最容易漏的工程化细节**。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `CMake Error: could not find package` | 依赖未安装 / 未设 `CMAKE_PREFIX_PATH` | 依赖安装路径、`find_package` 名字 |
| 改了 CMakeLists 没生效 | 未重新配置 | 删 `build/CMakeCache.txt` 重跑 cmake |
| 链接报 undefined reference | target 之间缺 `target_link_libraries` | 依赖图 |
| 头文件找不到 | 包含路径没标 PUBLIC | `target_include_directories` |
| 本地能编 CI 不能 | 工具链/版本/依赖差异 | CI 镜像、`cmake --version` |
| 二进制巨大 | Debug 构建 / 未 strip | `CMAKE_BUILD_TYPE`、`strip` |

## 四、五个坑

1. **在 build 目录里跑 `cmake ..` 然后提交生成物**：路径绑定本机、冲突不断。
2. **用一个全局 `include_directories` 解决所有问题**：依赖关系被抹平，改一处全崩。
3. **把测试写在 `main.cpp` 里**：CI 无法单独跑、无法用 ctest 汇总。
4. **不锁 C++ 标准**：换机器用 C++11 编译器，`std::optional` 直接编不过。
5. **Release 里保留 `-DNDEBUG` 但代码依赖 `assert`**：线上断言全失效，检查逻辑消失。

## 五、检查清单

```
[ ] 目录约定：include/ + src/ + tests/，构建目录独立
[ ] 每个库/程序都是 target，路径与选项挂在 target 上
[ ] 明确 CXX_STANDARD，开启告警选项
[ ] 有 ctest 测试，CI 里跑
[ ] 依赖声明完整（find_package / FetchContent），CI 可复现
[ ] 生成 compile_commands.json 供编辑器与静态分析使用
```
