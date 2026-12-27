#!/usr/bin/env python3
"""Stage a release and switch runtime and bridge separately or together."""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid

REPOSITORY = 'https://github.com/c1589190/BotMosire/releases/download'
TAG = re.compile(r'v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?\Z')
BM_PHASES = ('runtime', 'bridge', 'bundle')
OPERATION = re.compile(r'[a-f0-9-]{36}\Z')


def read(path):
    return json.loads(path.read_text())


def write(path, value):
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False) as stream:
        temp = Path(stream.name)
        try:
            json.dump(value, stream, ensure_ascii=False)
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def private_dir(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError(f'Owner-only directory required: {path}')
    return path


def owner_file(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
        raise ValueError(f'Owner-controlled regular file required: {path}')
    return path


def run(*args, timeout=25):
    return subprocess.run(args, check=True, text=True, capture_output=True, timeout=timeout).stdout.strip()


def wait_for(check, timeout, message, stable=0):
    end = time.monotonic() + timeout
    since = None
    while time.monotonic() < end:
        try:
            result = check()
        except (OSError, ValueError, KeyError, subprocess.SubprocessError):
            result = None
        if result:
            since = since or time.monotonic()
            if time.monotonic() - since >= stable:
                return result
        else:
            since = None
        time.sleep(0.3)
    raise RuntimeError(message)


def now_ms():
    return time.time_ns() // 1_000_000


class Upgrade:
    def __init__(self, data):
        self.data = private_dir(data.resolve())
        config = read(owner_file(self.data / 'upgrade.json'))
        settings = Path(config['runtimeSettings'])
        root = Path(config['releaseRoot'])
        if not settings.is_absolute() or not root.is_absolute():
            raise ValueError('Upgrade settings and release root must be absolute paths')
        self.settings = owner_file(settings)
        self.releases = private_dir(root)
        self.service = config['service']
        if not re.fullmatch(r'[A-Za-z0-9_.@:-]+\.service', self.service):
            raise ValueError('Invalid systemd user service name')
        self.state = private_dir(self.data / 'upgrade')
        self.pause = self.data / 'maintenance.json'
        self.pi = config.get('host') == 'pi'
        if (self.data / 'status.json').exists():
            host = read(self.data / 'status.json').get('host')
            if host and (host == 'pi') != self.pi:
                raise ValueError('Upgrade host does not match the running instance')
        self.bridge = self.data / ('pi-extension.json' if self.pi else 'dsh-bridge.json')
        self.bridge_name = 'pi-extension.js' if self.pi else 'dsh-plugin.js'
        self.node = read(self.settings)['node']
        if not Path(self.node).is_absolute():
            raise ValueError('The Node.js launcher must be an absolute path')

    def lock(self):
        stream = (self.state / 'operation.lock').open('a')
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return stream
        except BlockingIOError as exc:
            stream.close()
            raise RuntimeError('Another upgrade operation is in progress') from exc

    def release(self, tag):
        if not TAG.fullmatch(tag):
            raise ValueError('Specify a version tag such as v0.1.2')
        return self.releases / tag

    def prepared(self, tag):
        release = self.release(tag)
        record = read(owner_file(release / '.verified-release.json'))
        if record['tag'] != tag or not re.fullmatch(r'[0-9a-f]{64}', record['sha256']):
            raise ValueError('Release has no matching verification record')
        return release

    def prepare(self, tag, checksum, archive):
        release = self.release(tag)
        if not re.fullmatch(r'[0-9a-fA-F]{64}', checksum):
            raise ValueError('A SHA-256 digest from the release is required')
        checksum = checksum.lower()
        with self.lock():
            if release.exists():
                self.prepared(tag)
                if read(release / '.verified-release.json')['sha256'] != checksum:
                    raise ValueError('That version is staged with a different checksum')
                return {'tag': tag, 'sha256': checksum, 'path': str(release), 'state': 'PREPARED'}
            with tempfile.TemporaryDirectory(prefix='.stage-', dir=self.releases) as temp:
                temp = Path(temp)
                if archive:
                    # Copy the selected bytes before verification so extraction uses the same file.
                    payload = temp / 'asset.tgz'
                    shutil.copyfile(archive, payload)
                else:
                    name = f'botmosire-{tag}-linux.tar.gz'
                    payload = temp / 'asset.tgz'
                    run('curl', '--fail', '--location', '--silent', '--show-error', '--max-time', '55',
                        f'{REPOSITORY}/{tag}/{name}', '--output', str(payload), timeout=60)
                with payload.open('rb') as stream:
                    if hashlib.file_digest(stream, 'sha256').hexdigest() != checksum:
                        raise ValueError('Release SHA-256 mismatch')
                top = f'botmosire-{tag}'
                with tarfile.open(payload, 'r:gz') as bundle:
                    members = bundle.getmembers()
                    if not members or any(not (item.isdir() or item.isfile()) or
                                          Path(item.name).parts[:1] != (top,) for item in members):
                        raise ValueError('Release must contain regular files under its version directory')
                    bundle.extractall(temp, members=members, filter='data')
                candidate = temp / top
                candidate.chmod(0o700)
                private_dir(candidate)
                if not (candidate / 'dist' / self.bridge_name).is_file():
                    raise ValueError('Release is missing ' + self.bridge_name)
                if self.pi and not all((candidate / 'scripts' / file).is_file() for file in
                                       ('upgrade.py', 'pi_upgrade.py', 'host_upgrade.py')):
                    raise ValueError('Release is missing Pi upgrade support')
                if run(self.node, str(candidate / 'dist/cli.js'), '--version', timeout=8) != tag[1:]:
                    raise ValueError('Packaged runtime version does not match the tag')
                write(candidate / '.verified-release.json', {'tag': tag, 'sha256': checksum})
                candidate.rename(release)
        return {'tag': tag, 'sha256': checksum, 'path': str(release), 'state': 'PREPARED'}

    def receipt(self, operation):
        if not OPERATION.fullmatch(operation):
            raise ValueError('Invalid upgrade operation ID')
        return self.state / (operation + '.json')

    def status(self, operation):
        if operation:
            return read(self.receipt(operation))
        paths = sorted(self.state.glob('*.json'), key=lambda path: path.stat().st_mtime_ns, reverse=True)[:10]
        return [read(path) for path in paths]

    def enqueue(self, phase, tag=None, **options):
        if phase in BM_PHASES:
            self.prepared(tag)
        operation = str(uuid.uuid4())
        path = self.receipt(operation)
        record = {'id': operation, 'phase': phase, 'tag': tag, **options, 'state': 'QUEUED', 'createdAt': now_ms()}
        write(path, record)
        try:
            run('systemd-run', '--user', '--quiet', '--collect', '--unit', f'botmosire-upgrade-{operation}',
                '--setenv=PATH=' + os.environ['PATH'], sys.executable, str(Path(__file__).resolve()), '--data-dir', str(self.data), 'execute', operation)
        except subprocess.SubprocessError:
            write(path, {**record, 'state': 'FAILED', 'error': 'Could not launch the independent systemd user unit'})
            raise RuntimeError('Could not launch the independent upgrade unit')
        return record

    def runtime_status(self):
        snapshot = read(self.data / 'status.json')
        pid = run('systemctl', '--user', 'show', self.service, '-p', 'MainPID', '--value', timeout=6)
        if snapshot['state'] != 'running' or str(snapshot['pid']) != pid:
            raise ValueError('Runtime status is stale')
        return snapshot

    def ready(self, session, source, *, version=None, bridge=None, old_generation=None, pid=None, old_instance=None):
        status = self.runtime_status()
        agent = status['processes'].get('agent') or {}
        report = agent.get('report') or {}
        if (not agent.get('ready') or report.get('mcp') != 'connected' or report.get('sessionId') != session or
                report.get('toolsReady') is False or
                (source and not (status.get('onebot') or {}).get('ready')) or
                (version and status.get('version') != version) or
                (bridge and (agent.get('bridge') or {}).get('path') != bridge['path']) or
                (old_generation and agent['generation'] == old_generation) or
                (pid and status['pid'] != pid) or (old_instance and status['instance'] == old_instance)):
            return None
        return status

    def restart_service(self):
        run('systemctl', '--user', 'restart', self.service, timeout=30)

    def hosts(self):
        if self.pi:
            from pi_upgrade import PiHosts
            return PiHosts(self)
        from host_upgrade import Hosts
        return Hosts(self)

    def execute(self, operation):
        path = self.receipt(operation)
        record = read(path)
        try:
            with self.lock():
                record = read(path)
                if record['state'] != 'QUEUED':
                    return record
                if record['phase'].startswith('host-'):
                    return self.hosts().execute(path, record)
                return self.change(path, record)
        except Exception as exc:
            record = read(path)
            if record['state'] not in ('SUCCEEDED', 'ROLLED_BACK', 'RECOVERY_FAILED', 'PREPARED'):
                write(path, {**record, 'state': 'FAILED', 'error': str(exc)[:400], 'finishedAt': now_ms()})
            raise
        finally:
            # The Agent may have exited while this independent unit was running.
            final = read(path)
            if (self.pi or final['phase'].startswith('host-')) and final.get('finishedAt'):
                pending = private_dir(self.state / 'pending')
                write(pending / (operation + '.json'), {key: final[key] for key in ('id', 'state', 'phase')})

    def change(self, path, record):
        phase, tag, operation = (record[key] for key in ('phase', 'tag', 'id'))
        if phase not in BM_PHASES:
            raise ValueError('Unknown upgrade phase')
        candidate = self.prepared(tag)
        origin = read(self.settings)
        session = origin['session']
        before = self.runtime_status()
        wanted_source = before.get('onebot') is not None
        old_agent = before['processes']['agent']
        paused_supported = 'maintenance' in before
        original_selection = read(owner_file(self.bridge)) if self.bridge.exists() else None
        old_bridge = original_selection or {'path': old_agent['bridge']['path'] if self.pi else str(Path(origin['release']) / 'dist/dsh-plugin.js'),
                                           'version': old_agent['report'].get('bridgeVersion') or before['version']}
        target_bridge = {'path': str(candidate / 'dist' / self.bridge_name), 'version': tag[1:]}
        if self.pi and (not Path(target_bridge['path']).is_file() or not (candidate / 'scripts/pi_upgrade.py').is_file()):
            raise ValueError('This release does not support managed Pi upgrades')
        if phase == 'bridge' and (origin['release'] != str(candidate) or not paused_supported):
            raise ValueError('Switch to the target runtime before replacing its bridge')
        selected = old_bridge if phase == 'runtime' else target_bridge
        if origin['release'] == str(candidate) and (phase == 'runtime' or (old_agent.get('report') or {}).get('bridgeVersion') == tag[1:]):
            if self.ready(session, wanted_source, version=tag[1:], bridge=selected):
                result = {**record, 'state': 'SUCCEEDED', 'unchanged': True, 'version': tag[1:], 'bridge': selected,
                          'pid': before['pid'], 'sessionId': session, 'finishedAt': now_ms()}
                write(path, result)
                return result
        write(path, {**record, 'state': 'DRAINING', 'previousRuntime': origin['release'], 'previousBridge': old_bridge})
        write(self.pause, {'id': operation, 'until': now_ms() + 360_000})
        switched = False
        try:
            def drained():
                st = self.ready(session, wanted_source, pid=before['pid'])
                if not st or st['processes']['agent']['report'].get('busy') is not False or st['inbox'].get('active'):
                    return None
                if paused_supported and st.get('maintenance') != {'id': operation, 'draining': False}:
                    return None
                return st

            # The bootstrap runtime predates the pause barrier. Verify a sustained gap in its turns.
            drained_status = wait_for(drained, 150, 'The bound session did not drain in time', stable=0 if paused_supported else 2)
            if read(self.settings) != origin:
                raise RuntimeError('Runtime selection changed during the upgrade')
            write(path, {**read(path), 'state': 'SWITCHING'})
            switched = True
            # Protocol migrations must not start the new runtime on an incompatible old bridge.
            if phase in ('runtime', 'bundle'):
                write(self.bridge, selected)
                write(self.settings, {**origin, 'release': str(candidate)})
                self.restart_service()
            else:
                write(self.bridge, target_bridge)
                try:
                    run(self.node, str(candidate / 'dist/cli.js'), '--data-dir', str(self.data),
                        '--reload-upgrade-bridge', operation, timeout=35 if self.pi else 15)
                except subprocess.CalledProcessError as exc:
                    if self.pi and exc.stderr:
                        raise RuntimeError('Pi bridge reload failed: ' + exc.stderr.strip()[:360]) from exc
                    raise
            stable = wait_for(lambda: self.ready(session, wanted_source, version=tag[1:], bridge=selected,
                                                  old_generation=drained_status['processes']['agent']['generation'],
                                                  pid=before['pid'] if phase == 'bridge' else None,
                                                  old_instance=before['instance'] if phase != 'bridge' else None),
                              55, 'Target runtime or bridge did not recover')
            if phase != 'runtime' and stable['processes']['agent']['report'].get('bridgeVersion') != tag[1:]:
                raise RuntimeError('Agent did not report the requested bridge version')
            if phase == 'bridge' and wanted_source:
                if stable['processes']['source']['pid'] != before['processes']['source']['pid']:
                    raise RuntimeError('The OneBot source restarted during the bridge phase')
            result = {**read(path), 'state': 'SUCCEEDED', 'version': stable['version'], 'bridge': selected,
                      'pid': stable['pid'], 'sessionId': session, 'finishedAt': now_ms()}
            write(path, result)
            return result
        except Exception as error:
            if switched:
                write(self.settings, origin)
                if original_selection is None:
                    self.bridge.unlink(missing_ok=True)
                else:
                    write(self.bridge, original_selection)
                try:
                    self.restart_service()
                    wait_for(lambda: self.ready(session, wanted_source, version=before.get('version'),
                                                bridge=old_bridge if self.pi else None, old_instance=before['instance']),
                             55, 'Rollback did not recover')
                except Exception as recovery:
                    write(path, {**read(path), 'state': 'RECOVERY_FAILED', 'error': str(recovery)[:400], 'finishedAt': now_ms()})
                    raise
                write(path, {**read(path), 'state': 'ROLLED_BACK', 'error': str(error)[:400], 'finishedAt': now_ms()})
            raise
        finally:
            if self.pause.exists() and read(self.pause).get('id') == operation:
                self.pause.unlink()


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('--data-dir', type=Path, required=True)
    commands = parser.add_subparsers(dest='command', required=True)
    prep = commands.add_parser('prepare')
    prep.add_argument('tag')
    prep.add_argument('sha256')
    prep.add_argument('--archive', type=Path)
    for phase in BM_PHASES:
        commands.add_parser(phase).add_argument('tag')
    commands.add_parser('check')
    host = commands.add_parser('host-prepare')
    host.add_argument('version')
    host.add_argument('nodeVersion')
    host.add_argument('plugins', nargs='?', type=json.loads, default={})
    commands.add_parser('host-switch').add_argument('candidate')
    commands.add_parser('host-rollback')
    commands.add_parser('status').add_argument('operation', nargs='?')
    commands.add_parser('execute').add_argument('operation')
    args = parser.parse_args()
    service = Upgrade(args.data_dir)
    if args.command == 'check' or args.command.startswith('host-'):
        result = service.hosts().request(args)
    elif args.command == 'prepare':
        result = service.prepare(args.tag, args.sha256, args.archive)
    elif args.command == 'status':
        result = service.status(args.operation)
    elif args.command == 'execute':
        result = service.execute(args.operation)
    else:
        result = service.enqueue(args.command, args.tag)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print(f'Upgrade: {exc}', file=sys.stderr)
        sys.exit(1)
