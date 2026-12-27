import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { nativeTools, executeTool } from '../dist/mcp.js';

test('host upgrades use the shared CLI and Agent dispatcher', async () => {
  const tool = nativeTools('.').find(t => t.name === 'bm_harness_upgrade');
  for (const action of ['prepare', 'runtime', 'bridge', 'bundle', 'status', 'check', 'host-prepare', 'host-switch', 'host-rollback']) {
    assert.ok(tool.inputSchema.properties.action.enum.includes(action));
  }
  await assert.rejects(executeTool('.', 'harness_upgrade', { action: 'host-switch' }), /Invalid upgrade/);
  await assert.rejects(executeTool('.', 'harness_upgrade', { action: 'bundle' }), /Invalid upgrade/);
  execFileSync('python3', ['-B', fileURLToPath(new URL('./host_upgrade_test.py', import.meta.url))]);
});
