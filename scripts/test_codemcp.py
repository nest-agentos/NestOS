import json
import sqlite3
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from io import StringIO
from pathlib import Path

from codemcp import Upgrade, digest


class UpgradeTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.job = job = Upgrade(dict(certDir=temp.name, authDir=temp.name))
        self.old = json.dumps(dict(capabilities=[], artifacts=[], version='1')).encode()
        self.new = json.dumps(dict(capabilities=[], artifacts=[1], version='2')).encode()
        self.current = dict(id='codemcp', version='1', ready=True, state='enabled', sha256=digest(self.old))
        self.history = []
        job.helper['api'] = self.api
        job.install = self.install
        job.approval.parent.mkdir(parents=True)
        job.approval.write_text(json.dumps(dict(sha256=digest(self.old), managed=True)))
        version = job.inst / 'versions' / digest(self.old)
        version.mkdir(parents=True)
        (version / 'bundle.json').write_bytes(self.old)
        state = job.inst / 'state'
        state.mkdir()
        (state / 'host.json').write_text('{}')
        with closing(sqlite3.connect(state / 'codemcp.sqlite')) as db:
            db.execute('CREATE TABLE example(id TEXT)')

    def api(self, certs, path='', command=None):
        if not path:
            return [dict(self.current)]
        if path.endswith('/invoke'):
            return dict(feature=dict(enabled=False))
        action = command['action']
        self.history.append(action)
        self.current.update(state=action+'d', ready=action=='enable')
        return dict(command, id='codemcp', result='succeeded', code='OK')

    def install(self, raw, key):
        self.assertFalse(self.current['ready'])
        self.assertEqual(json.loads(self.job.approval.read_bytes())['sha256'], digest(raw))
        self.history.append(key)
        self.current.update(sha256=digest(raw))

    def test_update_and_repeat(self):
        self.job.deploy(self.new)
        self.job.deploy(self.new)
        self.assertEqual(self.history, ['disable','import','enable'])
        self.assertEqual(len(list(self.job.root.glob('upgrade-*/codemcp.sqlite'))), 1)

    def test_failed_health_check(self):
        verify = self.job.verify
        def check(expected):
            if expected == digest(self.new):
                raise RuntimeError('UNHEALTHY')
            verify(expected)
        self.job.verify = check
        with self.assertRaisesRegex(RuntimeError, 'UNHEALTHY'):
            self.job.deploy(self.new)
        self.assertEqual(self.history, ['disable','import','enable','disable','rollback','enable'])
        self.assertEqual(self.current['sha256'], digest(self.old))

    def test_changed_permissions(self):
        with self.assertRaisesRegex(RuntimeError, 'CAPABILITIES_REVIEW_REQUIRED'):
            self.job.deploy(b'{"capabilities":["accounts.read"]}')
        self.assertFalse(self.history)


if __name__ == '__main__':
    with redirect_stdout(StringIO()):
        unittest.main()
