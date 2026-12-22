"""Pi host candidates and switch/rollback under Upgrade's systemd operation lock."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import tempfile
from host_upgrade import Hosts, latest, node_package
from upgrade import now_ms, owner_file, private_dir, read, run, wait_for, write

PI = '@earendil-works/pi-coding-agent'


class PiHosts(Hosts):
    def __init__(self, service):
        super().__init__(service)
        self.selection = service.data / 'pi-host.json'

    def request(self, args):
        if args.command == 'check':
            status = self.s.runtime_status()
            agent = status['processes']['agent']
            active = self.current(agent)
            packages = ['botmosire', PI, 'node', *active['plugins']]
            with ThreadPoolExecutor(6) as pool:
                updates = dict(zip(packages, pool.map(latest, packages)))
            return {'host': 'pi', 'current': {'pi': active['version'], 'node': active['nodeVersion'],
                    'botmosire': status['version']}, 'plugins': active['plugins'], 'latest': updates,
                    'runtime': read(self.s.settings)['release'], 'bridge': agent['bridge'],
                    'rollbackAvailable': self.previous.exists()}
        if args.command == 'host-prepare':
            if not re.fullmatch(r'1\.(?:10|11)\.[0-9]+', args.version):
                raise ValueError('Expected a compatible Pi 1.10.x or 1.11.x version')
            if not isinstance(args.plugins, dict) or set(args.plugins) & {PI, node_package(), 'semver'}:
                raise ValueError('Invalid Pi plugin selection')
        return super().request(args)

    def current(self, agent):
        if self.selection.exists():
            active = read(owner_file(self.selection))
            if active['bin'] != agent['launch']['bin']:
                raise RuntimeError('Pi selection changed outside maintenance')
            return active
        binary = agent['launch']['bin']
        settings = Path(agent['launch']['agentDir']) / 'settings.json'
        plugins = {}
        for item in read(settings).get('packages', []) if settings.exists() else []:
            if isinstance(item, str) and Path(item).is_absolute() and (Path(item) / 'package.json').is_file():
                pkg = read(Path(item) / 'package.json')
                if re.fullmatch(r'(?:@[a-z0-9_.-]+/)?[a-z0-9][a-z0-9_.-]*', pkg['name']):
                    plugins[pkg['name']] = pkg['version']
        return {'bin': binary, 'version': run(binary, '--version').removeprefix('v'),
                'nodeVersion': run(self.s.node, '-v').removeprefix('v'), 'plugins': plugins,
                'packages': read(settings).get('packages', []) if settings.exists() else []}

    def candidate(self, operation):
        result = read(owner_file(self.s.receipt(operation)))
        if result.get('phase') != 'host-prepare' or result.get('state') != 'PREPARED' or result.get('kind') != 'pi':
            raise ValueError('Pi candidate has not passed preflight')
        return result['host']

    def prepare(self, path, record):
        agent = self.s.runtime_status()['processes']['agent']
        current = self.current(agent)
        if record['plugins'].keys() - current['plugins'].keys():
            raise ValueError('Only installed local Pi packages can be updated')
        folder = private_dir(self.root / record['id'])
        write(path, {**record, 'state': 'INSTALLING'})
        write(folder / 'package.json', {'private': True, 'dependencies': {
            node_package(): record['nodeVersion'], PI: record['version'], 'semver': '7.7.3', **record['plugins']}})
        self.install(folder)
        modules = folder / 'node_modules'
        node = str(modules / node_package() / 'bin/node')
        package = read(modules / PI / 'package.json')
        entry = str(modules / PI / package['bin']['pi'])
        if run(node, '-v') != 'v' + record['nodeVersion'] or run(node, '-p',
                'require(process.argv[1]).satisfies(process.version,process.argv[2])',
                str(modules / 'semver'), package['engines']['node']) != 'true':
            raise ValueError('Node must satisfy ' + package['engines']['node'])
        binary = folder / 'pi'
        binary.write_text('#!/bin/sh\nexport PATH=' + shlex.quote(str(Path(node).parent)) + ':"$PATH"\nexec ' +
                          shlex.join([node, entry]) + ' "$@"\n')
        binary.chmod(0o700)
        if run(str(binary), '--version').removeprefix('v') != record['version']:
            raise ValueError('Unexpected Pi version')
        packages = list(current['packages'])
        for i, item in enumerate(packages):
            if isinstance(item, str) and Path(item).is_absolute() and (Path(item) / 'package.json').is_file():
                name = read(Path(item) / 'package.json')['name']
                if name in record['plugins']:
                    if read(modules / name / 'package.json')['version'] != record['plugins'][name]:
                        raise ValueError('Unexpected plugin version')
                    packages[i] = str(modules / name)
        host = {'bin': str(binary), 'version': record['version'], 'nodeVersion': record['nodeVersion'],
                'plugins': {**current['plugins'], **record['plugins']}, 'packages': packages}
        write(path, {**record, 'state': 'PROBING'})
        self.preflight(host, agent)
        result = {**record, 'kind': 'pi', 'host': host, 'base': current, 'candidate': record['id'],
                  'state': 'PREPARED', 'finishedAt': now_ms()}
        write(path, result)
        return result

    def preflight(self, host, agent):
        # No production credentials, Inbox, session file, or QQ source in this probe.
        with tempfile.TemporaryDirectory(dir=self.root) as temp:
            home = Path(temp)
            config = private_dir(home / 'agent')
            data = private_dir(home / 'run')
            write(config / 'settings.json', {'packages': host['packages']})
            session = home / 'probe.jsonl'
            session.write_text('\n'.join(map(json.dumps, [
                {'type': 'session', 'version': 3, 'id': 'bm-probe', 'cwd': str(home), 'timestamp': '2026-01-01T00:00:00Z'},
                {'type': 'message', 'id': '1234abcd', 'parentId': None, 'timestamp': '2026-01-01T00:00:00Z',
                 'message': {'role': 'user', 'content': [{'type': 'text', 'text': 'probe'}], 'timestamp': 1}}
            ])) + '\n')
            cli = Path(read(self.s.settings)['release']) / 'dist/cli.js'
            cmd = [self.s.node, str(cli), '--data-dir', str(data), 'run', '--pi-session', str(session),
                   '--pi-bin', host['bin'], '--pi-agent-dir', str(config), '--pi-extension', agent['bridge']['path']]
            tools = str(Path(agent['launch']['bin']).parent)
            probe_path = os.pathsep.join([tools, str(Path(agent['launch']['agentDir']) / 'bin'), os.environ['PATH']])
            with (Path(host['bin']).parent / 'preflight.log').open('w') as log:
                child = subprocess.Popen(cmd, cwd=home, env={'HOME': temp, 'PATH': probe_path},
                                         stdout=log, stderr=subprocess.STDOUT)
                try:
                    def connected():
                        if child.poll() is not None:
                            raise RuntimeError('Pi preflight exited, see preflight.log')
                        report = read(data / 'status.json')['processes']['agent'].get('report') or {}
                        return report.get('ready') and report.get('toolsReady') and 'bm_harness_upgrade' in report['tools']
                    wait_for(connected, 60, 'Pi preflight bridge did not connect', stable=1)
                finally:
                    child.terminate()
                    child.wait(timeout=30)

    def switch(self, path, record):
        before = self.s.runtime_status()
        agent = before['processes']['agent']
        old = self.current(agent)
        target = self.candidate(record['candidate']) if record['phase'] == 'host-switch' else read(owner_file(self.previous))
        settings = Path(agent['launch']['agentDir']) / 'settings.json'
        session = read(self.s.settings)['session']
        source = before.get('onebot') is not None
        operation = record['id']
        cli = str(Path(read(self.s.settings)['release']) / 'dist/cli.js')
        def drained():
            s = self.s.ready(session, source, pid=before['pid'])
            return s and s.get('maintenance') == {'id': operation, 'draining': False} and not s['inbox']['active']
        def select(host):
            config = read(settings) if settings.exists() else {}
            if config.get('packages', []) != host['packages']:
                write(settings, {**config, 'packages': host['packages']})
            write(self.selection, host)
        def verify(host, rollback=False):
            s = self.s.ready(session, source, old_generation=agent['generation'], pid=None if rollback else before['pid'])
            if not s or s['processes']['agent']['launch']['bin'] != host['bin']:
                return False
            return rollback or not source or s['processes']['source']['pid'] == before['processes']['source']['pid']
        write(path, {**record, 'state': 'DRAINING'})
        write(self.s.pause, {'id': operation, 'until': now_ms() + 360000})
        try:
            wait_for(drained, 150, 'Pi did not drain in time')
            if record['phase'] == 'host-switch':
                candidate = read(owner_file(self.s.receipt(record['candidate'])))
                if candidate['base'] != old:
                    raise RuntimeError('Pi host changed since preflight. Prepare a new candidate.')
            if (read(settings) if settings.exists() else {}).get('packages', []) != old['packages']:
                raise RuntimeError('Pi packages changed during preparation')
            write(path, {**record, 'state': 'SWITCHING'})
            try:
                select(target)
                run(self.s.node, cli, '--data-dir', str(self.s.data), '--reload-upgrade-bridge', operation, timeout=35)
                wait_for(lambda: verify(target), 45, 'Pi candidate failed verification', stable=2)
                write(self.previous, old)
                result = {**record, 'host': target, 'state': 'SUCCEEDED', 'finishedAt': now_ms()}
            except Exception as error:
                try:
                    select(old)
                    self.s.restart_service()
                    wait_for(lambda: verify(old, True), 55, 'Previous Pi host failed to recover')
                    state = 'ROLLED_BACK'
                except Exception as recovery:
                    state, error = 'RECOVERY_FAILED', recovery
                result = {**record, 'error': str(error)[:400], 'state': state, 'finishedAt': now_ms()}
            write(path, result)
            return result
        finally:
            if self.s.pause.exists() and read(self.s.pause).get('id') == operation:
                self.s.pause.unlink()
