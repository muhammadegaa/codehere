#!/usr/bin/env node
// Copies the CLI into the Claude Code plugin folder, so the plugin runs exactly this release.
// `--check` changes nothing and exits 1 when the plugin folder is out of date (for CI).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const v2 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const plugin = path.resolve(v2, '..', 'claude-plugin');
const check = process.argv.includes('--check');
const { version } = JSON.parse(fs.readFileSync(path.join(v2, 'package.json'), 'utf8'));

const want = new Map();
for (const dir of ['bin', 'src']) {
  for (const f of fs.readdirSync(path.join(v2, dir))) want.set(`${dir}/${f}`, fs.readFileSync(path.join(v2, dir, f), 'utf8'));
}
want.set('LICENSE', fs.readFileSync(path.join(v2, 'LICENSE'), 'utf8'));
// Node 20 reads these .js files as ES modules only with "type": "module". No dependencies, no lockfile.
want.set('package.json', JSON.stringify({ name: 'codehere-claude-plugin', version, private: true, type: 'module' }, null, 2) + '\n');
const manifest = JSON.parse(fs.readFileSync(path.join(plugin, '.claude-plugin/plugin.json'), 'utf8'));
want.set('.claude-plugin/plugin.json', JSON.stringify({ ...manifest, version }, null, 2) + '\n');

const stale = [];
for (const [rel, text] of want) {
  const file = path.join(plugin, rel);
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) continue;
  stale.push(rel);
  if (!check) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}
for (const dir of ['bin', 'src']) {
  const at = path.join(plugin, dir);
  for (const f of fs.existsSync(at) ? fs.readdirSync(at) : []) {
    if (want.has(`${dir}/${f}`)) continue;
    stale.push(`${dir}/${f} (not in v2)`);
    if (!check) fs.rmSync(path.join(at, f));
  }
}

if (check && stale.length) {
  console.error(`claude-plugin/ is out of date with v2 ${version}: ${stale.join(', ')}. Run: node v2/scripts/build-plugin.mjs`);
  process.exit(1);
}
console.log(stale.length ? `claude-plugin/ updated to v2 ${version}: ${stale.join(', ')}` : `claude-plugin/ matches v2 ${version}`);
