---
title: CMake 与工程构建：从单文件到可发布项目（手把手）
module: 工程篇
summary: 从"换台机器就要改 Makefile 路径"讲起，先讲清 CMake 的配置/构建两阶段与 target 的现代写法，再动手把三文件小项目写成 CMakeLists、加库与可执行、接第三方依赖、开编译告警与 sanitizer、做 install 与 CPack 打包，最后用 ctest 跑测试并用外部目录构建验证可复现。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CMake 安装——CentOS 7 源里只有 2.8（**太低，本章要求 3.16+**），需 `yum install epel-release && yum install cmake3` 或下官方二进制；CentOS 8+/Rocky `dnf install cmake`（3.20+）；Ubuntu 20.04 `apt install cmake`（3.16）；Debian 11 `apt install cmake`（3.18）；要统一版本最稳是下官方 `cmake-3.x-linux-x86_64.tar.gz` 解压即用。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 工具 | 要求 | 说明 |
| --- | --- | --- |
| cmake | 3.16+ | 本章用 `target_*` 现代写法 |
| g++ | 4.8+ | |
| make / ninja | 任一 | ninja 更快（可选） |
| ctest | 随 cmake | 测试 |

```bash
cmake --version | head -1
g++ --version | head -1
ninja --version 2>/dev/null || echo "无 ninja（用 make 也行）"
mkdir -p ~/cpp-lab/cmake && cd ~/cpp-lab/cmake
# 预期：cmake 3.16+；g++ 版本；ninja 版本或提示
```

### 第 0 步：版本不够时的装法

```bash
# 需要 sudo；下官方二进制，避开发行版老版本
CM_VER=3.28.3
curl -fLO https://github.com/Kitware/CMake/releases/download/v${CM_VER}/cmake-${CM_VER}-linux-x86_64.tar.gz
sudo tar -xzf cmake-${CM_VER}-linux-x86_64.tar.gz -C /opt
sudo ln -sf /opt/cmake-${CM_VER}-linux-x86_64/bin/cmake /usr/local/bin/cmake
cmake --version | head -1
# 预期：cmake version 3.28.3
```

## 一、先弄懂：两阶段与 target

### 配置与构建是两回事

| 阶段 | 命令 | 产物 | 何时重跑 |
| --- | --- | --- | --- |
| 配置（configure） | `cmake -S . -B build` | `build/CMakeCache.txt`、Makefile | 改 `CMakeLists.txt` |
| 构建（build） | `cmake --build build` | 可执行/库 | 改源码 |

**目录必须分开**：`build/` 里全是生成物，源码目录保持干净，删掉 `build/` 就等于清空。

### 现代 CMake 的核心：target

| 旧写法（不要用） | 新写法（推荐） |
| --- | --- |
| `include_directories()` | `target_include_directories(app PRIVATE inc)` |
| `link_libraries()` | `target_link_libraries(app PRIVATE mylib)` |
| `add_definitions(-DFOO)` | `target_compile_definitions(app PRIVATE FOO)` |
| `set(CMAKE_CXX_FLAGS ...)` | `target_compile_options(app PRIVATE -Wall)` |

**target 的三种传播级别**

| 关键字 | 含义 |
| --- | --- |
| `PRIVATE` | 只自己用 |
| `PUBLIC` | 自己用，且传给我的使用者 |
| `INTERFACE` | 自己不用，只传给使用者（头文件库） |

### 目录结构约定

```
cmake-demo/
├── CMakeLists.txt
├── include/mathx.h
├── src/mathx.cpp
├── app/main.cpp
└── tests/test_mathx.cpp
```

## 二、动手 A：最小可构建项目

### 第 1 步：准备源码

```bash
mkdir -p include src app tests
cat > include/mathx.h <<'EOF'
#pragma once
namespace mathx {
int add(int a, int b);
int mul(int a, int b);
}
EOF

cat > src/mathx.cpp <<'EOF'
#include "mathx.h"
namespace mathx {
int add(int a, int b) { return a + b; }
int mul(int a, int b) { return a * b; }
}
EOF

cat > app/main.cpp <<'EOF'
#include <cstdio>
#include "mathx.h"
int main() {
    std::printf("add=%d mul=%d\n", mathx::add(2, 3), mathx::mul(4, 5));
    return 0;
}
EOF
ls -R | head -20
```

### 第 2 步：写 CMakeLists

```bash
cat > CMakeLists.txt <<'EOF'
cmake_minimum_required(VERSION 3.16)
project(cmake_demo VERSION 0.1.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 14)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release CACHE STRING "" FORCE)
endif()

add_library(mathx STATIC src/mathx.cpp)
target_include_directories(mathx PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/include)
target_compile_options(mathx PRIVATE -Wall -Wextra)

add_executable(app app/main.cpp)
target_link_libraries(app PRIVATE mathx)
EOF

cmake -S . -B build -DCMAKE_BUILD_TYPE=Debug 2>&1 | tail -5
cmake --build build -j 2>&1 | tail -5
./build/app
# 预期：配置成功、编译成功；add=5 mul=20
```

**`PUBLIC` 让 `app` 自动获得 `include/` 路径**，不需要在 app 上再写一次。

### 第 3 步：看生成物与增量构建

```bash
ls build | head -10
touch src/mathx.cpp
cmake --build build 2>&1 | tail -3
# 预期：能看到 Makefile/CMakeCache.txt/cmake_install.cmake；只重编 mathx.cpp 并重新链接
```

**只改一个文件只编一个**：这是增量构建，比全量快得多。

## 三、动手 B：测试、告警、Sanitizer

### 第 1 步：加 ctest

```bash
cat > tests/test_mathx.cpp <<'EOF'
#include "mathx.h"
#include <cassert>
#include <cstdio>

int main() {
    assert(mathx::add(2, 3) == 5);
    assert(mathx::mul(4, 5) == 20);
    assert(mathx::add(-1, 1) == 0);
    std::printf("全部断言通过\n");
    return 0;
}
EOF

cat >> CMakeLists.txt <<'EOF'

option(BUILD_TESTING "构建测试" ON)
if(BUILD_TESTING)
  enable_testing()
  add_executable(test_mathx tests/test_mathx.cpp)
  target_link_libraries(test_mathx PRIVATE mathx)
  add_test(NAME mathx_basic COMMAND test_mathx)
endif()
EOF

cmake -S . -B build 2>&1 | tail -3
cmake --build build -j 2>&1 | tail -3
cd build && ctest --output-on-failure 2>&1 | tail -6
# 预期：1/1 Test #1: mathx_basic ... Passed；100% tests passed
cd ..
```

### 第 2 步：Debug 打开告警与 sanitizer

```bash
cat >> CMakeLists.txt <<'EOF'

option(ENABLE_SANITIZER "打开 ASan/UBSan" OFF)
if(ENABLE_SANITIZER)
  add_compile_options(-fsanitize=address,undefined -fno-omit-frame-pointer)
  add_link_options(-fsanitize=address,undefined)
endif()
EOF

cmake -S . -B build-asan -DCMAKE_BUILD_TYPE=Debug -DENABLE_SANITIZER=ON 2>&1 | tail -3
cmake --build build-asan -j 2>&1 | tail -2
./build-asan/test_mathx
# 预期：全部断言通过；无 sanitizer 报错
```

### 第 3 步：故意造一个越界，验证 sanitizer 生效

```bash
cat > tests/test_overflow.cpp <<'EOF'
#include <cstdio>
int main() {
    int a[3] = {1, 2, 3};
    volatile int idx = 3;
    a[idx] = 9;                       // 越界
    std::printf("写完了\n");
    return 0;
}
EOF

cat >> CMakeLists.txt <<'EOF'

add_executable(test_overflow tests/test_overflow.cpp)
add_test(NAME overflow_check COMMAND test_overflow)
EOF

cmake -S . -B build-asan -DENABLE_SANITIZER=ON 2>&1 | tail -2
cmake --build build-asan -j 2>&1 | tail -2
./build-asan/test_overflow 2>&1 | head -8
# 预期：AddressSanitizer: stack-buffer-overflow，指向 a[idx] 那一行
```

| 选项 | 用途 | 何时开 |
| --- | --- | --- |
| `-Wall -Wextra` | 常见告警 | 始终 |
| `-Werror` | 告警当错误 | CI |
| `-fsanitize=address` | 越界/UAF | Debug + CI |
| `-fsanitize=undefined` | UB | Debug + CI |
| `-O2 -DNDEBUG` | 发布优化 | Release |

## 四、动手 C：第三方依赖、install 与打包

### 第 1 步：引入第三方库（vcpkg/系统包/子目录三选一）

```bash
# 路线一：系统包（最简单，版本随发行版）
# Rocky: sudo dnf install fmt-devel   Ubuntu: sudo apt install libfmt-dev
cat > dep_sys.cmake.txt <<'EOF'
find_package(fmt QUIET)
if(fmt_FOUND)
  target_link_libraries(app PRIVATE fmt::fmt)
else()
  message(STATUS "未找到 fmt，跳过")
endif()
EOF
echo "已准备依赖片段（按需粘进 CMakeLists.txt）"
# 预期：文件生成
```

```bash
# 路线二：FetchContent 拉源码（版本可控，需要网络）
cat > dep_fetch.cmake.txt <<'EOF'
include(FetchContent)
FetchContent_Declare(
  fmtlib
  GIT_REPOSITORY https://github.com/fmtlib/fmt.git
  GIT_TAG        10.2.1
)
FetchContent_MakeAvailable(fmtlib)
target_link_libraries(app PRIVATE fmt::fmt)
EOF
echo ok
# 预期：ok
```

| 路线 | 优点 | 缺点 |
| --- | --- | --- |
| `find_package`（系统包） | 快、无网络 | 版本老（CentOS 7 尤其） |
| `FetchContent` | 版本锁定、可复现 | 首次要网络 |
| vcpkg / conan | 依赖统一管理 | 多一套工具链 |

### 第 2 步：install 规则

```bash
cat >> CMakeLists.txt <<'EOF'

include(GNUInstallDirs)
install(TARGETS app mathx
        RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR}
        ARCHIVE DESTINATION ${CMAKE_INSTALL_LIBDIR}
        LIBRARY DESTINATION ${CMAKE_INSTALL_LIBDIR})
install(FILES include/mathx.h DESTINATION ${CMAKE_INSTALL_INCLUDEDIR})
EOF

cmake -S . -B build 2>&1 | tail -2
cmake --build build -j 2>&1 | tail -2
cmake --install build --prefix /tmp/demo-install 2>&1 | tail -5
find /tmp/demo-install -type f | sort
# 预期：bin/app、lib/libmathx.a、include/mathx.h
```

### 第 3 步：CPack 打 tar.gz

```bash
cat >> CMakeLists.txt <<'EOF'

set(CPACK_PACKAGE_NAME "cmake-demo")
set(CPACK_PACKAGE_VERSION ${PROJECT_VERSION})
set(CPACK_GENERATOR "TGZ")
include(CPack)
EOF

cmake -S . -B build 2>&1 | tail -2
cd build && cpack 2>&1 | tail -3
ls *.tar.gz
# 预期：cmake-demo-0.1.0-Linux.tar.gz
cd ..
tar -tzf build/cmake-demo-0.1.0-Linux.tar.gz | head -8
# 预期：包含 bin/app、include/mathx.h、lib/libmathx.a
```

### 第 4 步：一次干净的"外部构建"验证可复现

```bash
rm -rf /tmp/clean-build
cmake -S . -B /tmp/clean-build -DCMAKE_BUILD_TYPE=Release 2>&1 | tail -2
cmake --build /tmp/clean-build -j 2>&1 | tail -2
/tmp/clean-build/app
cd /tmp/clean-build && ctest 2>&1 | tail -4
# 预期：add=5 mul=20；100% tests passed
rm -rf /tmp/clean-build /tmp/demo-install
```

**能从零构建才算真的可交付**：不要依赖本地残留的缓存。

### 第 5 步：加一个 build.sh 固化流程

```bash
cat > build.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
MODE="${1:-Debug}"
cmake -S . -B "build-${MODE}" -DCMAKE_BUILD_TYPE="${MODE}" -DENABLE_SANITIZER=$([ "$MODE" = "Debug" ] && echo ON || echo OFF)
cmake --build "build-${MODE}" -j
(cd "build-${MODE}" && ctest --output-on-failure)
EOF
chmod +x build.sh
./build.sh Debug 2>&1 | tail -5
# 预期：构建 + 测试通过
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `CMake 3.16 or higher is required` | 发行版自带太老 | 装官方二进制 |
| 头文件找不到 | `target_include_directories` 漏了或用了 PRIVATE | 改 PUBLIC |
| 链接报 `undefined reference` | 库没 `target_link_libraries` / 顺序 | 检查 target 依赖 |
| 改了源码不重编 | 在别的目录构建/缓存脏 | 删 `build/` 重建 |
| `find_package` 找不到 | 没装 dev 包 | 装 `xxx-devel`/`libxxx-dev` |
| sanitizer 无输出 | 只改了 Debug 目录没重建 | 用 `-DENABLE_SANITIZER=ON` 重配 |
| 安装路径散乱 | 写死绝对路径 | 用 `GNUInstallDirs` |

## 六、五个坑

1. **在源码目录里 `cmake .`**
   现象：生成物混进源码，git 一片脏。
   怎么避免：`cmake -S . -B build`。

2. **用 `include_directories` 全局加路径**
   现象：依赖关系不可见、传递污染。
   怎么避免：`target_include_directories` + `PUBLIC/PRIVATE`。

3. **`CMAKE_BUILD_TYPE` 不设**
   现象：默认无优化，性能差一截。
   怎么避免：显式给 Debug/Release。

4. **测试不接进 ctest**
   现象：CI 不知道跑什么。
   怎么避免：`add_test` + `ctest`。

5. **依赖用 `git submodule` 锁不住版本**
   现象：别人拉下来编译不过。
   怎么避免：`FetchContent` 带 `GIT_TAG`，或锁 `find_package` 版本。

## 七、本章要点与练习

**要点**

- 配置与构建分离，产物只在 `build/`；
- 一切围绕 target：`target_include_directories`/`target_link_libraries`；
- `PUBLIC/PRIVATE/INTERFACE` 决定依赖是否传递；
- 告警与 sanitizer 在 Debug/CI 默认开；
- install + cpack 才能叫"可发布"。

**练习**

1. 建三文件项目，用 `cmake -S . -B build` 构建并运行。
2. 给 `mathx` 加 `target_include_directories(... PUBLIC ...)`，把 app 上的 include 去掉验证仍能编。
3. 用 `add_test` + `ctest` 跑两个测试，故意让一个失败看输出。
4. 开 `-DENABLE_SANITIZER=ON` 跑 `test_overflow`，抄下 ASan 报告首行。
5. 用 `cmake --install --prefix` 装到临时目录，再 `cpack` 打 tar.gz 并列出内容。
