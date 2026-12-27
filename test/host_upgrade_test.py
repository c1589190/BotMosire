"""Exercise the actual Python upgrade dispatcher without touching a user service."""
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase, main
from unittest.mock import patch
import sys
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from upgrade import Upgrade, read, write
from host_upgrade import Hosts, clone_profile


class TestHosts(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = root = Path(temp.name)
        self.session = root / 'sessions/work/session-one'
        self.session.mkdir(parents=True)
        self.event = self.session / 'events'
        self.event.write_text('before')
        write(root / 'runtime.json', {'session': 'session-one', 'node': '/bin/true', 'release': str(root)})
        write(root / 'upgrade.json', {'service': 'fixture.service', 'runtimeSettings': str(root / 'runtime.json'),
                                      'releaseRoot': str(root / 'releases')})
        service = self.service = Upgrade(root)
        self.id = str(uuid.uuid4())
        candidate = str(uuid.uuid4())
        self.host = {'home': str(root), 'id': candidate, 'profile': 'candidate', 'baseProfile': 'web',
                     'node': '/bin/true', 'entry': '/bin/true', 'plugins': {}}
        profile = root / 'profiles/candidate'
        profile.mkdir(parents=True)
        write(profile / 'package.json', {})
        write(service.receipt(candidate), {'phase': 'host-prepare', 'state': 'PREPARED', 'host': self.host})
        self.log = Hosts(service).root / candidate / 'preflight.log'
        self.log.parent.mkdir()
        self.log.touch()
        self.path = service.receipt(self.id)
        write(self.path, {'id': self.id, 'phase': 'host-switch', 'state': 'QUEUED', 'candidate': candidate})
        self.agent = {'host': None, 'launch': {'home': str(root), 'profile': 'web'}, 'bridge': {},
                      'generation': 'before', 'ready': True, 'report': {
                          'drained': self.id, 'preset': 'standard', 'sessionId': 'session-one',
                          'managementProbe': 'passed', 'toolsReady': True, 'modelControl': True}}
        self.status = {'instance': 'instance', 'pid': 1, 'maintenance': {'id': self.id, 'draining': False},
                       'processes': {'agent': self.agent, 'source': {'pid': 2}}}
        service.runtime_status = lambda: self.status
        service.ready = lambda *args, **kwargs: self.status
        self.started = []
        self.failure = None

    def control(self, *args, **kwargs):
        if args[-1] == 'start':
            host = read(self.home / 'dsh-host.json')
            self.started.append(host)
            self.agent = self.status['processes']['agent'] = {**self.agent, 'host': host,
                'report': {**self.agent['report'], 'managementProbe': 'passed'}}
            if host:
                self.event.write_text('migrated')
                if self.failure:
                    self.agent['report']['managementProbe'] = 'failed'
            elif self.failure == 'both':
                raise RuntimeError('recovery failed')

    def execute(self):
        def once(check, timeout, message, stable=0):
            if not check():
                raise RuntimeError(message)
        with patch('host_upgrade.wait_for', once), patch('host_upgrade.run', self.control):
            return self.service.execute(self.id)

    def test_bundle_rolls_back_both_selections_on_bridge_mismatch(self):
        service = self.service
        tag = 'v0.1.15-dev.1'
        candidate = service.release(tag)
        candidate.mkdir()
        write(candidate / '.verified-release.json', {'tag': tag, 'sha256': 'a' * 64})
        write(self.path, {'id': self.id, 'phase': 'bundle', 'state': 'QUEUED', 'tag': tag})
        original = read(service.settings)
        old_bridge = {'path': str(self.home / 'previous.js'), 'version': 'old'}
        write(service.bridge, old_bridge)
        self.status.update(version='old', inbox={'active': None})
        self.agent['report'].update(busy=False, bridgeVersion='old')
        restarts = []
        service.restart_service = lambda: restarts.append((read(service.settings), read(service.bridge)))
        with self.assertRaisesRegex(RuntimeError, 'requested bridge version'):
            service.execute(self.id)
        self.assertEqual(restarts, [({**original, 'release': str(candidate)},
                                     {'path': str(candidate / 'dist' / service.bridge_name), 'version': tag[1:]}),
                                    (original, old_bridge)])
        self.assertEqual(read(self.path)['state'], 'ROLLED_BACK')
        self.assertFalse(service.pause.exists())

    def test_success_and_duplicate_execution(self):
        self.assertEqual(self.execute()['state'], 'SUCCEEDED')
        self.assertEqual(self.execute()['state'], 'SUCCEEDED')
        self.assertEqual(self.started, [self.host])
        self.assertFalse(self.service.pause.exists())
        self.assertEqual(self.event.read_text(), 'migrated')
        self.assertEqual(read(self.service.state / 'pending' / self.path.name)['id'], self.id)

    def test_skipped_plugin_blocks_even_previously_prepared_candidate(self):
        self.log.write_text('dsh: skipping profile bundle "dsh-mcp-connector": incompatible')
        with self.assertRaisesRegex(RuntimeError, 'skipped profile bundle dsh-mcp-connector'):
            self.execute()
        self.assertFalse(self.started)

    def test_disabled_tool_blocks_candidate(self):
        self.log.write_text('dsh: disabling profile plugin row "tool-bash": incompatible')
        with self.assertRaisesRegex(RuntimeError, 'disabled profile plugin tool-bash'):
            self.execute()
        self.assertFalse(self.started)

    def test_missing_management_tool_restores_snapshot(self):
        self.failure = 'tool'
        self.assertEqual(self.execute()['state'], 'ROLLED_BACK')
        self.assertEqual(self.event.read_text(), 'before')
        self.assertEqual(self.started, [self.host, None])

    def test_recovery_failure_is_distinct(self):
        self.failure = 'both'
        with self.assertRaisesRegex(RuntimeError, 'recovery failed'):
            self.execute()
        self.assertEqual(read(self.path)['state'], 'RECOVERY_FAILED')
        self.assertEqual(self.event.read_text(), 'before')

    def test_drain_timeout(self):
        self.agent['report'].pop('drained')
        with self.assertRaisesRegex(RuntimeError, 'flush'):
            self.execute()
        self.assertFalse(self.started)
        self.assertFalse(self.service.pause.exists())

    def test_concurrency(self):
        with self.service.lock(), self.assertRaisesRegex(RuntimeError, 'in progress'):
            self.execute()
        self.assertEqual(read(self.path)['state'], 'FAILED')
        self.assertFalse(self.started)

    def test_unprepared_candidate_and_legacy_status(self):
        engine = Hosts(self.service)
        with self.assertRaises(ValueError):
            engine.candidate(self.id)
        with self.assertRaises(ValueError):
            engine.candidate('../bad')
        with self.assertRaises(ValueError):
            self.service.prepare('v0.1.9', 'no checksum', None)
        self.assertEqual(self.service.status(self.id)['state'], 'QUEUED')
        with patch('upgrade.run'):
            with patch.object(self.service, 'prepared', return_value=self.home):
                self.assertEqual(self.service.enqueue('bridge', 'v0.1.9')['phase'], 'bridge')

    def test_copy_rebases_patch_and_preserves_local_plugin(self):
        source = self.home / 'profiles/candidate'
        target = self.home / 'other/profiles/test'
        (source / 'external').symlink_to('../../sessions')
        (source / 'internal').symlink_to('package.json')
        (source / 'cordis.patch.yml').write_text(source.as_uri() + '/internal')
        clone_profile(source, target)
        self.assertEqual((target / 'external').resolve(), self.home / 'sessions')
        self.assertEqual((target / 'internal').resolve(), target / 'package.json')
        self.assertEqual((target / 'cordis.patch.yml').read_text(), target.as_uri() + '/internal')


if __name__ == '__main__':
    main()
