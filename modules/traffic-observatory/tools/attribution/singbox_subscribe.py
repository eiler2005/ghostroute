#!/usr/bin/env python3
"""Read one bounded stream from a dedicated local sing-box 1.14.4 lab."""
import argparse
import json
import sys

from singbox_events import MAX_BYTES


def subscribe(port, seconds, secret):
    import grpc
    from google.protobuf.json_format import MessageToDict

    if not (1 <= port <= 65535 and 1 <= seconds <= 300):
        raise ValueError("invalid pilot boundary")
    if not (24 <= len(secret) <= 256 and secret.isascii() and all(33 <= ord(c) <= 126 for c in secret)):
        raise ValueError("invalid secret")
    proto, services = grpc.protos_and_services("singbox_observation.proto")
    options = (("grpc.enable_http_proxy", 0), ("grpc.enable_retries", 0))
    with grpc.secure_channel(f"127.0.0.1:{port}", grpc.local_channel_credentials(),
                             options=options) as channel:
        reader = services.StartedServiceStub(channel)
        response = reader.SubscribeConnections(
            proto.Observation(interval=1_000_000_000), timeout=seconds,
            metadata=(("authorization", f"Bearer {secret}"),))
        started = False
        remaining = MAX_BYTES
        try:
            for batch in response:
                if not started and not batch.reset:
                    raise ValueError("missing reset")
                started = True
                line = json.dumps(MessageToDict(batch), separators=(",", ":"))
                remaining -= len(line) + 1
                if remaining < 0:
                    raise ValueError("pilot limit")
                yield line
        except grpc.RpcError as error:
            if started and error.code() == grpc.StatusCode.DEADLINE_EXCEEDED:
                return
            raise
        raise ValueError("interrupted stream")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--seconds", type=int, default=60)
    args = parser.parse_args()
    if sys.stdin.isatty() or sys.stdout.isatty():
        parser.error("pipe the temporary lab secret on stdin and consume the private stream on stdout")
    try:
        # Publish only a complete window. Never relay gRPC debug strings or partial data.
        lines = list(subscribe(args.port, args.seconds, sys.stdin.readline(258).rstrip("\n")))
    except Exception:
        sys.exit("sing-box lab subscription unavailable")
    for line in lines:
        print(line)


if __name__ == "__main__":
    main()
