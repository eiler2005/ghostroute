#!/usr/bin/env python3
"""Verify authenticated Home REALITY against controlled hybrid and classical covers."""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import tempfile
import time
import uuid
import sys

os.umask(0o077)
if len(sys.argv) != 2:
    raise SystemExit('usage: test-home-reality-ingress-hybrid.py /path/to/patched/sing-box')
binary = Path(sys.argv[1]).resolve()
openssl = os.environ.get('OPENSSL_BIN', 'openssl')
go = os.environ.get('GO_BIN', 'go')
cover_source = Path(__file__).parent / 'fixtures' / 'reality-cover.go'

def port():
    with socket.socket() as reserve:
        reserve.bind(('127.0.0.1', 0))
        return reserve.getsockname()[1]

def run(stack, args, log, at):
    p = stack.enter_context(subprocess.Popen(args, stdout=log, stderr=log, env=dict(os.environ, GHOSTROUTE_REQUIRE_REALITY_HYBRID='0')))
    def stop():
        if p.poll() is None:
            p.terminate()
            try:
                p.wait(timeout=3)
            except subprocess.TimeoutExpired:
                p.kill()
    stack.callback(stop)
    for _ in range(50):
        if p.poll() is not None:
            break
        try:
            with socket.create_connection(('127.0.0.1', at), timeout=.15):
                return
        except OSError:
            time.sleep(.1)
    raise RuntimeError('fixture listener did not start')

with tempfile.TemporaryDirectory(prefix='gr-a-fixture-') as td:
    directory = Path(td)
    values = subprocess.check_output([binary, 'generate', 'reality-keypair'], text=True)
    keys = {re.sub(r'[^a-z]', '', k.lower()): v for k, v in re.findall(
        r'^([^:\n]+):\s*([A-Za-z0-9_-]+)\s*$', values, re.M)}
    public = keys['publickey']
    identity = str(uuid.uuid4())
    sid = 'f7c4cce87b24f813'
    cert, key = directory / 'cert.pem', directory / 'key.pem'
    subprocess.run([openssl, 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                    '-subj', '/CN=fixture.test', '-addext', 'subjectAltName=DNS:fixture.test,IP:127.0.0.1',
                    '-keyout', key, '-out', cert], check=True, capture_output=True)
    cover = directory / 'cover'
    subprocess.run([go, 'build', '-o', cover, cover_source], check=True)
    for group, strict, expected in [('X25519', False, True), ('X25519', True, False), ('X25519MLKEM768', True, True)]:
        tls_port, ingress, socks, app = port(), port(), port(), port()
        assert len({tls_port, ingress, socks, app}) == 4
        tls = {'enabled': True, 'server_name': 'fixture.test', 'reality': {
            'enabled': True, 'private_key': keys['privatekey'], 'short_id': [sid],
            'handshake': {'server': '127.0.0.1', 'server_port': tls_port}}}
        if strict:
            tls.update(min_version='1.3', curve_preferences=['X25519MLKEM768'])
        server = {'log': {'level': 'trace'}, 'inbounds': [
            {'type': 'vless', 'tag': 'fixture-reality', 'listen': '127.0.0.1', 'listen_port': ingress,
             'users': [{'name': 'fixture', 'uuid': identity}], 'tls': tls}],
            'outbounds': [{'type': 'direct', 'tag': 'direct'}]}
        client = {'log': {'level': 'debug'}, 'inbounds': [
            {'type': 'socks', 'listen': '127.0.0.1', 'listen_port': socks}],
            'outbounds': [{'type': 'vless', 'server': '127.0.0.1', 'server_port': ingress, 'uuid': identity,
                'tls': {'enabled': True, 'server_name': 'fixture.test', 'utls': {'enabled': True, 'fingerprint': 'chrome'},
                        'reality': {'enabled': True, 'public_key': public, 'short_id': sid}}}]}
        srv, cli, logs = (directory / name for name in ('server.json', 'client.json', 'server.log'))
        srv.write_text(json.dumps(server))
        cli.write_text(json.dumps(client))
        for file in (srv, cli):
            subprocess.run([binary, 'check', '-c', file], check=True, capture_output=True)
        with ExitStack() as stack:
            quiet = stack.enter_context(open(os.devnull, 'wb'))
            log = stack.enter_context(logs.open('wb'))
            run(stack, [cover, f'127.0.0.1:{tls_port}', cert, key, group], quiet, tls_port)
            run(stack, [cover, f'127.0.0.1:{app}', cert, key, 'ANY'], quiet, app)
            run(stack, [binary, 'run', '-c', srv], log, ingress)
            run(stack, [binary, 'run', '-c', cli], quiet, socks)
            result = subprocess.run(['curl', '-fsS', '--max-time', '9', '--noproxy', '',
                       '--socks5-hostname', f'127.0.0.1:{socks}', '--cacert', cert,
                       f'https://127.0.0.1:{app}/'], capture_output=True, timeout=11)
        success = result.returncode == 0 and b'ghostroute fixture response' in result.stdout
        logged = logs.read_bytes()
        denied = b'REALITY requires X25519MLKEM768' in logged
        print(group, 'strict' if strict else 'compatibility', 'application passed' if success else f'failed ({result.returncode})',
              'explicit server refusal' if denied else '', flush=True)
        assert success == expected and denied == (not expected)
