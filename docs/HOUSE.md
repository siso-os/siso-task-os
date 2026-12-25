# A house

A house is one business, or one person: a settings file and a database beside it, in a folder of your own. Task OS holds neither, so you
can update it without touching your work, and two houses never see each other.

```sh
task-os init quay ~/quay-tasks     # makes ~/quay-tasks/house.json and lists it in ~/.config/task-os/houses.json
task-os gather --house quay        # reads everything once
task-os serve                      # the page: http://localhost:5495, every house on this machine
```

## house.json

```json
{
  "id": "quay",
  "name": "Quay",
  "people": ["Mara"],
  "goals": [{ "title": "Anyone can book a boat in a minute", "distance": "year" }],
  "sources": [
    { "id": "said", "kind": "saved-chats", "form": "claude" },
    { "id": "github", "kind": "github", "repos": ["quay/site"] }
  ]
}
```

| Field | What it does |
|---|---|
| `people` | Who types in the chats. The first one is who the page is for |
| `goals` | What it is all for. `distance` is `now`, `month`, `year`, `ten` or `hundred` |
| `quiet` | How many days work may lie still before it counts as gone quiet, for each distance |
| `loss_after` | How many days something may wait with nobody on it before it counts as lost, for each distance. Left out: `{ "now": 3, "month": 14, "year": 60, "ten": 180, "hundred": 365 }` |
| `goal_map` | Rules that put work under a goal without asking a model: see [Goals](#goals) |
| `yours` | What only the person can do, in your words. An agent does everything else, so it never lands under "Waits on you" |
| `reader` | The program that reads chats: `{ "run": ["program", "argument"], "env": {} }`. It gets a question on stdin and prints an answer. Left out, it is Claude Code with a small model. `false` turns it off for `gather`, and only the sources that need no model are read. `guess` and `app` still ask one, so a house that must never use an outside model names a local one here ([A house that stays put](#a-house-that-stays-put)) |
| `thinker` | A stronger one, for checking what got finished and for guessing the goals. Left out, the reader does it |
| `check_hours` | How many hours pass before a lost thing is looked for again. Left out, 6 |
| `privacy` | `{ "never": ["pattern"] }`: work with one of these anywhere in it never goes to the app, wherever the app is. A pattern that can't be read keeps everything home |
| `proof_hosts` | Web addresses that count as proof, such as `["github.com", "quay.example"]`; what lies under them counts too. A link to anywhere else puts the work under "To check". Left out, any link counts |
| `repo_dirs` | Folders of repositories on this machine, where a commit given as proof is looked up |
| `checks` | Programs an agent can name as proof: `{ "tests": { "cmd": ["npm", "test"], "cwd": "~/quay", "timeout": 60000 } }`. One that takes longer than `timeout` (milliseconds) is stopped, and the work goes to "To check" |
| `case_pattern` | How your case numbers look, such as `"QY-\\d+"`. The same number in two places makes them one piece of work |
| `dispatch` | Who to tell about urgent work nobody has: see [Dispatch](#dispatch) |
| `app` | An app of the house's own, with screens it makes itself: [APP.md](APP.md). `localOnly: true` refuses any address but this machine and your own network (`.local`, Tailscale's `.ts.net`). `max_changes_per_round` is how many rows one round may write, 250 if left out; the rest wait for the next |
| `devices` | Your own devices, by their Tailscale names, that may open the page from elsewhere. Left out, only this machine may |

## Sources

Every source only reads. `only` and `skip` are patterns for "project · title". A `command` can also take them as an object: see below.

| Kind | Reads | Settings |
|---|---|---|
| `saved-chats` | What a person typed, and what every answer said | `form: "claude"` for Claude Code's own chats (`folder`, default `~/.claude/projects`). `form: "days"` for folders with one Markdown file a day and an `index/`. `live: {}` adds the newest chats from T3 Code's database (`db`, `days`, and a `never` of its own). `days` back, `at_once` how many are read together, `link` with `{id}`, `never` a pattern: a chat with it anywhere, in any line, never reaches a model |
| `chats` | T3 Code: which chats run, and which wait for an answer | `days`, `link` |
| `github` | Issues are work. Merged pull requests are proof | `repos`, `days`. Uses the `gh` you are signed in with |
| `steps` | A plan somebody keeps by hand: `- [ ] words`, or a table with ✅ 🟡 ⬜ | `file` or `run` |
| `command` | Anything that prints JSON, or a JSON file: a help desk, a form, another list | `run` or `file`, `map` (our field to theirs, `due_at` too), `states` (their word to ours), `facts`, `at` (where the list is inside), `only` and `skip`, `lines: true` for one JSON object a line, where the last line about a thing counts |
| `orphans` | T3 Code: helpers that stalled, died, or finished with an answer nobody read | `days` (14), `stall_hours` (2), `unread_minutes` (30), `min_result_len` (1500), `remote_leads: false` to leave out helpers started from another machine, `link`. It never reads what they were asked or what they answered |

`examples/quay` is a whole house made of one `command`.

### Rows to leave out

`only` and `skip` of a `command` can name fields. One match is enough, and a list means any of these:

```json
"skip": { "tags": ["personal", "health"], "private": true }
```

A row that says `"private": true` and isn't skipped stays in the house: you see it on your page, and it never goes to the app. Work that
waits for it says "something kept at home" there. The `reader` can still see its title, so skip what a model may not see.

## Goals

Every piece of work gets a goal: the one you set, else the first rule in `goal_map` that fits, else the one its source names, else the one the
reader picks, with words from the piece to show why. When none fits, it has none.

```json
"goal_map": [
  { "goal": 1, "name": "booking", "repo": "quay/site", "label": "booking" },
  { "goal": 2, "keywords": "\\bharbour(s)?\\b" }
]
```

`goal` is its place in `goals`, from 1. A rule can name a `source`, `repo`, `project`, `desk`, `label` and `keywords` (a pattern). All it names
must fit; a list means any of these.

## Dispatch

`task-os dispatch` finds urgent work (P0 and P1) that is ready, that nobody holds, and that has lain still for a while. It prints who it would tell and
sends nothing. `--send` sends it, once for each piece and state.

```json
"dispatch": { "owners_file": "./owners.md", "unclaimed_hours": 4 }
```

`owners_file` is a Markdown table that starts with `| What | T3 thread |`: a word to look for in the work, and the T3 Code chat that owns it. A
table with another heading is refused. Work without an owner is listed as skipped. `--digest` prints the day's summary.

## What leaves your machine

Only what you point the `reader` and the `thinker` at. By default that is Claude Code on your own login: the chats it hasn't read yet, and
the lines that may show something was finished, and the titles it sorts under goals. With a model that runs on your machine as the `reader`, nothing leaves it. The database is
readable by your user alone. An app of the house gets what [APP.md](APP.md) says, and nothing goes there until you add one. The page answers this machine, and the devices you name.

`privacy.never` and `private` guard the app. They don't stop the reader: for that, give the chats a `never` of their own, which is one pattern
and not a list, or use a local reader.

## A house that stays put

[`examples/fenced-client`](../examples/fenced-client/house.json) is a house whose data may not leave the machine. Copy it to a folder of your
own, put your `plan.md` and `orders.json` beside it, and list it in `~/.config/task-os/houses.json`.

- `reader` and `thinker` both name a model on this machine, here through Ollama. Pick one you have downloaded, not one that runs in a cloud. Don't
  use `false` here: `guess` and `app` would then use Claude Code.
- `privacy.never` and `app.localOnly` hold if somebody adds an app later. There is none now, so each round ends by saying the house has no app yet.
  Take `app` out if you will never want one.
- It has no `devices`, so only this machine opens the page.
- A source runs what you tell it to. `github` and a `run` that calls the web go outside, so this house has neither.

These settings are a fence inside Task OS, not around the machine. If a law or a contract says the data must stay, block the network there too.

## Keep it running

Run `task-os gather` every 15 minutes, with cron, launchd or systemd. A round that finds nothing new asks the model nothing.

## For agents

`task-os mcp --house quay` is an MCP server:

| Tool | What it does |
|---|---|
| `work`, `ready_work`, `read_work`, `goals_status` | Look: everything open, what can start now, one piece, the goals |
| `next_work`, `take_work` | Claim the best ready piece, or one by its number. Only one agent gets it |
| `heartbeat_work`, `release_work` | Keep a claim, or give it back. A claim lasts 45 minutes; a running T3 Code chat that gave its id as `run` keeps it by itself |
| `finish_work` | Close it with proof: a link, a merged pull request, a commit or a file. What can't be checked goes to "To check" |
| `add_work`, `block_work`, `triage_work` | Write one down, say what it waits for, sort one |

Agents on your other machines use the same house through `task-os api --host <address> --token-dir <folder>` here and `task-os mcp --remote <url>
--token-file <file>` there. It listens on this machine or a Tailscale address, never wider. Each house has its own token, in `<house>.token`;
a house without one, or with `privacy.fenced`, isn't served. While one agent's check or commit is looked at, the others are answered; two house
checks never run at once.
