---
title: 位运算与内存对齐：位域、大小端与严格别名（手把手）
module: 进阶篇
summary: 从"协议里第 3 字节的几个 bit 怎么取、结构体为什么多出 4 字节"讲起，先讲清掩码/移位/位域三套写法与大小端的判定方法，再动手写权限位开关、解析一个自定义二进制头、验证本机字节序、用位域打包状态，最后踩一次严格别名优化陷阱并用 memcpy 修好。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7/8+/Rocky 用 `yum`/`dnf groupinstall "Development Tools"`，Ubuntu/Debian 用 `apt install build-essential`；本章要看的 `objdump`/`readelf` 随 binutils 一起装。**x86_64 是小端**，ARM 服务器（鲲鹏/飞腾）可配大端，判定方法在本章给出。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 工具 | 说明 |
| --- | --- |
| gcc | 编译（`-O2` 用于观察别名优化） |
| objdump | 看汇编 |
| xxd | 看二进制（`yum/dnf/apt install vim-common`） |

```bash
gcc --version | head -1
xxd -v 2>/dev/null | head -1 || echo "无 xxd（可后装 vim-common）"
mkdir -p ~/c-lab/bits && cd ~/c-lab/bits
# 预期：gcc 版本；xxd 版本或提示
```

## 一、先弄懂：掩码、位域、大小端、别名

### 三套位操作手法

| 手法 | 写法 | 优缺点 |
| --- | --- | --- |
| 掩码 + 移位 | `(x >> 3) & 0x7` | 最通用、可移植 |
| 位域 | `struct { unsigned a:3; }` | 可读性好，但布局由编译器决定 |
| 位集合 | `uint32_t flags` + 宏 | 适合权限/状态 |

**位域不可跨编译器信任**：字段顺序、填充、能否跨字节都由实现定义，**不要用于协议解析**。

### 四个必会操作

| 目的 | 写法 |
| --- | --- |
| 置位 | `x \|= (1u << n)` |
| 清位 | `x &= ~(1u << n)` |
| 取位 | `(x >> n) & 1u` |
| 翻转 | `x ^= (1u << n)` |

### 大小端

| 端序 | `0x12345678` 在内存里 |
| --- | --- |
| 小端（x86/ARM 默认） | `78 56 34 12` |
| 大端（网络字节序、部分 ARM） | `12 34 56 78` |

**网络传输一律用大端**：`htonl`/`ntohl`/`htons`/`ntohs`。

### 严格别名（strict aliasing）

```c
float f = 1.0f;
int *p = (int *)&f;   // 违反严格别名：UB，-O2 下可能读到旧值
```

**规则**：不能通过不兼容类型的指针访问同一块内存。**正确做法**：`memcpy` 或 `union`（C 里 union 做类型双关是允许的）。

## 二、动手 A：权限位与掩码

### 第 1 步：一个权限位集合

```bash
cat > perm.c <<'EOF'
#include <stdio.h>

enum {
    P_READ    = 1u << 0,
    P_WRITE   = 1u << 1,
    P_EXEC    = 1u << 2,
    P_DELETE  = 1u << 3,
};

static void dump(unsigned f) {
    printf("flags=0x%02x [%s%s%s%s]\n", f,
        (f & P_READ) ? "r" : "-",
        (f & P_WRITE) ? "w" : "-",
        (f & P_EXEC) ? "x" : "-",
        (f & P_DELETE) ? "d" : "-");
}

int main(void) {
    unsigned f = 0;
    f |= P_READ;  dump(f);
    f |= P_WRITE; dump(f);
    f |= P_EXEC;  dump(f);

    f &= ~P_WRITE; dump(f);
    printf("有读权限: %d\n", (f & P_READ) != 0);
    printf("有写权限: %d\n", (f & P_WRITE) != 0);

    f ^= P_EXEC;  dump(f);
    f ^= P_EXEC;  dump(f);
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 perm.c -o perm && ./perm
# 预期：flags 依次 0x01 0x03 0x07 0x05 0x01；读写判断正确；两次翻转复原
```

### 第 2 步：从字节里取 3 个 bit

```bash
cat > bits.c <<'EOF'
#include <stdio.h>
#include <stdint.h>

int main(void) {
    // 假设协议：byte = [ver:3][type:2][flag:1][rsv:2]
    uint8_t b = 0b101_01_1_00;      // ver=5 type=1 flag=1
    unsigned ver  = (b >> 5) & 0x7;
    unsigned type = (b >> 3) & 0x3;
    unsigned flag = (b >> 2) & 0x1;
    unsigned rsv  =  b        & 0x3;

    printf("b=0x%02x ver=%u type=%u flag=%u rsv=%u\n", b, ver, type, flag, rsv);

    // 反向打包
    uint8_t out = (uint8_t)((ver << 5) | (type << 3) | (flag << 2) | rsv);
    printf("重新打包=0x%02x 一致=%d\n", out, out == b);
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 bits.c -o bits && ./bits
# 预期：b=0x5a ver=5 type=1 flag=1 rsv=0；重新打包一致=1
```

**先移位再掩码**：`(b >> 5) & 0x7` 与 `b & 0xE0` 都能取，但前者得到"右对齐的值"，更适合比较。

### 第 3 步：一个自定义二进制头的解析

```bash
cat > header.c <<'EOF'
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#pragma pack(push, 1)
typedef struct {
    char     magic[4];    // "WTLB"
    uint8_t  version;
    uint8_t  flags;
    uint16_t payload_len; // 网络字节序
    uint32_t crc;         // 网络字节序
} FileHeader;
#pragma pack(pop)

static uint16_t rd16(const uint8_t* p) { return (uint16_t)((p[0] << 8) | p[1]); }
static uint32_t rd32(const uint8_t* p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | p[3];
}

int main(void) {
    uint8_t raw[12] = { 'W','T','L','B', 1, 0x03, 0x01, 0x00, 0xDE, 0xAD, 0xBE, 0xEF };

    FileHeader h;
    memcpy(&h, raw, sizeof(h));     // 用 memcpy，避免对齐与别名问题

    printf("magic=%.4s version=%u flags=0x%02x\n", h.magic, h.version, h.flags);
    printf("按字节解析 payload_len=%u crc=0x%08x\n", rd16(raw + 6), rd32(raw + 8));
    printf("直接读字段 payload_len=%u crc=0x%08x（x86 小端会错）\n", h.payload_len, h.crc);
    printf("sizeof(FileHeader)=%zu\n", sizeof(FileHeader));
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 header.c -o header && ./header
# 预期：magic=WTLB version=1 flags=0x03；按字节 256 / 0xdeadbeef；直接读在小端机上得到 1 / 0xefbeadde；sizeof=12
```

**结论**：跨机器传输必须按字节序解析，不能直接 dump 结构体。

## 三、动手 B：大小端判定与转换

### 第 1 步：判定本机字节序

```bash
cat > endian.c <<'EOF'
#include <stdint.h>
#include <stdio.h>

static const char* endian_name(void) {
    uint16_t x = 0x0102;
    unsigned char* p = (unsigned char*)&x;
    if (p[0] == 0x02 && p[1] == 0x01) return "小端";
    if (p[0] == 0x01 && p[1] == 0x02) return "大端";
    return "未知";
}

int main(void) {
    printf("本机字节序: %s\n", endian_name());
    uint32_t v = 0x12345678;
    unsigned char* b = (unsigned char*)&v;
    printf("%08x 的内存布局: %02x %02x %02x %02x\n", v, b[0], b[1], b[2], b[3]);
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 endian.c -o endian && ./endian
# 预期：x86/常规 ARM 上为"小端"，布局 78 56 34 12
```

### 第 2 步：手工实现网络字节序转换

```bash
cat > net.c <<'EOF'
#include <stdint.h>
#include <stdio.h>
#include <arpa/inet.h>

static uint32_t my_htonl(uint32_t v) {
    return ((v & 0x000000FFu) << 24) |
           ((v & 0x0000FF00u) << 8)  |
           ((v & 0x00FF0000u) >> 8)  |
           ((v & 0xFF000000u) >> 24);
}

int main(void) {
    uint32_t host = 0x12345678;
    printf("host=0x%08x my_htonl=0x%08x htonl=0x%08x\n",
           host, my_htonl(host), htonl(host));

    uint16_t port = 8080;
    printf("port=%u htons=%u ntohs=%u\n", port, htons(port), ntohs(htons(port)));
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 net.c -o net && ./net
# 预期：my_htonl 与 htonl 结果一致（小端机上为 0x78563412）
```

### 第 3 步：用 xxd 核对内存布局

```bash
printf '\x12\x34\x56\x78' > /tmp/e.bin
xxd /tmp/e.bin
od -An -tx1 /tmp/e.bin
# 预期：文件本身就是写入的字节序，用于对照程序里的内存布局
rm -f /tmp/e.bin
```

## 四、动手 C：对齐、位域与严格别名

### 第 1 步：对齐与填充

```bash
cat > align.c <<'EOF'
#include <stddef.h>
#include <stdio.h>

struct S1 { char a; int b; char c; };          // 12
struct S2 { int b; char a; char c; };          // 8
struct S3 { char a; char c; int b; };          // 8

#pragma pack(push, 1)
struct S4 { char a; int b; char c; };          // 6
#pragma pack(pop)

int main(void) {
    printf("S1=%zu S2=%zu S3=%zu S4=%zu\n", sizeof(struct S1), sizeof(struct S2), sizeof(struct S3), sizeof(struct S4));
    printf("S1.a=%zu S1.b=%zu S1.c=%zu\n", offsetof(struct S1, a), offsetof(struct S1, b), offsetof(struct S1, c));
    printf("对齐要求 int=%zu double=%zu\n", _Alignof(int), _Alignof(double));
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 align.c -o align && ./align
# 预期：S1=12 S2=8 S3=8 S4=6；S1.b 偏移 4（中间 3 字节填充）
```

| 规则 | 说明 |
| --- | --- |
| 成员按自身对齐放 | `int` 要 4 对齐 |
| 结构体按最大成员对齐补齐 | 便于数组连续访问 |
| `#pragma pack(1)` | 取消填充，但可能非对齐访问变慢/崩（ARM 上严格） |

### 第 2 步：位域打包状态

```bash
cat > bitfield.c <<'EOF'
#include <stdio.h>
#include <stdint.h>

typedef struct {
    unsigned id     : 10;   // 0..1023
    unsigned status : 3;    // 0..7
    unsigned active : 1;
    unsigned rsv    : 2;
} PackedId;

int main(void) {
    PackedId p = { .id = 517, .status = 5, .active = 1, .rsv = 0 };
    printf("sizeof=%zu id=%u status=%u active=%u\n", sizeof(PackedId), p.id, p.status, p.active);

    p.status = 8;   // 溢出：位域会截断（实现定义）
    printf("溢出后 status=%u\n", p.status);

    // 位域不能取地址
    // printf("%u\n", &p.id);   // 编译错误
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 bitfield.c -o bitfield && ./bitfield
# 预期：sizeof=4；id/status/active 正确；status 被截断为 0
```

**位域不能取地址**：因为不是独立对象，这也是它不能直接传给 `fread` 字段的原因。

### 第 3 步：严格别名陷阱（务必亲手复现）

```bash
cat > alias.c <<'EOF'
#include <stdint.h>
#include <stdio.h>
#include <string.h>

static int32_t read_bits_bad(float f) {
    return *(int32_t*)&f;                 // 违反严格别名
}

static int32_t read_bits_good(float f) {
    int32_t out;
    memcpy(&out, &f, sizeof(out));        // 正确
    return out;
}

int main(void) {
    float f = 1.0f;
    printf("-O0 期望: bad=0x%08x good=0x%08x\n", read_bits_bad(f), read_bits_good(f));
    return 0;
}
EOF

gcc -std=c11 -O0 alias.c -o alias_O0 && ./alias_O0
gcc -std=c11 -O2 -fstrict-aliasing alias.c -o alias_O2 && ./alias_O2
# 预期：-O0 两者相同（0x3f800000）；-O2 下 bad 可能给出不同/错误值（或同值，取决于版本——这正是"不可依赖"的原因）
```

**永远用 `memcpy` 或 union 做类型双关**，不要指针强转。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 结构体比字段和大 | 对齐填充 | `offsetof` |
| 协议字段解析错 | 大小端没转 | 打印内存字节 |
| `-O2` 结果与 `-O0` 不同 | 严格别名 | 改 `memcpy` |
| 位域值溢出变 0 | 位宽不够 | 加宽或判范围 |
| ARM 上非对齐访问崩 | `pack(1)` + 取指针访问 | 用 `memcpy` |
| 权限判断总为真 | 用 `f & P_READ` 当条件（应为 `!= 0`） | 显式比较 |
| 网络端口值异常 | 没有 `htons` | 检查转换 |

## 六、五个坑

1. **位域用于协议/落盘**
   现象：换编译器/换平台就解析错。
   怎么避免：掩码 + 移位。

2. **强转指针做类型双关**
   现象：`-O2` 下读到旧值。
   怎么避免：`memcpy`。

3. **`#pragma pack(1)` 后取成员指针**
   现象：ARM 上 `SIGBUS`。
   怎么避免：整体 `memcpy` 到对齐变量。

4. **忘记 `htonl`**
   现象：跨机通信字段错乱。
   怎么避免：协议层统一转换。

5. **`f & P_READ` 直接当布尔**
   现象：多标志时判断失真。
   怎么避免：`!= 0`。

## 七、本章要点与练习

**要点**

- 位操作四式：置、清、取、翻；先移后掩码更易读；
- 大小端必须显式转换，网络统一大端；
- 结构体对齐填充可控（重排或 `pack`），但有代价；
- 位域可读但布局实现相关，不用于协议；
- 严格别名用 `memcpy` 规避。

**练习**

1. 跑 `perm`，用 `|=`/`&=~`/`^=` 各实现一次开关。
2. 从 `0b101_01_1_00` 取出四个字段并重新打包，验证一致。
3. 跑 `endian` 判定本机字节序，再用 `my_htonl` 与 `htonl` 对照。
4. 用 `offsetof` 解释 `S1` 为什么是 12 字节。
5. 用 `-O0` 与 `-O2` 各跑一次 `alias`，记录差异并改成 `memcpy` 版本。
