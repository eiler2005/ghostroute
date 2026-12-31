"""Read-only comparison of 288 closing polls with the same slots a day earlier."""
import json
import sys
import time
from pathlib import Path

STEP = 300_000
DAY = 288 * STEP
BYTES = ("flowBytes", "namedBytes", "appBytes", "uploadBytes", "downloadBytes",
         "tcpBytes", "udpBytes", "backgroundBytes", "providerBytes", "gapBytes")
FIELDS = ("time", "facts", *BYTES)
DETAIL = ("tcpCarriedBytes", "fullUdpNoPeerBytes", "fullUdpOnePeerBytes",
          "fullUdpOutsideBytes", "fullUdpConflictBytes", "fullUdpHostBytes", "fullUdpDnsBytes")


def balanced(r):
    return (all(type(r.get(k)) is int and r[k] >= 0 for k in FIELDS)
            and 0 < r["facts"] < 2400 and r["facts"] != 1200
            and r["uploadBytes"] + r["downloadBytes"] == r["flowBytes"]
            and r["tcpBytes"] + r["udpBytes"] <= r["flowBytes"]
            and r["namedBytes"] <= r["flowBytes"]
            and r["appBytes"] + r["backgroundBytes"] + r["providerBytes"] + r["gapBytes"] == r["namedBytes"])


def slots(rows, first, count):
    found = {}
    for row in rows:
        t = row["time"]
        if type(t) is not int:
            raise ValueError("time")
        i = (t - first + STEP // 2) // STEP
        if 1 <= i <= count:
            found[i] = row if i not in found and abs(t - first - i * STEP) <= 30_000 else None
    return found


def confirmed(ledger, first, count):
    return {i: {k: row[k] for k in FIELDS} for i, row in slots(ledger["recent"], first, count).items()
            if row and row.get("verified") is True and row["versions"] == ledger["versions"]
            and row["time"] >= ledger["since"] and balanced(row)}


def summarize(rows):
    def pct(a, b):
        return round(a * 100 / b, 2) if b else None
    f, n, a, u = (sum(r[key] for r in rows) for key in ("flowBytes", "namedBytes", "appBytes", "udpBytes"))
    return dict(polls=len(rows), flow=f, named=n, apps=a, domains=pct(n, f), appsNamed=pct(a, n),
                appsTotal=pct(a, f), udp=pct(u, f))


def compare(ledger, diagnostic, first, now, prior=None):
    if (type(first) is not int or first <= DAY or first % STEP != 60_000
            or ledger["qualitySchemaVersion"] != 1 or diagnostic["schema"] != 1
            or ledger["since"] != diagnostic["since"] or not ledger["versions"]
            or "unknown" in ledger["versions"].values() or ledger["versions"] != diagnostic["versions"]):
        raise ValueError("unmatched input")
    count = min(288, max(0, (now - first) // STEP))
    current = confirmed(ledger, first, count)
    baseline = confirmed(ledger, first - DAY, count)
    observed = slots(diagnostic["polls"], first, count)
    blocked = slots(diagnostic.get("quarantine", []), first, count)
    # The independent export rolls at 24 h. Keep a previously reconciled slot
    # only when its proof expired normally and its complete ledger row still agrees.
    retained = {}
    if prior:
        if prior["first"] != first or prior["versions"] != ledger["versions"] or prior["since"] != ledger["since"]:
            raise ValueError("different observation")
        retained = slots(prior["confirmed"], first, count)
    verified = {}
    for i, r in current.items():
        if i in blocked or r["time"] > now:
            continue
        p = observed.get(i)
        if i not in observed and r["time"] <= now - DAY:
            p = retained.get(i)
        if not p or not balanced(p) or any(r[k] != p[k] for k in FIELDS):
            continue
        detail = p.get("evidence")
        if detail is not None:
            if (set(detail) != set(DETAIL) or any(type(v) is not int or v < 0 for v in detail.values())
                    or sum(detail[k] for k in DETAIL[1:]) > r["udpBytes"]
                    or sum(detail[k] for k in DETAIL[5:]) > r["namedBytes"]
                    or sum(detail[k] for k in DETAIL[:5]) > r["flowBytes"] - r["namedBytes"]
                    or detail["tcpCarriedBytes"] > r["tcpBytes"]):
                raise ValueError("unbalanced detail")
            r["evidence"] = detail
        verified[i] = r

    def window(indices):
        ids = [i for i in indices if i in verified]
        pairs = [i for i in ids if i in baseline]
        rows = [verified[i] for i in ids]
        extra = [r["evidence"] for r in rows if "evidence" in r]
        return dict(expected=len(indices), current=summarize(rows), matched=summarize([verified[i] for i in pairs]),
                    previous=summarize([baseline[i] for i in pairs]), detailPolls=len(extra),
                    detail={k: sum(e[k] for e in extra) for k in DETAIL} if extra else None)

    all_slots = range(1, count + 1)
    night = [i for i in all_slots if ((first + (i - 1) * STEP) // 3_600_000 + 3) % 24 < 6]
    return dict(first=first, checkedAt=now, versions=ledger["versions"], since=ledger["since"],
                routerLogRequired=True, confirmed=list(verified.values()), total=window(all_slots),
                night=window(night), daytime=window([i for i in all_slots if i not in night]),
                hourly=[dict(start=first + i * STEP, **window(range(i + 1, min(i + 12, count) + 1)))
                        for i in range(0, count, 12)])


if __name__ == "__main__":
    try:
        _, first_s, history, diagnostics, saved = sys.argv
        previous = json.loads(Path(saved).read_bytes()) if Path(saved).exists() else None
        report = compare(json.loads(Path(history).read_bytes()), json.loads(Path(diagnostics).read_bytes()),
                         int(first_s) * 1000, time.time_ns() // 1_000_000, previous)
        print(json.dumps(report, separators=(",", ":")))
    except (ValueError, KeyError, TypeError, OSError, AttributeError):
        sys.exit("observation unavailable")
