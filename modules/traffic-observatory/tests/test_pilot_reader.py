"""Network-free tests of the short-lived reader in the conntrack event loop."""
import hashlib
import importlib.util
from pathlib import Path
import unittest

_spec = importlib.util.spec_from_file_location("lan_tcp_shadow", Path(__file__).resolve().parents[1] / "router/lan-tcp-shadow.py")
M = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(M)

SLOT = 300
FIRST = 100 * SLOT + 60
END = FIRST + 48 * SLOT
EPOCH = FIRST + 2 * SLOT
BOOT = 5000
KEY = ("192.0.2.7", "198.51.100.9", 443, "tcp", 51000)
UKEY = KEY[:3] + ("udp", 51000)

def proof(key, ident, born):
    stream = hashlib.sha256("|".join(map(str, (*key, ident, born))).encode("ascii")).hexdigest()[:16]
    return stream, hashlib.sha256("|".join(map(str, (*key[:4], stream, born))).encode("ascii")).hexdigest()

def fixture(key=KEY, born=EPOCH, at=EPOCH, name="a.example.invalid", source="clash", ident=77):
    return {key: ("open", ident, born)}, [(at, *key, name, source)], {key[0]: "lease-1"}, {key[0]: "lease-1"}

class PilotReader(unittest.TestCase):
    def test_parse_plan_unchanged(self):
        self.assertEqual(M.parse_plan(b"%d 24 0\n" % FIRST), (FIRST, FIRST + 24 * SLOT, 0))
        for bad in (b"30061 24 0", b"%d 25 0" % FIRST, b"%d 0 0" % FIRST, b"%d 24 -1" % FIRST, b"0 24 0"):
            with self.assertRaises(ValueError): M.parse_plan(bad)

    def test_schedule_protocols_and_legacy(self):
        plan, up = b"names %d 48 0 %d\n" % (FIRST, BOOT), BOOT + EPOCH - FIRST
        self.assertEqual(M.schedule(plan, EPOCH, up), (FIRST, END, 0, "udp"))
        late = FIRST + 30 * SLOT
        self.assertEqual(M.schedule(plan, late, BOOT + late - FIRST), (FIRST, END, 0, "tcp"))
        self.assertEqual(M.schedule(plan, EPOCH, up + 5), (FIRST, END, 0, "udp"))
        self.assertEqual(M.schedule(plan, EPOCH, up - 5), (FIRST, END, 0, "udp"))
        self.assertEqual(M.schedule(b"%d 24 0" % FIRST, EPOCH, up), (FIRST, FIRST + 24 * SLOT, 0, "tcp"))

    def test_schedule_drift_and_malformed(self):
        up = BOOT + EPOCH - FIRST
        for data, boot in ((b"names %d 48 0 %d" % (FIRST, BOOT), up + 6),
                           (b"names %d 48 0 %d" % (FIRST, BOOT), up - 6),
                           (b"names %d 24 0 %d" % (FIRST, BOOT), up),
                           (b"names 30061 48 0 %d" % BOOT, up),
                           (b"names %d 48 -1 %d" % (FIRST, BOOT), up),
                           (b"names %d 48 0 x" % FIRST, up),
                           (b"names %d 48 0" % FIRST, up),
                           (b"garbage", up)):
            with self.assertRaises(ValueError): M.schedule(data, EPOCH, boot)

    def test_tcp_proof_and_source_merge(self):
        flows, obs, leases, final = fixture()
        obs.append((EPOCH + 1, *KEY, "a.example.invalid", "tls"))
        rows, bad = M.matched(flows, obs, leases, final, EPOCH, EPOCH + SLOT)
        stream, want = proof(KEY, 77, EPOCH)
        self.assertEqual(bad, 0)
        self.assertEqual(rows, [dict(key=stream, born=EPOCH, at=EPOCH + 1, host="a.example.invalid", source="both", proof=want)])

    def test_conflict_same_stream(self):
        flows, obs, leases, final = fixture()
        obs.append((EPOCH, *KEY, "b.example.invalid", "clash"))
        self.assertEqual(M.matched(flows, obs, leases, final, EPOCH, EPOCH + SLOT), ([], 1))

    def test_ident_reuse_distinct_birth(self):
        flows, obs, leases, final = fixture()
        key2 = KEY[:4] + (51001,)
        flows[key2] = ("open", 77, EPOCH + 1)
        obs.append((EPOCH + 1, *key2, "a.example.invalid", "clash"))
        rows, bad = M.matched(flows, obs, leases, final, EPOCH, EPOCH + SLOT)
        self.assertEqual((len(rows), bad), (2, 0))
        self.assertEqual({r["key"] for r in rows}, {proof(KEY, 77, EPOCH)[0], proof(key2, 77, EPOCH + 1)[0]})

    def test_bad_leases_and_missing_flow(self):
        flows, obs, leases, final = fixture()
        self.assertEqual(M.matched(flows, obs, {}, final, EPOCH, EPOCH + SLOT), ([], 0))
        self.assertEqual(M.matched(flows, obs, leases, {KEY[0]: "other"}, EPOCH, EPOCH + SLOT), ([], 0))
        self.assertEqual(M.matched({}, obs, leases, final, EPOCH, EPOCH + SLOT), ([], 0))

    def test_protocol_cross(self):
        flows, obs, leases, final = fixture(UKEY, source="quic")
        self.assertEqual(M.matched(flows, obs, leases, final, EPOCH, EPOCH + SLOT), ([], 0))
        rows, bad = M.matched(flows, obs, leases, final, EPOCH, EPOCH + SLOT, protocol="udp")
        stream, want = proof(UKEY, 77, EPOCH)
        self.assertEqual((bad, rows[0]["key"], rows[0]["proof"], rows[0]["source"]), (0, stream, want, "quic"))
        for key, src in ((UKEY[:3] + ("udp", 51000), "tls"), (KEY[:2] + (8443, "udp", 51000), "quic")):
            f, o, l, fi = fixture(key, source=src)
            self.assertEqual(M.matched(f, o, l, fi, EPOCH, EPOCH + SLOT, protocol="udp"), ([], 0))
        f, o, l, fi = fixture()
        self.assertEqual(M.matched(f, o, l, fi, EPOCH, EPOCH + SLOT, protocol="udp"), ([], 0))

    def test_expiry_and_clash_before_birth(self):
        for born, at in ((EPOCH - 1, EPOCH), (EPOCH, EPOCH + SLOT + 1), (EPOCH, EPOCH + 4), (EPOCH + 1, EPOCH)):
            f, o, l, fi = fixture(born=born, at=at)
            self.assertEqual(M.matched(f, o, l, fi, EPOCH, EPOCH + SLOT), ([], 0))

if __name__ == "__main__":
    unittest.main()
