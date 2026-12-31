import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const files = ['index.ts', 'src/bridge.js', 'src/catalog.mjs', 'src/customize.js', 'src/external.js', 'src/guardian.js',
  'src/permissions.js', 'src/policy.js', 'src/prompts.js', 'src/review.js', 'src/sandbox.js',
  'package.json', 'package-lock.json', 'README.md', 'LICENSE'];

// Stage a normal, self-contained extension in a build-specific directory.
// Changing the entry path alone would leave all its relative imports cached.
export async function stageBuild(source, next) {
  const pending = join(next, 'pending');
  await mkdir(join(pending, 'src'), { recursive: true });
  const hash = createHash('sha256');
  for (const file of files) {
    const src = join(source, file);
    if (!(await lstat(src)).isFile()) throw new Error('Expected a regular file: ' + src);
    const data = await readFile(src);
    await writeFile(join(pending, file), data);
    hash.update(JSON.stringify([file, data.length])).update(data);
  }
  const { name, version } = JSON.parse(await readFile(join(pending, 'package.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid extension version');
  const build = 'v' + version + '-' + hash.digest('hex').slice(0, 12);
  const runtime = join(next, build);
  await rename(pending, runtime);
  // Pi discovers this manifest one level below the extensions directory.
  // Keep exactly one entry point and preserve the original module layout.
  const manifest = { name, version, private: true, type: 'module',
    pi: { extensions: ['./' + build + '/index.ts'] } };
  await writeFile(join(next, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { runtime, build };
}
