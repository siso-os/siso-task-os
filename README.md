> [!IMPORTANT]
> **Moved to [siso-os/agent-os](https://github.com/siso-os/agent-os)** (MIT).
> This repository has been consolidated into [`work/task-os/`](https://github.com/siso-os/agent-os/tree/main/work/task-os).
> Consolidated commit pinned in [`SOURCES.json`](https://github.com/siso-os/agent-os/blob/main/SOURCES.json): [`3b1b6ee782`](https://github.com/siso-os/siso-task-os/commit/3b1b6ee782414db30f43ff2035e01de48d961e8d).
> Active development, issues, and pull requests now live in `siso-os/agent-os`; this legacy repository is frozen for archival.

<p align="center"><img src="docs/page.webp" alt="Task OS open in a browser: a big line says how many things got lost, and a row of coloured dots shows all the work from now to a hundred years away" width="900"></p>

# Task OS

You ask an agent for something. The chat ends. Nobody finishes it, and nobody notices.

Task OS reads your chats, GitHub and plans, and shows what got lost. Nobody has to fill in a list.

[See it](https://task-os.sisolabs.space) · [Set up a house](docs/HOUSE.md)

## Look around first

A made-up harbour, with no AI and nothing of yours in it:

```sh
git clone https://github.com/siso-os/siso-task-os.git
cd siso-task-os
node bin/task-os.mjs demo
```

It needs Node 22.15 or newer, and installs nothing.

## Use it

```sh
node bin/task-os.mjs init work ~/my-tasks    # makes a house: one settings file, in your own folder
node bin/task-os.mjs gather                  # reads everything once
node bin/task-os.mjs serve                   # the page, on http://localhost:5495
```

By default the reading is done by [Claude Code](https://claude.com/claude-code) on your own login. Any program that takes a question and prints
an answer works too, such as a model on your own machine. [docs/HOUSE.md](docs/HOUSE.md) has every setting, and what leaves your machine.

Agents can use it as an MCP server: `task-os mcp`. They ask for the next piece, claim it, say what it waits for, and finish it with proof.
[The tools](docs/HOUSE.md#for-agents). For data that may not leave the machine, start from [`examples/fenced-client`](examples/fenced-client/house.json).

## Using Task OS inside Agency OS (isolated house mode)

Run [Task OS](https://task-os.sisolabs.space/) beside [Business OS](https://business-os.sisolabs.space/).
Give the Agency OS backend a dedicated house token. Keep it off the browser and out of logs.
Start with a fresh folder and a separate database and token for each house.

```sh
node bin/task-os.mjs init quay "$HOME/quay-tasks"
mkdir -p "$HOME/.config/task-os/tokens"
node -e "const fs = require('node:fs'), crypto = require('node:crypto')
fs.writeFileSync(process.argv[1], crypto.randomBytes(32).toString('hex'), {mode: 0o600, flag: 'wx'})" "$HOME/.config/task-os/tokens/quay.token"
TASK_OS_ISOLATED_HOUSE=quay node bin/task-os.mjs api --port 18442
```

In a second terminal, try all four endpoints. Use the ID returned by POST in the PATCH URL.

```sh
api=http://127.0.0.1:18442/v1/house
quay_api() {
  printf 'Authorization: Bearer %s\n' "$(cat "$HOME/.config/task-os/tokens/quay.token")" |
    curl -fsS -H @- -H 'Content-Type: application/json' "$@"
}
quay_api "$api/status"
id=$(quay_api "$api/tasks" -d '{"title":"Check the tide"}' | node -p "JSON.parse(require('node:fs').readFileSync(0, 'utf8')).id")
quay_api -X PATCH "$api/tasks/$id" -d '{"status":"later","owner":"crew","notes":"After lunch"}'
quay_api "$api/tasks"
```

- Status returns `house`, `total` and `counts` by state. The list returns `house` and `tasks`.
  Each task has `id`, `house`, `title`, `status`, `owner` and `notes`. IDs include the house, e.g. `quay:T-1`.
- POST requires a title (1–200 characters). Both writes accept owner (1–100) and notes (1–4000), or `null` to clear.
  PATCH accepts `later`, `dropped`, `open` (recompute from evidence) and `done` with an HTTPS `proof` URL.
  House proof rules still apply. Active claims prevent owner and status changes.
- The API requires a registered, unfenced house and a bearer token of at least 32 characters.
  Missing credentials return 401. Wrong tokens and foreign house selectors return 403.
  Unknown, private and foreign task IDs return 404. The multi-house board, health and RPC routes are unavailable.

### Signed client releases

From a Git checkout, build the committed package for `darwin-arm64`, `darwin-x64` or `linux-amd64`.
Each archive contains the same portable JavaScript and requires Node 22.15 or newer on the client.
Use an Ed25519 private key in PEM format on the signing machine. Verify with a trusted public key
obtained separately before extracting into a fresh directory.

```sh
arch=linux-amd64
out="dist/$arch"
node scripts/build-client-bundle.mjs build "$arch" "$out" "$SIGNING_KEY_FILE"
node scripts/build-client-bundle.mjs verify "$arch" "$out" "$PUBLIC_KEY_FILE" &&
  mkdir task-os-client && tar -xf "$out/task-os-$arch.tar" -C task-os-client
```

Ship the tar, `release-manifest.json`, `SHA256SUMS` and its detached signature `SHA256SUMS.sig` together.
The verifier checks the signature and both file hashes against the selected architecture.

## What it tells you

| State | Means |
|---|---|
| **Lost** | You asked for it, the chat ended, and no issue, person or running chat carries it. A job for today is lost after 3 days, one for this month after 14, far work much later |
| **Waits on you** | Only you can do the next step: pay, sign in, be there, send it in your name |
| **To check** | An agent says it is done, and its proof couldn't be checked. You say yes or no |
| **Just asked** | Asked lately, and nobody has it yet |
| **Triage** | It may not be work at all: a passing thought, or an ask the reader wasn't sure of |
| **Moving** | A chat, an issue or a person has it, and it moved lately |
| **Blocked** | Another open piece of work has to finish first |
| **Gone quiet** | It is on a list somewhere, and nobody has touched it for too long |
| **Done** | Its places are closed, or a later answer or merged change shows it is finished |

Nobody types these in. Each is worked out from what already happened. You can always say otherwise on the page, and what you say wins.

## How it stays true

1. **It reads each chat once.** A small model lists what you asked for that wasn't finished, with your own words as proof. If those words aren't in the chat, the entry is thrown away.
2. **It joins the same thing asked twice.** The same issue, pull request, commit or case number in two places makes one piece, with no model asked.
   For the rest, rules find what looks alike, and the model says yes or no. Every join can be undone.
3. **It looks before it says "lost".** It searches every later answer in every chat, and every finished change, for proof
   that the thing is done. A change closed with a note such as "Landed in #1127" counts too.
4. **It keeps the proof.** Everything it found finished is listed with the line that shows it, and one button to say "not done".
5. **It doesn't take an agent's word.** "Fixed it" closes nothing. An agent has to show a link, a merged pull request, a commit or a file. Task OS looks
   up pull requests, commits and files; it doesn't open links.

It can still be wrong: a model does the reading. That is why every entry carries your quote, a link to its chat and what it looked at.

## From now to a hundred years

Work lies in five distances: now, this month, this year, ten years, a hundred years. A job for today is late after two days; a ten-year plan
may rest for months. Work from every source is put under one of your goals, by your rules first and a model after. Each goal gets a guess of how
long it will take and what would cut that most. When a better model comes out, it guesses again, and the old guess stays beside it: "was 120
days, now 72, -40%". Next to it stands what the last weeks' speed says.

## What to start next

Each piece gets a score you can open up: how long it waited, its date, its priority, how often you asked, its goal, and what it frees. Work that
holds up something urgent moves up with it. In every 20 picks, up to 4 are kept for this year and 2 for the far goals, so today's fires never take
every turn.

An agent claims a piece before it starts, and only one can. A claim ends by itself after 45 minutes unless the agent keeps it, so nothing stays stuck
with a chat that died.

## The page

- **Today** opens with the one thing that waits on you, then what to check, what is ready, and what got lost.
- **Triage** shows one piece at a time, with a key for each answer: `a` accept, `d` done, `l` later, `x` let go, `m` same as that one, `1` to `5` how far
  off, `j` and `k` next and before, `u` undo. On a phone, they are buttons.
- **⌘K** (`Ctrl K`) finds any work, goes anywhere and does anything the buttons do.
- Each piece shows what it waits for, what it frees and why it stands where it does. The page follows changes within a few seconds.

## An app that makes its own screens

The page above is for one person. A house can also have an app, for a team and its agents. Task OS reads what is open, decides which parts
the work falls into, and makes a screen for each. It keeps them filled, and takes back what people and agents change there.
[docs/APP.md](docs/APP.md) says how. Learn more about [Business OS](https://business-os.sisolabs.space/).

<!-- siso-bigger:start siso-task-os. Written by bigger.py from bigger.json in SISO's platform repo. Edit it there, not here. -->
## The bigger picture

<a href="https://www.sisolabs.space/ecosystem/zoom/#siso-task-os"><picture><source media="(max-width: 600px)" srcset="https://www.sisolabs.space/ecosystem/zoom/siso-task-os-phone.svg"><img src="https://www.sisolabs.space/ecosystem/zoom/siso-task-os.svg" width="820" alt="A slow zoom out from Task OS, to the part of SISO it belongs to, to all seven parts, to every kind of business."></picture></a>

Agents are going to run a lot of the world's businesses. They'll need software that's right, tools they can trust, and somewhere to look things up. We build those parts, in the open where we can, and each one makes the others better. The aim: any business says how it works, and gets a system of its own.

| | Task OS |
|---|---|
| **Where it fits** | One of eight tools in Agent Kit, which makes the agents good. |
| **Today** | Reads your chats, GitHub and plans, shows what nobody finished in your own words, and guesses how far off each goal is. |
| **At 100 times the size** | A company of a thousand agents where nothing anybody asked for is ever forgotten. |
| **The impossible job** | Plans that last a hundred years, and still know what to do tomorrow. |

The last two rows are where we're heading, not what it does yet. [See how all the parts fit together](https://www.sisolabs.space/ecosystem/).
<!-- siso-bigger:end -->

## Limits

- It reads Claude Code, T3 Code, GitHub, Markdown plans and anything that prints JSON. Other chat apps need a small export first.
- The first round reads every chat of the last 30 days, 60 a round, so it takes a while and uses your model's limits. After that it only reads what changed.
- The page is for one person: no accounts, no roles. The app has both.

MIT. Made by [SISO Labs](https://www.sisolabs.space).

<!-- siso-os:ask -->
---

Want this set up for your business? [Talk to us](https://www.sisolabs.space/book-demo/?for=software&from=siso-task-os)
<!-- /siso-os:ask -->
