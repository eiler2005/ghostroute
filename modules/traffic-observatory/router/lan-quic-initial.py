"""Read the public ClientHello in a LAN QUIC Initial (RFC 9001 and 9369).

Only Initial packets have public, connection-ID-derived protection. No session
keys, later encryption levels, retries, or application data are processed.
"""
import ctypes as c
import hmac
import re
import struct
import time

# Long header type excluding the greasable QUIC bit (RFC 9287, section 3.1),
# public version salt and HKDF label prefix.
VERSIONS = {
    1: (0x80, "38762cf7f55934b34d179ae6a4c80cadccbb7f0a", b"quic "),
    0x6b3343cf: (0x90, "0dede3def700a6db819381be6e269dcbf9bd2ed9", b"quicv2 "),
}
PADDING = re.compile(b"\x00+")


def expand(key, label, size):
    # All requested lengths fit in the first SHA-256 HKDF-Expand block.
    label = b"tls13 " + label
    info = struct.pack("!HB", size, len(label)) + label + b"\x00\x01"
    return hmac.digest(key, info, "sha256")[:size]


def client_keys(version, cid):
    _, salt, prefix = VERSIONS[version]
    client = expand(hmac.digest(bytes.fromhex(salt), cid, "sha256"), b"client in", 32)
    return tuple(expand(client, prefix + word, size)
                 for word, size in ((b"hp", 16), (b"key", 16), (b"iv", 12)))


class InitialReader:
    """Use the router's existing OpenSSL EVP implementation. No subprocesses."""
    def __init__(self, path="/opt/lib/libcrypto.so.3"):
        lib = c.CDLL(path)
        ptr, num = c.c_void_p, c.c_int
        for symbol, result, args in (
            ("EVP_CIPHER_CTX_new", ptr, []), ("EVP_CIPHER_CTX_free", None, [ptr]),
            ("EVP_aes_128_ecb", ptr, []), ("EVP_aes_128_gcm", ptr, []),
            ("EVP_CipherInit_ex", num, [ptr, ptr, ptr, ptr, ptr, num]),
            ("EVP_CipherUpdate", num, [ptr, ptr, ptr, ptr, num]),
            ("EVP_CipherFinal_ex", num, [ptr, ptr, ptr]),
            ("EVP_CIPHER_CTX_ctrl", num, [ptr, num, num, ptr]),
        ):
            fn = getattr(lib, symbol)
            fn.argtypes, fn.restype = args, result
        self.lib = lib
        self.pending = {}

    def cipher(self, key, data, nonce=None, aad=None, tag=None):
        # The header mask uses one AES block. Only authenticated GCM
        # plaintext can reach the metadata parser.
        lib = self.lib
        mask = nonce is None
        if len(key) != 16 or (mask and len(data) != 16) or (
                not mask and (len(nonce) != 12 or len(tag) != 16)):
            raise ValueError("invalid length")
        context = lib.EVP_CIPHER_CTX_new()
        if not context:
            raise OSError("no cipher context")
        try:
            kind = lib.EVP_aes_128_ecb() if mask else lib.EVP_aes_128_gcm()
            size = c.c_int()
            out = c.create_string_buffer(len(data) + 32)
            if not kind or lib.EVP_CipherInit_ex(context, kind, None, key, nonce, int(mask)) != 1:
                raise ValueError("cipher unavailable")
            if not mask and lib.EVP_CipherUpdate(context, None, c.byref(size), aad, len(aad)) != 1:
                raise ValueError("invalid header")
            if lib.EVP_CipherUpdate(context, out, c.byref(size), data, len(data)) != 1 or size.value != len(data):
                raise ValueError("invalid data")
            if not mask:
                # EVP_CTRL_AEAD_SET_TAG
                if (lib.EVP_CIPHER_CTX_ctrl(context, 0x11, 16, tag) != 1 or
                        lib.EVP_CipherFinal_ex(context, c.byref(out, len(data)), c.byref(size)) != 1):
                    raise ValueError("invalid authentication tag")
            return out.raw[:len(data)]
        finally:
            lib.EVP_CIPHER_CTX_free(context)

    def initial(self, data, flow):
        if not 1200 <= len(data) <= 4096:
            return
        version = int.from_bytes(data[1:5], "big")
        if version not in VERSIONS or data[0] & 0xb0 != VERSIONS[version][0]:
            return
        n = data[5]
        if not 8 <= n <= 20 or data[6+n] > 20:
            return
        cid = data[6:6+n]
        token_len, pos = varint(data, 7+n+data[6+n])
        length, pos = varint(data, pos + token_len)
        end = pos + length
        if length < 20 or end > len(data):
            return
        hp, key, iv = client_keys(version, cid)
        mask = self.cipher(hp, data[pos+4:pos+20])
        first = data[0] ^ (mask[0] & 15)
        if first & 12:
            return
        width = 1 + (first & 3)
        pn = bytes(data[pos+i] ^ mask[1+i] for i in range(width))
        header = bytes([first]) + data[1:pos] + pn
        nonce = (int.from_bytes(iv, "big") ^ int.from_bytes(pn, "big")).to_bytes(12, "big")
        payload = self.cipher(key, data[pos+width:end-16], nonce, header, data[end-16:end])
        # Include both endpoint tuples and both connection IDs. Never
        # combine a new version, CID retry or another client's fragments.
        return self.assemble((flow, version, cid, data[7+n:7+n+data[6+n]]), payload)

    def expire(self):
        now = time.monotonic()
        self.pending = {key: pair for key, pair in self.pending.items() if now - pair[0] <= 3}

    def assemble(self, key, payload):
        # Bound unaffiliated Initial traffic to at most 64 x 4 KiB of
        # handshake data. No packet, fragment or identifier is published.
        self.expire()
        parts = fragments(payload)
        if not parts or (key not in self.pending and len(self.pending) >= 64):
            return
        started, previous = self.pending.get(key, (time.monotonic(), {}))
        if previous is None:
            return
        for offset, block in parts.items():
            if previous.get(offset) == block:
                continue
            # RFC 9000 section 13.3 permits retransmission in new frames.
            # Merge only byte-for-byte identical overlaps. A contradiction
            # poisons the entire handshake until its original expiry.
            for pos, value in list(previous.items()):
                lo, hi = max(offset, pos), min(offset + len(block), pos + len(value))
                if lo >= hi:
                    continue
                if block[lo-offset:hi-offset] != value[lo-pos:hi-pos]:
                    self.pending[key] = (started, None)
                    return
                if pos < offset:
                    block = value[:offset-pos] + block
                    offset = pos
                block += value[offset + len(block) - pos:]
                del previous[pos]
            if len(previous) >= 8:
                self.pending[key] = (started, None)
                return
            previous[offset] = block
        record = client_hello(previous)
        if record:
            self.pending.pop(key, None)
            return record
        self.pending[key] = (started, previous)


def varint(data, pos):
    if pos >= len(data):
        raise ValueError("missing integer")
    width = 1 << (data[pos] >> 6)
    if pos + width > len(data):
        raise ValueError("short integer")
    return int.from_bytes(data[pos:pos+width], "big") & ((1 << (8 * width - 2)) - 1), pos + width


def skip_ack(payload, pos, ecn):
    # RFC 9000 section 19.3. Walk the encoded ranges without expanding
    # packet numbers or trusting the peer's variable-length count.
    largest, pos = varint(payload, pos)
    _, pos = varint(payload, pos)  # ACK delay
    count, pos = varint(payload, pos)
    first, pos = varint(payload, pos)
    smallest = largest - first
    if smallest < 0 or count > (len(payload) - pos) // 2:
        raise ValueError("invalid ACK")
    for _ in range(count):
        gap, pos = varint(payload, pos)
        length, pos = varint(payload, pos)
        smallest -= gap + 2 + length
        if smallest < 0:
            raise ValueError("invalid ACK range")
    if ecn:
        for _ in range(3):
            _, pos = varint(payload, pos)
    return pos


def fragments(payload):
    parts = {}
    pos = 0
    while pos < len(payload):
        # All supported frame types require a one-byte encoding.
        kind = payload[pos]
        if kind == 0:
            pos = PADDING.match(payload, pos).end()
            continue
        pos += 1
        if kind == 1:  # PING
            continue
        if kind in (2, 3):  # ACK, ACK_ECN
            pos = skip_ack(payload, pos, kind == 3)
            continue
        if kind != 6:
            return
        offset, pos = varint(payload, pos)
        length, pos = varint(payload, pos)
        if (not length or pos + length > len(payload) or offset + length > 4096
                or offset in parts or len(parts) >= 8):
            return
        parts[offset] = payload[pos:pos+length]
        pos += length
    return parts


def client_hello(parts):
    hello = bytearray()
    for offset, block in sorted(parts.items()):
        if offset != len(hello):
            return
        hello.extend(block)
    if len(hello) < 4 or hello[0] != 1:
        return
    size = int.from_bytes(hello[1:4], "big") + 4
    if len(hello) != size:
        return
    # Reuse the same bounded ClientHello parser as TCP.
    return b"\x16\x03\x03" + struct.pack("!H", size) + bytes(hello)
