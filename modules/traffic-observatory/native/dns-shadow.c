/* One RAM-only qualification hour. Never starts the production DNS reader
 * or publishes its evidence. Only a fresh startup refusal opens a slot. */
#define _GNU_SOURCE
#include "lan-dns-answers.h"
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/resource.h>
#include <sys/stat.h>
#ifndef SHADOW_FIXTURE
#include <sys/sysmacros.h>
#include <sys/vfs.h>
#endif
#include <time.h>
#include <unistd.h>

#define ROOT "/tmp/ghostroute-native-dns"
#define STATE "/tmp/ghostroute-traffic-evidence"
#define FACTS "/tmp/ghostroute-lan-flow"
#define MODE "/jffs/configs/traffic-name-observer"
#define DNS_FILE "/lan-dns-shadow.tsv"
#define KIB(mib) ((mib) * 1024U)

struct usage {
    unsigned ram, peak, iowait;
    unsigned long long ticks, wait;
    double load;
};

struct pressure {
    double low, spans[3];
    unsigned min_ram, peak, max_wait;
};

static const char *limit(struct pressure *state, const struct usage *u, double dt,
                         int remaining, bool starting)
{
    static const unsigned limit_pct[] = {10, 35, 60};
    static const unsigned normal[] = {20, 15, 10}, late[] = {12, 8, 7};
    if (u->peak > state->peak) state->peak = u->peak;
    if (u->iowait > state->max_wait) state->max_wait = u->iowait;
    if (!state->min_ram || u->ram < state->min_ram) state->min_ram = u->ram;
    if (u->peak > KIB(5)) return "rss_limit";
    if (u->ram < KIB(150)) return "memory";
    if (u->load > 6) return "load";
    if (starting && u->ram < KIB(180)) return "start_memory";
    if (starting && u->iowait >= 10) return "iowait";
    state->low = u->ram < KIB(180) ? state->low + dt : 0;
    if (state->low >= (remaining <= 13 ? 5 : 10)) return "memory";
    for (int i = 0; i < 3; i++) {
        state->spans[i] = u->iowait >= limit_pct[i] ? state->spans[i] + dt : 0;
        if (state->spans[i] >= (remaining <= 13 ? late[i] : normal[i])) return "iowait";
    }
    return NULL;
}

static bool refused(const char *text, int64_t epoch)
{
    char expected[64];
    snprintf(expected, sizeof(expected), "%" PRId64 ":start_memory\n", epoch);
    return !strcmp(text, expected);
}

/* Accept only the compact terminal pre-capture receipt from GuardedDNS.
 * The production lock and a fresh facts receipt are still required. */
static bool early_refusal(const char *text, int64_t slot_time)
{
    char prefix[128];
    int n = snprintf(prefix, sizeof(prefix), "{\"epoch\":%" PRId64
                     ",\"outcome\":\"skipped\",\"reason\":\"start_memory\",\"rows\":null,", slot_time);
    const char *start = strstr(text, ",\"start_s\":null,\"stop_s\":");
    if (n <= 0 || (size_t)n >= sizeof(prefix) || strncmp(text, prefix, (size_t)n) ||
        !start || strstr(text, "\"partial\"") || strstr(text, "\"planned_mode\"") ||
        strstr(text + n, "\"epoch\"") || strstr(text + n, "\"reason\"") ||
        strstr(text + n, "\"outcome\"") || strstr(text + n, "\"start_s\"") != start + 1 ||
        strstr(text + n, "\"rows\"") || strstr(start + 2, "\"start_s\"") ||
        !strchr(text, '\n') || strcmp(strchr(text, '\n'), "\n"))
        return false;
    start += strlen(",\"start_s\":null,\"stop_s\":");
    if (strstr(start, "\"stop_s\"")) return false;
    char *end;
    long seconds = strtol(start, &end, 10);
    return start[0] >= '0' && start[0] <= '9' && *end == ',' && seconds >= 0 && seconds < 23 &&
           end[strlen(end)-2] == '}';
}

#ifndef SHADOW_FIXTURE
static volatile sig_atomic_t stopped;
static bool pilot;
static int64_t epoch, wall;
static double mono, last;
static struct pressure state;
static struct usage prev;
static const char *reason;
static char storage[PATH_MAX];
static unsigned long long errors, error_time;

static void stop(int unused)
{
    (void)unused;
    stopped = 1;
}

static double monotonic(void)
{
    struct timespec t;
    if (clock_gettime(CLOCK_MONOTONIC, &t)) return -1;
    return t.tv_sec + t.tv_nsec / 1e9;
}

static bool missing(const char *path)
{
    struct stat s;
    return lstat(path, &s) < 0 && errno == ENOENT;
}

static int directory(const char *path)
{
    int fd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return -1;
    struct stat s;
    struct statfs fs;
    if (fstat(fd, &s) || s.st_uid || s.st_mode != (S_IFDIR | 0700) ||
        fstatfs(fd, &fs) || fs.f_type != 0x01021994) {
        close(fd);
        return -1;
    }
    return fd;
}

static bool read_private(const char *path, char *out, size_t max, int64_t since)
{
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    if (fd < 0) return false;
    struct stat s;
    bool ok = !fstat(fd, &s) && !s.st_uid && s.st_mode == (S_IFREG | 0600) &&
              s.st_nlink == 1 && s.st_size > 0 && (size_t)s.st_size < max &&
              (!since || (s.st_mtime >= since && s.st_mtime <= time(NULL))) &&
              read(fd, out, max) == s.st_size && !memchr(out, '\0', s.st_size);
    close(fd);
    if (ok) out[s.st_size] = 0;
    return ok;
}

static bool enabled(void)
{
    static const char *const blocks[] = {
        ROOT "/stop", "/tmp/ghostroute-name-trial", "/tmp/ghostroute-name-v2",
        "/tmp/ghostroute-tcp-shadow", STATE "/lan-flow-hosts.tsv",
        STATE "/lan-flow-hosts.tsv.tmp", STATE "/lan-flow-hosts.tsv.lock",
        STATE "/events.disabled", STATE "/hosts.disabled", STATE "/dns.disabled",
        FACTS "/events.disabled", FACTS "/hosts.disabled", FACTS "/dns.disabled"
    };
    char mode[8];
    if (stopped || !read_private(MODE, mode, sizeof(mode), 0) || strcmp(mode, "dns\n")) return false;
    for (size_t i = 0; i < sizeof(blocks) / sizeof(*blocks); i++)
        if (!missing(blocks[i])) return false;
    return true;
}

static bool counter(const char *path, const char *field, unsigned long long *out)
{
    char name[PATH_MAX];
    if (snprintf(name, sizeof(name), "%s/%s", path, field) >= (int)sizeof(name)) return false;
    FILE *f = fopen(name, "r");
    if (!f) return false;
    bool ok = fscanf(f, "%llu", out) == 1;
    fclose(f);
    return ok;
}

/* Read kernel counters only. No access to files on the storage volume. */
static bool storage_ok(bool first)
{
    struct stat mount;
    char path[80], resolved[PATH_MAX];
    if (stat("/opt", &mount)) return false;
    snprintf(path, sizeof(path), "/sys/dev/block/%u:%u", major(mount.st_dev), minor(mount.st_dev));
    if (!realpath(path, resolved)) return false;
    char *end = strrchr(resolved, '/');
    if (!end || strlen(end) > 64) return false;
    snprintf(path, sizeof(path), "/sys/fs/ext4%s", end);
    unsigned long long n, t;
    if (!counter(path, "errors_count", &n) || !counter(path, "last_error_time", &t)) return false;
    if (first) {
        strcpy(storage, path);
        errors = n;
        error_time = t;
    }
    return !strcmp(storage, path) && errors == n && error_time == t;
}

static bool resources(struct usage *u)
{
    char line[256];
    unsigned swap = UINT_MAX;
    u->ram = 0;
    FILE *f = fopen("/proc/meminfo", "r");
    if (!f) return false;
    while (fgets(line, sizeof(line), f)) {
        if (sscanf(line, "MemAvailable: %u kB", &u->ram) == 1) continue;
        if (sscanf(line, "SwapTotal: %u kB", &swap) == 1) break;
    }
    fclose(f);
    if (!u->ram || swap) return false;
    f = fopen("/proc/stat", "r");
    if (!f) return false;
    unsigned long long a, b, c, d, e, g, h, i;
    bool ok = fscanf(f, "cpu %llu %llu %llu %llu %llu %llu %llu %llu",
                     &a, &b, &c, &d, &e, &g, &h, &i) == 8;
    fclose(f);
    if (!ok) return false;
    u->ticks = a+b+c+d+e+g+h+i;
    u->wait = e;
    double load[2];
    struct rusage ru;
    if (getloadavg(load, 2) != 2 || getrusage(RUSAGE_SELF, &ru) ||
        ru.ru_maxrss < 0 || ru.ru_maxrss > UINT_MAX) return false;
    u->peak = (unsigned)ru.ru_maxrss;
    u->load = load[0] > load[1] ? load[0] : load[1];
    return true;
}

static bool clock_ok(double now)
{
    double skew = (time(NULL) - wall) - (now - mono);
    return now >= mono && skew >= -3 && skew <= 3;
}

static int check(void)
{
    double now = monotonic();
    if (!clock_ok(now) || time(NULL) >= epoch + 298) reason = "clock";
    else if (!enabled()) reason = "disabled";
    if (reason) return 1;
    if (now - last < 1) return 0;
    struct usage u;
    if (!storage_ok(false)) reason = "storage";
    else if (!resources(&u) || u.ticks <= prev.ticks || u.wait < prev.wait ||
             u.wait - prev.wait > u.ticks - prev.ticks) reason = "probe";
    else {
        u.iowait = (unsigned)(100 * (u.wait - prev.wait) / (u.ticks - prev.ticks));
        reason = limit(&state, &u, now - last, (int)(epoch + 293 - time(NULL)), !state.min_ram);
        last = now;
        prev = u;
    }
    return reason != NULL;
}

static bool skipped_launch(void)
{
    char path[160], data[4096];
    snprintf(path, sizeof(path), FACTS "/guarded-dns-shell.%d", (int)(epoch / 300 % 9));
    if (!read_private(path, data, sizeof(data), epoch) || !refused(data, epoch)) {
        if (!pilot || !read_private(STATE "/lan-dns-guard.status.json", data, sizeof(data), epoch) ||
            !early_refusal(data, epoch)) return false;
    }
    if (!read_private(FACTS "/lan-flow-facts.status", data, sizeof(data), epoch)) return false;
    const char *p = strchr(data, '|');
    if (!p || !(p = strchr(p + 1, '|'))) return false;
    return !strncmp(p, "|reason=sampled|", strlen("|reason=sampled|")) ||
           !strncmp(p, "|reason=no_new_deltas|", strlen("|reason=no_new_deltas|"));
}

static void slot(int lock)
{
    state = (struct pressure){0};
    reason = NULL;
    unsigned rows = 0;
    while (!stopped && time(NULL) < epoch + 23 && clock_ok(monotonic()) && enabled()) {
        if (skipped_launch()) break;
        usleep(300000);
    }
    if (stopped || !enabled() || !clock_ok(monotonic())) reason = "disabled";
    else if (time(NULL) >= epoch + 23 || !skipped_launch()) reason = "no_refusal";
    else if (flock(lock, LOCK_EX | LOCK_NB)) reason = "busy";
    else {
        last = monotonic();
        if (!resources(&prev)) reason = "probe";
        else {
            usleep(1050000);
            if (!check() && time(NULL) < epoch + 25 && skipped_launch()) {
                char dir[160], out[192];
                snprintf(dir, sizeof(dir), ROOT "/%" PRId64, epoch);
                snprintf(out, sizeof(out), "%s" DNS_FILE, dir);
                if (mkdir(dir, 0700)) reason = "directory";
                else {
                    int rc = dns_capture("br0", "/var/lib/misc/dnsmasq.leases", out,
                                         epoch + 293, check, &rows);
                    struct stat s;
                    bool export = pilot && rc == DNS_OK && !reason && !lstat(out, &s) &&
                        !s.st_uid && s.st_mode == (S_IFREG | 0600) && s.st_nlink == 1 &&
                        s.st_size <= 192 * 1024 && enabled() && storage_ok(false) && clock_ok(monotonic());
                    if (!export) {
                        if (pilot && rc == DNS_OK && !reason) reason = "output";
                        if (unlink(out) && errno != ENOENT) reason = "cleanup";
                        if (rmdir(dir)) reason = "cleanup";
                    }
                    if (!reason) {
                        static const char *const names[] = {"complete", "guard", "leases", "socket",
                            "limit", "drops", "output", "clock"};
                        reason = rc >= 0 && rc <= DNS_CLOCK ? names[rc] : "failure";
                    }
                }
            } else if (!reason) reason = "late";
        }
        flock(lock, LOCK_UN);
    }
    if (strcmp(reason, "complete")) rows = 0;
    printf("%" PRId64 " %s %u %u %u %u\n", epoch, reason, rows, state.min_ram, state.peak, state.max_wait);
    fflush(stdout);
}

int main(int argc, char **argv)
{
    umask(077);
    if (geteuid() || argc != 2) return 2;
    pilot = !strcmp(argv[1], "--pilot-hour");
    if (!pilot && strcmp(argv[1], "--hour")) return 2;
    signal(SIGTERM, stop);
    signal(SIGINT, stop);
    int own = directory(ROOT), lock = directory(STATE), facts = directory(FACTS);
    struct rlimit mem = {6 * 1024 * 1024, 6 * 1024 * 1024}, core = {0, 0};
    if (own < 0 || lock < 0 || facts < 0 || flock(own, LOCK_EX | LOCK_NB) ||
        setrlimit(RLIMIT_CORE, &core) || setrlimit(RLIMIT_AS, &mem) ||
        !enabled() || !storage_ok(true)) return 3;
    close(facts);
    if (nice(10) == -1 && errno) return 3;
    mono = monotonic();
    wall = time(NULL);
    if (mono < 0 || wall < 1) return 3;
    int64_t first = wall - (wall - 60) % 300 + 300;
    alarm((unsigned)(first + 3600 - wall));
    printf("start %" PRId64 " %" PRId64 "\n", first, first + 3600);
    fflush(stdout);
    for (epoch = first; epoch < first + 3600; epoch += 300) {
        while (!stopped && time(NULL) < epoch && clock_ok(monotonic())) sleep(1);
        if (!enabled() || !clock_ok(monotonic()) || !storage_ok(false)) return 4;
        slot(lock);
        if (!strcmp(reason, "cleanup") || !strcmp(reason, "storage") || !strcmp(reason, "clock")) return 4;
    }
    close(lock);
    close(own);
    puts("finished");
    return 0;
}
#endif
