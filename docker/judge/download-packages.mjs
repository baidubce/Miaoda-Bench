import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const directory = fileURLToPath(new URL('./downloads/', import.meta.url));
const sources = JSON.parse(await fs.readFile(new URL("./package-downloads.json", import.meta.url), "utf8"));
const checksums = new Map((await fs.readFile(new URL('./packages.sha256', import.meta.url), 'utf8'))
  .trim().split('\n').map(line => {
    const match = /^([a-f0-9]{64}) {2}(\S+)$/.exec(line);
    if (!match) throw new Error('Invalid package checksum entry');
    return [match[2], match[1]];
  }));
async function hash(file) {
  return createHash('sha256').update(await fs.readFile(file)).digest('hex');
}
await fs.mkdir(directory, { recursive: true });
for (const { filename, url, sha256 } of sources) {
  if (!/^[A-Za-z0-9_.+~%-]+\.deb$/.test(filename)) throw new Error('Invalid package filename');
  const expected = checksums.get(filename);
  if (!expected || expected !== sha256) throw new Error(`Checksum manifest mismatch: ${filename}`);
  const target = directory + filename;
  if (await hash(target).catch(() => null) === expected) {
    console.log(`Verified ${filename}`);
    continue;
  }
  const partial = target + '.partial';
  await exec('curl', ['--fail', '--location', '--silent', '--show-error', '--retry', '3',
    '--connect-timeout', '30', '--max-time', '3600', '--continue-at', '-', url, '--output', partial]);
  if (await hash(partial) !== expected) {
    await fs.rm(partial, { force: true });
    throw new Error(`Checksum mismatch: ${filename}`);
  }
  await fs.rename(partial, target);
  console.log(`Downloaded and verified ${filename}`);
}
