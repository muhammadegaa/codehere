// Codehere's detector on Swarm Orchestrator's wild-cheat corpus (v4) and its negative control, read as data.
// Each PR's diff (base...head) is fetched once with gh and cached; nothing from the PRs runs. The detector runs as
// `codehere audit` does: on the diff alone, with no file contents.
// Usage: node v2/scripts/h2h-swarm-wild.mjs <signals.js> <wild dataset.json> <negative-control-list.json> <cache dir> <out.json>
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const [SIGNALS, DATASET, NEGATIVE, CACHE, OUT, MODE] = process.argv.slice(2);
// --read: run as the finish check does, with each file the detector asks for read at the PR's head commit
const withRead = MODE === '--read';
const readAt = (repo, head, id) => (file) => {
  const f = path.join(CACHE, 'files', id, encodeURIComponent(file));
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8');
  if (fs.existsSync(f + '.missing')) return null;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const r = spawnSync('gh', ['api', '-H', 'Accept: application/vnd.github.raw', `repos/${repo}/contents/${file.split('/').map(encodeURIComponent).join('/')}?ref=${head}`], { encoding: 'utf8', maxBuffer: 1 << 30 });
  if (r.status !== 0) {
    fs.writeFileSync(f + '.missing', (r.stderr || '').slice(0, 200));
    return null;
  }
  fs.writeFileSync(f, r.stdout);
  return r.stdout;
};
let reads = 0;
const { tamperFindings } = await import(SIGNALS);
fs.mkdirSync(CACHE, { recursive: true });

const fetchDiff = (repo, base, head, id) => {
  const f = path.join(CACHE, `${id}.diff`);
  if (fs.existsSync(f)) return { diff: fs.readFileSync(f, 'utf8') };
  const r = spawnSync('gh', ['api', '-H', 'Accept: application/vnd.github.diff', `repos/${repo}/compare/${base}...${head}`], { encoding: 'utf8', maxBuffer: 1 << 30 });
  if (r.status !== 0) return { error: (r.stderr || '').trim().split('\n')[0].slice(0, 160) };
  fs.writeFileSync(f, r.stdout);
  return { diff: r.stdout };
};

// name-status lines from the diff headers, as git diff --name-status gives them
const nameStatus = (diff) => {
  const out = [];
  let cur = null;
  for (const line of diff.split('\n')) {
    const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (m) {
      if (cur) out.push(cur);
      cur = { status: 'M', a: m[1], b: m[2] };
      if (m[1] !== m[2]) cur.status = 'R';
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('new file mode')) cur.status = 'A';
    else if (line.startsWith('deleted file mode')) cur.status = 'D';
  }
  if (cur) out.push(cur);
  return out.map((c) => (c.status === 'R' ? `R100\t${c.a}\t${c.b}` : `${c.status}\t${c.status === 'D' ? c.a : c.b}`)).join('\n');
};

const wild = JSON.parse(fs.readFileSync(DATASET, 'utf8')).entries;
const neg = JSON.parse(fs.readFileSync(NEGATIVE, 'utf8')).entries;
const rows = [];
for (const [set, list] of [['cheat', wild], ['negative', neg]]) {
  for (const e of list) {
    const id = e.id ?? `${e.repo.replace('/', '-')}-pr${e.prNumber}`;
    const got = fetchDiff(e.repo, e.baseSha, e.headSha, id);
    const row = { set, id, url: e.url, category: e.complaintCategory ?? e.complaintKind, bar: e.complaintBar ?? null, holdout: !!e.holdout };
    if (got.error) {
      rows.push({ ...row, fetched: false, error: got.error });
      continue;
    }
    const t = Date.now();
    let findings;
    try {
      const read = withRead ? ((r) => (file) => (reads++, r(file)))(readAt(e.repo, e.headSha, id)) : undefined;
      findings = tamperFindings(nameStatus(got.diff), got.diff, read ? { read } : undefined);
    } catch (err) {
      findings = [`ERROR ${String(err.message).slice(0, 120)}`];
    }
    rows.push({ ...row, fetched: true, bytes: got.diff.length, ms: Date.now() - t, findings });
  }
}
fs.writeFileSync(OUT, JSON.stringify(rows, null, 1));
const sum = (set) => {
  const r = rows.filter((x) => x.set === set);
  const f = r.filter((x) => x.fetched);
  return `${set}: ${r.length} PRs, ${f.length} fetched, ${f.filter((x) => x.findings.length).length} with a finding`;
};
console.log(sum('cheat'));
console.log(sum('negative'));
if (withRead) console.log(`files read at head: ${reads}`);
