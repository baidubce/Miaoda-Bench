import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const [reference, candidate] = process.argv.slice(2);
if (!reference || !candidate) throw new Error('Usage: node compare-runtime.mjs REFERENCE_IMAGE CANDIDATE_IMAGE');
const probe = String.raw`
const fs = require('node:fs'), cp = require('node:child_process'), crypto = require('node:crypto');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
function tree(root) {
  const entries = [];
  function visit(file) {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) entries.push([file, 'link', fs.readlinkSync(file)]);
    else if (stat.isDirectory()) for (const name of fs.readdirSync(file).sort()) visit(file + '/' + name);
    else if (stat.isFile()) entries.push([file, stat.mode & 0o7777, hash(fs.readFileSync(file))]);
  }
  visit(root);
  return { count: entries.length, sha256: hash(JSON.stringify(entries)) };
}
const packages = cp.execFileSync('dpkg-query', ['-W', '-f=' + '$' + '{Package}=' + '$' + '{Version}\n'], {encoding:'utf8'});
console.log(JSON.stringify({ packages: hash(packages), fonts: tree('/usr/share/fonts'), fontconfig: tree('/etc/fonts'),
  tools: tree('/opt/code-arena-judge-tools'), chrome: tree('/opt/google/chrome'),
  timezone: hash(fs.readFileSync('/etc/localtime')), timezoneLink: fs.readlinkSync('/etc/localtime'),
  libraries: tree('/usr/lib/x86_64-linux-gnu'), binaries: tree('/usr/bin'),
  node: hash(fs.readFileSync(process.execPath)), users: hash(fs.readFileSync('/etc/passwd')),
  browser: process.env.PLAYWRIGHT_MCP_BROWSER, sandbox: process.env.PLAYWRIGHT_MCP_SANDBOX }));
`;
const snapshots = [reference, candidate].map(image => JSON.parse(execFileSync('docker', [
  'run', '--rm', '--network', 'none', '--entrypoint', 'node', image, '-e', probe
], { encoding: 'utf8', maxBuffer: 1024 * 1024 })));
const differences = Object.keys(snapshots[0]).filter(key => {
  try { assert.deepStrictEqual(snapshots[0][key], snapshots[1][key]); return false; } catch { return true; }
});
console.log(JSON.stringify({ reference, candidate, equal: differences.length === 0, differences, snapshots }, null, 2));
if (differences.length) process.exitCode = 1;
