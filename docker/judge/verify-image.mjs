import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import { promisify } from 'node:util';
import sharp from '/app/node_modules/sharp/lib/index.js';

const exec = promisify(execFile);
const work = process.argv[2] ?? '/tmp/judge-image-check';
await fs.mkdir(work, { recursive: true });
await fs.chown(work, 10003, 10003);
const options = {
  cwd: work, uid: 10003, gid: 10003, timeout: 30000,
  env: { PATH: process.env.PATH, HOME: work, TMPDIR: work,
    PLAYWRIGHT_MCP_BROWSER: process.env.PLAYWRIGHT_MCP_BROWSER,
    PLAYWRIGHT_MCP_SANDBOX: process.env.PLAYWRIGHT_MCP_SANDBOX }
};
const run = async (cmd, args) => (await exec(cmd, args, options)).stdout.trim();
const versions = {
  node: process.version,
  codex: await run('codex', ['--version']),
  playwright_cli: await run('playwright-cli', ['--version']),
  playwright: JSON.parse(await fs.readFile('/opt/code-arena-judge-tools/node_modules/playwright/package.json')).version,
  chrome: await run('google-chrome', ['--version'])
};
assert.equal(versions.node, 'v22.20.0');
assert.equal(versions.codex, 'codex-cli 0.142.5');
assert.equal(versions.playwright_cli, '0.1.15');
assert.equal(versions.playwright, '1.62.0-alpha-2026-06-29');
assert.equal(versions.chrome, 'Google Chrome 142.0.7444.59');
assert.equal(createHash('sha256').update(await fs.readFile('/opt/google/chrome/chrome')).digest('hex'),
  'd417139d3d537ea1d1d6a6f0ac33f3c6e828f7170aec21c8dc4063b4d221442d');
for (const name of ['libc6', 'libc-bin', 'libc6-dev', 'libc-dev-bin']) {
  assert.equal(await run('dpkg-query', ['-W', '-f=${Version}', name]), '2.36-9+deb12u13');
}
assert.equal(await run('dpkg-query', ['-W', '-f=${Version}', 'libnss3']), '2:3.87.1-1+deb12u1');
const prompt = await fs.readFile('/app/templates/prompts/judge/aesthetic.jinja', 'utf8');
assert(prompt.includes('playwright-cli open {{target_url}}'));
assert(!prompt.includes('--browser chromium'));
const { judgeBrowserConfig } = await import('/app/dist/judge/browser.js');
await fs.mkdir(`${work}/.playwright`, { recursive: true });
await fs.writeFile(`${work}/.playwright/cli.config.json`, JSON.stringify(judgeBrowserConfig));
await run('codex', ['exec', '--ignore-user-config', '--help']);
const server = http.createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>body{font:24px sans-serif;margin:24px;color:#172019;background:#edf3f0}button{padding:16px;background:#185c40;color:white;border:0}</style>
    <h1>Judge browser check</h1><p>\u4e2d\u6587\u5b57\u4f53\u9a8c\u8bc1</p>
    <button onclick="this.textContent='Passed'">Run check</button>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  await run('playwright-cli', ['open', `http://127.0.0.1:${server.address().port}`]);
  const interaction = await run('playwright-cli', ['eval', "() => { const b=document.querySelector('button'); b.click(); return {text:b.textContent, userAgent:navigator.userAgent, width:innerWidth, height:innerHeight}; }"]);
  assert.match(interaction, /Passed/);
  assert.match(interaction, /HeadlessChrome\/142\./);
  assert.match(interaction, /1440/);
  assert.match(interaction, /900/);
  for (const [name, width, height] of [['desktop', 1280, 800], ['mobile', 390, 844]]) {
    await run('playwright-cli', ['resize', String(width), String(height)]);
    const filename = `${work}/${name}.png`;
    await run('playwright-cli', ['screenshot', `--filename=${filename}`]);
    const pixels = sharp(filename);
    const metadata = await pixels.metadata();
    assert.equal(metadata.width, width);
    assert.equal(metadata.height, height);
    const stats = await pixels.stats();
    assert(stats.channels.slice(0, 3).some(channel => channel.stdev > 10), 'Browser screenshot is blank');
  }
  const { predictAesthetic } = await import('/app/dist/judge/aesthetic.js');
  assert.equal(typeof predictAesthetic, 'function');
  console.log(JSON.stringify({ versions, evaluator_uid: 10003, interaction: 'passed', screenshots: ['desktop.png', 'mobile.png'] }, null, 2));
} finally {
  await run('playwright-cli', ['close']).catch(() => {});
  await new Promise(resolve => server.close(resolve));
}
