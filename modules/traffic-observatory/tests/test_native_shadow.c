/* No socket, production files or live clock required. */
#define SHADOW_FIXTURE
#include "../native/dns-shadow.c"
#include <assert.h>

static void test_deadlines(void)
{
    assert(primary_schedule("native 360 12 0 120\n", 360 + 3599, 120 + 3599));
    assert(!primary_schedule("native 360 12 0 120\n", 360 + 3600, 120 + 3600));
    assert(!primary_schedule("native 360 13 0 120\n", 360, 120));
    assert(!primary_schedule("native 360 012 0 120\n", 360, 120));
    assert(primary_schedule("native 360 288 0 120\n", 360, 120));
    assert(primary_schedule("native 360 288 0 120\n", 360 + 86399, 120 + 86399));
    assert(!primary_schedule("native 360 288 0 120\n", 360 + 86400, 120 + 86400));
    assert(!primary_schedule("native 360 288 0 120\n", 360, 150));
    assert(!primary_schedule("native 360 288 0 120\n", 359, 119));
    assert(!primary_schedule("native 360 288 0 120\nx", 360, 120));
    assert(!primary_schedule("paired 360 288 0 120\n", 360, 120));
    const char *fmt = "{\"epoch\":%ld,\"outcome\":\"skipped\",\"reason\":\"start_memory\","
        "\"rows\":null,\"handoff\":{},\"start_s\":%s,\"stop_s\":%s,\"admission\":{},"
        "\"batch\":null,\"candidate\":null}\n";
    char s[512], dup[1024];
    long epoch = 360;
#define MK(e, st, sp) (snprintf(s, sizeof s, fmt, (long)(e), st, sp), s)
    assert(terminal_refusal(MK(360, "null", "22"), epoch, false));
    assert(!terminal_refusal(MK(360, "null", "23"), epoch, false));
    assert(!terminal_refusal(MK(360, "null", "25"), epoch, false));
    assert(terminal_refusal(MK(360, "null", "0"), epoch, true));
    assert(terminal_refusal(MK(360, "null", "25"), epoch, true));
    assert(terminal_refusal(MK(360, "null", "26"), epoch, true));
    assert(!terminal_refusal(MK(360, "null", "27"), epoch, true));
    assert(!terminal_refusal(MK(360, "null", "-1"), epoch, false));
    assert(!terminal_refusal(MK(360, "null", "-1"), epoch, true));
    assert(!terminal_refusal(MK(360, "null", "18446744073709551615"), epoch, true));
    assert(!terminal_refusal(MK(359, "null", "25"), epoch, true));
    assert(!terminal_refusal(MK(361, "null", "22"), epoch, false));
    assert(!terminal_refusal(MK(360, "24", "25"), epoch, true));
    snprintf(s, sizeof s, fmt, epoch, "null", "25");
    snprintf(dup, sizeof dup, "%s%s", s, s);
    assert(!terminal_refusal(dup, epoch, true));
    assert(!terminal_refusal(dup, epoch, false));
    s[strlen(s) - 1] = '\0';
    assert(!terminal_refusal(s, epoch, true));
    snprintf(s, sizeof s, fmt, epoch, "null", "25");
    memcpy(strstr(s, "candidate\":null") + 11, "true", 4);
    assert(!terminal_refusal(s, epoch, true));
    assert(!terminal_refusal(MK(360, "null", "01"), epoch, true));
#undef MK
}

int main(void)
{
    int64_t slots, boot;
    assert(pilot_schedule("paired 360 288 0 90\n", true, 360, &slots, &boot));
    assert(slots == 288 && boot == 90);
    assert(pilot_schedule("cycle 360 60 0 91", false, 360, &slots, &boot));
    assert(pilot_schedule("cycle 360 288 0 91", false, 360, &slots, &boot));
    assert(!pilot_schedule("paired 360 60 0 90", true, 360, &slots, &boot));
    assert(!pilot_schedule("cycle 360 288 0 90", true, 360, &slots, &boot));
    assert(!pilot_schedule("paired 361 288 0 90", true, 360, &slots, &boot));
    assert(!pilot_schedule("paired 360 288 0 90 x", true, 360, &slots, &boot));
    assert(!pilot_schedule("paired 360 288 1 90", true, 360, &slots, &boot));
    int count = 0, old = 0;
    for (int i = 0; i < 288; i++) {
        assert(dns_slot(i, true) == !(i & 1));
        count += dns_slot(i, true);
        old += dns_slot(i, false);
    }
    assert(count == 144 && old == 58);
    test_deadlines();
    assert(refused("360:start_memory\n", 360));
    assert(!refused("60:start_memory\n", 360));
    assert(!refused("360:start_memory\n360:load\n", 360));
    assert(!refused("360:load\n", 360));
    assert(!refused("360:start_memory", 360));
    const char *ok = "{\"epoch\":360,\"outcome\":\"skipped\",\"reason\":\"start_memory\",\"rows\":null,"
                     "\"handoff\":{},\"start_s\":null,\"stop_s\":20,\"batch\":null}\n";
    assert(terminal_refusal(ok, 360, false));
    assert(!terminal_refusal(ok, 361, false));
    assert(!terminal_refusal("{}", 360, false));
    char text[512];
    strcpy(text, ok);
    memcpy(strstr(text, "20,"), "25", 2);
    assert(!terminal_refusal(text, 360, false));
    strcpy(text, ok);
    memcpy(strstr(text, "null,\"stop_s"), "0001", 4);
    assert(!terminal_refusal(text, 360, false));
    strcpy(text, ok);
    memcpy(strstr(text, "skipped"), "stopped", 7);
    assert(!terminal_refusal(text, 360, false));
    assert(can_recheck("start_memory", 9, 21, 2));
    assert(!can_recheck("start_memory", 9, 22, 0));
    assert(!can_recheck("start_memory", 9, -1, 0));
    assert(!can_recheck("start_memory", 10, 0, 0));
    assert(!can_recheck("start_memory", 0, 0, 3));
    assert(!can_recheck("memory", 0, 1, 0));
    assert(!can_recheck("disabled", 0, 1, 0));
    assert(!can_recheck(NULL, 0, 1, 0));
    struct pressure p = {0};
    struct usage u = {.ram = KIB(180), .peak = KIB(5), .load = 6};
    assert(!limit(&p, &u, 1, 200, true));
    u.ram--;
    assert(!strcmp(limit(&p, &u, 1, 200, true), "start_memory"));
    assert(!strcmp(limit(&p, &u, 1, 200, true), "start_memory"));
    u.ram++;
    assert(!limit(&p, &u, 1, 200, true));
    assert(p.min_ram == KIB(180) - 1);
    u.ram--;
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
