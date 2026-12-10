# Codehere

When Claude Code says it is done, Codehere runs your tests and sends it back if they fail or a test was weakened.

The plugin runs the same hooks as the `codehere` CLI ([source](https://github.com/muhammadegaa/codehere/tree/main/v2)):

1. **Finish check.** When Claude stops, Codehere runs your test command itself. If the tests fail, or its scan finds a test skipped, deleted or weakened during the session, Claude is sent back to work with the reason, up to 3 times. The scan misses some weakenings, such as a single removed assertion ([what it catches and misses](https://github.com/muhammadegaa/codehere/tree/main/v2#known-limits)). You see one line:

   ```
   codehere ✕ npm test · 2 failed · agent sent back · 1 of 3
   codehere ✓ npm test · 48 passed · re-run here · 6.2 s
   ```

   A ✓ appears only for a test run Codehere made just now, when the scan found no test weakened in the session.
2. **Team rules.** `.codehere/rules.md` loads into every session. Ask Claude to add a rule, save a fix or ask the team for help, and it runs `npx codehere@2.1.0-rc.7` to print a draft. Codehere saves the draft only if your next message is a plain yes, such as "yes" or "save it".
3. **Short messages.** When you type "still broken", Codehere adds the last error, the failing test and the files changed.
4. **Repeated errors.** After the same error 3 times, Claude is told to stop and find the root cause first. A fix a teammate saved for the same error reaches Claude the first time it appears.

## Install

```
/plugin marketplace add muhammadegaa/codehere
/plugin install codehere@codehere
```

## Prerequisites

- Node.js 20 or later and git on `PATH`
- A test command Codehere can run, such as `npm test`, `pytest`, `go test ./...` or `cargo test`

## Set up a repo

The plugin does nothing in a repo until it is set up. Once per repo, in your own terminal:

```
cd your-project
npx codehere@2.1.0-rc.7 init --agent none
```

This finds your test command, writes `.codehere/`, adds `.codehere/local/` to `.gitignore`, and asks you to approve the command. `--agent none` writes no hook file, because the plugin runs the hooks. Commit `.codehere/` and `.gitignore`. Each teammate who installs the plugin runs `npx codehere@2.1.0-rc.7 approve` once in the repo. A Claude Code session already open when the repo is set up is not checked; start a new one.

If the repo was set up with plain `codehere init`, its `.claude/settings.json` runs Codehere too. Each event is then handled by whichever of the two claims it first, and the other stays quiet, so nothing runs twice. The repo's hooks call the `codehere` on your `PATH`. If that is older than 2.1.0-rc.7, both run every check until you update it to the plugin's version, and Claude is told to tell you how when the session starts.

## What it runs, reads and sends

- **Runs** your test command, only after you approve that exact command at your own terminal. Approvals are kept in `~/.config/codehere/approvals.json` (under `$XDG_CONFIG_HOME/codehere/` when that is set, as are the other files named below), outside the repo, so nothing that arrives through git can approve a command. If a pull or the agent changes the command, the finish check skips it and tells you. It also runs `git` to read what changed, and, when a session starts in a repo whose own hooks run Codehere, `codehere --version` to see which version they use. Claude runs `npx codehere@2.1.0-rc.7` for the team commands (rule, lesson, help, reply, brief), at the plugin's own version.
- **Reads** the hook input Claude Code passes: the session id, each prompt you type (to spot "still broken", a plain yes to a draft, or a vague request), and the command and output of Bash calls. Also your repo's files, `.codehere/`, and the session's transcript: its first line, to tell when the session began, and its end (up to 1 MB), to tell when a session is long.
- **Writes** session state to `.codehere/local/`, which is git-ignored. It also adds the start version of changed test files to git's object store (`.git/objects`), so the finish check can compare them later. After a plain yes to a draft, it writes the rule, lesson or help card into `.codehere/`, for you to commit. If `.codehere/` is removed while a session is open, by an uninstall or otherwise, the empty files that keep each event from running twice go in `~/.config/codehere/claims/` instead. Those older than an hour are deleted at the next session start or stop in a repo set up with Codehere. At each session start it also writes a small file in `~/.config/codehere/sessions/` naming the repo and counting send-backs, so the session stays checked if `.codehere/local/` is deleted; those are deleted after 30 days.
- **Sends** nothing about you or your code. The hooks make no network calls. There is no account, no server and no telemetry. The `npx` commands download `codehere` from npm, like any npx command. The CLI has one optional network call, which the hooks never make: `--gemma` summaries for briefs and help cards, sent only to Ollama on this machine.

## Limitations

- Without a test command, only the check for weakened tests runs.
- A run where the test runner reports 0 passed gets no ✓.
- The finish check checks the work of an agent doing its task. It is not a sandbox: an agent that sets out to defeat it through git's own machinery can hide a change from it. What the ✓ promises is in [finish-check-promise.md](https://github.com/muhammadegaa/codehere/blob/main/v2/docs/finish-check-promise.md).
- Approvals are per folder. Each git worktree or extra clone needs its own `npx codehere@2.1.0-rc.7 approve`.

## Uninstall

`/plugin uninstall codehere@codehere` removes the plugin. `npx codehere@2.1.0-rc.7 uninstall` removes Codehere from a repo. When `.codehere/` holds your team's rules or lessons, it keeps them and removes `.codehere/config.json`; once you commit that, the plugin stays quiet in the repo for every teammate's new sessions. A teammate's session that started before that keeps the check for weakened tests and reports the removed `config.json`, also when it is resumed later; the test command no longer runs, since it was in `config.json`. On your machine, Codehere stays off in that repo until you run `npx codehere@2.1.0-rc.7 init --agent none` there again.

## Reporting issues

Open an issue at [github.com/muhammadegaa/codehere/issues](https://github.com/muhammadegaa/codehere/issues) with the Claude Code version (`claude --version`), the plugin version shown in `/plugin`, and the line Codehere printed.
