"""Build CodeMCP or upgrade an existing managed NestOS extension."""
import argparse
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import runpy
import shutil
import sqlite3
import ssl
import subprocess
import tempfile
import time
import uuid
from contextlib import closing

ROOT = Path(__file__).resolve().parents[1]
PROJECT = ROOT / 'mcp/codemcp'
BUNDLE = PROJECT / 'nestos/dist/codemcp.extension.json'
START = time.monotonic()
OP = str(uuid.uuid4())


def log(stage, code, **fields):
    print(json.dumps(dict(operation='codemcp', operationId=OP, stage=stage, code=code,
                          durationMs=round((time.monotonic()-START)*1000), **fields)), flush=True)


def require(condition, code):
    if not condition:
        raise RuntimeError(code)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def build():
    log('build', 'STARTED')
    for args in [['cargo', 'build', '--locked', '--release'],
                 ['pnpm', '--dir', 'nestos', 'install', '--frozen-lockfile'],
                 ['pnpm', '--dir', 'nestos', 'build', str(PROJECT / 'target/release/codemcp')]]:
        subprocess.run(args, cwd=PROJECT, check=True)
    raw = BUNDLE.read_bytes()
    bundle = json.loads(raw)
    require(bundle['id'] == 'codemcp' and bundle['artifacts'], 'INVALID_BUNDLE')
    log('build', 'OK', version=bundle['version'], sha256=digest(raw), path=str(BUNDLE))
    return raw


class Upgrade:
    def __init__(self, config):
        self.certs = ROOT / config['certDir']
        self.root = ROOT / config['authDir'] / 'release/host-extensions'
        self.inst = self.root / 'installed/codemcp'
        self.approval = self.root / 'approved/codemcp.json'
        self.helper = runpy.run_path(str(PROJECT / 'deploy/nestos-codemcp-certificate'))
        self.ops = {key: str(uuid.uuid4()) for key in ('disable', 'import', 'enable', 'stop', 'rollback', 'restore')}

    def status(self):
        entries = self.helper['api'](self.certs)
        current = next((item for item in entries if item['id'] == 'codemcp'), None)
        require(current, 'INSTALL_CODEMCP_FIRST')
        return current

    def control(self, action, key):
        op = self.ops[key]
        log(key, 'REQUESTED', requestId=op)
        reply = self.helper['api'](self.certs, '/codemcp/control', dict(action=action, operationId=op))
        self.confirm(reply, action, key)

    def confirm(self, reply, action, key):
        op = self.ops[key]
        expected = dict(id='codemcp', action=action, operationId=op, result='succeeded', code='OK')
        require(reply == expected, 'UNCONFIRMED_' + key.upper())
        log(key, 'OK', requestId=op)

    def install(self, raw, key):
        ctx = ssl.create_default_context(cafile=self.certs / 'ca.crt')
        ctx.load_cert_chain(self.certs / 'client.crt', self.certs / 'client.key')
        op = self.ops[key]
        log(key, 'REQUESTED', requestId=op)
        # Preserve the approved bytes, including JSON whitespace and Unicode.
        with closing(http.client.HTTPSConnection('127.0.0.1', 2000, context=ctx, timeout=60)) as conn:
            conn.request('POST', '/api/host-extensions?operationId=' + op, raw,
                         {'X-NestOS-User': 'admin', 'Content-Type': 'application/json'})
            response = conn.getresponse()
            require(response.status == 200, 'IMPORT_HTTP_' + str(response.status))
            self.confirm(json.load(response), 'import', key)

    def verify(self, expected):
        current = self.status()
        require(current['ready'] and current['sha256'] == expected, 'EXTENSION_NOT_READY')
        api = self.helper['api']
        settings = api(self.certs, '/codemcp/invoke', dict(method='GET', resource='/settings'))
        if settings['feature']['enabled'] and settings['endpoint']:
            probe = api(self.certs, '/codemcp/invoke', dict(method='GET', resource='/settings/probe'))
            require(probe['code'] == 'online', 'PROBE_' + probe['code'].upper())
        log('verify', 'OK', version=current['version'], sha256=expected)

    def backup(self):
        directory = Path(tempfile.mkdtemp(dir=self.root, prefix='upgrade-codemcp-'))
        log('backup', 'STARTED', path=str(directory))
        (directory / 'bundle.json').write_bytes(self.previous)
        (directory / 'approval.json').write_bytes(self.prior)
        (directory / 'ops.json').write_text(json.dumps(self.ops))
        state = self.inst / 'state'
        shutil.copy2(state / 'host.json', directory / 'host.json')
        uri = (state / 'codemcp.sqlite').as_uri() + '?mode=ro'
        with closing(sqlite3.connect(uri, uri=True)) as source, closing(sqlite3.connect(directory / 'codemcp.sqlite')) as dest:
            source.backup(dest)
            require(dest.execute('pragma quick_check').fetchone() == ('ok',), 'BACKUP_INVALID')
        log('backup', 'OK')

    def recover(self):
        current = self.status()
        require(current['sha256'] in (self.old, self.new), 'CONCURRENT_UPGRADE')
        require(self.approval.read_bytes() in (self.prior, self.updated), 'APPROVAL_CHANGED')
        if current['state'] != 'disabled':
            if current['sha256'] == self.old:
                return self.verify(self.old)
            self.control('disable', 'stop')
        self.helper['atomic'](self.approval, self.prior)
        if current['sha256'] == self.new:
            self.install(self.previous, 'rollback')
        self.control('enable', 'restore')
        self.verify(self.old)

    def deploy(self, raw):
        current = self.status()
        require(current['ready'], 'ACTIVE_EXTENSION_REQUIRED')
        self.old, self.new = current['sha256'], digest(raw)
        self.prior = self.approval.read_bytes()
        require(json.loads(self.prior) == dict(sha256=self.old, managed=True), 'APPROVAL_MISMATCH')
        if self.old == self.new:
            self.verify(self.old)
            return log('deploy', 'UNCHANGED')
        self.previous = (self.inst / 'versions' / self.old / 'bundle.json').read_bytes()
        require(digest(self.previous) == self.old, 'BACKUP_DIGEST_MISMATCH')
        before, after = json.loads(self.previous), json.loads(raw)
        require(before['capabilities'] == after['capabilities'], 'CAPABILITIES_REVIEW_REQUIRED')
        if before['artifacts'] != after['artifacts']:
            log('preflight', 'BUNDLE_ARTIFACT_CHANGED', guestUpdated=False, brokerUpdated=False)
        self.updated = json.dumps(dict(sha256=self.new, managed=True)).encode()
        try:
            self.control('disable', 'disable')
            self.backup()
            require(self.approval.read_bytes() == self.prior, 'APPROVAL_CHANGED')
            self.helper['atomic'](self.approval, self.updated)
            self.install(raw, 'import')
            self.control('enable', 'enable')
            self.verify(self.new)
        except (Exception, KeyboardInterrupt):
            log('recover', 'STARTED')
            self.recover()
            raise
        log('deploy', 'OK')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['build', 'deploy'])
    args = parser.parse_args()
    with (PROJECT / 'nestos/build.mjs').open('rb') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        raw = build()
        if args.action == 'deploy':
            os.umask(0o077)
            upgrade = Upgrade(json.loads((ROOT / 'nestos.json').read_text())['http'])
            with (upgrade.root / '.codemcp-deploy.lock').open('a') as host_lock:
                fcntl.flock(host_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                upgrade.deploy(raw)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        log('failed', str(error) if isinstance(error, RuntimeError) else type(error).__name__)
        raise SystemExit(1)
