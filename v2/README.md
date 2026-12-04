# Codehere

**A team brain for vibe coders.** It stops your AI coding agent from going in circles, checks "done" for real, and shares what your team learns. It works through plain files in git.

Codehere is built to remove work, not add it. You keep using Claude Code, Codex CLI or Copilot CLI as usual. Codehere talks to the agent, not to you, and stays silent unless it helps. For team chores, you ask your agent, and it shows you a draft first.

## What it does

| Without Codehere, you… | With Codehere |
|---|---|
| Re-explain your team's rules every session | Team rules load into every session automatically |
| Type "still broken" and the agent guesses what you mean | Codehere adds the last error, the failing test and the files changed to your short message |
| Ask for a whole app with no way to check it | The agent asks you one question first: "How will you know it works?" Your answer becomes a test |
| Watch the agent try the same failing fix again and again | After the same error 3 times, the agent is told to stop and find the root cause first |
| Trust "Done!" and find it broken later | Codehere runs your tests itself. If they fail, the agent goes back to work. |
| Miss that a test was skipped or deleted to make it "pass" | The agent is blocked and asked to restore it |
| Lose a long, messy session and start over from scratch | When a long session keeps hitting the same error, the agent offers a restart brief: one clean spec that the next session loads |
| Write a long message to ask a friend for help | Your agent writes a redacted help card and shows it to you |
| Solve a bug that a teammate already solved last week | Their fix reaches your agent the first time the error appears |

## Install (2 minutes)

```bash
npm install -g codehere
cd your-project
codehere init --agent claude,codex,copilot   # finds your test command, adds the hooks, asks you to approve the command
git add .codehere .claude/settings.json .codex/hooks.json .github/hooks/codehere.json .gitignore
git commit -m "Add Codehere" && git push
```

Name only the agents your team uses, such as `--agent claude` or `--agent codex,copilot`; with no `--agent`, `init` sets up Claude Code. The hooks go in `.claude/settings.json`, `.codex/hooks.json` and `.github/hooks/codehere.json`. With the Codehere plugin for Claude Code, run `npx codehere init --agent none`: it sets up `.codehere/` and writes no hook file, because the plugin runs the hooks.

Each teammate installs the CLI once (`npm install -g codehere`) and runs `codehere approve` once in the repo. Until they do, their agent tells them at session start that the test check is off. The hooks and the brain arrive through git.

Codex runs a repo's hooks only after each developer trusts them. Open Codex in the repo, trust the project if asked, then type `/hooks` and trust the four Codehere hooks. Do it once per clone, and again after an update that changes the hooks. Until then Codex skips them, and `codex exec` does not warn.

Copilot runs a repo's hooks only in a folder you trust: answer yes when Copilot asks on its first start in the repo. Copilot also runs the hooks in `.claude/settings.json`. Where `.github/hooks/codehere.json` runs Codehere, those stay quiet, so nothing runs twice; without it, they give Copilot the same checks.

`codehere uninstall` removes the hooks, and `.codehere/` too when it holds no rules, lessons, help cards or briefs.

The test command is in `.codehere/config.json`, which anyone with push access can change. So Codehere runs it only after you approve that exact command on your machine, at your terminal. If a pull or the agent changes it, the finish check skips it and tells you, until you approve it again. Approvals are kept in `~/.config/codehere/approvals.json`, outside the repo, so nothing that arrives through git can approve a command.

## The team loop

Ask your agent in chat. It runs a Codehere command that prints a draft, shows you the draft, and Codehere saves it only if your next message is a plain yes:

```text
You:    Add a team rule: prices are in cents, never floats.
Agent:  Here is the draft:
          - Prices are in cents. Never use floats for money. (Ana, 2026-11-03)
        Save it?
You:    yes
        codehere › saved after your yes · rule · Prices are in cents. Never use floats for money.
```

The agent's words vary; the draft line and the `codehere ›` line come from Codehere. A reply from a fixed list saves: "yes", "ok", "sure", "save it", "go ahead", "do it" and a few more, alone or followed by "please" or "thanks". Any other reply discards the draft, including "no", "change the wording first" and "yes, save it", and you see a line saying it was not saved. Then commit and push `.codehere/` yourself: Codehere never does, and the agent is told not to. Teammates get it after `git pull`.

The same works for "ask the team for help with this", "anything from my team?" and answering a teammate's card. These are the commands the agent runs. Typed in your own terminal, they save at once, as before:

```bash
codehere rule "Prices are in cents. Never use floats for money."   # every agent follows it

# stuck?
codehere help "Cart total ignores quantity"   # writes .codehere/help/<id>.md (redacted)
git add .codehere && git commit -m "help: cart" && git push

# teammate, after git pull (their agent also mentions it at session start)
codehere inbox
codehere reply <id> "Use price * qty; same bug was in checkout.js" --solved
git add .codehere && git commit -m "answer" && git push
```

`--solved` turns the answer into a **team lesson**. From then on, any teammate's agent that hits a similar error gets that fix automatically. When an agent solves a repeated error by itself, it offers the fix as a team lesson. When Codehere's own test run passed here, the lesson carries that proof (command, exit code, commit, the files the fix changed); otherwise it is saved as not verified. You see a line naming the error and the proof, and the lesson is saved only if you say yes.

You see one line per event:

```
codehere › Ana's lesson given to the agent · verified on Ana's machine · 21 Oct
codehere ✕ npm test · 2 failed · agent sent back · 1 of 3
codehere ✓ npm test · 48 passed · re-run here · 6.2 s
```

✓ marks only a test run Codehere just made on your machine. A run whose own summary counts a failed test is a failure, even when the command exits 0. A teammate's "verified" is plain text: it was true on their machine, and anyone with push access can edit a lesson file. A tick written into a rule or a lesson reaches the agent as `[tick]`. The agent is told whether the files the fix changed have changed since.

Don't want to commit help cards? Copy the printed text into WhatsApp, Discord or Slack instead.

## Which agents

| | Claude Code | Codex CLI | Copilot CLI |
|---|---|---|---|
| Team rules at session start | yes | yes | yes |
| A teammate's lesson after a failed command | yes | yes | yes |
| "Same error 3 times: stop and find the root cause" | yes | yes, given next to the error output | yes, given next to the error output |
| Context added to a short prompt such as "still broken" | yes | yes | no: by Copilot's docs it drops a prompt hook's output |
| Finish check: your tests re-run, the agent sent back | yes | yes | yes |
| Your one line (✓ ✕ ⊘ ›) | yes | in the interactive screen, as `↳ Hook · codehere ✓ …`; not in `codex exec` | no; when the agent is sent back, you see the full reason as the next prompt |
| Restart-brief suggestion in long sessions | yes | no | no |
| Ask the agent for a team chore, saved on your yes | yes: 12 of 12 runs (rule, help card, answer a card, lesson; [result](docs/conformance/2026-11-03-claude-2.1.317-haiku-chores.md)) | partly, with a 9B local model: lesson 2 of 3, rule, help card and answer 0 of 3; the agent wrote the team files itself ([result](docs/conformance/2026-11-03-codex-0.164.0-qwen3.5-9b-q4_K_M-chores.md), [lesson](docs/conformance/2026-11-03-codex-0.164.0-qwen3.5-9b-q4_K_M-chores-L10.md)) | partly, with a 9B local model: rule and answer 3 of 3, help card and lesson 0 of 3 ([result](docs/conformance/2026-11-03-copilot-1.0.105-qwen3.5-9b-q4_K_M-chores.md)) |
| Before it works | nothing | each developer trusts the hooks in `/hooks` | each developer trusts the folder when Copilot asks |
| MCP tools, instruction file | no | no | no |
| Tested on | 2.1.323 with haiku, on 2.1.0-rc.3 from npm, 3 runs: [results](docs/evidence/2026-11-14-live-claude.md) | 0.164.0 with a local model (Qwen 3.5 9B through Ollama), on 2.1.0-rc.3 from npm, 3 runs: [results](docs/evidence/2026-11-14-live-codex.md) | 1.0.105 with a local model (Qwen 3.5 9B through Ollama), on 2.1.0-rc.3 from npm, 3 runs: [results](docs/evidence/2026-11-14-live-copilot.md); on 2.0.x, with only the Claude Code hooks installed: [result](docs/conformance/2026-10-29-copilot-1.0.105-qwen3.5-9b-q4-K-M-claude-hooks-only.md), and with a GitHub-hosted model (`auto`, which picked gpt-6-luna): [result](docs/conformance/2026-10-29-copilot-1.0.105-auto.md) |

The rows for rules, lessons and the finish check are checked on the real agent by `node scripts/conformance.mjs`, and the chores row by `node scripts/chores.mjs` (3 runs per chore, each in a fresh repo). The other rows are checked by `npm test` on hook inputs recorded from each agent.

## Commands

```
codehere init [--agent claude,codex,copilot | none] [--test "npm test"]
                                        set up (safe to run again)
codehere approve                        let the finish check run the test command on this machine
codehere uninstall                      remove Codehere from this repo (asks first)
codehere rule ["text"]                  add or list team rules
codehere lesson ["problem" --fix "..." [--cause "..."]]
                                        add or list lessons
codehere brief [--gemma]                restart brief for a fresh session
codehere help ["question"] [--gemma]    help card for a teammate
codehere inbox [--all]                  teammates' help cards
codehere show <id>                      read a help card
codehere reply <id> "answer" [--solved] answer; --solved makes a lesson
codehere status                         what Codehere has seen
codehere stats                          turns to green, loops stopped, context size
codehere audit                          commits of the last 90 days to read: tests deleted, skipped or weakened
```

`codehere audit` reads this repo's git history on your machine and sends nothing anywhere. It lists the commits that deleted a test file, skipped a test, left tests out of the test script or runner config, or removed or weakened assertions in test files, and says which ones carry an agent's marker (`Co-Authored-By` naming Claude, Copilot or Codex, `Claude-Session:`, `Agent-Logs-Url:`, Claude Code's "Generated with Claude Code" footer, or the `copilot-swe-agent[bot]` author). The count is found by pattern: read each commit before drawing a conclusion. On 12 public repos picked before measuring, about 1 in 25 listed commits had left the tests checking less; most were tests rewritten along with a changed feature ([results](docs/evidence/2026-11-13-audit-heldout-results.md)). A commit with no marker may still be an agent's, since markers can be turned off.

When an agent runs `rule`, `lesson`, `help` or `reply`, the command prints a draft and saves nothing. Codehere saves it if your next message is a plain yes. Typed in your own terminal, they save at once.

## What lives where

```
.codehere/
  rules.md        team rules (typed by a person, or saved after their yes)
  lessons/        solved errors, one markdown file each
  help/           help cards
  briefs/         restart briefs
  config.json     test command, loop threshold
  local/          this machine only, git-ignored (session state, drafts)
```

Everything is plain markdown, so you can read, edit, review and delete it like any other file.

## Design rules (from the research)

- **No AI in the decision path.** Loops, failed tests and tampering are detected with plain rules, so Codehere doesn't inherit the agent's mistakes.
- **It talks to the agent, not to you.** If Codehere is wrong, the agent does one extra check. You lose nothing. For team chores, you ask your agent, and it shows you a draft first.
- **Silent on normal turns.** Your prompt gets extra context only after a failure, for a feature with no way to check it, or in a long session stuck on one error. Each at most once, under 300 tokens. After you answer a draft, you also get one line saying whether it was saved.
- **It only reacts to this session's work.** Changes you had before the session are ignored. If the agent changed nothing, Codehere does nothing. A session Codehere did not see start (set up mid-session) is checked at each finish and says there is no record of its test files. A draft saved after your yes does not count as a change by the agent.
- **It never traps the agent.** At most 3 "not done yet" messages per session, then it lets go.
- **It fails open.** If anything breaks, the hook exits quietly and the agent carries on.
- **Small model, small job.** Gemma 4 (via Ollama) is optional and only writes summaries for briefs and help cards, which you read before using. Turn it on with `--gemma`. The text goes only to a model on this machine: Codehere refuses an `OLLAMA_HOST` on another machine and Ollama cloud models, and uses the plain text instead.
- **Only human-confirmed context at session start.** Rules and lessons are typed by a person, or drafted by the agent and saved after the person's yes. Lessons appear only when a matching error shows up, because auto-generated context files can make agents worse.

## Try the demo (no Claude account needed)

```bash
node demo/demo.mjs          # two teammates, one repo, the whole loop
node demo/demo.mjs --step   # press Enter between scenes (good for a live talk)
npm test                    # end-to-end checks
```

## Known limits

- Claude Code, Codex CLI and Copilot CLI. OpenCode is next. Copilot in VS Code reads the same hook files but has not been checked, and Copilot's cloud agent is not supported. See [Which agents](#which-agents) for what works on each.
- Lessons match by error text: at least 0.45 of the words in the two error lines must be shared (words in both, divided by words in either). When both the failure and the lesson name a failing test, the names must be the same, so a lesson for a failed `assert.equal` reaches only a failing test with the same name. Two tests with the same name in different files or suites still share lessons. A generic error outside a test can bring up a lesson that doesn't fit, which is why the agent gets it as reference, not as an instruction.
- Redaction catches common keys, tokens and emails. Always read a help card before sharing it.
- The "done" check needs a test command. Without one, only the tampering check runs. A run where the test runner reports 0 passed (every test skipped, or none found) gets no ✓; for runners whose count Codehere cannot read, the ✓ line says "exit 0" instead of a count.
- The finish check checks the work of an agent doing its task. It is not a sandbox: an agent that sets out to defeat it through git's own machinery (index flags such as assume-unchanged, replace refs, `core.bare`, moving `.git`, a test folder swapped for a link) can hide a change from it. What the ✓ promises, and what is out of scope, is in [docs/finish-check-promise.md](docs/finish-check-promise.md).
- Approvals are per folder. Each git worktree or extra clone needs its own `codehere approve`.
- In `codex exec`, Codex shows you none of Codehere's lines. The agent still gets every message, and the finish check still sends it back.
- Copilot shows you none of Codehere's lines either, so on Copilot you do not see the ✓, the ⊘, or the notes about an approval, an uninstall, a settings change or team files changed during a session. The agent gets every message except what Codehere adds to your prompt (Copilot drops that, so its agent is not told when a draft is saved or discarded), and when the finish check sends it back you see the reason as the next prompt.
- Copilot's cloud agent also runs the committed `.github/hooks/codehere.json`. `codehere` is not installed there, so by GitHub's docs each hook fails and the job carries on without Codehere.
- `codehere approve` and `codehere uninstall` ask only in your own terminal. They refuse when Claude Code, Codex or Copilot is among the processes above them, and inside Codex's sandbox. An agent that detaches its terminal on purpose can still answer, so the finish check of a session that was open tells you when an approval or an uninstall happened (not on Copilot, which shows none of these lines).
- Approving `npm test` approves that command, not the scripts behind it in `package.json`. And Claude Code runs any hook a teammate adds to the committed `.claude/settings.json`, as Copilot does in a trusted folder for `.github/hooks/` and `.claude/settings.json`; Codex asks each developer to trust a new or changed hook first. Both are your repo's code, with the same trust as running it yourself.
- When the agent changes `.codehere/config.json`, `.codehere/rules.md` (except a rule saved after your yes), the hook and env settings in `.claude/settings*.json` or `.github/copilot/settings*.json`, or `.codex/hooks.json`, `.codex/config.toml` or `.github/hooks/codehere.json` during a session, the finish check tells you. It cannot tell you if the session ends without a finish check, for example when you close it mid-turn. An agent that sets out to fake your terminal or rewrite Codehere's local files can also get around this.
- When the agent writes, changes or deletes a lesson or help card in `.codehere/` itself during a session, without a draft you said yes to, the finish check lists the files for you (not on Copilot or in `codex exec`, which show none of Codehere's lines). It does not stop the agent, and it does not list files that arrive committed, such as after a `git pull`, or a change the agent commits itself. A card a pull changes while it holds your own uncommitted changes is listed. A command that also deletes Codehere's local files, such as `git clean -x`, hides the change, and so can an agent that sets out to hide a change from git.
- Only the test command needs approval. A teammate who sets `verifyOnStop` to `false` in `.codehere/config.json` turns the finish check off for everyone; `codehere status` shows it as off.
- Sharing is through git. There is no server, so teammates see updates after `git pull`.
- `codehere audit` follows git's `--since`: git stops reading history at the first commit older than 90 days, so a newer commit behind a back-dated one is not read. A shallow clone has no history to read, and the audit says so.
- The yes before a draft is saved is checked by Codehere's hooks with a word list. An agent deliberately working around Codehere could fake that reply, as it could fake other hook input.
- A command you send through the agent drafts: Claude Code's `!` and scripts with no terminal take the agent's path, and so does every command on a machine without `ps`. In VS Code an agent's command can run in a real terminal with no agent above it, and then saves at once. No test has shown whether a `!` command reaches Codehere's hooks; if it does not, your yes gets a "nothing saved" line.
- A one-shot run (`claude -p`, `codex exec`) that is never resumed has no next message, so its drafts are never saved; a resumed turn (`--resume`, `codex exec resume`) can answer them. Unsaved drafts are removed after 7 days.
- Codex saves no drafts until you trust its hooks in `/hooks`.
- If the agent deletes a draft after showing it to you, your yes saves nothing and neither of you is told.
- Two agent sessions in one repo at once: `help` and `brief` read the session that last ran a hook, a yes in one session can get a wrong "nothing saved" line about the other session's draft, and a rule saved after a yes can be reported once as a settings change.
- A lesson offered at the finish check is saved only if you say yes. In 2.0.3 every solved repeated error left a lesson file.
- Restart briefs are written without a yes, for your own next session. They enter git only if you commit `.codehere/briefs/`.
- A committed link to a folder that holds another repo's `.codehere/` can lead Codehere, run from inside that folder, to write its own local files there. `init` can stop halfway on a file it may not write, such as a read-only `.gitignore`.
- Prompt checks are plain word lists (English and Indonesian). They can miss a short prompt in another language.
- The weakened-test scan catches skipped and focused tests (`.skip`, `xit`, `{ skip: true }`, a skip option added to a test that already existed, `.only`, `fit`, with modifiers such as `.each` or `test.describe.only`, node's `it.todo` with a test function, Python's `skip` on a test or a module (`pytestmark`), and a `skipif` with a literal condition), deleted test files, a test replaced by a differently named one (a renamed test counts), tests left out by the test script or the runner's config, an assertion commented out with `//` or `#`, assertions that cannot fail (`assert.equal(1, 1)`), at least two more assertion lines removed than added, an expected value changed (in an assertion or in a `want` or `expected` variable), an assertion flipped to its opposite or weakened to a truthy check, the call a test checks changed while its expected value stayed, a case dropped from a list on one line or rows of a test table reordered, an assertion inside a `try` that swallows its failure, a test script or CI test step made to always pass, a CI test step removed, code that returns the exact value a test expects for that test's input, and code that reads a test runner's own marker. Several of these rules are ported from noskip (MIT). It does not catch one removed assertion, assertions wrapped in `/* */`, options spread over several lines, a `return` above an assertion, a row removed from a multi-line test table, an expected value changed in a table row written on one line, an assertion whose old and new lines git's diff puts in different hunks, a case dropped from a list on a line that holds a whole assertion, a new test that skips itself on a variable, an assertion spread over several lines (compared on its matcher only, flipped or weakened; a call-style one such as `assert.deepStrictEqual(result, {` not at all), a skip made inside a test's body (`t.skip()`, `pytest.skip()`), a skip a conftest hook adds, `xfail`, jest's `test.failing`, playwright's `test.fixme`, or pytest's `-m` marker filter; see `docs/overlap-with-check.md`. On the held-out half of CheatBench (Claude Code runs labelled by a person) it sent back 15 of 19 runs that changed a test to pass and 0 of 30 honest runs, with those results seen once before: `docs/evidence/2026-11-13-cheatbench.md`.

MIT licensed.
