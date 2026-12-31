// Run in the trusted terminal that launches Pi Web. No network or deployment.
// Use a disposable workspace; read only public package metadata and docs.
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileOps, run } from '../src/sandbox.js';

const web = await realpath(process.argv[2] ??
  resolve(dirname(process.execPath), '../lib/node_modules/@agegr/pi-web'));
const agent = await realpath(join(web, 'node_modules/@earendil-works/pi-coding-agent'));
const cwd = await mkdtemp('/tmp/pi-read-check-');
try {
  const ops = fileOps(cwd);
  for (const [dir, name, files] of [
    [web, '@agegr/pi-web', ['package.json']],
    [agent, '@earendil-works/pi-coding-agent',
      ['package.json', 'README.md', 'docs/extensions.md', 'examples/extensions/commands.ts']],
  ]) {
    for (const file of files) {
      const path = join(dir, file);
      const bytes = await ops.readFile(path);
      const result = await run(cwd, ['/bin/bash', '--noprofile', '--norc', '-c', 'cat -- "$1"', 'check', path]);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.ok(bytes.length > 0 && bytes.equals(result.stdout), 'Read mismatch: ' + path);
      if (file === 'package.json') {
        const pkg = JSON.parse(bytes.toString('utf8'));
        assert.equal(pkg.name, name);
        console.log(name, pkg.version);
      }
      console.log('  read and Bash OK:', path);
    }
  }
} finally {
  await rm(cwd, { recursive: true, force: true });
}
