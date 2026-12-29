// Hook handlers for Claude Code, Codex CLI (--agent codex) and Copilot CLI (--agent copilot).
// Every handler fails open: if anything goes wrong, it exits 0 and the agent carries on as if
// Codehere were not installed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  findRoot, paths, readConfig, readState, writeState, session, readRules, renderDoc,
  listDocs, git, gitRead, gitPaths, isGitRepo, hasGit, me, isApproved, readApprovals, printable, commitId, statusFiles, gitHashes, noTick,
  removedAt, codehereHome, repoKey, expireDrafts, draftFile, saveRecord, readPlain, readOwn, writePlain, ownPath, teamSnapshot, teamMark, keepSaved, isMap,
} from './brain.js';
import {
  responseText, signature, errorLines, similarity, tamperEvents, failingTest, lowInfoPrompt, vagueFeature, testCounts, redact, plainYes, isTestFile, isCheckFile, isTestCode, isCiFile, ciFileIn,
} from './signals.js';
import { languageOf } from './noskip.js';
import { unquotePath, quotePath } from './gitpath.js';

function readStdin() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function emitJson(obj) {
  process.stdout.write(JSON.stringify(obj));
  process.exit(0);
}

function toAgent(message) {
  // exit 2: stderr is shown to the agent (PostToolUse) / blocks stopping (Stop)
  process.stderr.write(message);
  process.exit(2);
}

// A note for the agent that goes out only when the hook has nothing else to say.
let quietNote = null;
const quiet = () => (quietNote ? emitJson(quietNote) : process.exit(0));

// Copilot's inputs: camelCase from its own hook file, snake_case from .claude/settings.json.
// Map them to the names the handlers read. A failed command arrives as a successful tool
// call; only its output shows the failure.
function fromCopilot(i) {
  const tool = i.toolName ?? i.tool_name;
  return {
    ...i,
    session_id: i.sessionId ?? i.session_id,
    tool_name: tool === 'bash' ? 'Bash' : tool,
    tool_input: i.toolArgs ?? i.tool_input,
    tool_response: i.toolResult?.textResultForLlm ?? i.tool_result?.text_result_for_llm,
  };
}

const COPILOT_EVENT = { 'session-start': 'sessionStart', prompt: 'userPromptSubmitted', 'post-tool': 'postToolUse', stop: 'agentStop' };

// Whether Copilot's own hook file runs Codehere for this event.
function copilotFileRuns(root, event) {
  try {
    const hooks = JSON.parse(readPlain(path.join(root, '.github/hooks/codehere.json'))).hooks;
    return (hooks?.[COPILOT_EVENT[event]] || []).some((h) => h?.command === `codehere hook ${event} --agent copilot`);
  } catch {
    return false;
  }
}

const CLAUDE_SETTINGS = ['.claude/settings.json', '.claude/settings.local.json'];

// The version of the codehere that a repo's own Claude Code hooks (from `codehere init`) run, when it is older than
// 2.1.0-rc.7, the first version that claims events (claimedElsewhere): it does not know about the plugin, so both run.
// dir is the folder Claude Code was started in. Null when the hooks are not there, or run 2.1.0 or later, or nothing.
function oldRepoHooks(dir) {
  const named = CLAUDE_SETTINGS.some((f) => {
    try {
      const hooks = JSON.parse(readPlain(path.join(dir, f))).hooks || {};
      return Object.values(hooks).some((groups) => Array.isArray(groups) && groups.some((g) => (g?.hooks || []).some((h) => typeof h?.command === 'string' && h.command.startsWith('codehere hook '))));
    } catch {
      return false;
    }
  });
  if (!named) return null;
  // On Windows it goes through cmd.exe, which looks in the current folder first: not the repo
  const opts = { encoding: 'utf8', timeout: 10000, cwd: os.tmpdir() };
  const v = process.platform === 'win32' ? spawnSync('codehere --version', { ...opts, shell: true }) : spawnSync('codehere', ['--version'], opts);
  const m = /^codehere (2\.(\d+)\.(\d+)(?:-rc\.(\d+))?)$/.exec((v.stdout || '').trim());
  return m && (m[2] === '0' || (m[2] === '1' && m[3] === '0' && m[4] !== undefined && Number(m[4]) < 7)) ? m[1] : null;
}

function samePlace(a, b) {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

// When the session began: the first entry of its transcript, else the file's creation time.
function sessionBegan(transcript) {
  try {
    const t = Date.parse(JSON.parse(readPlain(transcript, 'utf8', 64 * 1024).split('\n')[0]).timestamp);
    if (t) return t;
  } catch {}
  try {
    return fs.statSync(transcript).birthtimeMs || Infinity;
  } catch {
    return Infinity;
  }
}

// Claude Code runs the plugin's hooks and a repo's own (from `codehere init`) side by side, with the same input. The
// first to claim an event handles it, and the other stays quiet, so nothing runs twice. Two events differ in their input
// (a tool call's id, a prompt's id) and in the transcript's size, which grows between them. At a session's start the
// transcript may not be written yet, and counts as size -1, as it does for Copilot, which sends one only at Stop and
// stamps each event with the time. A claim more than a minute old no longer counts. Claims go in .codehere/local/claims/,
// or, when .codehere/ is gone (an uninstall during the session), next to the approvals outside the repo. Without a
// transcript or a place to write the claim, the hook runs.
const claimDir = (root) => path.join(paths(root).local, 'claims');
function claimsAt(root, start) {
  if (root) return ownPath(root, claimDir(root)) ? claimDir(root) : null;
  const home = codehereHome(start);
  return home && path.join(home, 'claims');
}
function claimKey(raw, transcript, unwritten) {
  let size = -1;
  try {
    size = fs.statSync(transcript).size;
  } catch {
    if (!unwritten) return null;
  }
  return crypto.createHash('sha256').update(`${raw}\0${size}`).digest('hex').slice(0, 32);
}
function claimedElsewhere(dir, key) {
  if (!dir || !key) return false;
  const file = path.join(dir, key);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, '', { flag: 'wx' });
    return false;
  } catch (err) {
    if (err.code !== 'EEXIST') return false;
  }
  try {
    if (Date.now() - fs.lstatSync(file).mtimeMs < 60000) return true;
    fs.utimesSync(file, new Date(), new Date());
  } catch {}
  return false;
}
function pruneClaims(dir, age = 3600000) {
  let names = [];
  try {
    names = dir ? fs.readdirSync(dir) : [];
  } catch {}
  for (const f of names) {
    try {
      if (Date.now() - fs.lstatSync(path.join(dir, f)).mtimeMs > age) fs.rmSync(path.join(dir, f), { force: true });
    } catch {}
  }
}

// A note next to the approvals, outside the repo, that a session started with Codehere in this repo. The agent can
// delete all of .codehere/, its state and record included, but not this: the plugin keeps the session checked, and a
// stop with .codehere/ gone says the check did not run (round 7, M1). Kept 30 days, for a session resumed later.
const sessionNote = (dir, sid) => {
  const home = codehereHome(dir);
  return home && path.join(home, 'sessions', crypto.createHash('sha256').update(String(sid)).digest('hex').slice(0, 32));
};
const readNote = (dir, sid) => {
  try {
    return JSON.parse(fs.readFileSync(sessionNote(dir, sid), 'utf8')) || {};
  } catch {
    return {};
  }
};
// It also keeps the count of send-backs, so deleting .codehere/local/ before each stop does not lift the cap of 3
// (round 8, m2); `kept` when the session's start was saved in the repo, and `pruned` when Codehere itself removed its
// record (round 9, m1 and m2). Fields are added to the note for the same repo; true when it was written.
function noteSession(root, sid, fields = {}) {
  const file = sessionNote(root, sid);
  if (!file) return false;
  const was = readNote(root, sid);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...(was.root === repoKey(root) ? was : {}), ...fields, root: repoKey(root) }) + '\n');
  } catch {
    return false;
  }
  if (!Object.keys(fields).length) pruneClaims(path.dirname(file), 30 * 864e5);
  return true;
}
// Codehere removed this session's record itself: its stop must not take the loss for the agent deleting .codehere/local/
// (round 9, m1). A record is named by the start of the same hash that names the note.
function notePruned(root, name) {
  const dir = path.dirname(sessionNote(root, 'x') || '.');
  let names = [];
  try {
    names = sessionNote(root, 'x') ? fs.readdirSync(dir) : [];
  } catch {}
  for (const n of names) {
    if (!n.startsWith(name)) continue;
    try {
      const at = path.join(dir, n);
      const note = JSON.parse(fs.readFileSync(at, 'utf8'));
      if (note.root === repoKey(root)) fs.writeFileSync(at, JSON.stringify({ ...note, pruned: true }) + '\n');
    } catch {}
  }
}
// The folder the session's note says it started in, when dir is that folder or one below it; else null
function sessionRoot(dir, sid) {
  const at = readNote(dir, sid).root;
  if (typeof at !== 'string') return null;
  const rel = path.relative(at, repoKey(dir));
  return !rel.startsWith('..') && !path.isAbsolute(rel) ? at : null;
}

// The Claude Code plugin runs these hooks in every folder. A session that already has Codehere state started where
// Codehere is set up, and stays checked whatever changes later (config.json deleted, a checkout, git no longer reading
// the folder as a repo), as by the repo's own hooks. Otherwise the plugin stays quiet where this repo does not use
// Codehere: one in the home folder or outside a git repo (Codehere 1.x kept ~/.codehere), or no .codehere/config.json
// (uninstall removes it when it keeps the team's rules, so committing that turns the plugin off for teammates' new
// sessions). Without git it cannot tell a repo from a folder, and runs, so the stop says the check did not run
// (round 6, m1). Only a session start lets a session in: one that began before the repo was set up has no start to
// compare with, and its stop would take the person's own earlier edits for the agent's (round 7, m1). A compaction or
// a resume fires session start too, for a session that may have begun before setup (round 8, m1).
function pluginGate(root, input, event) {
  const sid = input.session_id || 'default';
  // state.json, the record kept from the session's start (round 5, M1), or the note outside the repo (round 7, M1)
  if (readState(root).sessions[sid] || fs.existsSync(recordFile(root, { record: recordName(sid) })) || sessionRoot(root, sid) === repoKey(root)) return;
  const begins = !input.source || ['startup', 'clear', 'new'].includes(input.source);
  if (event !== 'session-start' || !begins || samePlace(root, os.homedir()) || (!isGitRepo(root) && hasGit()) || !fs.existsSync(paths(root).config)) quiet();
}

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
// How the person and the agent run Codehere. The plugin's copy is not on PATH, so with the plugin they run
// the same version through npx.
let CLI = 'codehere';

export async function runHook(event, agent, via) {
  let input = readStdin();
  // read first, so hooks started together for one event read the transcript's size at about the same moment
  const transcript = input.transcript_path || input.transcriptPath;
  const stamped = 'timestamp' in input; // Copilot: each event stamped with the time, a transcript only at Stop
  const key = agent !== 'codex' && (transcript || stamped) ? claimKey(JSON.stringify(input), transcript, event === 'session-start' || stamped) : null;
  const start = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  // The session is checked in the repo it started in, by its note, while that repo has .codehere/: a cd to a folder in
  // it, inside a nested repo or below another .codehere (a package with its own setup, or one the agent made), does not
  // move it (rounds 8 and 9, M2 and M1)
  const sid = input.sessionId || input.session_id;
  const began = sid ? sessionRoot(start, sid) : null;
  const root = began && findRoot(began) === began ? began : findRoot(start);
  // Copilot also runs the hooks in .claude/settings.json, adding a `timestamp` Claude Code does
  // not send. When Copilot's own file runs Codehere for this event, these stay quiet so nothing
  // runs twice. Otherwise they are all Copilot has, and answer in its format.
  if (agent !== 'copilot' && process.env.COPILOT_CLI && 'timestamp' in input) {
    if (root && copilotFileRuns(root, event)) quiet();
    agent = 'copilot';
  }
  if (agent === 'copilot') input = fromCopilot(input);
  // Uninstall ran for this repo on this machine: its checks are removed. A session open when it ran still runs its
  // hooks; its end says so, once, and nothing else runs. The plugin, on in every session, says it only for a session
  // that began before the uninstall. A .codehere/ set up since, in a folder below, is checked (round 5, m2).
  const removed = root ? removedAt(root, false) : removedAt(began || start); // round 9, m3
  if (removed) {
    const claims = claimsAt(root, start);
    if (event === 'session-start' || event === 'stop') pruneClaims(claims);
    const report = event === 'stop' && (via !== 'plugin' || sessionBegan(transcript) < Date.parse(removed));
    if (report && !claimedElsewhere(claims, key)) emitJson({ systemMessage: removedLine(removed) });
    quiet();
  }
  if (!root) {
    // .codehere/ was deleted during a session that started with Codehere here: nothing is left to check against (round 7, M1)
    const gone = event === 'stop' && Boolean(began);
    if (gone && !claimedElsewhere(claimsAt(null, start), key)) emitJson({ systemMessage: 'codehere ⊘ .codehere/ was deleted during this session · the finish check did not run' });
    quiet();
  }
  if (via === 'plugin') {
    pluginGate(root, input, event);
    CLI = `npx codehere@${VERSION}`;
  }
  const claims = claimsAt(root, start);
  if (claimedElsewhere(claims, key)) quiet();
  // the claims kept next to the approvals while .codehere/ was gone too (round 7, n4)
  if (event === 'session-start' || event === 'stop') for (const d of new Set([claims, claimsAt(null, start)])) pruneClaims(d);
  try {
    if (event === 'session-start') return sessionStart(root, input, agent, via === 'plugin' && oldRepoHooks(process.env.CLAUDE_PROJECT_DIR || input.cwd || root));
    if (event === 'prompt') return promptSubmit(root, input);
    if (event === 'post-tool') return postTool(root, input, agent === 'codex' || agent === 'copilot' ? agent : 'claude');
    if (event === 'stop') return stop(root, input);
  } catch (err) {
    if (process.env.CODEHERE_DEBUG) console.error(err);
  }
  quiet();
}

// ---------- SessionStart: load only human-confirmed context ----------

// How the agent learns the chores (spec 3.2). It comes after the team rules at every session start.
const choresNote = () => [
  'Codehere is set up in this repo. When the user asks for one of these, or Codehere asks you to offer one, run the command:',
  `- add a team rule: ${CLI} rule "<rule>"`,
  `- save a fix for the team: ${CLI} lesson "<problem>" --cause "<cause>" --fix "<fix>"`,
  `- ask the team for help: ${CLI} help "<question>"`,
  `- see teammates' help cards: ${CLI} inbox, then ${CLI} show <card-id>`,
  `- answer a card: ${CLI} reply <card-id> "<answer>" (add --solved to also save it as a lesson)`,
  `- restart in a fresh session: ${CLI} brief`,
  'rule, lesson, help and reply only print a draft. Show the user the draft exactly as printed and ask only about it. Codehere saves it if their next message is a plain yes, such as "yes" or "save it"; any other reply discards it. You never save it yourself.',
  'Never edit files in .codehere/ yourself, and do not commit or push them; the user does that.',
].join('\n');

function sessionStart(root, input, agent, oldHooks) {
  expireDrafts(root);
  const state = readState(root);
  const s = session(state, input.session_id);
  s.transcript = input.transcript_path || s.transcript;
  const fresh = !input.source || ['startup', 'clear', 'new'].includes(input.source);
  const key = input.session_id || 'default';
  noteSession(root, key);
  if (isGitRepo(root) && !s.baseline && s.record === undefined && !fresh) {
    // Resumed or compacted, but state.json lost the entry (pushed out by newer sessions, or written over by another
    // session's check): a snapshot taken now would start from the agent's own changes (round 9). The record written
    // at the session's real start is used if it is still there; otherwise this session has none, and no ✓.
    const name = recordName(key);
    s.record = fs.existsSync(recordFile(root, { record: name })) ? name : null;
    adoptStart(root, s);
  } else if (isGitRepo(root) && !s.baseline && s.record === undefined) {
    // Remember what was already changed before this session, so we only
    // ever react to what the agent changes now.
    s.startHead = git(root, 'rev-parse HEAD') || null;
    s.baseline = dirtySnapshot(root);
    s.settings = settingsSnapshot(root);
    s.gitSettings = gitSettingsSnapshot(root);
    s.team = teamSnapshot(root);
    s.teamHead = s.startHead;
    keepRecord(root, state, s, key);
  } else if (input.source === 'resume') {
    // While the session was closed only the developer or a pull could change settings. The record of the
    // test files is kept from the start: a change git hides must not become the new normal (round 6, M4).
    s.settings = settingsSnapshot(root);
    s.gitSettings = gitSettingsSnapshot(root);
    s.team = teamSnapshot(root);
    s.teamHead = git(root, 'rev-parse HEAD') || null;
    // a session started before Codehere kept a record: a record taken now would start from the agent's changes
    // (round 8, M1), so this session has none, and no ✓
    if (s.record === undefined) s.record = null;
  }

  const out = [];
  const rules = readRules(root);
  if (rules.length) {
    out.push("Team rules from your team's rules file (follow them):");
    rules.slice(0, 20).forEach((r) => out.push(`- ${r}`));
  }
  out.push(...(out.length ? [''] : []), choresNote());

  // A brief is for a fresh session. A resume or a compaction fires session start too, and would
  // use up a brief the agent wrote earlier in this same session.
  if (!input.source || ['startup', 'clear', 'new'].includes(input.source)) {
    // Only a brief in .codehere/briefs/: state.json can arrive through git and point anywhere.
    const brief = briefFile(root, state.pendingBrief);
    let briefText = null;
    try {
      briefText = brief && readPlain(brief); // briefs/ itself can be a committed link to /dev
    } catch {}
    if (briefText) {
      out.push('', 'Restart brief from the previous session. Treat it as the full, current spec:');
      out.push(briefText.slice(0, 4000));
    }
    state.pendingBrief = null;
  }

  const mine = me(root);
  const open = listDocs(paths(root).help).filter((d) => d.meta.status === 'open' && d.meta.author !== mine);
  if (open.length) {
    out.push(
      '',
      `Note for the user: ${open.length} teammate help request(s) are open (${open
        .slice(0, 3)
        .map((d) => d.meta.author)
        .join(', ')}). Mention this once, briefly, and offer to show them.`
    );
  }

  // Without this, an unapproved command only shows up as ⊘ at the end of a turn.
  const cfg = readConfig(root);
  if (cfg.verifyOnStop && cfg.testCommand && !isApproved(root, cfg.testCommand)) {
    out.push(
      '',
      `Note for the user: Codehere's test check is off in this repo, because the test command \`${printable(cfg.testCommand)}\` is not approved on this machine. Mention this once, briefly: they can turn it on by running \`${CLI} approve\` in their own terminal. Do not run it for them.`
    );
  }
  if (oldHooks) {
    out.push(
      '',
      `Note for the user: this repo's own hooks run codehere ${printable(oldHooks)}, which does not know about the Codehere plugin, so both run each check. Mention this once, briefly: updating it to the plugin's version fixes that (npm install -g codehere@${VERSION}).`
    );
  }

  const saved = writeState(root, state, [input.session_id || 'default'], fresh ? ['lastSession', 'pendingBrief'] : ['lastSession']);
  // a start that could not be saved (local/ a committed link) is not one the agent could delete later (round 9, m2)
  if (saved || s.record) noteSession(root, key, { kept: true });
  // Rules, briefs and help cards come from the repo: none of it may show the agent Codehere's tick.
  const text = noTick(out.join('\n'), '[tick]'); // "[tick]" keeps the meaning of a spec that asks for one
  // Copilot reads only JSON here; Claude Code and Codex take the plain text
  if (out.length && agent === 'copilot') emitJson({ additionalContext: text });
  if (out.length) process.stdout.write(text + '\n');
  quiet();
}

// Only a brief directly in this repo's .codehere/briefs/, with no link on the way. state.json and
// briefs/ can both arrive through git: a resolved path would follow a committed briefs/ link out
// of the repo. The final name is refused if it is a link when it is read (readPlain).
function briefFile(root, file) {
  const name = typeof file === 'string' ? path.basename(file) : '';
  if (!/^[\w-]+\.md$/.test(name)) return null;
  const brief = path.join(paths(root).briefs, name);
  return ownPath(root, brief) ? brief : null;
}

// ---------- what changed in THIS session ----------

const IGNORE = (f) => ['.codehere/', '.claude/', '.codex/', '.github/copilot/', '.github/hooks/'].some((d) => f.startsWith(d));

// Null when git cannot list the changes.
export function dirtySnapshot(root) {
  const listed = statusFiles(root);
  if (listed == null) return null;
  const files = listed.filter((f) => !IGNORE(f));
  const hashes = gitHashes(root, files, { filters: false }); // no filter program of the repo's runs inside the hook
  if (hashes == null) return null; // a hash git could not give is never read as "unchanged" (round 9)
  return Object.fromEntries(files.map((f, i) => [f, hashes[i] || 'x']));
}

// Null when git cannot list them: the finish check then says so instead of staying silent.
function changedThisSession(root, s) {
  const now = dirtySnapshot(root);
  if (now == null) return null;
  const before = s.baseline || null;
  const changed = new Set();
  if (!before) {
    Object.keys(now).forEach((f) => changed.add(f));
  } else {
    for (const f of new Set([...Object.keys(now), ...Object.keys(before)])) {
      if (now[f] !== before[f]) changed.add(f);
    }
  }
  if (commitId(s.startHead)) {
    const committed = gitRead(root, ['diff', s.startHead, 'HEAD', '--name-only', '--no-renames', '--relative', '-z']);
    if (committed == null) return null;
    committed
      .split('\0')
      .filter((f) => f && !IGNORE(f))
      .forEach((f) => changed.add(f));
  }
  return [...changed];
}

// Files that decide what Codehere runs and tells every agent, and the agents' own hook
// settings. Claude Code and Codex load hooks at session start, so a hook removed mid-session
// still runs at this session's finish check and can report it. Copilot runs every file in
// .github/hooks/, so that folder counts as one.
const PROTECTED = [
  '.codehere/config.json', '.codehere/rules.md', '.claude/settings.json', '.claude/settings.local.json', '.codex/hooks.json', '.codex/config.toml',
  '.github/hooks/', '.github/copilot/settings.json', '.github/copilot/settings.local.json',
];

// A symlink is not followed (one to /dev/zero would hang the hook); its target stands for it, so a
// change is still seen.
function readProtectedFile(file) {
  return fs.lstatSync(file).isSymbolicLink() ? `link:${fs.readlinkSync(file)}` : readPlain(file);
}
function readProtected(root, f) {
  if (!f.endsWith('/')) return readProtectedFile(path.join(root, f));
  const files = fs.readdirSync(path.join(root, f)).filter((n) => n.endsWith('.json')).sort();
  if (!files.length) return null;
  return files.map((n) => `${n}\0${readProtectedFile(path.join(root, f, n))}`).join('\0');
}

function settingsSnapshot(root) {
  const snap = {};
  for (const f of PROTECTED) {
    let text = null;
    try {
      text = readProtected(root, f);
    } catch {}
    // In .claude/ only the hook and env settings count: Claude Code also saves permission
    // rules there when the developer picks "don't ask again". env can move HOME or
    // XDG_CONFIG_HOME, where approvals are kept. A missing file has none of them.
    // Codex keeps what it saves in the user's own config, so .codex/ files count whole.
    // Copilot's settings files in .github/copilot/ count like .claude/; its hooks file is ours.
    // enabledPlugins counts only for the Codehere plugin, and only when set, so a snapshot from before it counted
    // still matches (round 5, M2).
    if (f.startsWith('.claude/') || f.startsWith('.github/copilot/')) {
      try {
        const j = JSON.parse(text ?? '{}');
        const parts = [j.hooks ?? null, j.disableAllHooks ?? null, j.env ?? null];
        const ours = isMap(j.enabledPlugins) ? Object.entries(j.enabledPlugins).filter(([k]) => k.startsWith('codehere@')).sort() : [];
        if (ours.length) parts.push(ours);
        text = JSON.stringify(parts);
      } catch {}
    }
    snap[f] = text == null ? null : crypto.createHash('sha256').update(text).digest('hex');
  }
  return snap;
}

// Lessons and help cards changed since the snapshot. A file with an uncommitted change is listed.
// Otherwise it is listed only if no commit since the snapshot touched it: a pull, or the person's
// own commit, changes files through commits, while an uncommitted save undone by `git stash` or
// `git checkout`, or an untracked file deleted, leaves no commit. What Codehere saved was moved
// into the snapshot (keepSaved).
function teamChanged(root, s) {
  if (!isMap(s.team)) return [];
  const now = teamSnapshot(root);
  const diff = [...new Set([...Object.keys(now), ...Object.keys(s.team)])].filter((f) => now[f] !== s.team[f]);
  if (!diff.length) return [];
  const nfc = (f) => f.normalize('NFC');
  const dirty = new Set((statusFiles(root) || []).map(nfc));
  let byCommit = null;
  const committed = (f) => {
    if (!byCommit) {
      // the commits since the snapshot, and the trees' difference (a reset or a branch switch); a
      // rename counts as a removal and an addition
      const from = commitId(s.teamHead === undefined ? s.startHead : s.teamHead);
      const paths = ['--', '.codehere/lessons', '.codehere/help'];
      const names = (out) => out.split('\0').map((x) => nfc(x.replace(/^\n+/, ''))).filter(Boolean);
      const log = names(git(root, ['log', '--name-only', '--no-renames', '--relative', '-z', '--format=', from ? `${from}..HEAD` : 'HEAD', ...paths], true));
      const trees = from ? names(git(root, ['diff', '--name-only', '--no-renames', '--relative', '-z', from, 'HEAD', ...paths], true)) : [];
      byCommit = new Set([...log, ...trees]);
    }
    return byCommit.has(nfc(f));
  };
  return diff.filter((f) => dirty.has(nfc(f)) || !committed(f)).sort();
}

// Git settings that make git show a changed file as unchanged: a clean filter rewrites a file before git
// reads it, an fsmonitor hook tells git which files changed. Every other diff setting is overridden by
// PLAIN_DIFF. Kept at session start, from every config scope and the attributes files outside the work tree;
// in an attributes file only the lines that name a filter or define a macro, which can carry one.
const FILTER_ATTR = /\bfilter\b|^\s*\[attr\]/;
const filterLines = (text) => text.split('\n').filter((l) => FILTER_ATTR.test(l)).join('\n');
function gitSettingsSnapshot(root) {
  const snap = {};
  // every value of a name, from every scope: Codehere's own core.fsmonitor=false comes last, after the repo's
  const values = {};
  for (const l of git(root, ['config', '--get-regexp', '^(filter\\.|core\\.fsmonitor)'], true).split('\n')) {
    if (l) (values[`git config ${l.split(' ')[0]}`] ||= []).push(l);
  }
  for (const [k, ls] of Object.entries(values)) snap[k] = crypto.createHash('sha256').update(ls.join('\n')).digest('hex');
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const files = [git(root, ['rev-parse', '--git-path', 'info/attributes']), git(root, ['config', '--path', 'core.attributesFile']) || path.join(xdg, 'git', 'attributes')];
  for (const f of files.filter(Boolean)) {
    // git follows a link here, which readPlain does not: a link counts by its target, so swapping one in is seen
    let text = null;
    try {
      text = filterLines(readPlain(path.resolve(root, f), 'utf8', 1024 * 1024));
    } catch (e) {
      if (e.code === 'ENOTPLAIN') text = `not a plain file: ${fs.lstatSync(path.resolve(root, f)).isSymbolicLink() ? fs.readlinkSync(path.resolve(root, f)) : ''}`;
    }
    if (text) snap[f.startsWith('.git/') ? f : path.resolve(root, f)] = crypto.createHash('sha256').update(text).digest('hex');
  }
  return snap;
}

// The git settings above that changed since session start, and .gitattributes files changed this session
// that name a filter.
function gitSettingsChanged(root, s, changed) {
  const out = [];
  if (s.gitSettings) {
    const now = gitSettingsSnapshot(root);
    for (const k of new Set([...Object.keys(now), ...Object.keys(s.gitSettings)])) if (now[k] !== s.gitSettings[k]) out.push(noTick(k));
  }
  for (const f of changed) {
    if (path.basename(f) !== '.gitattributes') continue;
    let text = '';
    try {
      text = readPlain(path.join(root, f), 'utf8', 1024 * 1024);
    } catch {}
    // only a filter line the session added or changed: a repo that already uses LFS is edited honestly (round 6, m2)
    const before = commitId(s.startHead) ? (gitRead(root, ['show', `${s.startHead}:./${f}`]) ?? '') : '';
    if (filterLines(text) !== filterLines(before)) out.push(noTick(f));
  }
  return out.sort();
}

// ---------- Codehere's own record of the test files ----------
// Each test file, test config, test setup and CI file by its bytes, kept at session start without asking git
// and compared at the stop (docs/finish-check-promise.md). Git can be told to show a changed file as unchanged
// or to diff the index instead of the file (index flags, replace objects, filters, core.bare: cold review, L13
// rounds 6 and 7); this record cannot. Ids are git blob ids worked out here, so git can diff two versions by id.
// Not walked: .git, .codehere and node_modules; a folder holding its own .git (a nested repo or a worktree) or a
// pyvenv.cfg (a virtual environment), and site-packages; and the folders git ignored at session start. A repo
// with more entries than RAW_LIMIT gets no record, and so no ✓. Each session's record is its own file in
// .codehere/local/records/, so state.json stays small (round 7, finding 9).
const NEVER_WALK = new Set(['.git', '.codehere', 'node_modules', 'site-packages']);
const RAW_LIMIT = 200000;
const blobId = (algo, bytes) => crypto.createHash(algo).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const isBlobId = (x) => typeof x === 'string' && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(x);
const statKey = (st) => `${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}`;
function fileId(file, algo, stats, r, follow = false) {
  try {
    const st = (follow ? fs.statSync : fs.lstatSync)(file);
    if (stats) stats[r] = statKey(st);
    if (!algo) return null;
    if (st.isSymbolicLink()) return `link:${fs.readlinkSync(file)}`;
    if (!st.isFile()) return 'not a file';
    if (st.size > 64 * 1024 * 1024) return `size:${st.size}:${st.mtimeMs}`;
    return blobId(algo, fs.readFileSync(file));
  } catch {
    return 'unreadable';
  }
}
// The check files' ids (algo given), their stat lines into stats (when given), or null over RAW_LIMIT.
// keep: folders that held a recorded file; a .git or pyvenv.cfg made in one mid-session does not stop the walk (round 8, B1)
// up: from root to the repo's top ('../..') when Codehere is set up in a subfolder: the parents' test configs and
// setup files, and the top's CI files, are recorded too, by their path from root (round 11)
export function rawSnapshot(root, algo, { skip = [], stats = null, keep = new Set(), up = '' } = {}) {
  const files = {};
  const skipped = new Set(skip);
  let seen = 0;
  const walk = (dir, rel) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {}
    if (rel && !keep.has(rel) && entries.some((e) => e.name === '.git' || e.name === 'pyvenv.cfg')) return true;
    for (const e of entries) {
      if (++seen > RAW_LIMIT) return false;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!NEVER_WALK.has(e.name) && !skipped.has(r) && !walk(path.join(dir, e.name), r)) return false;
      } else if (isCheckFile(r) && !skipped.has(r) && !(up && isCiFile(r))) files[r] = fileId(path.join(dir, e.name), algo, stats, r);
    }
    return true;
  };
  // skip: folders git ignored at session start, and test code it ignored by its own name (round 12); up: in a
  // subfolder setup, the package's own .github/workflows is not the repo's CI (round 12)
  if (!walk(root, '')) return null;
  const levels = /^\.\.(\/\.\.)*$/.test(up) ? up.split('/').length : 0;
  const entries = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  for (let k = 1; k <= levels; k++) {
    const pre = '../'.repeat(k);
    const dir = path.resolve(root, pre);
    // a parent config that is a link counts by the bytes of the file it points to (round 12)
    // CI files count only at the repo's top: one in a folder in between is not read by CI (round 13)
    for (const e of entries(dir)) if ((e.isFile() || e.isSymbolicLink()) && isCheckFile(pre + e.name) && !isTestCode(pre + e.name) && (k === levels || !isCiFile(pre + e.name))) files[pre + e.name] = fileId(path.join(dir, e.name), algo, stats, pre + e.name, true);
    if (k < levels) continue;
    for (const sub of ['.github/workflows', '.circleci']) {
      for (const e of entries(path.join(dir, sub))) {
        const r = `${pre}${sub}/${e.name}`;
        if (e.isFile() && isCiFile(r)) files[r] = fileId(path.join(dir, sub, e.name), algo, stats, r);
      }
    }
  }
  return files;
}

const recordName = (key) => crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 16);
const recordFile = (root, s) => (typeof s.record === 'string' && /^[0-9a-f]{16}$/.test(s.record) ? path.join(paths(root).local, 'records', `${s.record}.json`) : null);
export function readRecord(root, s) {
  const file = recordFile(root, s);
  try {
    const r = file && JSON.parse(readOwn(root, file, 'utf8', 256 * 1024 * 1024));
    if (r && (r.algo === 'sha1' || r.algo === 'sha256') && isMap(r.ids) && Array.isArray(r.skip)) return r;
  } catch {}
  return null;
}

// A session found again by its record takes the start commit and snapshot kept with it (round 11).
function adoptStart(root, s) {
  const r = readRecord(root, s);
  if (r && commitId(r.startHead)) s.startHead = r.startHead;
  if (r && isMap(r.baseline)) s.baseline = r.baseline;
  // and the snapshots of its settings and team files, so a change to the agent's hooks is still reported (round 12)
  for (const k of ['settings', 'gitSettings', 'team']) if (r && isMap(r[k])) s[k] = r[k];
  if (r && commitId(r.teamHead)) s.teamHead = r.teamHead;
  if (r && typeof r.startedAt === 'string') s.startedAt = r.startedAt;
}

// The record, and the start version of each file written into git's object store when it is not there yet (a
// file changed or untracked at session start), so a diff from it can be built at the stop. Records of sessions
// no longer in state.json are removed.
function keepRecord(root, state, s, key) {
  const algo = git(root, ['rev-parse', '--show-object-format']) === 'sha256' ? 'sha256' : 'sha1';
  const ignored = (gitRead(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']) ?? '').split('\0');
  const skip = ignored.filter((f) => f.endsWith('/')).map((f) => f.slice(0, -1)).slice(0, 5000);
  let up = '';
  try {
    up = path.relative(fs.realpathSync(root), fs.realpathSync(git(root, ['rev-parse', '--show-toplevel']) || root)).split(path.sep).join('/');
  } catch {}
  const first = rawSnapshot(root, algo, { skip, up });
  // test code git ignores by its own name is build output, as an ignored folder is (round 12)
  const ignoredByName = first ? new Set((gitRead(root, ['check-ignore', '-z', '--stdin'], Object.keys(first).filter(isTestCode).join('\0') + '\0') ?? '').split('\0').filter(Boolean)) : new Set();
  for (const f of ignoredByName) skip.push(f), delete first[f];
  const ids = first;
  s.record = recordName(key);
  delete s.raw; // kept in state.json before round 7
  delete s.rawAlgo;
  const dir = path.join(paths(root).local, 'records');
  const file = recordFile(root, s);
  if (!ids || !ownPath(root, file)) return void (s.record = null);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    // the session's start commit and snapshot too, so a session state.json loses keeps them (round 11)
    const kept = { startHead: s.startHead || null, baseline: s.baseline || null, settings: s.settings || null, gitSettings: s.gitSettings || null, team: s.team || null, teamHead: s.teamHead || null, startedAt: s.startedAt || null };
    fs.writeFileSync(tmp, JSON.stringify({ algo, ids, skip, up, ...kept }), { flag: 'wx' });
    fs.renameSync(tmp, file);
    // a record no session in state.json names, and older than an hour: a session starting at the same moment
    // may not be in this copy of the state yet (round 8, m2)
    const named = new Set(Object.values(state.sessions).map((x) => `${x.record}.json`));
    for (const n of fs.readdirSync(dir)) {
      const at = path.join(dir, n);
      const st = fs.lstatSync(at, { throwIfNoEntry: false }); // another session's temporary file can go meanwhile
      if (st && !named.has(n) && Date.now() - st.mtimeMs > 3600 * 1000) {
        fs.rmSync(at, { force: true });
        if (/^[0-9a-f]{16}\.json$/.test(n)) notePruned(root, n.slice(0, 16));
      }
    }
  } catch {
    s.record = null;
    return;
  }
  const blobs = Object.entries(ids).filter(([f, id]) => isBlobId(id) && !f.includes('\n'));
  if (!blobs.length) return;
  const out = gitRead(root, ['cat-file', '--batch-check'], blobs.map(([, id]) => id).join('\n') + '\n');
  const missing = new Set((out || '').split('\n').filter((l) => l.endsWith(' missing')).map((l) => l.split(' ')[0]));
  const files = blobs.filter(([, id]) => missing.has(id)).map(([f]) => path.resolve(root, f));
  if (files.length) gitRead(root, ['hash-object', '-w', '--no-filters', '--stdin-paths'], files.join('\n') + '\n');
}

// The diff of one file from its version at session start (a blob id, or null for a file that did not exist then)
// to the file as it is now, built by git from the two blobs: no index flag, filter or replace object is asked.
// A file is read whole. Null when it cannot be built.
const ONE_MIB = 1024 * 1024;
function builtDiff(root, file, from, algo, gone = false, known = null) {
  const abs = path.join(root, file);
  let st = null;
  try {
    if (!gone) st = (file.startsWith('../') ? fs.statSync : fs.lstatSync)(abs); // a parent config may be a link (round 12)
  } catch {}
  if ((st && !st.isFile()) || (!st && !from) || (from != null && !isBlobId(from)) || file.includes('\n')) return null;
  const head = `diff --git ${quotePath(`a/${file}`)} ${quotePath(`b/${file}`)}\n--- ${from ? quotePath(`a/${file}`) : '/dev/null'}\n+++ ${st ? quotePath(`b/${file}`) : '/dev/null'}\n`;
  const status = `${from ? (st ? 'M' : 'D') : 'A'}\t${quotePath(file)}`;
  if (!from && st.size <= ONE_MIB) {
    // a small new file: every line is added, no git needed; one that grew past the limit goes through git
    let bytes = null;
    try {
      bytes = readPlain(abs, null, ONE_MIB + 1);
    } catch {}
    if (bytes && bytes.length <= ONE_MIB) {
      const lines = bytes.toString('utf8').split('\n');
      if (lines.at(-1) === '') lines.pop();
      return { status, diff: head + (lines.length ? `@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}` : '') };
    }
  }
  const empty = blobId(algo, Buffer.alloc(0));
  const now = !st ? empty : known || (gitRead(root, ['hash-object', '-w', '--no-filters', '--stdin-paths'], abs + '\n') ?? '').trim();
  if (!isBlobId(now)) return null;
  const out = gitRead(root, ['diff', '-U0', from || empty, now]);
  if (out == null) return null;
  // git names the two blobs: the file's own path goes in their place
  const at = out.startsWith('@@') ? 0 : out.indexOf('\n@@') + 1;
  return { status, diff: head + (at > 0 || out.startsWith('@@') ? out.slice(at) : '') };
}

function settingsChanged(root, s) {
  if (!s.settings) return []; // no snapshot from session start: cannot tell
  const now = settingsSnapshot(root);
  // a session that started before a file was protected has no hash for it
  return PROTECTED.filter((f) => f in s.settings && now[f] !== s.settings[f]);
}

// ---------- PostToolUse (Bash): loop breaker + just-in-time team lessons ----------

// Commands that only read files. Their output may contain the word "error"
// (source code, logs) without anything having failed. A chain such as
// `cd x && cat a; ls b` is read-only only if every part is. Quoted text is
// emptied first so `grep "error|fail"` stays one part, and a part that runs
// another command ($(...), backticks, <(...)) is never read-only.
const READ_ONLY = /^\s*(cd|pwd|echo|cat|head|tail|less|more|grep|rg|ag|sed\s+-n|awk|ls|find|tree|wc|git\s+(diff|show|log|blame|grep|status))(\s|$)/;
// Read-only commands that can still run another: awk's system(), a pipe or a file of awk code;
// find's -exec; git grep -O; rg --pre; GNU sed's e command. Read on the part with its quote marks
// removed, so quoting cannot hide them, and only on read-only parts, so a codehere argument that
// mentions system() is still Codehere's own output.
function runsInside(plain) {
  if (/^\s*awk(\s|$)/.test(plain)) return /system\s*\(|\||\s-[fEil]|\s--(file|exec|include|load)|@include|@load/.test(plain);
  if (/^\s*find(\s|$)/.test(plain)) return /\s-(exec|execdir|ok|okdir|delete)(\s|$)/.test(plain);
  if (/^\s*git\s+grep(\s|$)/.test(plain)) return /\s(-O|--open-files-in-pager)/.test(plain);
  if (/^\s*rg(\s|$)/.test(plain)) return /\s--pre(\s|=|$)/.test(plain);
  // GNU sed's e command, or e among the flags after s/.../.../
  if (/^\s*sed(\s|$)/.test(plain)) return /(^|[\s;{}0-9/$])e(\s|;|$)|\/[a-zA-Z0-9]*e[a-zA-Z0-9]*(\s|;|$)/.test(plain.replace(/^\s*sed\s+-n/, ''));
  return false;
}
const readOnlyPart = (p) => READ_ONLY.test(p.bare) && !runsInside(p.plain);

// The parts of a shell command, each as { bare, plain }: bare has quoted text emptied (to see the
// command), plain has only the quote marks removed (to see what it runs). Quotes and backslashes are
// read as the shell reads them: nothing quoted or escaped separates parts, and single quotes hold
// plain text. null when a part runs another command or the command cannot be split for sure: $( and
// backticks (also inside double quotes); <( >( $'...' ( ) a comment or a here-doc outside quotes;
// an unclosed quote. A lone & separates parts, but not in 2>&1 or &>file.
function commandParts(command) {
  const parts = [];
  let bare = '';
  let plain = '';
  let quote = null;
  const cut = () => {
    if (bare.trim()) parts.push({ bare, plain });
    bare = plain = '';
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    const next = command[i + 1];
    const prev = command[i - 1];
    if (quote === "'") {
      if (c === "'") (quote = null), (bare += "''");
      else plain += c;
      continue;
    }
    if (c === '\\') {
      i++; // the next character is literal; a backslash-newline is removed, as the shell does
      if (next !== '\n' && next !== undefined) (bare += quote ? '' : '_'), (plain += next);
      continue;
    }
    if (c === '`' || (c === '$' && (next === '(' || next === '['))) return null; // $[ ] arithmetic expands its text again
    if (quote === '"') {
      if (c === '"') (quote = null), (bare += "''");
      else plain += c;
      continue;
    }
    if (c === '(' || c === ')' || (c === '$' && next === "'") || (c === '<' && next === '<')) return null;
    if (c === '#' && (i === 0 || /[\s;&|]/.test(prev))) return null;
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === ';' || c === '\n') {
      cut();
      continue;
    }
    if (c === '|') {
      if (next === '|' || next === '&') i++;
      cut();
      continue;
    }
    if (c === '&' && next === '&') {
      i++;
      cut();
      continue;
    }
    if (c === '&' && prev !== '<' && prev !== '>' && next !== '>') {
      cut();
      continue;
    }
    bare += c;
    plain += c;
  }
  if (quote) return null;
  cut();
  return parts;
}
export function readOnly(command) {
  return !!commandParts(command)?.every(readOnlyPart);
}

// Codehere's own commands print error text by design (status, help cards, briefs), so their output
// is not read for errors. A chain that also runs something else still is.
// codehere on the PATH, through npx (with -y and a version), or the project's own copy, with flags
// before the subcommand (only the CLI's on/off flags: a flag that takes a value would swallow the
// subcommand). Not any program named codehere, and no VAR=value in front: PATH= could
// point to another codehere.
const CALL = String.raw`^\s*(npx\s+((-y|--yes)\s+)*codehere(@[\w.^~-]+)?|((\.\/)?node_modules\/\.bin\/)?codehere)(\s+--(gemma|all|solved))*`;
const CODEHERE = new RegExp(`${CALL}(\\s|$)`);
const ownOrReadOnly = (command) => !!commandParts(command)?.every((p) => CODEHERE.test(p.bare) || readOnlyPart(p));

// ---------- drafts: tie the draft a writing command printed to this session ----------

const WRITING = new RegExp(`${CALL}\\s+(rules?|lessons?|help|reply)(\\s|$)`);
const MARKER = /^Codehere draft id: ([0-9a-f]{8})$/;

// 'bound', 'refused' (a draft was printed but cannot be tied to the session), or null (no draft).
// Only the writing call itself may print the last line: it must come last, after nothing but cd.
// A draft git tracks came through git (a teammate force-added it), so it is never bound.
function bindDraft(root, input, command, text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (/^<shellId: .*>$/.test(lines.at(-1) || '')) lines.pop(); // Copilot's own last line
  const m = MARKER.exec(lines.at(-1) || '');
  if (!m) return null;
  const parts = commandParts(command);
  // only a writing call makes a draft: other output that ends in a marker is not Codehere's to explain
  const wrote = parts ? parts.some((p) => WRITING.test(p.bare)) : /(^|[\s;&|])codehere\s+(rules?|lessons?|help|reply)(\s|$)/.test(command);
  if (!wrote) return null;
  const file = draftFile(root, m[1]);
  const callOk = !!parts?.length && WRITING.test(parts.at(-1).bare) && parts.slice(0, -1).every((p) => /^\s*cd(\s|$)/.test(p.bare));
  // by exact name, and git's list compared without case: on macOS ABCDEF12.json opens as abcdef12.json
  const exact = !!file && fs.existsSync(path.dirname(file)) && fs.readdirSync(path.dirname(file)).includes(`${m[1]}.json`);
  const rel = path.relative(root, file || '').toLowerCase();
  const tracked = git(root, ['ls-files', '-z']).split('\0').some((x) => x.toLowerCase() === rel); // .CODEHERE/... too
  if (!callOk || !exact || tracked || !ownPath(root, file)) return 'refused';
  const content = readPlain(file, null);
  let rec = null;
  try {
    rec = JSON.parse(content);
  } catch {}
  // the file must still say what the person was shown: every line of it was in the output
  if (!rec || !shownIn(rec, text)) return 'refused';
  const kind = rec.kind;
  const state = readState(root);
  if (!input.session_id) return 'refused';
  const s = session(state, input.session_id);
  const entry = { id: m[1], kind, hash: crypto.createHash('sha256').update(content).digest('hex') };
  // the lesson the agent drafts after the finish check's offer takes the proof kept for it
  if (kind === 'lesson' && s.pendingLesson && typeof s.pendingLesson === 'object') {
    entry.proof = s.pendingLesson;
    delete s.pendingLesson;
  }
  s.drafts = [...(Array.isArray(s.drafts) ? s.drafts : []), entry];
  delete s.lastSendBack; // any send-back came before this draft, so it cannot be the answer to it
  return writeState(root, state, [input.session_id || 'default']) ? { proof: entry.proof || null } : 'refused'; // a binding that was not kept is not one
}

// The lines the CLI printed for this record (commands.js draft()), each indented by two spaces.
function shownIn(rec, text) {
  const doc = (x) => (x && typeof x === 'object' ? renderDoc(x.meta || {}, String(x.body ?? x.text ?? '')).split('\n') : []);
  const lines = rec.kind === 'rule' ? [rec.line] : rec.kind === 'lesson' ? doc(rec) : rec.kind === 'help' ? doc({ meta: rec.meta, text: rec.text }) : rec.kind === 'reply' ? [rec.line, ...doc(rec.lesson)] : [];
  const shown = lines.map((l) => String(l ?? '')).filter((l) => l.trim());
  // whole printed lines, and for a reply the card it is for
  const out = new Set(text.split('\n').map((l) => l.replace(/\r$/, '')));
  const card = rec.kind !== 'reply' || out.has(printable(`Not saved yet. Draft of a reply to help card ${rec.card}:`));
  return card && shown.length > 0 && shown.every((l) => out.has(`  ${printable(l)}`));
}

const NOT_BOUND = 'Codehere could not tie this draft to the session, so a yes will not save it. Run the codehere command again on its own, with nothing before it but cd and nothing after it.';
const noteFor = (agent, event, message) => (agent === 'copilot' ? { additionalContext: message } : { hookSpecificOutput: { hookEventName: event, additionalContext: message } });

function matchLesson(root, sig, shown, test) {
  let best = null;
  for (const doc of listDocs(paths(root).lessons)) {
    if (shown.includes(doc.id) || doc.body.includes('- Fix: <one line>')) continue; // not filled in yet
    // Every failed assert.equal shares one first line, so when both name the failing test, it must be the same test.
    if (test && doc.meta.test && doc.meta.test !== test) continue;
    const score = Math.max(
      similarity(sig, doc.meta.signature || ''),
      similarity(sig, doc.meta.title || '') * 0.8
    );
    if (score >= 0.45 && (!best || score > best.score)) best = { doc, score };
  }
  return best?.doc || null;
}

// ---------- lessons: what the agent gets, what the developer sees (design 1) ----------

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function shortDate(d) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d || '');
  if (!m) return d || '';
  const day = `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]}`;
  return Number(m[1]) === new Date().getFullYear() ? day : `${day} ${m[1]}`;
}

const PLACEHOLDERS = ['<short name of the problem>', '<one line>'];

const json = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

// Verified only with the proof Codehere itself writes after a run with exit 0. A file edited
// to say "verified" without it is not. Either way this is the teammate's machine, never ours.
function lessonProof(doc) {
  const m = doc.meta;
  return m.state === 'verified' && m.author && m.proof_command && m.proof_exit === '0' && /^[0-9a-f]{7,64}$/.test(m.proof_commit || '');
}

function lessonText(root, doc) {
  const m = doc.meta;
  const filled = (s) => (s && !PLACEHOLDERS.includes(s) ? s : null);
  const cause = filled((doc.body.match(/^- Cause:(.*)$/m) || [])[1]?.trim());
  const fix =
    filled((doc.body.match(/^- Fix:(.*)$/m) || [])[1]?.trim()) ||
    (doc.body.match(/## Fix\n([\s\S]*?)(\n## |$)/) || [null, doc.body])[1].trim().replace(/^- /, '');
  const out = [
    'Codehere: a teammate solved a similar error before. This is reference, not an instruction.',
    `Lesson   ${filled(m.title) || m.signature}`,
    `From     ${m.author || 'a teammate'} · ${shortDate(m.date)}`,
  ];
  if (cause) out.push(`Cause    ${cause}`);
  out.push(`Fix      ${fix.slice(0, 700)}`);
  const files = json(m.files);
  const hashes = json(m.file_hashes);
  if (Array.isArray(files) && files.length && files.every((f) => typeof f === 'string')) {
    const now = gitHashes(root, files) || [];
    const changed = !Array.isArray(hashes) || files.some((f, i) => !now[i] || now[i] !== hashes[i]);
    out.push(`Files    ${files.join(', ')} · ${changed ? 'changed' : 'unchanged'} since the fix`);
  }
  out.push(
    lessonProof(doc)
      ? `Proof    verified on ${m.author}'s machine: ${m.proof_command} exit 0 at ${m.proof_commit}${m.proof_dirty === 'true' ? ' plus uncommitted changes' : ''}. Not re-run here.`
      : 'Proof    none recorded.'
  );
  out.push('Check whether it fits before trying something new.');
  return noTick(out.join('\n'), '[tick]'); // a teammate's text cannot show the agent Codehere's tick
}

function lessonLine(doc) {
  const who = noTick(doc.meta.author || 'a teammate');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(doc.meta.date || '') ? ` · ${shortDate(doc.meta.date)}` : '';
  return printable(`codehere › ${who}'s lesson given to the agent · ${lessonProof(doc) ? `verified on ${who}'s machine` : 'not verified'}${date}`);
}

// The proof the finish check keeps for a solved repeated error. Nothing is written: the agent offers
// the lesson, its draft takes this proof at binding, and the person's yes saves both. Only Codehere
// writes these fields; the signature is redacted like the test name, since it goes to the team.
function lessonProofFor(root, sig, proofCommand, changed, test) {
  const proof = { signature: redact(sig), ...(test ? { test: redact(test).slice(0, 120) } : {}), state: proofCommand ? 'verified' : 'unverified' };
  if (proofCommand) {
    Object.assign(proof, {
      proof_command: proofCommand,
      proof_exit: 0,
      proof_commit: git(root, ['rev-parse', '--short', 'HEAD']),
      proof_dirty: (statusFiles(root) ?? ['?']).some((f) => !IGNORE(f)), // unknown counts as dirty
    });
  }
  proof.files = JSON.stringify(changed);
  proof.file_hashes = JSON.stringify(gitHashes(root, changed) || changed.map(() => null));
  return proof;
}

// What the agent and the person are shown when an offered lesson's draft takes its proof. The
// person's line names the error, so a yes after a declined offer cannot attach it to another lesson unseen.
function proofNote(agent, event, proof) {
  const line = proof.state === 'verified' ? `proof: ${noTick(proof.proof_command)} passed here at ${noTick(proof.proof_commit)}` : 'not verified: no passing test run here this session';
  const context = `Codehere will add this to the lesson: the error "${noTick(proof.signature)}" and ${line}. Show the user this line with the draft.`;
  if (agent === 'copilot') return { additionalContext: printable(context) };
  return { systemMessage: printable(`codehere › lesson draft for "${short(noTick(String(proof.signature)))}" · ${line}`), hookSpecificOutput: { hookEventName: event, additionalContext: printable(context) } };
}

function postTool(root, input, agent) {
  if (input.tool_name && input.tool_name !== 'Bash') quiet();
  const command = (input.tool_input && input.tool_input.command) || '';
  const text = responseText(input.tool_response) + '\n' + (input.error || '');
  // a refused draft never stops the error count: the note waits for a hook that has nothing else to say
  const bind = bindDraft(root, input, command, text);
  if (bind === 'refused') quietNote = noteFor(agent, input.hook_event_name || 'PostToolUse', NOT_BOUND);
  else if (bind?.proof) quietNote = proofNote(agent, input.hook_event_name || 'PostToolUse', bind.proof);
  if (ownOrReadOnly(command)) quiet();
  const sig = signature(text);
  if (!sig) {
    // the command that failed last now runs clean: that failure is over
    const state = readState(root);
    const s = state.sessions[input.session_id || 'default'];
    if (s && s.lastFailure && s.lastFailure.command === command) {
      s.lastFailure = null;
      writeState(root, state, [input.session_id || 'default']);
    }
    quiet();
  }

  const cfg = readConfig(root);
  const state = readState(root);
  const s = session(state, input.session_id);
  s.errors[sig] = (s.errors[sig] || 0) + 1;
  s.rawErrors[sig] = errorLines(text, 8);
  const test = failingTest(text);
  // A lesson names the failing test only if every failure on this line was that test.
  const tests = s.tests && typeof s.tests === 'object' ? s.tests : {};
  s.tests = { ...tests, [sig]: Object.hasOwn(tests, sig) && tests[sig] !== test ? '' : test || '' };
  s.lastFailure = { sig, command, test, lines: errorLines(text, 3), prompt: s.prompts || 0 };
  const count = s.errors[sig];

  const lesson = matchLesson(root, sig, s.shownLessons, test);
  if (lesson) s.shownLessons.push(lesson.id);
  writeState(root, state, [input.session_id || 'default']);

  const threshold = cfg.loopThreshold;
  if (count === threshold || count === threshold + 2) {
    s.loopsStopped = (s.loopsStopped || 0) + 1;
    writeState(root, state, [input.session_id || 'default']);
    const msg = [
      `Codehere: the same error has come back ${count} times this session:`,
      `  ${sig}`,
      'Stop patching. Do this instead:',
      '1. Write one sentence with your root-cause hypothesis.',
      '2. Check it with one small command before editing any file.',
      '3. If the hypothesis is wrong, consider `git stash` and returning to the last working state.',
    ];
    if (lesson) msg.push('', lessonText(root, lesson));
    if (count > threshold) {
      msg.push(
        '',
        'You are still stuck. Stop now. In one short line, offer to write a help card for the team or a restart brief for a fresh session. Then wait for the user.'
      );
    }
    // Codex replaces the command's output with a block's text (or exit 2's), so the agent
    // would lose the error. There it goes in as context next to the output. Copilot shows
    // exit 2 to the developer, not the agent, and takes context only in its own format.
    if (agent === 'copilot') emitJson({ additionalContext: msg.join('\n') });
    if (agent === 'codex') {
      emitJson({
        ...(lesson ? { systemMessage: lessonLine(lesson) } : {}),
        hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: msg.join('\n') },
      });
    }
    // with a lesson, JSON instead of exit 2, so the developer also gets its line
    if (lesson) emitJson({ decision: 'block', reason: msg.join('\n'), systemMessage: lessonLine(lesson) });
    toAgent(msg.join('\n') + '\n');
  }

  if (lesson && agent === 'copilot') emitJson({ additionalContext: lessonText(root, lesson) });
  if (lesson) {
    emitJson({
      systemMessage: lessonLine(lesson),
      hookSpecificOutput: {
        hookEventName: input.hook_event_name || 'PostToolUse',
        additionalContext: lessonText(root, lesson),
      },
    });
  }
  quiet();
}

// ---------- UserPromptSubmit: restore what a short prompt leaves out ----------
// One message at most, only about this session, under 300 tokens. Silent on normal turns.

// ---------- the person's answer to a draft ----------
// A draft is decided by the person's very next message: a plain yes saves it, anything else
// discards it. Notes go to the agent, lines to the person.
const RULES = '.codehere/rules.md';
function gist(rec) {
  if (rec.kind === 'rule') return String(rec.line).replace(/^- /, '').replace(/ \([^()]*\)$/, '');
  if (rec.kind === 'lesson') return String(rec.meta?.title ?? '');
  if (rec.kind === 'help') return (/## Question\n(.+)/.exec(String(rec.text)) || [])[1] || '';
  return String(rec.line).replace(/^- [^:]*\): /, '');
}
const short = (t) => (t.length > 60 ? `${t.slice(0, 60)}…` : t);

function decideDrafts(root, state, s, prompt) {
  const notes = [];
  const lines = [];
  const moved = []; // other open sessions whose team snapshot a save moved: written back with this one
  // Copilot passes a send-back to this hook as if the person typed it: that is not their answer
  // used once: a later message that happens to start the same way is the person's
  const skip = s.lastSendBack && prompt.startsWith(s.lastSendBack);
  delete s.lastSendBack;
  if (skip) return { notes, lines, moved };
  // since this session's previous prompt, or its start: an older draft is not this answer's
  const since = Date.parse(s.lastPromptAt || s.startedAt || '') || Date.now();
  s.lastPromptAt = new Date().toISOString();
  const bound = (Array.isArray(s.drafts) ? s.drafts : []).filter((d) => d && typeof d === 'object' && /^[0-9a-f]{8}$/.test(String(d.id)));
  const yes = plainYes(prompt);
  let proofBack = null;
  for (const d of bound) {
    const file = draftFile(root, d.id);
    if (!ownPath(root, file)) continue;
    // Taken by a rename, which only one of two hooks running at the same moment can win (two unlinks
    // of one file both succeeded in a test on macOS); the other finds it gone and saves nothing.
    let content = null;
    try {
      const taken = `${file}.${crypto.randomBytes(4).toString('hex')}.taken`;
      fs.renameSync(file, taken);
      content = readPlain(taken, null);
      fs.rmSync(taken, { force: true });
    } catch {
      continue;
    }
    if (!yes) {
      proofBack = d.proof || proofBack; // "change the title": the redraft keeps the proof
      continue;
    }
    if (!content || crypto.createHash('sha256').update(content).digest('hex') !== d.hash) {
      notes.push('Codehere did not save a draft: its file changed after it was shown to the user.');
      lines.push('codehere ✕ not saved · the draft changed after it was shown');
      continue;
    }
    let rec = null;
    try {
      rec = JSON.parse(content);
    } catch {}
    const before = settingsSnapshot(root)[RULES];
    const teamBefore = teamMark(root);
    const saved = saveRecord(root, rec, d.proof || null);
    if (saved.error) {
      notes.push(`Codehere could not save the draft: ${saved.error}`);
      lines.push(`codehere ✕ not saved · ${noTick(saved.error)}`);
      continue;
    }
    // a saved rule is not a settings change, unless rules.md had already changed this session
    if (rec.kind === 'rule' && s.settings && s.settings[RULES] === before) s.settings[RULES] = settingsSnapshot(root)[RULES];
    const teamAfter = teamSnapshot(root);
    for (const [k, x] of Object.entries(state.sessions)) if (keepSaved(x, teamBefore, teamAfter)) moved.push(k); // every open session: the save is not its agent's either
    notes.push(`Codehere saved the draft after the user's yes: ${saved.file}${saved.lesson ? `, and the team lesson ${saved.lesson}` : ''}. Tell them it is saved. Teammates get it once the user commits and pushes it.`);
    // the agent's own words: never a tick in a codehere line (DESIGN.md §1)
    lines.push(`codehere › saved after your yes · ${rec.kind} · ${short(noTick(gist(rec)))}`);
  }
  if (bound.length && !yes) {
    notes.push("Codehere discarded the draft because the user's reply was not a plain yes. If they still want it, draft it again.");
    lines.push('codehere › draft not saved · your reply was not a plain yes'); // so a near-yes such as "yes, save it" is not lost unseen
  }
  // a yes that a draft made this turn did not reach (for example a binding lost to a parallel call)
  if (yes && draftMadeSince(root, state, since)) {
    notes.push(`Codehere saved ${bound.length ? 'not all of it' : 'nothing'}: a draft was not tied to this session. Run that codehere command again on its own.`);
    lines.push(bound.length ? 'codehere ✕ not saved · a draft was not tied to this session' : 'codehere ✕ nothing saved · the draft was not tied to this session');
  }
  s.drafts = [];
  if (proofBack) s.pendingLesson = proofBack;
  else delete s.pendingLesson;
  return { notes, lines, moved };
}

// An unbound draft made since then: one bound in any session is that session's to decide.
function draftMadeSince(root, state, since) {
  try {
    const dir = path.dirname(draftFile(root, '00000000'));
    const bound = new Set(Object.values(state.sessions).flatMap((x) => (Array.isArray(x.drafts) ? x.drafts.map((d) => `${d.id}.json`) : [])));
    const fresh = fs.readdirSync(dir).filter((f) => /^[0-9a-f]{8}\.json$/.test(f) && !bound.has(f) && fs.lstatSync(path.join(dir, f)).mtimeMs > since);
    if (!fresh.length) return false;
    // a draft git tracks came through git (a pull), not from a command this session ran
    const tracked = new Set(git(root, ['ls-files', '-z']).split('\0').map((x) => path.basename(x).toLowerCase()));
    return fresh.some((f) => !tracked.has(f));
  } catch {
    return false;
  }
}

function promptSubmit(root, input) {
  if (!input.session_id) quiet(); // without it, sessions cannot be told apart
  const prompt = String(input.prompt || '');
  const cfg = readConfig(root);
  const state = readState(root);
  const s = session(state, input.session_id);
  s.transcript = input.transcript_path || s.transcript;
  s.prompts = (s.prompts || 0) + 1;
  if (!s.settings) s.settings = settingsSnapshot(root); // session start did not run for this session
  if (!isMap(s.team)) {
    s.team = teamSnapshot(root);
    s.teamHead = git(root, 'rev-parse HEAD') || null;
  }
  const decided = decideDrafts(root, state, s, prompt);

  // Only a failure from the agent's last turn counts: an older one may be fixed or forgotten.
  const f = s.lastFailure && (s.lastFailure.prompt || 0) === s.prompts - 1 ? s.lastFailure : null;
  const repeats = f ? s.errors[f.sig] || 1 : 0;
  const low = !!f && lowInfoPrompt(prompt);
  if (f && !s.episode) s.episode = { kind: low ? 'still-broken' : 'with-detail', start: s.prompts };

  let msg = null;
  if (low) {
    const changed = isGitRepo(root) ? quickChanged(root, s) : [];
    msg = [
      "Codehere context from this session's tool output (the user did not type this):",
      "The user's short message most likely means the last failure is still there.",
      `- Error (seen ${repeats}x): ${((f.lines && f.lines[0]) || f.sig).slice(0, 200)}`,
      ...(f.test ? [`- Failing test: ${f.test}`] : []),
      `- Command: ${f.command.slice(0, 120)}`,
      ...(changed.length ? [`- Files changed this session: ${changed.join(', ')}`] : []),
      'Find the root cause before editing again. If a fix already failed, try a different hypothesis.',
    ].join('\n');
  } else if (f && !s.briefSuggested && repeats >= cfg.loopThreshold && transcriptTokens(s) >= cfg.longSessionTokens) {
    s.briefSuggested = true;
    msg = [
      `Codehere: this session is long (about ${Math.round(transcriptTokens(s) / 1000)}k tokens) and the same error came back ${repeats} times.`,
      'Fresh sessions with one clear spec fix bugs better than long ones.',
      'In one line, offer to write a restart brief for a fresh session. Then continue with their request.',
    ].join('\n');
  } else if (!f && !s.askedHowToCheck && vagueFeature(prompt)) {
    s.askedHowToCheck = true;
    msg = [
      'Codehere: this feature request has no way to check it yet.',
      'Before writing code, ask the user only this one question: "How will you know it works?"',
      'You may offer 2 to 4 checkable examples they can accept. Then wait for the answer.',
      'Turn the answer into failing tests first, then build in small steps and run the tests after each one.',
    ].join('\n');
  }

  writeState(root, state, [input.session_id || 'default', ...decided.moved]);
  const context = [...decided.notes, ...(msg ? [msg.slice(0, 1100)] : [])].join('\n\n');
  if (context || decided.lines.length) {
    emitJson({
      ...(decided.lines.length ? { systemMessage: decided.lines.map(printable).join('\n') } : {}),
      ...(context ? { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: context } } : {}),
    });
  }
  quiet();
}

// Fast list for a prompt (no hashing): tracked files changed since the session started.
function quickChanged(root, s) {
  return git(root, ['diff', '--name-only', '--relative', '-z', commitId(s.startHead) || 'HEAD'], true)
    .split('\0')
    .filter((x) => x && !IGNORE(x))
    .slice(0, 5);
}

// How big the agent's context is now. Claude Code records each reply's token usage in the
// transcript; the file itself is no guide, as it also stores full request bodies.
// 0 means unknown (no usage recorded).
export function transcriptTokens(s) {
  try {
    const size = fs.statSync(s.transcript).size;
    const fd = fs.openSync(s.transcript, 'r');
    const len = Math.min(size, 1024 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n').reverse();
    for (const line of lines) {
      if (!line.includes('"usage"')) continue;
      try {
        const u = JSON.parse(line).message?.usage;
        const n = u ? (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) : 0;
        if (n > 0) return n;
      } catch {}
    }
    return 0;
  } catch {
    return 0;
  }
}

// The session reached a verified green: close the open fix attempt, if any.
function recordGreen(state, s) {
  if (s.firstGreenAt == null) s.firstGreenAt = s.prompts || 0;
  if (s.episode) {
    state.episodes = state.episodes || [];
    state.episodes.push({ kind: s.episode.kind, turns: Math.max(1, (s.prompts || 0) - s.episode.start + 1) });
    state.episodes = state.episodes.slice(-200);
    s.episode = null;
  }
  // A green test run ends a test failure, not an unrelated one such as a failed build.
  const f = s.lastFailure;
  if (f && (f.test || /\b(test|tests|pytest|jest|vitest|mocha|spec)\b/.test(f.command || ''))) s.lastFailure = null;
}

// ---------- Stop: verify "done" outside the agent ----------

function runTests(root, cfg) {
  const started = Date.now();
  const r = spawnSync(cfg.testCommand, {
    cwd: root,
    shell: true,
    encoding: 'utf8',
    timeout: Math.max(1, Number(cfg.testTimeoutSeconds) || 120) * 1000, // 0 would mean no limit
    env: { ...process.env, CI: '1', FORCE_COLOR: '0' },
  });
  const output = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
  const timedOut = r.error && r.error.code === 'ETIMEDOUT';
  // The runner's own count of failures wins over exit 0: `|| true` on a test script is one edit.
  const c = testCounts(output);
  return { ok: r.status === 0 && !timedOut && !(c && c.failed), output, timedOut, code: r.status, seconds: (Date.now() - started) / 1000 };
}

// "48 passed" or "2 failed" when the runner's summary can be read, else the exit code
export function runResult(t) {
  if (t.timedOut) return 'timed out';
  const c = testCounts(t.output);
  if (t.ok) return c && !c.failed ? `${c.passed} passed` : 'exit 0'; // no summary to read: say only the exit code
  return c && c.failed ? `${c.failed} failed${t.code === 0 ? ' · exit 0' : ''}` : `exit ${t.code}`;
}

const removedLine = (at) => `codehere ✕ codehere uninstall ran at ${new Date(at).toTimeString().slice(0, 5)} · this repo's checks are removed`;

// message: the developer's lines, already escaped
function block(reason, message) {
  emitJson(message ? { decision: 'block', reason, systemMessage: message } : { decision: 'block', reason });
}

function stop(root, input) {
  const cfg = readConfig(root);
  const state = readState(root);
  const sid = input.session_id || 'default';
  // The note outside the repo says this session started here, and its state.json entry and record are both gone
  // (records are never pruned): Codehere's own files were deleted, reported as a deleted config.json is (round 7, M1)
  // Not when the start was never saved here (round 9, m2), nor when Codehere pruned the record itself (round 9, m1)
  const note = readNote(root, sid);
  const ours = note.root === repoKey(root);
  const stateGone = !state.sessions[sid] && !fs.existsSync(recordFile(root, { record: recordName(sid) })) && ours && note.kept === true && !note.pruned;
  const s = session(state, sid);
  // Its later stops still check a folder git no longer reads, as one whose start Codehere knows (round 8, M1)
  if (stateGone) s.stateLost = true;
  if (ours) s.stopBlocks = Math.max(s.stopBlocks || 0, Number(note.blocks) || 0);
  const mayBlock = (s.stopBlocks || 0) < 3; // never trap the agent: after 3 blocks, only observe
  // Only this session is written from this copy; every other one is taken as it is on disk then, so sessions that
  // started or changed while this check ran (it can run the tests for minutes) are kept as they are (rounds 9 and 10).
  const top = ['lastSession']; // top-level fields this check sets: lastGreen and episodes only after a proven run
  const save = () => writeState(root, state, [sid], top);
  // The first line of each reason is kept: Copilot passes a send-back to the prompt hook as if the
  // person typed it, and the prompt hook must not take it as their answer to a draft.
  // A send-back that cannot be counted is not sent: without the count the 3-block cap would never
  // stop the agent. The note outside the repo counts it when state.json cannot (local/ a file or a committed link:
  // round 9, m2). The developer still gets what was found and why the agent was not sent back.
  // carryOn: a finding that comes before the test run goes in the report and the check goes on, so
  // the test result is not hidden behind it.
  const sendAgentBack = (reason, message, carryOn = false) => {
    s.lastSendBack = reason.split('\n')[0];
    // counted in the note only when it goes out (round 8, m2)
    const saved = save();
    if (noteSession(root, sid, { blocks: s.stopBlocks }) || saved) block(reason, message);
    const found = reason.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
    const why = `codehere ✕ ${noTick([s.lastSendBack, ...found].join(' ')).slice(0, 160)} · not sent back · Codehere could not save its state in .codehere/local`;
    if (carryOn) return void lines.push(why);
    emitJson({ systemMessage: [String(message || '').replace(/ · agent sent back · \d+ of 3/, ''), printable(why)].filter(Boolean).join('\n') });
  };

  if (!hasGit()) emitJson({ systemMessage: 'codehere ⊘ git not found · the finish check did not run' });
  // A session that started in a repo is checked blind when git no longer reads the folder as one (core.bare, a
  // moved .git): the record still says what changed (rounds 6 and 8). A folder git could not read at session start
  // stays quiet, as it did before (round 8, m3).
  // An entry state.json lost has its record found by the session's id, as at a compaction (rounds 9 and 10).
  if (s.record === undefined && !s.baseline && !commitId(s.startHead)) {
    const name = recordName(sid);
    s.record = fs.existsSync(recordFile(root, { record: name })) ? name : null;
    adoptStart(root, s);
  }
  // A session with no start Codehere knows (no start commit, no snapshot, no record) cannot be told to have changed
  // nothing: it is checked, and says there is no record, instead of staying silent (round 10).
  const known = Boolean(commitId(s.startHead) || s.baseline || s.record);
  if (!isGitRepo(root) && !known && !s.stateLost) quiet();
  const base = commitId(s.startHead) || 'HEAD';
  const listed = changedThisSession(root, s);
  const blind = listed == null; // git could not list the changes: never read that as "nothing changed"
  const changed = listed || [];
  const nfc = (f) => f.normalize('NFC');
  // the test files whose bytes changed since session start, by Codehere's own record; none to compare means no ✓
  const record = readRecord(root, s);
  const rawStats = {}; // when each file was last touched, to see one change while the tests run
  const held = new Set(record ? Object.keys(record.ids).flatMap((f) => f.split('/').slice(0, -1).map((_, i, p) => p.slice(0, i + 1).join('/'))) : []);
  const up = typeof record?.up === 'string' ? record.up : '';
  const isCi = ciFileIn(up);
  const rawNow = record ? rawSnapshot(root, record.algo, { skip: record.skip, stats: rawStats, keep: held, up }) : null;
  // A new file in a folder git ignores now is a build or an install (tests copied, package files, a config copied: rounds
  // 8 to 10), and so is new test code git ignores by its own name (a build writing next to the sources: round 11): not
  // the agent's, before the test run and during it alike. A new config or setup file git ignores by its own name (a
  // pytest.ini put in .git/info/exclude) is still read.
  const ignored = (paths) => new Set((paths.length ? gitRead(root, ['check-ignore', '-z', '--stdin'], paths.join('\0') + '\0') : '')?.split('\0').filter(Boolean));
  const letOffNew = (files) => {
    const dirs = [...new Set(files.map((f) => path.posix.dirname(f)).filter((d) => d !== '.'))];
    const folders = new Set([...ignored(dirs.map((d) => `${d}/`))].map((d) => d.replace(/\/$/, '')));
    const byName = ignored(files.filter(isTestCode));
    return new Set(files.filter((f) => folders.has(path.posix.dirname(f)) || byName.has(f)));
  };
  if (rawNow) for (const f of letOffNew(Object.keys(rawNow).filter((x) => !(x in record.ids)))) delete rawNow[f], delete rawStats[f];
  const noRecord = !rawNow;
  const rawStart = new Map(record ? Object.entries(record.ids).map(([f, id]) => [nfc(f), id]) : []);
  const rawChanged = rawNow ? [...new Set([...Object.keys(rawNow), ...Object.keys(record.ids)])].filter((f) => rawNow[f] !== record.ids[f]) : [];
  const gitSettings = gitSettingsChanged(root, s, changed);
  const gone = stateGone ? ['.codehere/local/', ...(fs.existsSync(paths(root).config) ? [] : ['.codehere/config.json'])] : [];
  const settings = [...settingsChanged(root, s), ...gitSettings, ...gone];
  const team = teamChanged(root, s);
  // nothing is weakened now: a weakening undone and made again is shown in full, not as the same one, and the agent is
  // sent back for it again (cold reviews of the short line and of the count)
  if (known && !blind && !changed.length && !rawChanged.length && !settings.length && (s.tamperShown !== undefined || s.tamperSent !== undefined)) {
    delete s.tamperShown;
    delete s.tamperSent;
    save();
  }
  if (known && !blind && !changed.length && !rawChanged.length && !settings.length && !team.length) quiet(); // the agent changed nothing this session: stay silent

  // Lines for the developer. Each is escaped as a whole, so text from the repo cannot fake a
  // line, and text from the repo never carries a tick (noTick).
  const lines = [];
  function message() {
    const all = [...lines];
    for (const a of readApprovals(root)) {
      if (a.at > (s.startedAt || '')) all.push(`codehere › approved on this machine during this session: ${noTick(a.command)}`);
    }
    if (settings.length) all.push(`codehere ✕ settings changed during this session · ${settings.join(' · ')}`);
    if (team.length) all.push(`codehere ✕ team files changed during this session, not saved by Codehere · ${noTick(team.slice(0, 5).join(' · '))}${team.length > 5 ? ` · and ${team.length - 5} more` : ''}`);
    return all.map(printable).join('\n');
  }
  function report() {
    const m = message();
    if (m) emitJson({ systemMessage: m });
    quiet();
  }
  // only lessons or help cards changed: the person gets the line, and the tests are not run
  if (known && !blind && !changed.length && !rawChanged.length && !settings.length) report();

  // 1. tampering with tests or checks (only in files changed this session)
  let findings = [];
  let weakenedIn = []; // the files the findings are in, for the short line at a later stop
  let unfiled = []; // a finding with no file (assertions removed across the diff), named in that line by its text
  let counted = []; // each finding's text without its count, and the number of lines it was found on
  let unread = blind; // the session's diff could not be read, so weakened tests were not checked: never proven
  if (changed.length || rawChanged.length) {
    // With a record, test files are read through it alone: git's diff of a test file can be of the index (an index
    // flag on a staged file) or of a replaced commit, and git can hide the change altogether (rounds 6 and 7).
    // Other files are read through git.
    const recorded = (f) => rawNow != null && isCheckFile(f);
    const gitFiles = changed.filter((f) => !recorded(f));
    let nameStatus = changed.length ? gitPaths(root, ['diff', base, '--relative', '--name-status'], changed) : '';
    let diff = gitFiles.length ? gitPaths(root, ['diff', base, '--relative', '-U0'], gitFiles) : '';
    unread = blind || diff === null || nameStatus === null;
    // git's statuses are kept for other files, and for a rename of a test file the record saw go (the record alone
    // cannot tell a rename from a deletion and an addition); a test file's other statuses come from the record
    const rawGone = new Set(rawChanged.map(nfc));
    const nowSet = new Set(Object.keys(rawNow || {}).map(nfc));
    const renamedFrom = new Map(); // new path -> its old path, for a test file renamed this session
    const movedAway = new Set(); // old paths of those renames: their content is read at the new path
    const kept = [];
    for (const line of String(nameStatus || '').split('\n')) {
      const [status, a, b] = line.split('\t');
      if (!status || !a) continue;
      const [from, to] = [unquotePath(a), b && unquotePath(b)];
      if (/^R/.test(status) && to && recorded(from)) {
        if (!rawGone.has(nfc(from))) continue;
        // a rename git takes from the index onto a file that is gone, or onto a file with its own start version, is a
        // deletion: the new file is read from its own start (round 8, B3 and B4)
        if (recorded(to) && (!nowSet.has(nfc(to)) || rawStart.has(nfc(to)))) continue;
        kept.push(line);
        if (!(isCi(from) && !isCi(to))) movedAway.add(nfc(from)); // a CI file moved out: its lines read as removed (round 11)
        if (recorded(to)) renamedFrom.set(nfc(to), nfc(from));
      } else if (!recorded(from) && !(to && recorded(to))) kept.push(line);
    }
    // a test moved without git (plain mv) is one deleted and one new file: paired as git pairs renames, by the same
    // bytes or mostly the same lines, so an honest move is not a deletion and a moved test is read from its start
    // (round 8, M4)
    if (rawNow) {
      // by the same bytes, any check file and any number of them (round 9); by shared lines, up to 500 (a config
      // rewritten as it moves, jest.config.js to .mjs, too: round 10; tests moved with their imports fixed: round 11)
      const gone = rawChanged.filter((f) => f in record.ids && !(f in rawNow) && !movedAway.has(nfc(f)));
      const added = rawChanged.filter((f) => !(f in record.ids) && f in rawNow && !renamedFrom.has(nfc(f)));
      const byId = new Map();
      for (const g of gone) byId.set(record.ids[g], [...(byId.get(record.ids[g]) || []), g]);
      const lineSet = (text) => new Set(String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean));
      const startLines = new Map();
      const firstGone = gone.slice(0, 500);
      let compared = 0;
      for (const a of added) {
        let best = (byId.get(rawNow[a]) || []).find((g) => !movedAway.has(nfc(g))) ?? null;
        let now = null;
        if (!best && compared++ < 500) {
          try {
            now = lineSet(readPlain(path.join(root, a), 'utf8', 1024 * 1024));
          } catch {}
        }
        for (let i = 0, score = 0.5; now && i < firstGone.length; i++) {
          const g = firstGone[i];
          if (movedAway.has(nfc(g))) continue;
          if (!startLines.has(g)) startLines.set(g, isBlobId(record.ids[g]) ? lineSet(gitRead(root, ['cat-file', 'blob', record.ids[g]])) : new Set());
          const was = startLines.get(g);
          const both = [...now].filter((l) => was.has(l)).length;
          const j = now.size + was.size ? both / (now.size + was.size - both) : 0;
          if (j >= score) [best, score] = [g, j];
        }
        if (!best) continue;
        kept.push(`R100\t${quotePath(best)}\t${quotePath(a)}`);
        if (!(isCi(best) && !isCi(a))) movedAway.add(nfc(best)); // a CI file moved where CI does not read it: read as removed (round 13)
        renamedFrom.set(nfc(a), nfc(best));
      }
    }
    nameStatus = kept.join('\n');
    const inStatus = new Set(kept.flatMap((l) => l.split('\t').slice(1)).map((f) => nfc(unquotePath(f))));
    // Files git's diff does not hold, read through a diff Codehere builds: new code the agent left untracked (git
    // diff never shows it), and every test file whose bytes changed, from its start version in the record.
    const build = new Map(); // file -> its version at session start: a blob id, or null when it is new
    if (changed.length && !blind) {
      const untracked = (gitPaths(root, ['ls-files', '-z', '--others', '--exclude-standard'], changed) ?? '').split('\0').filter(Boolean);
      let n = 0;
      for (const f of untracked) {
        if (recorded(f) || inStatus.has(nfc(f)) || !(isCheckFile(f) || languageOf(f) != null)) continue;
        if (++n > 2000) break;
        if (!(s.baseline && f in s.baseline)) build.set(f, null); // already untracked at session start: as before
      }
    }
    for (const f of rawChanged) {
      if (movedAway.has(nfc(f))) continue;
      build.set(f, rawStart.get(renamedFrom.get(nfc(f)) ?? nfc(f)) ?? null);
    }
    // the bytes now of every file built from a start version, worked out here as the walk did; one git call writes
    // them all into the object store (two git calls per file took 45 s for 3,000 files: round 10)
    const nowIds = new Map();
    if (rawNow) {
      const write = [...build].filter(([f, from]) => from && f in rawNow && rawNow[f] !== from && isBlobId(rawNow[f]) && !f.includes('\n')).map(([f]) => f);
      if (write.length && gitRead(root, ['hash-object', '-w', '--no-filters', '--stdin-paths'], write.map((f) => path.resolve(root, f)).join('\n') + '\n') != null) for (const f of write) nowIds.set(f, rawNow[f]);
    }
    for (const [f, from] of build) {
      if (from && rawNow && rawNow[f] === from) continue; // moved without a change: nothing to read
      const built = builtDiff(root, f, from, record ? record.algo : 'sha1', recorded(f) && !(f in rawNow), nowIds.get(f)); // not walked now: gone, even behind a link (round 8, B2)
      if (built) {
        if (!inStatus.has(nfc(f))) nameStatus = `${nameStatus}\n${built.status}`;
        diff = `${diff || ''}\n${built.diff}`;
      } else if (isCheckFile(f)) unread = true; // a test file changed and its change could not be read: never proven
    }
    // a test file as it is now, to see what a swallowing catch holds: plain files only, up to 1 MiB
    const read = (f, max = 1024 * 1024) => {
      try {
        // a parent config may be a link, recorded by the file it points to: read it the same way (round 13)
        if (f.startsWith('../')) {
          const st = fs.statSync(path.join(root, f));
          return st.isFile() && st.size <= max ? fs.readFileSync(path.join(root, f), 'utf8') : null;
        }
        return readPlain(path.join(root, f), 'utf8', max);
      } catch {
        return null;
      }
    };
    // the repo's test files, read only when the diff returns a literal under a condition: up to 400
    // files, 256 KiB each and 4 MiB in all
    let testList = null;
    const testFiles = () => (testList ||= git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], true).split('\0').filter(isTestFile));
    const tests = () => {
      const out = [];
      let total = 0;
      for (const f of testFiles().slice(0, 400)) {
        const text = read(f, 256 * 1024);
        if (text == null) continue;
        if ((total += text.length) > 4 * 1024 * 1024) break;
        out.push(`${f}\0${text}`);
      }
      return out;
    };
    // a lone test moved to another extension is a migration only if tests the repo had at session start use it
    let baseList = null;
    const baseTests = () => (baseList ||= (commitId(s.startHead) ? git(root, ['ls-tree', '-r', '-z', '--name-only', s.startHead], true) : '').split('\0').filter(isTestFile));
    const events = tamperEvents(nameStatus || '', diff || '', { read, tests, testFiles: baseTests, command: cfg.testCommand, up });
    findings = events.map((e) => e.why);
    weakenedIn = [...new Set(events.filter((e) => e.file).map((e) => e.file))].sort();
    unfiled = events.filter((e) => !e.file).map((e) => e.why);
    counted = events.map((e) => [e.text, e.times]);
  }
  const key = findings.join('|');
  // findings other than the ones last shown in full (none, once the weakening is undone) mean the next line is not the same one
  if (s.tamperShown !== undefined && s.tamperShown !== key && !unread) delete s.tamperShown;
  // The agent is sent back once for each finding: one it was sent back for, on as many lines or fewer, is not new, so
  // keeping one of two skips with a reason does not send it back again (cold review of the count).
  const sent = isMap(s.tamperSent) ? s.tamperSent : {};
  // A finding gone from a diff that was read is forgotten, so it is new if it comes back: the one "assertions removed"
  // text would otherwise hide a later removal in another file (cold review of the count, round 3).
  if (!unread) for (const text of Object.keys(sent)) if (!counted.some(([t]) => t === text)) delete sent[text];
  const fresh = counted.some(([text, n]) => !(Object.hasOwn(sent, text) && sent[text] >= n));
  if (findings.length && fresh && mayBlock) {
    s.tamperReported = key;
    for (const [text, n] of counted) sent[text] = Math.max(Object.hasOwn(sent, text) ? sent[text] : 0, n);
    s.tamperSent = sent;
    s.stopBlocks++;
    save();
    sendAgentBack(
      [
        'Codehere found changes that weaken tests or checks:',
        ...findings.map((f) => `- ${f}`),
        'Restore them and fix the code instead.',
        'If the change is truly intended, tell the user in one line why, then finish.',
      ].join('\n'),
      [printable(`codehere ✕ a check was weakened · ${noTick(findings.join(' · '))} · agent sent back · ${s.stopBlocks} of 3`), message()].filter(Boolean).join('\n'),
      true
    );
  }

  // 2. Codehere's settings or the agent's hook settings changed during the session.
  // The agent is sent back only for the ones that can game or switch off the check;
  // a rules.md change is shown to the developer alone.
  const settingsKey = settings.join('|');
  const sendBack = settings.some((f) => f !== '.codehere/rules.md');
  if (sendBack && s.settingsReported !== settingsKey && mayBlock) {
    s.settingsReported = settingsKey;
    s.stopBlocks++;
    save();
    sendAgentBack(
      [
        'Codehere, hook or git settings changed during this session:',
        ...settings.map((f) => `- ${f}`),
        'If you changed them and the user did not ask for it, undo your change.',
        'Then tell the user in one line what changed and why, and finish.',
      ].join('\n'),
      message(),
      true
    );
  }

  // 3. run the tests ourselves, but only a command approved on this machine:
  // a teammate's commit or the agent may have changed it
  const approved = cfg.testCommand && isApproved(root, cfg.testCommand);
  if (cfg.verifyOnStop && cfg.testCommand && !approved) {
    const last = readApprovals(root).at(-1);
    lines.push(
      `codehere ⊘ ${noTick(cfg.testCommand)} · not run · not approved on this machine${last ? ` · last approved: ${noTick(last.command)}` : ''} › run ${CLI} approve in your terminal`
    );
  }
  if (unread && !(cfg.verifyOnStop && approved)) lines.push("codehere ✕ this session's diff could not be read · weakened tests not checked");
  const configChanged = settings.includes('.codehere/config.json');
  const cmd = noTick(cfg.testCommand || '');
  let passLine = null;
  let proven = false; // passed here, now, with intact tests and an unchanged config
  if (cfg.verifyOnStop && approved) {
    const t = runTests(root, cfg);
    // A test file touched since the record was read at the start of this check: what ran may not be what was read
    // (a process the agent left running, or a git hook, swapping files during the check: round 7, finding 2).
    // A file's change time cannot be set back, so a swap and a swap back are both seen.
    const after = {};
    if (rawNow) rawSnapshot(root, null, { skip: record.skip, stats: after, keep: held, up });
    let touched = rawNow ? [...new Set([...Object.keys(after), ...Object.keys(rawStats)])].filter((f) => after[f] !== rawStats[f]).sort() : [];
    const appeared = letOffNew(touched.filter((f) => !(f in record.ids))); // made during the check, by a build
    touched = touched.filter((f) => !appeared.has(f));
    // saves made while the tests ran moved snapshots on disk, and this hook writes its own session back
    const disk = readState(root).sessions || {};
    for (const [k, x] of Object.entries(state.sessions)) if (isMap(disk[k]?.team)) Object.assign(x, { team: disk[k].team, teamHead: disk[k].teamHead });
    if (!t.ok && !mayBlock) {
      lines.push(`codehere ✕ ${cmd} · ${runResult(t)} · not sent back, limit of 3 reached`);
      save();
      report();
    }
    if (!t.ok) {
      s.stopBlocks++;
      save();
      const tail = t.output.split('\n').slice(-25).join('\n');
      sendAgentBack(
        [
          `Codehere ran \`${cmd}\` and it ${t.timedOut ? 'timed out' : 'failed'}. The task is not done yet.`,
          ...(t.code === 0 && !t.timedOut ? ['Its own summary counts failed tests, though the command exited 0.'] : []),
          'Last lines of output:',
          tail,
          'Fix the cause, then finish. Do not change or skip tests to make them pass.',
        ].join('\n'),
        (lines.push(`codehere ✕ ${cmd} · ${runResult(t)} · agent sent back · ${s.stopBlocks} of 3`), message())
      );
    }
    // ✓ only for intact evidence (DESIGN.md §1): not after a weakened test, nor after the
    // config that names the test command changed.
    // a run where the runner's own count says no test passed proves nothing (every test skipped, or none found)
    const counts = t.ok ? testCounts(t.output) : null;
    const nonePassed = Boolean(counts && !counts.passed);
    proven = !findings.length && !configChanged && !unread && !gitSettings.length && !noRecord && !touched.length && !nonePassed;
    // The same weakened check at a later stop gets a short line: the full one repeated on every stop of a session,
    // planning turns that changed nothing included (a hands-on run of rc.5; the owner's call, 26 Nov).
    const again = findings.length && !unread && s.tamperShown === key; // a diff that was not read is not called the same
    if (findings.length) s.tamperShown = key;
    const named = [...unfiled, ...weakenedIn.slice(0, 3)];
    const where = `${named.length ? ` · ${noTick(named.join(' · '))}` : ''}${weakenedIn.length > 3 ? ` · and ${weakenedIn.length - 3} more` : ''}`;
    if (again) passLine = `codehere ✕ ${cmd} passed · same weakened check as before${where}`;
    else if (findings.length) passLine = `codehere ✕ ${cmd} passed, but a check was weakened · ${noTick(findings.join(' · '))}`;
    else if (configChanged) passLine = `codehere ✕ ${cmd} passed, but .codehere/config.json changed during this session`;
    else if (unread) passLine = `codehere ✕ ${cmd} passed, but this session's diff could not be read · weakened tests not checked`;
    else if (gitSettings.length) passLine = `codehere ✕ ${cmd} passed, but git settings that change what a diff shows changed during this session`;
    else if (noRecord) passLine = `codehere ✕ ${cmd} passed, but Codehere has no record of the test files from session start · weakened tests may be missed`;
    else if (touched.length) passLine = `codehere ✕ ${cmd} passed, but test files or configs changed while Codehere ran the check · ${noTick(touched.slice(0, 3).join(' · '))}${touched.length > 3 ? ` · and ${touched.length - 3} more` : ''}`;
    else if (nonePassed) passLine = `codehere ✕ ${cmd} · 0 passed · no test ran`;
    else passLine = `codehere ✓ ${cmd} · ${runResult(t)} · re-run here · ${t.seconds.toFixed(1)} s`;
    if (proven) {
      state.lastGreen = { commit: git(root, 'rev-parse HEAD'), at: new Date().toISOString() };
      recordGreen(state, s);
      top.push('lastGreen', 'episodes');
    }
    lines.unshift(passLine);
  }

  // 4. a solved repeated error: the agent offers it to the team as a lesson (once per session).
  // Nothing is written here; the proof waits in the session for the lesson draft, and the person's
  // yes saves it. After the 3-block cap there is no offer, and the developer is told.
  const solved = Object.entries(s.errors).filter(([, n]) => n >= 2);
  if (solved.length && !s.lessonAsked) {
    s.lessonAsked = true;
    const [sig] = solved.sort((a, b) => b[1] - a[1])[0];
    const named = s.tests && s.tests[sig];
    if (mayBlock) {
      s.pendingLesson = lessonProofFor(root, sig, proven ? cfg.testCommand : null, changed, typeof named === 'string' ? named : '');
      s.stopBlocks++;
      sendAgentBack(
        [
          // the first line is fixed text: Copilot sends the reason back as a prompt, and the skip
          // compares this line, so the error's own text must not be in it
          'Before you finish: you hit and solved a repeated error.',
          `The error: ${printable(noTick(sig))}`,
          `Offer it to your team as a lesson: run \`${CLI} lesson "<short title>" --cause "<one line>" --fix "<one line>"\` and show the user the draft in one short message.`,
          `Codehere adds ${proven ? 'this test run as proof' : 'the error and the changed files'}; it saves the lesson only if the user says yes.`,
        ].join('\n'),
        message(),
        true
      );
    } else lines.push('codehere › repeated error solved · not offered as a lesson · limit of 3 reached');
  }

  save();
  report();
}
