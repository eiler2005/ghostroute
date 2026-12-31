#define _GNU_SOURCE
#include "lan-dns-answers.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

enum { PACKET = 4124, RECORDS = 96, NAME = 254, LIMIT = 6000,
       LEASES = 1024, BUCKETS = 8192, HOST = 0, OUTGOING = 4 };

struct lease {
    uint32_t ip;
    unsigned char mac[6];
    bool valid;
};

struct leases {
    struct lease list[LEASES];
    unsigned count;
};

struct question {
    uint32_t client, resolver;
    uint16_t port, id;
    double sent;
    char name[NAME];
    int next;
};

struct event {
    int64_t stamp;
    char client[16], remote[16], name[NAME];
    unsigned ttl;
    int next;
};

struct batch {
    struct leases initial, final;
    struct question pending[LIMIT];
    struct event events[LIMIT];
    int queries[BUCKETS], rows[BUCKETS];
    unsigned pending_count, event_count, packets;
};

static unsigned u16(const unsigned char *p)
{
    return (unsigned)p[0] << 8 | p[1];
}

static uint32_t u32(const unsigned char *p)
{
    return (uint32_t)u16(p) << 16 | u16(p + 2);
}

static bool public_ip(uint32_t ip)
{
    /* IPv4Address.is_global excluding multicast and shared space. */
    unsigned first = ip >> 24, second = ip >> 16 & 255;
    return first && first != 10 && first != 127 && first < 224 &&
           !(first == 100 && second >= 64 && second <= 127) &&
           !(first == 169 && second == 254) &&
           !(first == 172 && second >= 16 && second <= 31) &&
           !(first == 192 && second == 168) &&
           !(ip >> 8 == 0xc00000 && (ip & 255) != 9 && (ip & 255) != 10) &&
           ip >> 8 != 0xc00002 && ip >> 8 != 0xc63364 &&
           !(first == 198 && (second == 18 || second == 19)) &&
           ip >> 8 != 0xcb0071;
}

static struct lease *lookup(struct leases *leases, uint32_t ip)
{
    for (unsigned i = 0; i < leases->count; i++)
        if (leases->list[i].ip == ip)
            return &leases->list[i];
    return NULL;
}

static bool mac_bytes(const char *text, unsigned char mac[6])
{
    if (strlen(text) != 17)
        return false;
    for (int i = 0; i < 6; i++, text += 3) {
        if (!isxdigit((unsigned char)text[0]) ||
            !isxdigit((unsigned char)text[1]) || (i < 5 && text[2] != ':'))
            return false;
        char pair[] = {text[0], text[1], 0};
        mac[i] = (unsigned char)strtoul(pair, NULL, 16);
    }
    return true;
}

static int read_leases(struct leases *leases, const char *path, int64_t start,
                       int64_t duration, int (*check)(void))
{
    int fd = open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0)
        return DNS_LEASES;
    struct stat info;
    FILE *src = NULL;
    if (fstat(fd, &info) == 0 && S_ISREG(info.st_mode))
        src = fdopen(fd, "r");
    if (!src) {
        close(fd);
        return DNS_LEASES;
    }
    int result = DNS_OK;
    char line[1024];
    unsigned lines = 0;
    while (fgets(line, sizeof(line), src)) {
        if (++lines > LEASES || !strchr(line, '\n')) {
            result = DNS_LEASES;
            break;
        }
        if (lines % 64 == 0 && check()) {
            result = DNS_GUARD;
            break;
        }
        char *save, *expiry = strtok_r(line, " \t\r\n", &save);
        char *mac = strtok_r(NULL, " \t\r\n", &save);
        char *client = strtok_r(NULL, " \t\r\n", &save);
        struct in_addr address;
        if (!client || inet_pton(AF_INET, client, &address) != 1)
            continue;
        const char *digit = expiry;
        while (isdigit((unsigned char)*digit)) digit++;
        if (*digit)
            continue;
        uint32_t ip = ntohl(address.s_addr);
        struct lease *entry = lookup(leases, ip);
        if (entry) {
            entry->valid = false;
            continue;
        }
        entry = &leases->list[leases->count++];
        entry->ip = ip;
        errno = 0;
        uint64_t age = strtoull(expiry, NULL, 10);
        uint64_t minimum = age < 1000000000 ? duration : start + duration;
        entry->valid = !errno && (!age || age > minimum) && mac_bytes(mac, entry->mac);
    }
    if (ferror(src))
        result = DNS_LEASES;
    if (fclose(src))
        return DNS_LEASES;
    if (duration && !result) {
        for (unsigned i = 0; i < leases->count; i++)
            if (leases->list[i].valid)
                return DNS_OK;
        return DNS_LEASES;
    }
    return result;
}

/* A suffix points into a completed, expanded name. A pointer cannot
 * reference the current name, a forward offset or arbitrary wire bytes. */
struct names {
    const unsigned char *data;
    size_t size, pos;
    const char *suffix[4096];
    char decoded[1 + 2 * RECORDS][NAME];
    unsigned count;
};

static const char *decode(struct names *wire)
{
    char *name = wire->decoded[wire->count++];
    size_t length = 0, offsets[128], starts[128], labels = 0;
    for (;;) {
        if (wire->pos >= wire->size || labels == 128)
            return NULL;
        offsets[labels] = wire->pos;
        unsigned n = wire->data[wire->pos++];
        if (!n || n >= 192) {
            const char *tail = "";
            if (n) {
                if (wire->pos >= wire->size)
                    return NULL;
                unsigned target = (n & 63) * 256 + wire->data[wire->pos++];
                if (target >= wire->size || !(tail = wire->suffix[target]))
                    return NULL;
            }
            if (*tail && length)
                name[length++] = '.';
            if (length + strlen(tail) >= NAME)
                return NULL;
            strcpy(name + length, tail);
            wire->suffix[offsets[labels]] = name + length;
            for (size_t i = 0; i < labels; i++)
                wire->suffix[offsets[i]] = name + starts[i];
            return name;
        }
        if (n > 63 || wire->pos + n > wire->size ||
            length + !!length + n >= NAME)
            return NULL;
        if (length)
            name[length++] = '.';
        starts[labels++] = length;
        for (unsigned i = 0; i < n; i++) {
            unsigned char ch = wire->data[wire->pos++];
            if (!(ch >= 'a' && ch <= 'z') && !(ch >= 'A' && ch <= 'Z') &&
                !(ch >= '0' && ch <= '9') && !(ch == '-' && i && i + 1 < n))
                return NULL;
            name[length++] = (char)tolower(ch);
        }
    }
}

struct answer {
    char name[NAME];
    uint32_t ip[RECORDS];
    unsigned count, ttl;
};

static bool parse_dns(const unsigned char *data, size_t size, bool reply,
                      struct answer *answer)
{
    unsigned flags = u16(data + 2), answers = u16(data + 6);
    unsigned authority = u16(data + 8), extra = u16(data + 10);
    unsigned total = answers + authority + extra;
    if (u16(data + 4) != 1 || total > RECORDS ||
        (reply ? ((flags & ~0x0430u) != 0x8180 || !answers)
               : ((flags & ~0x0030u) != 0x0100 || answers || authority || extra > 1)))
        return false;

    struct names wire = {.data = data, .size = size, .pos = 12};
    const char *name = decode(&wire);
    const char *dot = name ? strrchr(name, '.') : NULL;
    if (!dot || !isalpha((unsigned char)dot[1]) || wire.pos + 4 > size ||
        u32(data + wire.pos) != 0x00010001)
        return false;
    strcpy(answer->name, name);
    wire.pos += 4;
    answer->ttl = 600;
    answer->count = 0;

    const char *owners[RECORDS], *targets[RECORDS];
    unsigned aliases = 0;
    const char *address_owner = NULL;
    for (unsigned i = 0; i < total; i++) {
        const char *owner = decode(&wire);
        if (!owner || wire.pos + 10 > size)
            return false;
        const unsigned char *record = data + wire.pos;
        unsigned type = u16(record), family = u16(record + 2);
        unsigned ttl = u32(record + 4), length = u16(record + 8);
        wire.pos += 10;
        size_t end = wire.pos + length;
        if (end > size)
            return false;
        if (i < answers) {
            if (family != 1 || ttl >= 0x80000000u)
                return false;
            if (type == 5) {
                const char *target = decode(&wire);
                if (!target || !*target || wire.pos != end)
                    return false;
                for (unsigned j = 0; j < aliases; j++)
                    if (!strcmp(owners[j], owner))
                        return false;
                owners[aliases] = owner;
                targets[aliases++] = target;
            } else if (type == 1 && length == 4) {
                uint32_t ip = u32(data + wire.pos);
                if (!public_ip(ip)) {
                    wire.pos = end;
                    continue;
                }
                if (address_owner && strcmp(address_owner, owner))
                    return false;
                address_owner = owner;
                answer->ip[answer->count++] = ip;
            } else if (type != 46) {
                return false;
            } else {
                wire.pos = end;
                continue;
            }
            if (ttl < answer->ttl)
                answer->ttl = ttl;
        } else if (type == 41) {
            if (*owner || i < answers + authority || ttl >> 16)
                return false;
        } else if (!reply) {
            return false;
        }
        wire.pos = end;
    }
    if (wire.pos != size)
        return false;
    while (aliases) {
        unsigned i = 0;
        while (i < aliases && strcmp(owners[i], name))
            i++;
        if (i == aliases || (address_owner && !strcmp(address_owner, name)))
            return false;
        name = targets[i];
        owners[i] = owners[--aliases];
        targets[i] = targets[aliases];
    }
    return !reply || (address_owner && !strcmp(address_owner, name));
}

static void expire(struct batch *batch, double now)
{
    memset(batch->queries, 0, sizeof(batch->queries));
    unsigned count = 0;
    for (unsigned i = 0; i < batch->pending_count; i++) {
        struct question *q = &batch->pending[i];
        if (q->sent < 0 || q->sent > now || now - q->sent > 10)
            continue;
        unsigned bucket = (q->client ^ q->resolver ^ q->port ^ q->id) % BUCKETS;
        q->next = batch->queries[bucket];
        batch->pending[count] = *q;
        batch->queries[bucket] = ++count;
    }
    batch->pending_count = count;
}

static int compare(const void *left, const void *right)
{
    const struct event *a = left, *b = right;
    if (a->stamp != b->stamp)
        return a->stamp < b->stamp ? -1 : 1;
    int order = strcmp(a->client, b->client);
    if (!order)
        order = strcmp(a->remote, b->remote);
    return order ? order : strcmp(a->name, b->name);
}

static int record(struct batch *batch, uint32_t client, uint32_t ip,
                  int64_t stamp, const struct answer *answer)
{
    struct event row = {.stamp = stamp, .ttl = answer->ttl};
    struct in_addr src = {.s_addr = htonl(client)}, dst = {.s_addr = htonl(ip)};
    if (!inet_ntop(AF_INET, &src, row.client, sizeof(row.client)) ||
        !inet_ntop(AF_INET, &dst, row.remote, sizeof(row.remote)))
        return DNS_OUTPUT;
    strcpy(row.name, answer->name);
    unsigned bucket = (client ^ ip ^ (unsigned)stamp) % BUCKETS;
    for (int i = batch->rows[bucket]; i; i = batch->events[i - 1].next) {
        struct event *prev = &batch->events[i - 1];
        if (!compare(prev, &row)) {
            if (row.ttl < prev->ttl)
                prev->ttl = row.ttl;
            return DNS_OK;
        }
    }
    if (batch->event_count == LIMIT)
        return DNS_LIMIT;
    row.next = batch->rows[bucket];
    batch->events[batch->event_count++] = row;
    batch->rows[bucket] = batch->event_count;
    return DNS_OK;
}

static int consume(struct batch *batch, const unsigned char *packet, size_t length,
                   int direction, const unsigned char mac[6], uint32_t local, double now)
{
    if (++batch->packets > 40000)
        return DNS_LIMIT;
    if (batch->packets % 256 == 0)
        expire(batch, now);
    if (length < 40 || length > PACKET || (direction != HOST && direction != OUTGOING) ||
        packet[0] != 0x45 || packet[9] != 17 || (u16(packet + 6) & 0x3fff) ||
        u16(packet + 2) != length || u16(packet + 24) != length - 20)
        return DNS_OK;

    bool reply = direction == OUTGOING;
    uint32_t client = u32(packet + (reply ? 16 : 12));
    uint32_t resolver = u32(packet + (reply ? 12 : 16));
    unsigned port = u16(packet + (reply ? 22 : 20));
    struct lease *lease = lookup(&batch->initial, client);
    if (!port || port == 53 || u16(packet + (reply ? 20 : 22)) != 53 ||
        !lease || !lease->valid || (!reply && memcmp(mac, lease->mac, 6)) ||
        (resolver != local && !public_ip(resolver)))
        return DNS_OK;

    struct answer answer;
    if (!parse_dns(packet + 28, length - 28, reply, &answer))
        return DNS_OK;
    unsigned id = u16(packet + 28);
    unsigned bucket = (client ^ resolver ^ port ^ id) % BUCKETS;
    struct question *q = NULL;
    for (int i = batch->queries[bucket]; i; i = batch->pending[i - 1].next) {
        struct question *candidate = &batch->pending[i - 1];
        if (candidate->sent >= 0 && candidate->client == client &&
            candidate->resolver == resolver && candidate->port == port && candidate->id == id) {
            q = candidate;
            break;
        }
    }
    if (!reply) {
        if (!q) {
            if (batch->pending_count == LIMIT) {
                expire(batch, now);
                if (batch->pending_count == LIMIT)
                    return DNS_LIMIT;
            }
            q = &batch->pending[batch->pending_count++];
            *q = (struct question){.client = client, .resolver = resolver, .port = port,
                                   .id = id, .sent = now - 11, .next = batch->queries[bucket]};
            batch->queries[bucket] = batch->pending_count;
        }
        if (now - q->sent <= 10 && strcmp(q->name, answer.name))
            q->name[0] = 0;
        else
            strcpy(q->name, answer.name);
        q->sent = now;
        return DNS_OK;
    }
    if (!q)
        return DNS_OK;
    double elapsed = now - q->sent;
    q->sent = -1;
    if (elapsed < 0 || elapsed > 10 || strcmp(q->name, answer.name))
        return DNS_OK;
    for (unsigned i = 0; i < answer.count; i++) {
        int result = record(batch, client, answer.ip[i], (int64_t)now, &answer);
        if (result)
            return result;
    }
    return DNS_OK;
}

static int write_rows(struct batch *batch, FILE *out, int (*check)(void), unsigned *rows)
{
    qsort(batch->events, batch->event_count, sizeof(struct event), compare);
    *rows = 0;
    for (unsigned i = 0; i < batch->event_count; i++) {
        if (i % 64 == 0 && check())
            return DNS_GUARD;
        struct event *row = &batch->events[i];
        struct in_addr address;
        if (inet_pton(AF_INET, row->client, &address) != 1)
            return DNS_OUTPUT;
        uint32_t ip = ntohl(address.s_addr);
        struct lease *initial = lookup(&batch->initial, ip);
        struct lease *final = lookup(&batch->final, ip);
        if (!final || !final->valid || memcmp(initial->mac, final->mac, 6))
            continue;
        if (fprintf(out, "%" PRId64 "|%s|%s|%s|%u\n", row->stamp, row->client,
                    row->remote, row->name, row->ttl) < 0)
            return DNS_OUTPUT;
        (*rows)++;
    }
    return DNS_OK;
}

/* Sorting the live array would invalidate the duplicate/TTL chains. */
static int compare_pointers(const void *a, const void *b)
{
    return compare(*(const struct event *const *)a, *(const struct event *const *)b);
}

static int checkpoint(struct batch *batch, int directory, int64_t end,
                      int (*check)(void), struct dns_cut *cut)
{
    const struct event *order[1024];
    if (!batch->event_count || batch->event_count > 1024 || end <= cut->start)
        return DNS_OK;
    unsigned n = 0;
    for (unsigned i = 0; i < batch->event_count; i++)
        if (batch->events[i].stamp >= cut->start && batch->events[i].stamp < end)
            order[n++] = &batch->events[i];
    if (!n)
        return DNS_OK;
    qsort(order, n, sizeof(*order), compare_pointers);
    struct stat s;
    if (!fstatat(directory, "cut", &s, AT_SYMLINK_NOFOLLOW)) {
        if (!cut->rows || s.st_ino != cut->inode || s.st_nlink != 1)
            return DNS_OUTPUT;
    } else if (errno != ENOENT || cut->rows)
        return DNS_OUTPUT;
    int fd = openat(directory, "cut.tmp", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0600);
    if (fd < 0)
        return DNS_OUTPUT;
    FILE *out = fdopen(fd, "w");
    int rc = DNS_OK;
    if (!out) {
        close(fd);
        rc = DNS_OUTPUT;
    } else {
        for (unsigned i = 0; i < n; i++) {
            if (!(i % 64) && check()) {
                rc = DNS_GUARD;
                break;
            }
            const struct event *row = order[i];
            if (fprintf(out, "%" PRId64 "|%s|%s|%s|%u\n", row->stamp, row->client,
                        row->remote, row->name, row->ttl) < 0) {
                rc = DNS_OUTPUT;
                break;
            }
        }
        if (fflush(out) || fstat(fd, &s))
            rc = DNS_OUTPUT;
        if (fclose(out))
            rc = DNS_OUTPUT;
    }
    if (!rc && check())
        rc = DNS_GUARD;
    if (rc || renameat(directory, "cut.tmp", directory, "cut")) {
        unlinkat(directory, "cut.tmp", 0);
        return rc ? rc : DNS_OUTPUT;
    }
    cut->end = end;
    cut->rows = n;
    cut->inode = s.st_ino;
    cut->size = s.st_size;
#ifdef __APPLE__
    cut->mtime_ns = (uint64_t)s.st_mtime * 1000000000 + s.st_mtimespec.tv_nsec;
#else
    cut->mtime_ns = (uint64_t)s.st_mtime * 1000000000 + s.st_mtim.tv_nsec;
#endif
    return DNS_OK;
}

#ifndef DNS_FIXTURE
#include <linux/filter.h>
#include <linux/if_ether.h>
#include <linux/if_packet.h>
#include <net/if.h>
#include <poll.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/vfs.h>

static int bind_lan(int fd, uint32_t *local, int *index)
{
    /* Same socket filter as lan-dns-answers.py. A protocol-zero socket
     * only starts receiving after the filtered bind to the LAN bridge. */
    struct sock_filter code[] = {
        {0x20, 0, 0, 0xfffff000}, {0x15, 0, 18, ETH_P_IP},
        {0x30, 0, 0, 0}, {0x15, 0, 16, 0x45},
        {0x30, 0, 0, 9}, {0x15, 0, 14, 17},
        {0x28, 0, 0, 6}, {0x45, 12, 0, 0x3fff},
        {0x20, 0, 0, 0xfffff004}, {0x15, 0, 4, HOST},
        {0x28, 0, 0, 22}, {0x15, 0, 8, 53},
        {0x30, 0, 0, 30}, {0x45, 6, 5, 0x80},
        {0x15, 0, 5, OUTGOING},
        {0x28, 0, 0, 20}, {0x15, 0, 3, 53},
        {0x30, 0, 0, 30}, {0x45, 0, 1, 0x80},
        {0x06, 0, 0, PACKET}, {0x06, 0, 0, 0}
    };
    struct sock_fprog filter = {.len = sizeof(code) / sizeof(*code), .filter = code};
    struct ifreq bridge = {.ifr_name = "br0"};
    if (ioctl(fd, SIOCGIFADDR, &bridge) || bridge.ifr_addr.sa_family != AF_INET)
        return DNS_SOCKET;
    *local = u32((const unsigned char *)bridge.ifr_addr.sa_data + 2);
    *index = if_nametoindex("br0");
    struct sockaddr_ll addr = {.sll_family = AF_PACKET, .sll_ifindex = *index,
                               .sll_protocol = htons(ETH_P_ALL)};
    if (!*local || !*index ||
        setsockopt(fd, SOL_SOCKET, SO_ATTACH_FILTER, &filter, sizeof(filter)) ||
        bind(fd, (struct sockaddr *)&addr, sizeof(addr)))
        return DNS_SOCKET;
    return DNS_OK;
}

static double seconds(clockid_t clock)
{
    struct timespec value;
    if (clock_gettime(clock, &value))
        return -1;
    return value.tv_sec + value.tv_nsec / 1e9;
}

/* PACKET_STATISTICS resets on read. Every failed check ends the slot. */
static int packet_loss(int fd)
{
    struct tpacket_stats stats;
    socklen_t size = sizeof(stats);
    if (getsockopt(fd, SOL_PACKET, PACKET_STATISTICS, &stats, &size) ||
        size != sizeof(stats) || stats.tp_drops)
        return DNS_DROPS;
    return DNS_OK;
}

static int observe(struct batch *batch, int fd, double start, double mono,
                   int64_t end, int (*check)(void), int directory, struct dns_cut *cut)
{
    uint32_t local;
    int index;
    if (bind_lan(fd, &local, &index))
        return DNS_SOCKET;
    struct pollfd input = {.fd = fd, .events = POLLIN};
    double next_check = mono;
    int64_t boundary = end - 291 + 30;
    if (cut)
        cut->start = (int64_t)seconds(CLOCK_REALTIME) + 1;
    for (;;) {
        double now = seconds(CLOCK_REALTIME), elapsed = seconds(CLOCK_MONOTONIC) - mono;
        if (elapsed < 0 || now < start || (cut && now < cut->end) || now - start - elapsed > 1 ||
            elapsed - (now - start) > 1)
            return DNS_CLOCK;
        if (mono + elapsed >= next_check) {
            if (check())
                return DNS_GUARD;
            next_check = mono + elapsed + 0.5;
        }
        if (now >= end)
            break;
        if (cut && boundary < end && now >= boundary) {
            if (check())
                return DNS_GUARD;
            if (now < boundary + 2) {
                if (packet_loss(fd))
                    return DNS_DROPS;
                cut->stage = "checkpoint";
                int rc = checkpoint(batch, directory, boundary, check, cut);
                if (rc)
                    return rc;
                cut->stage = "capture";
            }
            boundary += 30;
        }
        int ready = poll(&input, 1, 200);
        if (!ready)
            continue;
        if (ready < 0 || input.revents != POLLIN)
            return DNS_SOCKET;
        struct sockaddr_ll sender = {0};
        socklen_t size = sizeof(sender);
        unsigned char packet[PACKET];
        ssize_t length = recvfrom(fd, packet, sizeof(packet), MSG_TRUNC,
                                  (struct sockaddr *)&sender, &size);
        if (length < 0 || size < sizeof(sender) || sender.sll_ifindex != index ||
            sender.sll_protocol != htons(ETH_P_IP) || sender.sll_halen != 6)
            return DNS_SOCKET;
        now = seconds(CLOCK_REALTIME);
        if (now < start || (cut && now < cut->end))
            return DNS_CLOCK;
        if (now >= end)
            break;
        int result = consume(batch, packet, length, sender.sll_pkttype,
                             sender.sll_addr, local, now);
        if (result)
            return result;
    }
    return packet_loss(fd);
}

#endif

#define OUTPUT "lan-dns-shadow.tsv"
#define STAGE OUTPUT ".tmp"

#ifndef DNS_FIXTURE
static int output_directory(const char *path)
{
    const char *base = strrchr(path, '/');
    if (*path != '/' || !base || base == path || strcmp(base + 1, OUTPUT) ||
        (size_t)(base - path) >= PATH_MAX)
        return -1;
    char directory[PATH_MAX];
    memcpy(directory, path, base - path);
    directory[base - path] = 0;
    int fd = open(directory, O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0)
        return -1;
    struct stat info;
    struct statfs fs;
    if (fstat(fd, &info) || info.st_uid || info.st_mode != (S_IFDIR | 0700) ||
        fstatfs(fd, &fs) || fs.f_type != 0x01021994 ||
        !fstatat(fd, OUTPUT, &info, AT_SYMLINK_NOFOLLOW) || errno != ENOENT) {
        close(fd);
        return -1;
    }
    return fd;
}
#endif

static int publish(struct batch *batch, int directory, int (*check)(void), unsigned *rows)
{
    int fd = openat(directory, STAGE, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (fd < 0)
        return DNS_OUTPUT;
    FILE *out = fdopen(fd, "w");
    int result = DNS_OUTPUT;
    if (!out) {
        close(fd);
    } else {
        result = write_rows(batch, out, check, rows);
        if (fclose(out))
            result = DNS_OUTPUT;
        if (!result && check())
            result = DNS_GUARD;
        if (!result && linkat(directory, STAGE, directory, OUTPUT, 0))
            result = DNS_OUTPUT;
    }
    if (unlinkat(directory, STAGE, 0)) {
        if (!result)
            unlinkat(directory, OUTPUT, 0);
        result = DNS_OUTPUT;
    }
    return result;
}

#ifndef DNS_FIXTURE
int dns_capture(const char *interface, const char *leases_path,
                const char *output_path, int64_t end_epoch,
                int (*check)(void), unsigned *row_count, struct dns_cut *cut)
{
    *row_count = 0;
    if (cut) cut->stage = "setup";
    if (strcmp(interface, "br0"))
        return DNS_SOCKET;
    if (check())
        return DNS_GUARD;
    double start = seconds(CLOCK_REALTIME), mono = seconds(CLOCK_MONOTONIC);
    if (mono < 0 || start < 1 || end_epoch <= start || end_epoch - start > 300)
        return DNS_CLOCK;
    int directory = output_directory(output_path);
    if (directory < 0)
        return DNS_OUTPUT;
    struct batch *batch = calloc(1, sizeof(*batch));
    int result = DNS_LIMIT;
    if (batch)
        result = read_leases(&batch->initial, leases_path, (int64_t)start,
                             end_epoch - (int64_t)start, check);
    if (!result) {
        int fd = socket(AF_PACKET, SOCK_DGRAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
        if (fd < 0) {
            result = DNS_SOCKET;
        } else {
            if (cut) cut->stage = "capture";
            result = observe(batch, fd, start, mono, end_epoch, check, directory, cut);
            close(fd);
        }
    }
    if (!result && check())
        result = DNS_GUARD;
    if (!result)
        result = read_leases(&batch->final, leases_path, end_epoch, 0, check);
    unsigned rows = 0;
    if (!result) {
        if (cut) cut->stage = "publish";
        result = publish(batch, directory, check, &rows);
    }
    if (!result)
        *row_count = rows;
    free(batch);
    close(directory);
    return result;
}
#endif
