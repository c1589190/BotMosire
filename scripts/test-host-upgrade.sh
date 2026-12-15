#!/usr/bin/env bash
# Exercise the real DSH Agent tool path and user systemd units without a QQ connection.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
repo=$PWD
lab=$(mktemp -d)
unit="bm-host-test-${lab##*.}.service"
export lab repo unit
trap 'systemctl --user stop "$unit" 2>/dev/null || true; echo "Private test directory $lab"' EXIT
mkdir "$lab/home" "$lab/run"
fixture="$repo/scripts/dsh-offline.cjs"
(
  cd "$lab"
  env -i PATH="$PATH" HOME="$lab" DSH_HOME="$lab/home" NODE_OPTIONS="--require=$fixture" \
    timeout 30 dsh headless --json seed > seed.log 2>&1 || true
)
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const { repo, lab, unit } = process.env;
const seed = readFileSync(lab + '/seed.log','utf8').split('\n').find(l => l.includes('"type":"session"'));
if (!seed) throw Error('No headless session was created');
const write = (file, data) => writeFileSync(lab + '/' + file, JSON.stringify(data));
write('runtime.json', { release: repo, session: JSON.parse(seed).sessionId, node: process.execPath });
write('run/upgrade.json', { runtimeSettings: lab + '/runtime.json', releaseRoot: lab + '/releases', service: unit });
JS
session=$(node -p "require('$lab/runtime.json').session")
systemd-run --user --unit="$unit" --working-directory="$lab" -p UMask=0077 -p KillMode=mixed \
  --setenv="PATH=$PATH" --setenv="HOME=$lab" --setenv="NODE_OPTIONS=--require=$fixture" \
  --setenv=DEEPSEEK_API_KEY=mock "$(node -p process.execPath)" "$repo/dist/cli.js" \
  --data-dir "$lab/run" run --dsh-session "$session" --dsh-home "$lab/home" --dsh-port 0

bm_cli() { node dist/cli.js --data-dir "$lab/run" "$@"; }
await_operation() {
  python3 - "$lab/run" "$1" "$2" <<'PY'
import json,sys,time,pathlib
root = pathlib.Path(sys.argv[1])
phase, expected = sys.argv[2:]
for _ in range(750):
    items = [json.loads(p.read_text()) for p in (root/'upgrade').glob('*.json')]
    for item in items:
        if item['phase'] == phase and item.get('finishedAt'):
            if item['state'] != expected:
                sys.exit(str(item))
            print(item['id'])
            sys.exit(0)
    time.sleep(1)
sys.exit('Timeout: ' + phase)
PY
}
for attempt in {1..60}; do
  if bm_cli status 2>/dev/null | grep -q '"managementProbe": "passed"'; then break; fi
  sleep 1
done
bm_cli mock publish prepare BM_TEST_PREPARE
candidate=$(await_operation host-prepare PREPARED)
bm_cli mock publish switch "BM_TEST_SWITCH_$candidate"
await_operation host-switch SUCCEEDED
bm_cli mock publish rollback BM_TEST_ROLLBACK
await_operation host-rollback SUCCEEDED
for attempt in {1..45}; do
  if node -e 'const d=require(process.env.lab+"/run/status.json");
    if (d.processes.agent.host || !d.processes.agent.ready || d.inbox.messages !== 6 ||
        d.inbox.active || d.inbox.queued || d.modelRecovery.routes.some(r => r.toolErrors || r.modelErrors) ||
        d.inbox.lastFinished?.outcome !== "completed") process.exit(1)'; then
    echo 'Agent-driven host preparation, switch, rollback and receipts passed'
    exit 0
  fi
  sleep 1
done
exit 1
