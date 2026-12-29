/* No socket, production files or live clock required. */
#define SHADOW_FIXTURE
#include "../native/dns-shadow.c"
#include <assert.h>

int main(void)
{
    assert(refused("360:start_memory\n", 360));
    assert(!refused("60:start_memory\n", 360));
    assert(!refused("360:start_memory\n360:load\n", 360));
    assert(!refused("360:load\n", 360));
    assert(!refused("360:start_memory", 360));
    const char *ok = "{\"epoch\":360,\"outcome\":\"skipped\",\"reason\":\"start_memory\",\"rows\":null,"
                     "\"handoff\":{},\"start_s\":null,\"stop_s\":20,\"batch\":null}\n";
    assert(early_refusal(ok, 360));
    assert(!early_refusal(ok, 361));
    assert(!early_refusal("{}", 360));
    char text[512];
    strcpy(text, ok);
    memcpy(strstr(text, "20,"), "25", 2);
    assert(!early_refusal(text, 360));
    strcpy(text, ok);
    memcpy(strstr(text, "null,\"stop_s"), "0001", 4);
    assert(!early_refusal(text, 360));
    strcpy(text, ok);
    memcpy(strstr(text, "skipped"), "stopped", 7);
    assert(!early_refusal(text, 360));
    struct pressure p = {0};
    struct usage u = {.ram = KIB(180), .peak = KIB(5), .load = 6};
    assert(!limit(&p, &u, 1, 200, true));
    u.ram--;
    assert(!strcmp(limit(&p, &u, 1, 200, true), "start_memory"));
    assert(!limit(&p, &u, 9.5, 200, false));
    assert(!strcmp(limit(&p, &u, 0.5, 200, false), "memory"));
    u.ram++;
    assert(!limit(&p, &u, 1, 200, false));
    u.ram = KIB(150);
    assert(!limit(&p, &u, 4, 13, false));
    assert(!strcmp(limit(&p, &u, 1, 12, false), "memory"));
    u.ram--;
    assert(!strcmp(limit(&p, &u, 0, 100, false), "memory"));
    u.ram = KIB(190);
    u.peak++;
    assert(!strcmp(limit(&p, &u, 1, 100, false), "rss_limit"));
    u.peak--;
    u.load = 6.01;
    assert(!strcmp(limit(&p, &u, 1, 100, false), "load"));
    u.load = 1;
    u.iowait = 10;
    assert(!strcmp(limit(&p, &u, 1, 100, true), "iowait"));
    for (int late = 0; late <= 1; ++late) {
        const unsigned waits[] = {10, 35, 60};
        const unsigned duration[] = {20, 15, 10, 12, 8, 7};
        for (int i = 0; i < 3; i++) {
            int remaining = late ? 13 : 60;
            p = (struct pressure){0};
            u.iowait = waits[i];
            assert(!limit(&p, &u, duration[3 * late + i] - 1, remaining, false));
            assert(!strcmp(limit(&p, &u, 1, remaining, false), "iowait"));
            u.iowait = 0;
            assert(!limit(&p, &u, 1, remaining, false));
            assert(p.max_wait == waits[i] && p.peak == KIB(5) && p.min_ram == KIB(190));
        }
    }
    puts("Native DNS admission and pressure guards passed");
    return 0;
}
