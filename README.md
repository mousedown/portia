<div align="center">

# Portia

**Hand Claude Code an epic, get back one reviewed pull request.**

[![ci](https://github.com/mousedown/portia/actions/workflows/ci.yml/badge.svg)](https://github.com/mousedown/portia/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

[Install](#install) · [How it works](#how-it-works) · [Watch a run](#watch-a-run) · [Reference](docs/reference.md) · [portia.run](https://portia.run)

</div>

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/run-light.png">
  <img alt="portia view of one run: a wave map from the spine to wave 4, four children landed, two running and two pending, each with its gates, PR, model and tokens" src="docs/images/run.png">
</picture>

<sub>Screens are drawn by Portia's own renderer. The epics are invented test data, except [the real run](#what-it-proves) further down.</sub>

Portia is a Claude Code plugin plus a small CLI. Point it at an epic or a large story in Jira or GitHub Issues:

```text
/portia PROJ-123
```

It plans the work, writes the acceptance tests first, then fans the tickets out to parallel workers, each in its own git worktree. Every piece is gated and merged onto one integration branch, and you get a single PR to review at the end. **Portia never merges to `main`.**

Named for the judge in *The Merchant of Venice*, who hears the evidence before anything is decided.

| Good fit | Not a fit |
| --- | --- |
| A feature with some shared groundwork and several tickets that can be built side by side | A single small change (Portia declines it at planning time), or a batch of unrelated tickets (they would all ship as one PR) |

## Install

Four steps, from nothing to your first epic. You need [Claude Code](https://docs.claude.com/claude-code) and the [GitHub CLI](https://cli.github.com), logged in, on macOS, Linux or WSL. The installer adds everything else and tells you if either is missing.

**1. Add the plugin.** In Claude Code:

```text
/plugin marketplace add mousedown/portia
/plugin install portia@portia
```

This gives you the `/portia` and `/portia-setup` skills.

**2. Install the CLI.** In a terminal:

```sh
curl -fsSLo install-portia.sh https://raw.githubusercontent.com/mousedown/portia/952e498c0272f193bbd4ca921b559d386a613484/scripts/install.sh &&
  echo "f60e2a11ac9e68590a5ad6bbb426ebec418a3b19ee75a811c04cf6541b6393ab  install-portia.sh" | shasum -a 256 -c - &&
  bash install-portia.sh --ref 952e498c0272f193bbd4ca921b559d386a613484 --no-skills
```

This downloads the installer from one fixed commit and runs it only if its SHA-256 matches. `--ref` installs the CLI from that same commit, which git checks against its hash, and Bun, if you need it, is a fixed version with its own checksum. On Linux without `shasum`, use `sha256sum -c -`. `--no-skills` leaves the skills to the plugin.

**3. Set up your repository.** In a new terminal:

```sh
cd your-repo
portia init
```

**4. Hand it an epic.** In Claude Code, from the same repository:

```text
/portia GH-42
```

You approve the plan, sign off the acceptance tests, and review one PR at the end. If a run is interrupted, pick it up with `portia resume GH-42`.

<p align="center">
  <img alt="The real installer finishing in a terminal, then portia init asking where tickets live, proposing lint, typecheck and test from the repository's package.json, and saving the profile" src="docs/images/install.gif" width="760">
</p>

<sub>The real installer and wizard, run in a throwaway home directory. Typing is scripted and output is not edited: <a href="docs/demo/install.tape">see the script</a>.</sub>

> No `sudo`, and everything goes under your home directory. [Read the script](scripts/install.sh) first if you like. Portia never merges to `main`, and no run starts until you approve its plan.

### What setup asks

`portia init` reads your repository, then asks one question and shows you the rest. Press Enter to accept a suggestion, or Tab to edit it.

```text
◆  Where do your tickets live?
│  ● GitHub Issues (origin is acme/widget)
│  ○ Jira
│
◇  Settings
│  Tracker        GitHub Issues (acme/widget)
│  Checks         bun run lint, bun run typecheck, bun run test
│  Landing        each ticket's PR waits for CI
│  Workers        4 at once
│  Models         opus for hard tickets, sonnet for routine ones
│  Branch prefix  epic/<KEY>
│  Save to        ~/.portia/profiles/widget.ts
│
◆  Want to modify these settings?
│  ○ Yes / ● No
```

It proposes checks from your `package.json`, `Makefile`, `pyproject.toml`, `go.mod`, `Cargo.toml`, `Package.swift` or Xcode project, and asks if it finds none.

Would you rather talk it through? Run `/portia-setup` in Claude Code instead of `portia init`. Claude can read your repository and propose checks that no file names outright.

<details>
<summary><b>Using Jira</b></summary>

Set these before setup, then pick Jira when asked:

```sh
export JIRA_BASE_URL=https://your-team.atlassian.net
export JIRA_EMAIL=you@example.com
export JIRA_API_TOKEN=...
```

Then run an epic by its key: `/portia PROJ-123`.

</details>

<details>
<summary><b>Not a JavaScript or TypeScript repository?</b></summary>

Portia runs your checks in any stack, and setup proposes them for Python, Go, Rust and Swift. Acceptance gates are the exception: setup only writes your checks, so `{acceptance}` and `{owned}` steps need wiring by hand in the profile. See the [full example profile](examples/profile.example.ts).

A repository with no `package.json` skips the dependency install, and Portia has no setup step for other stacks yet. A check that needs a virtual environment or similar has to create it itself.

</details>

<details>
<summary><b>No CI on your repository?</b></summary>

Setup notices, and lands each ticket on its local gates, for epics of up to 4 tickets. CI still runs on the epic PR. You can change this under Landing. Larger epics need CI on each ticket's PR. See [`directLand`](docs/reference.md).

</details>

<details>
<summary><b>What gets installed, and what you need</b></summary>

| Installed | Where |
| --- | --- |
| Portia's source | `~/.portia/src` |
| The `portia` command | `~/.bun/bin/portia` |
| The `/portia` and `/portia-setup` skills | `~/.claude/skills/` (or `$CLAUDE_CONFIG_DIR/skills/`) |

| You need | Why | Check it |
| --- | --- | --- |
| [Claude Code](https://docs.claude.com/claude-code) | Runs the skill and the workers | `claude --version` |
| [GitHub CLI](https://cli.github.com), logged in | Opens and merges PRs, reads GitHub Issues | `gh auth status` |
| git | Worktrees, rebases, branches | `git --version` |
| [Bun](https://bun.sh) 1.2 or later | Runs the CLI | The installer adds it if it is missing |

Your project may need more: Postgres client tools if your profile sets `db`, Docker if it defines `services`, and Chromium for design checks.

</details>

<details>
<summary><b>Update or remove</b></summary>

To update, run the install command from the current version of this README, which names the newer commit. To remove Portia, run the copy of the installer that came with it:

```sh
~/.portia/src/scripts/install.sh --uninstall
```

| Installer flag | Does |
| --- | --- |
| `--ref <ref>` | Install this tag, branch or commit. Only a full commit hash pins the exact source |
| `--design` | Also install headless Chromium for design checks |
| `--no-skills` | Install the CLI only, for when the Claude Code plugin carries the skills |
| `--uninstall` | Remove the command and the skills. Your profiles and run state stay in `~/.portia` |

</details>

<details>
<summary><b>Troubleshooting</b></summary>

| What you see | What to do |
| --- | --- |
| `portia: command not found` | Add Bun's folder to your path: `export PATH="$HOME/.bun/bin:$PATH"`, and to your shell profile if a new terminal does not have it |
| `The GitHub CLI is not logged in` | Run `gh auth login` |
| `/portia` is not offered in Claude Code | Start a new session. If you set `CLAUDE_CONFIG_DIR`, check that it was set when you installed |
| `… already exists and is not a link` | Something else has that name. Move it, then run the installer again |
| `Portia runs on macOS and Linux` | On Windows, install inside WSL |
| `cannot tell which tracker this repository uses` | Run `portia init` in a terminal and pick one, or name it with `--answers` |
| `PORTIA_PROFILE … outranks the profile just written` | Unset `PORTIA_PROFILE` for this repository |

</details>

<details>
<summary><b>Other ways to install</b></summary>

**From a checkout,** to work on Portia itself. The installer links your checkout instead of cloning, and keeps the dev tools:

```sh
git clone https://github.com/mousedown/portia.git
cd portia
./scripts/install.sh
```

**Without the plugin.** The installer on its own links the skills into `~/.claude/skills` as well as installing the CLI:

```sh
curl -fsSLo install-portia.sh https://raw.githubusercontent.com/mousedown/portia/952e498c0272f193bbd4ca921b559d386a613484/scripts/install.sh &&
  echo "f60e2a11ac9e68590a5ad6bbb426ebec418a3b19ee75a811c04cf6541b6393ab  install-portia.sh" | shasum -a 256 -c - &&
  bash install-portia.sh --ref 952e498c0272f193bbd4ca921b559d386a613484
```

If you use both the plugin and this full install, you will see each skill twice, as `/portia` and `/portia:portia`. Either one works. The plugin lives in [`plugin/`](plugin/).

**From npm** is not available yet: `@mousedown/portia` is published with the first release.

</details>

## How it works

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/how-it-works-light.svg">
  <img alt="Plan, which you approve; spine, which you sign off; waves of parallel workers, each rebased, re-gated and squash-merged; epic PR, ready when every acceptance test passes; which you merge" src="docs/images/how-it-works.svg">
</picture>

1. **Plan.** Portia reads the epic and its tickets and shows you a wave table: which tickets run together and which wait for others. Nothing is written until you say yes. The plan is stored in the tickets themselves.
2. **Spine.** One worker lands the shared code (schema, types, API shapes) and writes every acceptance scenario as a failing test. You sign off that the tests describe the feature.
3. **Waves.** Ready tickets run in parallel, each in its own worktree with its own port and database. Each one is rebased, re-gated, PR'd into the integration branch and squash-merged once CI passes.
4. **Epic PR.** When every ticket has landed and the acceptance tests pass, the epic PR is marked ready. **You review and merge it.**

### See the whole plan first

Before any worker starts, Portia publishes the plan as a private Claude page you can share. It has a map of every wave, with each child linked to the children it waits on. Hover a child to see what it waits on, what it unblocks and why. Under the map, wave tabs list each child's dependencies and the acceptance scenarios it delivers, each one a line you can expand into Given, When and Then. `portia view` links to the page from the run.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/plan-light.png">
  <img alt="The plan page's wave map for a 21-child epic: a spine and five waves of cards, one child hovered with the children it waits on and the ones it unblocks highlighted, and a tooltip with its reason and scenarios" src="docs/images/plan.png">
</picture>

### What it proves

- **Before a child merges**, its gates run again on the head rebased onto the integration branch, not on the branch the worker left.
- **Nothing breaks what landed.** The ratchet re-runs every scenario that earlier children made pass, so a later child cannot quietly undo one.
- **The epic PR is ready** only when every acceptance spec written at the spine passes.

Here is that record from a real run: one of our eval epics, eight tickets, all landed, in about 23 minutes and 3.71M tokens. The child's evidence names the scenario it proved and the test that proved it.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/real-run-light.png">
  <img alt="portia view of a finished eval run: 8 of 8 children landed across a spine and three waves, each with its gates, PR, model and tokens" src="docs/images/real-run.png">
</picture>

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/real-child-light.png">
  <img alt="portia view of one landed child: scenario R1 proven by a named test run with 2 passing, its task and exit gates all green, and every file inside its declared paths" src="docs/images/real-child.png">
</picture>

### It stops and asks

Portia asks you, instead of guessing, when:

- the plan needs your approval
- the acceptance tests need sign-off
- a worker parks with a question
- `main` conflicts with the integration branch
- a spend cap is reached

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/child-parked-light.png">
  <img alt="portia view of a parked child: the worker asks whether it may add a migration outside its declared paths" src="docs/images/child-parked.png">
</picture>

## Watch a run

`portia view` is a live terminal view of every run: what is running, what waits on you, and what landed, with the machine's load, memory, disk and worker slots in the header. Portia usually runs on a machine of its own, so it works well over SSH. Piped, it prints plain tables.

```sh
portia view                    # every run
portia view PROJ-123           # one run: its children by wave
portia view PROJ-123 PROJ-130  # one child: evidence, gates, files, worker, attempts
```

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/home-light.png">
  <img alt="portia view home: the Portia banner, the build machine's load, runs grouped as waiting on you, in session and awaiting judgement, and a worker's parked question ready to answer" src="docs/images/home.png">
</picture>

When a worker parks with a question, Home shows it, and you can type your answer right there.

Press `g` on a run for the gate matrix, which shows every child's gates step by step, the steps that fail most often, and whether the base was already failing.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/run-gates-light.png">
  <img alt="portia view gate matrix: each child's task and exit gate steps, one child failing at unit, with what often fails and the baseline below" src="docs/images/run-gates.png">
</picture>

Press `w` on a child for its worker's live transcript: what it read, what it wrote, and what its tests said.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/worker-light.png">
  <img alt="portia view of a worker: the live transcript of a child's Claude Code session, its reads, writes and test runs" src="docs/images/worker.png">
</picture>

<details>
<summary>Keys</summary>

The footer shows the keys that work on the current page.

| Key | Does |
| --- | --- |
| `↑` `↓` | Move, or scroll |
| `→` | Open: a run, a child, a child's worker |
| `⏎` | Open; on a child, expand the evidence, gate failure or attempt under the cursor; on Activity, unfold the row |
| `←` `esc` | Back to the page you came from |
| `a` `m` | Activity, Machine (beside Home) |
| `g` | Run: children list or gate matrix |
| `w` | Child: the detached worker's live log |
| `o` | Open the PR of what is selected |
| `n` | Start a run, or resume one that waits: `:new KEY` |
| `y` `e` | Copy the key, or on a child the worktree path; open the worktree in `$EDITOR` |
| `/` `:` `?` `q` | Filter or search, command, help, quit |

See [`portia view`](docs/reference.md#watching-runs-portia-view) for the rest.

</details>

## Questions

**Does it merge to `main`?** No. Children squash-merge onto the integration branch (`epic/<KEY>` by default). The epic PR into `main` is yours to review and merge.

**Who decides the waves?** The skill drafts the plan, `portia check` rejects one where two children in a wave touch the same file or the spine does not own the acceptance specs, and you approve the wave table before anything is written. The plan then lives as a block on each ticket.

**What does a run cost?** Tokens, capped. `spend: { worker, wave, epic }` in the profile sets the caps, `dispatch` refuses past any of them, and the run stops to ask you.

**How is it different from Claude Code subagents?** Subagents run tasks. Portia adds what goes around them: a spine that lands the shared contracts and failing acceptance tests first, an isolated worktree, port and database per worker, gates run again after every rebase, and one PR at the end.

**Where does it run?** On your machine, or better, a machine of its own that you open over SSH and watch with `portia view`.

## Learn more

- **[portia.run](https://portia.run)**: the site.
- **[Reference](docs/reference.md)**: how a run works, every profile field, the plan block format, the CLI, gates, safety rules and development.
- **[Full example profile](examples/profile.example.ts)**: every option, including a database, Docker services and design checks.

## Privacy

Portia has no server and collects nothing. It sends no data anywhere of its own.

- **What runs:** Claude Code, `git`, the GitHub CLI and your tracker's CLI, on your machine and signed in as you. Claude Code sends your sessions to Anthropic as it always does. `gh` reads your issues and pushes branches and PRs to your repositories.
- **The plan page** is published as a private Claude page under your own account. It loads its fonts from Google Fonts when it is opened.
- **What it keeps:** profiles and run state under `~/.portia` on your machine.

## Security

Please report a vulnerability privately, not in a public issue: see [SECURITY.md](SECURITY.md).

Portia's rules keep a run honest, but they are not a sandbox. Workers are Claude Code sessions that read your tickets, run commands and inherit your environment's tokens, so only run epics from a tracker whose writers you trust, ideally on a machine of its own. [What these rules do not protect against](docs/reference.md#what-these-rules-do-not-protect-against) has the detail.

## License

[Apache License 2.0](LICENSE). Contributions welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).
