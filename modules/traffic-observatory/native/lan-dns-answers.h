#ifndef GHOSTROUTE_LAN_DNS_ANSWERS_H
#define GHOSTROUTE_LAN_DNS_ANSWERS_H

#include <stdint.h>

enum dns_result {
    DNS_OK = 0,
    DNS_GUARD = 1,  /* Supervisor stopped the slot. */
    DNS_LEASES = 2, /* Unavailable, empty at start or oversized. */
    DNS_SOCKET = 3, /* Capture setup or read failed. */
    DNS_LIMIT = 4,  /* Packet, query, event or memory cap. */
    DNS_DROPS = 5,  /* Incomplete kernel capture. */
    DNS_OUTPUT = 6, /* Unsafe path, conflict or publication failure. */
    DNS_CLOCK = 7   /* Invalid window or clock discontinuity. */
};

/* Optional, private generation sealed before a resource stop. */
struct dns_cut {
    const char *stage;
    int64_t start, end;
    unsigned rows;
    uint64_t inode, size, mtime_ns;
};

/* One isolated interval on br0. The supervisor owns the slot directory and
 * its lock. output_path must be a new lan-dns-shadow.tsv in private tmpfs.
 * check returns zero while the slot is healthy. On success row_count includes
 * only lease-stable observations. No production history or lease markers. */
int dns_capture(const char *interface, const char *leases_path,
                const char *output_path, int64_t end_epoch,
                int (*check)(void), unsigned *row_count, struct dns_cut *cut);

#endif
