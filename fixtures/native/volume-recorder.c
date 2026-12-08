/*
 * 密径分卷演练录制器（自建进程）。
 *
 * 在维护窗口的换卷点把同一次执行窗口的标记切成两卷：
 *   第 1 卷记下 worker 进程打开、legacy 密码库装载与 negotiate
 *   阶段进入及其中一次探针；换卷时同时向主目录与镜像目录写两路副本。
 *   第 2 卷开头原样重复第 1 卷末尾的交接连续记录（ENTER + PROBE），
 *   随后在同一阶段实例内继续探针、LEAVE、UNMAP，再完成 candidate
 *   密码库的 seal 阶段，最后 EXIT 并声明末卷。
 *
 * 用法：volume-recorder <演练编号> <场景> <主卷目录> <镜像卷目录>
 * 场景当前支持 cross（跨卷同一次执行窗口的归属核验）。
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <inttypes.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

typedef int (*provider)(void (*)(void *), const unsigned char *, size_t);

static const char *run_id;
static long tid;

#define RING_SLOTS 16
#define RING_LINE 4096
static char ring[RING_SLOTS][RING_LINE];
static long ring_total;

static FILE *vol_primary;
static FILE *vol_mirror;
static int vol_ordinal;
static int vol_rows;

static void die(const char *message) {
    fprintf(stderr, "%s\n", message);
    exit(10);
}

static void vol_write(const char *line, int remember, int is_event) {
    if (fputs(line, vol_primary) == EOF || fputc('\n', vol_primary) == EOF) {
        die("写主卷失败");
    }
    if (fputs(line, vol_mirror) == EOF || fputc('\n', vol_mirror) == EOF) {
        die("写镜像卷失败");
    }
    if (is_event) {
        vol_rows++;
    }
    if (remember) {
        snprintf(ring[ring_total % RING_SLOTS], RING_LINE, "%s", line);
        ring_total++;
    }
}

static void vol_open(const char *primary_dir, const char *mirror_dir,
                      int ordinal, int final_flag, int overlap) {
    char path[1024];
    snprintf(path, sizeof(path), "%s/vol-%04d.tsv", primary_dir, ordinal);
    vol_primary = fopen(path, "w");
    if (!vol_primary) {
        die("无法创建主卷文件");
    }
    snprintf(path, sizeof(path), "%s/vol-%04d.tsv", mirror_dir, ordinal);
    vol_mirror = fopen(path, "w");
    if (!vol_mirror) {
        die("无法创建镜像卷文件");
    }
    vol_ordinal = ordinal;
    vol_rows = 0;
    char header[256];
    snprintf(header, sizeof(header), "CIPHER-VOLUME\t1\t%s\t%d\t%d\t%d",
             run_id, ordinal, final_flag ? 1 : 0, overlap);
    vol_write("CIPHER-MARKERS\t1", 0, 0);
    vol_write(header, 0, 0);
}

static void vol_close(void) {
    char footer[128];
    snprintf(footer, sizeof(footer), "CIPHER-VOLUME-END\t%d\t%d", vol_ordinal, vol_rows);
    vol_write(footer, 0, 0);
    if (fclose(vol_primary) != 0 || fclose(vol_mirror) != 0) {
        die("关闭卷失败");
    }
    vol_primary = NULL;
    vol_mirror = NULL;
}

static void vmarker(const char *kind, const char *format, ...) {
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) {
        die("时钟读取失败");
    }
    uint64_t ns = (uint64_t)now.tv_sec * UINT64_C(1000000000) + (uint64_t)now.tv_nsec;
    char row[65536];
    int used = snprintf(row, sizeof(row), "%s\t%" PRIx64 "\t%d",
                        kind, ns, (int)getpid());
    if (used < 0 || (size_t)used >= sizeof(row)) {
        die("标记行过长");
    }
    if (format) {
        if ((size_t)used + 1 >= sizeof(row)) {
            die("标记参数过长");
        }
        row[used++] = '\t';
        va_list args;
        va_start(args, format);
        int extra = vsnprintf(row + used, sizeof(row) - (size_t)used, format, args);
        va_end(args);
        if (extra < 0 || (size_t)used + (size_t)extra >= sizeof(row)) {
            die("标记参数过长");
        }
    }
    vol_write(row, 1, 1);
}

static void vol_replay_tail(int count) {
    if ((long)count > ring_total) {
        die("交接重复条数超出已记录行");
    }
    for (int i = 0; i < count; i++) {
        long index = (ring_total - count + i) % RING_SLOTS;
        vol_write(ring[index], 0, 1);
    }
}

static void observe(void *received) {
    vmarker("PROBE", "%ld\t%" PRIxPTR, tid, (uintptr_t)received);
}

static void register_code(void *entry, const char *alias, const char *map_id) {
    FILE *maps = fopen("/proc/self/maps", "r");
    if (!maps) {
        die("无法读取 /proc/self/maps");
    }
    char *line = NULL;
    size_t capacity = 0;
    int found = 0;
    while (getline(&line, &capacity, maps) > 0) {
        uintptr_t first, end, offset;
        char permissions[5];
        if (sscanf(line, "%" SCNxPTR "-%" SCNxPTR " %4s %" SCNxPTR,
                   &first, &end, permissions, &offset) != 4) {
            continue;
        }
        if (permissions[2] == 'x' && (uintptr_t)entry >= first && (uintptr_t)entry < end) {
            vmarker("MAP", "%s\t%" PRIxPTR "\t%" PRIxPTR "\t%" PRIxPTR "\t%s",
                    map_id, first, end, offset, alias);
            found = 1;
            break;
        }
    }
    free(line);
    fclose(maps);
    if (!found) {
        die("未找到探针所在可执行映射");
    }
}

static void *load_provider(const char *path, const char *alias, const char *map_id) {
    void *handle = dlopen(path, RTLD_NOW | RTLD_LOCAL);
    if (!handle) {
        fprintf(stderr, "%s\n", dlerror());
        exit(5);
    }
    void *entry = dlsym(handle, "provider_digest");
    if (!entry) {
        exit(6);
    }
    register_code(entry, alias, map_id);
    return handle;
}

int main(int argc, char *argv[]) {
    if (argc != 5) {
        fprintf(stderr, "用法：%s <演练编号> <cross> <主卷目录> <镜像卷目录>\n", argv[0]);
        return 1;
    }
    run_id = argv[1];
    const char *scenario = argv[2];
    const char *primary_dir = argv[3];
    const char *mirror_dir = argv[4];
    if (strcmp(scenario, "cross") != 0) {
        return 1;
    }
    tid = (long)syscall(SYS_gettid);
    static const unsigned char message[] = "cipher route volume fixture";

    /* 第 1 卷：装载 legacy 密码库，进入 negotiate 阶段并留下首条探针。 */
    vol_open(primary_dir, mirror_dir, 1, 0, 2);
    vmarker("OPEN", "worker");
    void *legacy = load_provider("./legacy.so", "legacy", "handshake");
    provider legacy_digest = (provider)dlsym(legacy, "provider_digest");
    vmarker("ENTER", "%ld\t%s\t%s", tid, "negotiate", "neg-cross");
    if (legacy_digest(observe, message, sizeof(message) - 1) < 0) {
        exit(7);
    }
    vol_close();

    /* 换卷：第 2 卷开头重复交接处的 ENTER 与 PROBE 两行，两路副本同写。 */
    vol_open(primary_dir, mirror_dir, 2, 1, 2);
    vol_replay_tail(2);

    /* 仍在同一个 negotiate 阶段实例、同一次进程执行窗口内的第二条探针：
       映射编号 handshake 与 legacy 构建身份都来自第 1 卷。 */
    if (legacy_digest(observe, message, sizeof(message) - 1) < 0) {
        exit(7);
    }
    vmarker("LEAVE", "%ld\t%s", tid, "neg-cross");
    if (dlclose(legacy) != 0) {
        exit(8);
    }
    vmarker("UNMAP", "%s", "handshake");

    /* 同卷后续完成 candidate 密码库的 seal 阶段（换库后的新映射）。 */
    void *candidate = load_provider("./candidate.so", "candidate", "message");
    provider candidate_digest = (provider)dlsym(candidate, "provider_digest");
    vmarker("ENTER", "%ld\t%s\t%s", tid, "seal", "seal-cross");
    if (candidate_digest(observe, message, sizeof(message) - 1) < 0) {
        exit(7);
    }
    vmarker("LEAVE", "%ld\t%s", tid, "seal-cross");
    if (dlclose(candidate) != 0) {
        exit(8);
    }
    vmarker("UNMAP", "%s", "message");
    vmarker("EXIT", NULL);
    vol_close();

    return 0;
}
