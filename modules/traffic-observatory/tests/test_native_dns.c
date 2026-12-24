/* Offline fixture driver. DNS_FIXTURE excludes the socket and publication path. */
#define DNS_FIXTURE
#include "../native/lan-dns-answers.c"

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
