"""Versioned DSH hosts. Called by upgrade.py under its systemd operation lock."""

from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import tempfile
from urllib.parse import quote

from upgrade import now_ms, owner_file, private_dir, read, run, wait_for, write

VERSION = re.compile(r'[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?')
DSH = '@deepseek-ai/dsh'


def node_package():
    return 'node-linux-' + {'x86_64': 'x64', 'aarch64': 'arm64'}[platform.machine()]


def versions(profile):
    deps = read(profile / 'package.json').get('dependencies', {})
    return {name: read(profile / 'node_modules' / name / 'package.json')['version'] for name in deps}


def latest(name):
    try:
        if name == 'botmosire':
            url = 'https://api.github.com/repos/c1589190/BotMosire/releases/latest'
            return json.loads(run('curl', '-fsSL', '--max-time', '8', url))['tag_name']
        url = 'https://registry.npmjs.org/' + quote(name, safe='@') + '/latest'
        return json.loads(run('curl', '-fsSL', '--max-time', '8', url))['version']
    except (OSError, subprocess.SubprocessError, ValueError, KeyError):
        return None


def require_bundles(log):
    # DSH can start and expose BM tools even when it discarded a profile bundle.
    for line in log.read_text(errors='replace').splitlines():
        if 'disabling profile plugin row' in line.lower():
            match = re.search(r'disabling profile plugin row "([^"]+)"', line, re.I)
            raise RuntimeError('DSH disabled profile plugin ' + (match[1] if match else '(see preflight.log)'))
        if 'skipping profile bundle' in line.lower():
            match = re.search(r'skipping profile bundle "([^"]+)"', line, re.I)
            raise RuntimeError('DSH skipped profile bundle ' + (match[1] if match else '(see preflight.log)'))


def clone_profile(source, target):
    # Preserve package-internal links. Rebase links to local plugins outside the profile.
    shutil.copytree(source, target, symlinks=True)
    for path in target.rglob('*'):
        if path.is_symlink():
            original = (source / path.relative_to(target)).resolve()
            dest = target / original.relative_to(source) if original.is_relative_to(source) else original
            path.unlink()
            path.symlink_to(os.path.relpath(dest, path.parent))
    patch = target / 'cordis.patch.yml'
    if patch.is_file():
        if patch.is_symlink():
            raise ValueError('Expected a profile-local patch')
        patch.write_text(patch.read_text().replace(str(source) + '/', str(target) + '/'))


class Hosts:
    def __init__(self, service):
        self.s = service
        self.root = private_dir(service.state / 'hosts')
        self.selection = service.data / 'dsh-host.json'
        self.previous = self.root / 'previous.json'

    def request(self, args):
        if args.command == 'check':
            agent = self.s.runtime_status()['processes']['agent']
            profile = self.profile(agent)
            plugins = versions(profile)
            packages = ['botmosire', DSH, 'node', *[name for name in plugins if not name.startswith(('@local/', '@mosire/'))]]
            with ThreadPoolExecutor(6) as pool:
                updates = dict(zip(packages, pool.map(latest, packages)))
            return {'host': agent['host'], 'profile': profile.name,
                    'current': {'dsh': agent['host']['version'] if agent['host'] else run('dsh', '--version'),
                                'node': agent['host']['nodeVersion'] if agent['host'] else run(self.s.node, '-v')}, 'plugins': plugins, 'latest': updates,
                    'runtime': read(self.s.settings)['release'], 'rollbackAvailable': self.previous.exists()}
        if args.command == 'host-prepare':
            if not VERSION.fullmatch(args.version) or not VERSION.fullmatch(args.nodeVersion):
                raise ValueError('Expected exact DSH and Node versions')
            if not isinstance(args.plugins, dict) or any(not isinstance(v, str) or not VERSION.fullmatch(v)
                                                        for v in args.plugins.values()):
                raise ValueError('Specify exact plugin versions')
            return self.s.enqueue(args.command, version=args.version, nodeVersion=args.nodeVersion, plugins=args.plugins)
        if args.command == 'host-switch':
            self.candidate(args.candidate)
            return self.s.enqueue(args.command, candidate=args.candidate)
        if not self.previous.exists():
            raise ValueError('No previous host')
        return self.s.enqueue(args.command)

    def candidate(self, operation):
        record = read(owner_file(self.s.receipt(operation)))
        if record['phase'] != 'host-prepare' or record['state'] != 'PREPARED':
            raise ValueError('Host has not passed preflight')
        require_bundles(self.root / operation / 'preflight.log')
        return record['host']

    @staticmethod
    def profile(agent):
        launch = agent['launch']
        profile = (agent['host'] or launch)['profile']
        return Path(launch['home']) / 'profiles' / profile

    def execute(self, path, record):
        if record['phase'] == 'host-prepare':
            return self.prepare(path, record)
        return self.switch(path, record)

    def prepare(self, path, record):
        agent = self.s.runtime_status()['processes']['agent']
        source = self.profile(agent)
        if record['plugins'].keys() - versions(source).keys():
            raise ValueError('Only installed profile dependencies can be updated')
        directory = private_dir(self.root / record['id'])
        profile = source.parent / ('bm-' + record['id'])
        write(path, {**record, 'state': 'INSTALLING'})
        write(directory / 'package.json', {'private': True, 'dependencies': {
            node_package(): record['nodeVersion'], DSH: record['version'], 'semver': '7.7.3'}})
        self.install(directory)
        modules = directory / 'node_modules'
        node = str(modules / node_package() / 'bin/node')
        entry = str(modules / DSH / 'lib/bin.js')
        engine = read(modules / DSH / 'package.json')['engines']['node']
        if run(node, '-v') != 'v' + record['nodeVersion'] or run(node, '-p',
                "require(process.argv[1]).satisfies(process.version,process.argv[2])",
                str(modules / 'semver'), engine) != 'true':
            raise ValueError('Node must satisfy ' + engine)
        if run(node, entry, '--version').removeprefix('v') != record['version']:
            raise ValueError('Unexpected DSH version')
        clone_profile(source, profile)
        if record['plugins']:
            package = read(profile / 'package.json')
            package['dependencies'].update(record['plugins'])
            write(profile / 'package.json', package)
            self.install(profile)
            actual = versions(profile)
            if any(actual[name] != version for name, version in record['plugins'].items()):
                raise ValueError('Installed plugin versions do not match the request')
        host = {'id': record['id'], 'profile': profile.name, 'baseProfile': agent['launch']['profile'],
                'home': agent['launch']['home'], 'node': node, 'entry': entry, 'version': record['version'],
                'nodeVersion': record['nodeVersion'], 'plugins': versions(profile)}
        write(path, {**record, 'state': 'PROBING'})
        def idle():
            state = self.s.runtime_status()
            active = state['processes']['agent']
            if active['generation'] != agent['generation']:
                raise RuntimeError('Host changed during preparation')
            return active['ready'] and not active['report']['busy'] and not state['inbox']['active']
        wait_for(idle, 150, 'Current session did not become idle for preflight')
        self.preflight(host, agent)
        require_bundles(directory / 'preflight.log')
        result = {**record, 'host': host, 'candidate': host['id'], 'state': 'PREPARED', 'finishedAt': now_ms()}
        write(path, result)
        return result

    @staticmethod
    def install(directory):
        if not (directory / 'pnpm-workspace.yaml').exists():
            (directory / 'pnpm-workspace.yaml').write_text("packages: ['.']\n")
        # This directory is always a new, instance-private candidate. A copied
        # profile may have a different pnpm store or modules layout.
        if (directory / 'node_modules').is_symlink():
            raise ValueError('Expected a local node_modules directory')
        with (directory / 'install.log').open('w') as log:
            subprocess.run(['pnpm', 'install', '--ignore-scripts', '--no-frozen-lockfile', '--prefer-offline'],
                           env={**os.environ, 'CI': 'true'}, cwd=directory,
                           stdout=log, stderr=subprocess.STDOUT, timeout=1200, check=True)

    def preflight(self, host, agent):
        settings = read(self.s.settings)
        session = settings['session']
        home = Path(host['home'])
        matches = list((home / 'sessions').glob('*/' + session))
        if len(matches) != 1:
            raise ValueError('Cannot locate unique bound session')
        with tempfile.TemporaryDirectory(dir=self.root) as temporary:
            root = Path(temporary)
            shadow = root / 'home'
            data = private_dir(root / 'run')
            prompt = home / 'bma3' / 'systemprompt.md'
            if prompt.is_file():
                private_dir(shadow / 'bma3')
                shutil.copyfile(prompt, shadow / 'bma3' / 'systemprompt.md')
            profile = home / 'profiles' / host['profile']
            clone_profile(profile, shadow / 'profiles' / profile.name)
            shutil.copytree(matches[0], shadow / matches[0].relative_to(home), ignore=shutil.ignore_patterns('*.lock'))
            isolated = {**host, 'home': str(shadow)}
            write(data / 'dsh-host.json', isolated)
            write(data / 'dsh-bridge.json', agent['bridge'])
            write(data / 'upgrade.json', {'runtimeSettings': str(self.s.settings),
                                         'releaseRoot': str(data / 'releases'), 'service': 'bm-preflight.service'})
            preset = agent['report']['preset']
            write(data / 'dsh-preset.json', {'preset': preset})
            command = [self.s.node, str(Path(settings['release']) / 'dist/cli.js'), '--data-dir', str(data),
                       'run', '--dsh-home', str(shadow), '--dsh-session', session,
                       '--dsh-profile', host['baseProfile'], '--dsh-port', '0']
            with (self.root / host['id'] / 'preflight.log').open('w') as log:
                offline = Path(__file__).with_name('dsh-offline.cjs').resolve(strict=True)
                env = {'HOME': str(root), 'PATH': os.environ['PATH'], 'DEEPSEEK_API_KEY': 'offline',
                       'NODE_OPTIONS': '--require=' + json.dumps(str(offline)), 'BM_HOST_PROBE': '1'}
                process = subprocess.Popen(command, cwd=root, env=env, stdout=log, stderr=subprocess.STDOUT)
                try:
                    def verified():
                        if process.poll() is not None:
                            raise RuntimeError('Isolated BM exited during preflight')
                        candidate = read(data / 'status.json')['processes']['agent']
                        return self.verified(candidate, isolated, session, preset)
                    wait_for(verified, 60, 'Isolated DSH session or tool check failed. See private preflight.log', stable=2)
                    require_bundles(self.root / host['id'] / 'preflight.log')
                    run(*command[:4], 'mock', 'publish', 'host-preflight', 'Read management status')
                    def completed():
                        state = read(data / 'status.json')
                        inbox = state.get('inbox') or {}
                        outcome = (inbox.get('lastFinished') or {}).get('outcome')
                        if outcome and outcome != 'completed':
                            raise RuntimeError('Isolated Inbox turn ended with ' + outcome)
                        routes = state['modelRecovery']['routes']
                        return (verified() and outcome == 'completed' and not inbox.get('active')
                                and any(r['successful'] >= 2 and not r['toolErrors'] for r in routes))
                    wait_for(completed, 100, 'Isolated Inbox turn or management tool failed')
                finally:
                    process.terminate()
                    try:
                        process.wait(12)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()
                        raise RuntimeError('Preflight did not stop normally')

    @staticmethod
    def verified(agent, host, session, preset):
        report = agent.get('report') or {}
        return (agent.get('host') == host and agent.get('ready') and report.get('sessionId') == session
                and report.get('preset') == preset and report.get('managementProbe') == 'passed'
                and report.get('modelControl') and report.get('toolsReady') and not report.get('busy'))

    def switch(self, path, record):
        operation = record['id']
        origin = read(self.s.settings)
        before = self.s.runtime_status()
        agent = before['processes']['agent']
        old = agent['host']
        target = (self.candidate(record['candidate']) if record['phase'] == 'host-switch'
                  else read(owner_file(self.previous)))
        session = origin['session']
        preset = agent['report']['preset']
        generation = agent['generation']
        if not agent['ready'] or agent['report'].get('managementProbe') != 'passed':
            raise ValueError('Upgrade requires a working management tool')
        if old == target:
            raise ValueError('Requested host is already selected')
        if target:
            if (target['home'], target['baseProfile']) != (agent['launch']['home'], agent['launch']['profile']):
                raise ValueError('Prepared profile belongs to another launch configuration')
            if versions(Path(target['home']) / 'profiles' / target['profile']) != target['plugins']:
                raise ValueError('Prepared plugin versions changed')
            for file in (target['node'], target['entry']):
                if not Path(file).is_file():
                    raise ValueError('Missing prepared host executable')
        sessions = Path(agent['launch']['home']) / 'sessions'
        matches = list(sessions.glob('*/' + session))
        if len(matches) != 1 or matches[0].is_symlink():
            raise ValueError('Expected a single local session directory')
        directory = matches[0]
        snapshots = private_dir(sessions.parent / 'botmosire-snapshots')
        if snapshots.stat().st_dev != directory.stat().st_dev:
            raise ValueError('Session snapshots must be on the session filesystem')
        backup = snapshots / operation
        required = sum(p.stat().st_size for p in directory.rglob('*') if p.is_file())
        if shutil.disk_usage(directory).free < 2 * required + 64 * 1024 * 1024:
            raise ValueError('Not enough space to snapshot the bound session')

        def control(action):
            run(self.s.node, str(Path(origin['release']) / 'dist/cli.js'), '--data-dir', str(self.s.data),
                '--upgrade-host', operation, action, timeout=15)

        def stable(host):
            status = self.s.ready(session, before.get('onebot') is not None, pid=before['pid'],
                                  old_generation=generation, bridge=agent['bridge'])
            if not status or status['processes']['source']['pid'] != before['processes']['source']['pid']:
                return False
            return self.verified(status['processes']['agent'], host, session, preset)

        def drained():
            current = self.s.runtime_status()
            current_agent = current['processes']['agent']
            return (current['instance'] == before['instance'] and current_agent['generation'] == generation
                    and current.get('maintenance') == {'id': operation, 'draining': False}
                    and current_agent['report'].get('drained') == operation)

        def finish(state, **extra):
            result = {**record, 'state': state, 'sessionId': session, 'finishedAt': now_ms(), **extra}
            write(path, result)
            return result

        write(path, {**record, 'state': 'DRAINING'})
        write(self.s.pause, {'id': operation, 'until': now_ms() + 420_000})
        stopped = switched = False
        try:
            control('drain')
            wait_for(drained, 150, 'Timed out waiting for the session to flush')
            if read(self.s.settings) != origin:
                raise RuntimeError('Runtime settings changed during drain')
            write(path, {**record, 'state': 'SWITCHING', 'previousHost': old})
            control('stop')
            stopped = True
            shutil.copytree(directory, backup, ignore=shutil.ignore_patterns('*.lock'))
            write(self.selection, target)
            switched = True
            control('start')
            wait_for(lambda: stable(target), 60, 'New host failed session and tool checks', stable=3)
            write(self.previous, old)
            result = finish('SUCCEEDED', host=target)
            shutil.rmtree(backup, ignore_errors=True)
            return result
        except Exception as error:
            if not stopped:
                raise
            try:
                if switched:
                    control('stop')
                    write(self.selection, old)
                    directory.rename(snapshots / ('failed-' + operation))
                    backup.rename(directory)
                control('start')
                wait_for(lambda: stable(old), 60, 'Previous host failed recovery checks', stable=2)
                return finish('ROLLED_BACK', error=str(error)[:400])
            except Exception as recovery:
                finish('RECOVERY_FAILED', error=str(error)[:400], recoveryError=str(recovery)[:400])
                raise
        finally:
            if self.s.pause.exists() and read(self.s.pause).get('id') == operation:
                self.s.pause.unlink()
