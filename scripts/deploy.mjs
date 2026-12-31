// Run manually from a trusted terminal, never as a Pi startup hook.
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { installDefaultPolicy, stageBuild } from './stage.mjs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../', import.meta.url));
const agent = resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'));
const extensions = join(agent, 'extensions');
const target = join(extensions, 'pi-codex-permissions');
const marker = '.pi-codex-deployment';

await mkdir(extensions, { recursive: true });
const current = await lstat(target).catch(err => {
  if (err.code !== 'ENOENT') throw err;
});
if (current && (!current.isDirectory() ||
    (await readFile(join(target, marker), 'utf8')).trim() !== source)) {
  throw new Error('Refusing to replace an unmanaged installation: ' + target);
}

// Stage outside extension discovery. Keep the previous version until the new
// tree has been successfully installed, including its own pinned Codex binary.
const stage = await mkdtemp(join(agent, 'codex-staging-'));
const next = join(stage, 'next');
const old = join(stage, 'previous');
let restorePending = false;
try {
  const { runtime, build } = await stageBuild(source, next);
  await writeFile(join(next, marker), source + '\n');
  execFileSync('npm', ['ci', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund'],
    { cwd: runtime, stdio: 'inherit' });
  if (await installDefaultPolicy(agent, stage)) {
    console.log('Created default policy at ' + join(agent, 'codex-permissions.json'));
  }
  if (current) {
    await rename(target, old);
    restorePending = true;
  }
  try {
    await rename(next, target);
    restorePending = false;
  } catch (err) {
    if (restorePending) {
      await rename(old, target);
      restorePending = false;
    }
    throw err;
  }
  console.log('Installed ' + build + ' at ' + target);
  console.log('In Pi, run /reload then /permissions status. Look for Build: ' + build);
} finally {
  if (restorePending) console.error('Previous version retained at ' + old);
  else await rm(stage, { recursive: true, force: true });
}
