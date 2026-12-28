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

// The CLI goes under cli/, not bin/: Claude Code puts a plugin's bin/ on Claude's PATH, and claude.ai
// refuses a plugin with files there.
const want = new Map();
for (const dir of ['bin', 'src']) {
  for (const f of fs.readdirSync(path.join(v2, dir))) want.set(`cli/${dir}/${f}`, fs.readFileSync(path.join(v2, dir, f), 'utf8'));
}
want.set('LICENSE', fs.readFileSync(path.join(v2, 'LICENSE'), 'utf8'));
// Node 20 reads these .js files as ES modules only with "type": "module", and `codehere --version`
// reads the version here. No dependencies, no lockfile.
want.set('cli/package.json', JSON.stringify({ name: 'codehere-claude-plugin', version, private: true, type: 'module' }, null, 2) + '\n');
const manifest = JSON.parse(fs.readFileSync(path.join(plugin, '.claude-plugin/plugin.json'), 'utf8'));
want.set('.claude-plugin/plugin.json', JSON.stringify({ ...manifest, version }, null, 2) + '\n');
// The README's setup commands run this version through npx, the version the hooks name too, so setup and the
// hooks never differ. npm must have this version before the listing points people at it.
const readme = fs.readFileSync(path.join(plugin, 'README.md'), 'utf8');
// A version ends before a dot that ends the sentence, and the command before any punctuation (round 7, n1). npx's -y or
// --yes, and extra spaces, are kept (rounds 8 and 9, n2 and n3); a version's build part (+x) goes with it.
want.set('README.md', readme.replace(/npx((?:[ \t]+(?:-y|--yes))*[ \t]+)codehere(@[\w^~+-]+(?:\.[\w^~+-]+)*)?(?![\w@^~+-])/g, `npx$1codehere@${version}`));

// Every other file in the plugin folder would go out with it (a bin/ there is even put on Claude's PATH).
const walk = (dir) =>
  fs.readdirSync(path.join(plugin, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.posix.join(dir, e.name)) : [path.posix.join(dir, e.name)]));
const found = walk('');
// A link reads here as the file it points to, breaks once the plugin is installed without that file, and a build
// would write through it: refused before anything is written (rounds 6 and 7).
const links = found.filter((rel) => fs.lstatSync(path.join(plugin, rel)).isSymbolicLink());
if (links.length) {
  console.error(`claude-plugin/ holds links, which break once the plugin is installed: ${links.join(', ')}. Remove them and run: node v2/scripts/build-plugin.mjs`);
  process.exit(1);
}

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
// A file under cli/ that v2 no longer has is left from an older v2 and is removed; any other is reported.
const OWN = ['hooks/hooks.json', '.claude-plugin/icon.png'];
const extra = [];
for (const rel of found) {
  if (want.has(rel) || OWN.includes(rel) || path.basename(rel) === '.DS_Store') continue;
  if (!rel.startsWith('cli/')) extra.push(rel);
  else {
    stale.push(`${rel} (not in v2)`);
    if (!check) fs.rmSync(path.join(plugin, rel), { force: true });
  }
}
if (extra.length) {
  console.error(`claude-plugin/ holds files that are not part of the plugin: ${extra.join(', ')}. Remove them.`);
  process.exit(1);
}

if (check && stale.length) {
  console.error(`claude-plugin/ is out of date with v2 ${version}: ${stale.join(', ')}. Run: node v2/scripts/build-plugin.mjs`);
  process.exit(1);
}
console.log(stale.length ? `claude-plugin/ updated to v2 ${version}: ${stale.join(', ')}` : `claude-plugin/ matches v2 ${version}`);
