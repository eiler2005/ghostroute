import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

test('retired reader keeps the feed, closes hints and never reads a router batch', t => {
  const root = mkdtempSync(join(tmpdir(), 'closed-reader-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['pilot', 'vps', 'ti', 'feed', 'quality', 'store']) mkdirSync(join(root, dir));
  for (const file of ['source', 'ti/active']) writeFileSync(join(root, file), 'b'.repeat(40));
  writeFileSync(join(root, 'pilot/retired'), 'closed\n');
  const source = readFileSync(new URL('../vps/opportunities.sh', import.meta.url), 'utf8')
    .replace(/^(ti|store|quality|feed)=.*$/gm, '$1="$here/$1"')
    .replace(/^        awk .*meminfo$/m, '        true')
    .replace(/^        df .*$/m, '        true')
    .replace(/pilot_read\(\) \{[\s\S]*?\n\}/, 'pilot_read() { echo contacted >&2; return 1; }')
    .replace('docker run --rm', 'printf "%s\\n" run --rm');
  const path = join(root, 'vps/reader');
  writeFileSync(path, source);
  const collect = () => spawnSync('sh', [path, 'collect'], { encoding: 'utf8' });
  const result = collect();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /NAMES_PILOT_PATTERN=cycle/);
  assert.match(result.stdout, /collect\n\/out\n\/in\n\/quality/);
  assert.doesNotMatch(result.stdout, /NAMES_PILOT_FIRST|dst=\/batch|dst=\/pilot/);
  assert.equal(result.stderr, '');
  const services = join(root, 'pilot/service-hour');
  const current = Math.floor((Date.now() / 1000 - 60) / 300) * 300 + 60;
  writeFileSync(services, String(current - 300));
  const trial = collect();
  assert.equal(trial.status, 0, trial.stderr);
  assert.ok(trial.stdout.includes('TRAFFIC_SERVICE_HOUR=' + (current - 300)));
  assert.doesNotMatch(trial.stdout, /NAMES_PILOT_FIRST|dst=\/batch|dst=\/pilot/);
  assert.equal(trial.stderr, '');
  for (const start of [current + 600, current - 4500]) {
    writeFileSync(services, String(start));
    assert.doesNotMatch(collect().stdout, /TRAFFIC_SERVICE_HOUR/);
  }
  writeFileSync(services, String(current - 1));
  assert.notEqual(collect().status, 0);
  rmSync(services);
  writeFileSync(join(root, 'pilot/first'), '1800000060');
  assert.notEqual(collect().status, 0);
  rmSync(join(root, 'pilot/first'));
  writeFileSync(join(root, 'pilot/retired'), 'bad');
  assert.notEqual(collect().status, 0);
});
