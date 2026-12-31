/* Offline fixture driver. DNS_FIXTURE excludes the socket and publication path. */
#define DNS_FIXTURE
#include "../native/lan-dns-answers.c"

#include <assert.h>

static int guard(void)
{
    return 0;
}

static int stopped(void)
{
    return 1;
}

int main(int argc, char **argv)
{
    if (argc != 3)
        return 1;
    struct batch *batch = calloc(1, sizeof(*batch));
    if (!batch)
        return 1;
    int dir = open(".", O_RDONLY | O_DIRECTORY);
    struct dns_cut cut = {.start = 1001};
    struct answer a = {.name = "a.example.invalid", .ttl = 30};
    assert(dir >= 0);
    assert(!record(batch, 1, 2, 1030, &a) && !record(batch, 1, 2, 1010, &a));
    assert(!record(batch, 1, 2, 1000, &a));
    assert(!checkpoint(batch, dir, 1030, guard, &cut) && cut.rows == 1 && cut.end == 1030);
    uint64_t inode = cut.inode;
    assert(checkpoint(batch, dir, 1060, stopped, &cut) == DNS_GUARD && cut.inode == inode);
    int conflict = openat(dir, "cut.tmp", O_CREAT | O_EXCL | O_WRONLY, 0600);
    assert(conflict >= 0 && !close(conflict));
    assert(checkpoint(batch, dir, 1060, guard, &cut) == DNS_OUTPUT);
    assert(cut.inode == inode && cut.end == 1030 && !unlinkat(dir, "cut.tmp", 0));
    a.ttl = 0;
    assert(!record(batch, 1, 2, 1010, &a) && batch->event_count == 3 && !batch->events[1].ttl);
    assert(!checkpoint(batch, dir, 1060, guard, &cut) && cut.rows == 2 && cut.inode != inode);
    batch->event_count = 1025;
    assert(!checkpoint(batch, dir, 1090, guard, &cut) && cut.end == 1060);
    assert(unlinkat(dir, "cut", 0) == 0);
    close(dir);
    memset(batch, 0, sizeof(*batch));
    int result = read_leases(&batch->initial, argv[1], 1000, 293, guard);
    unsigned char packet[PACKET], mac[6];
    double now;
    unsigned direction, length;
    while (!result && scanf("%lf %u %u", &now, &direction, &length) == 3) {
        if (length > sizeof(packet) || getchar() != '\n' ||
            fread(mac, 1, 6, stdin) != 6 || fread(packet, 1, length, stdin) != length)
            return 1;
        result = consume(batch, packet, length, direction, mac, 0xc0a80001, now);
    }
    if (!result)
        result = read_leases(&batch->final, argv[2], 1293, 0, guard);
    unsigned rows;
    if (!result) {
        int directory = open(".", O_RDONLY | O_DIRECTORY);
        if (directory < 0 || publish(batch, directory, stopped, &rows) != DNS_GUARD ||
            !access(STAGE, F_OK) || !access(OUTPUT, F_OK))
            return 1;
        result = publish(batch, directory, guard, &rows);
        close(directory);
    }
    free(batch);
    return result;
}
