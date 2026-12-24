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
| `yours` | What only the person can do, in your words. An agent does everything else, so it never lands under "Waits on you" |
| `reader` | The program that reads chats: `{ "run": ["program", "argument"], "env": {} }`. It gets a question on stdin and prints an answer. Left out, it is Claude Code with a small model. `false` turns it off, and only the sources that need no model are read |
| `thinker` | A stronger one, for checking what got finished and for guessing the goals. Left out, the reader does it |
| `check_hours` | How many hours pass before a lost thing is looked for again. Left out, 6 |
| `app` | An app of the house's own, with screens it makes itself: [APP.md](APP.md) |
| `devices` | Your own devices, by their Tailscale names, that may open the page from elsewhere. Left out, only this machine may |

## Sources

Every source only reads. `only` and `skip` are patterns for "project · title".

| Kind | Reads | Settings |
|---|---|---|
| `saved-chats` | What a person typed, and what every answer said | `form: "claude"` for Claude Code's own chats (`folder`, default `~/.claude/projects`). `form: "days"` for folders with one Markdown file a day and an `index/`. `live: {}` adds the newest chats from T3 Code's database (`db`, `days`, and a `never` of its own). `days` back, `at_once` how many are read together, `link` with `{id}`, `never` a pattern: a chat with it anywhere, in any line, never reaches a model |
| `chats` | T3 Code: which chats run, and which wait for an answer | `days`, `link` |
| `github` | Issues are work. Merged pull requests are proof | `repos`, `days`. Uses the `gh` you are signed in with |
| `steps` | A plan somebody keeps by hand: `- [ ] words`, or a table with ✅ 🟡 ⬜ | `file` or `run` |
| `command` | Anything that prints JSON, or a JSON file: a help desk, a form, another list | `run` or `file`, `map` (our field to theirs), `states` (their word to ours), `facts`, `at` (where the list is inside) |

`examples/quay` is a whole house made of one `command`.

## What leaves your machine

Only what you point the `reader` and the `thinker` at. By default that is Claude Code on your own login: the chats it hasn't read yet, and
the lines that may show something was finished. With a model that runs on your machine as the `reader`, nothing leaves it. The database is
readable by your user alone. An app of the house gets what [APP.md](APP.md) says, and nothing goes there until you add one. The page answers this machine, and the devices you name.

## Keep it running

Run `task-os gather` every 15 minutes, with cron, launchd or systemd. A round that finds nothing new asks the model nothing.

## For agents

`task-os mcp --house quay` is an MCP server with five tools: look for work, read one, add one, take one, finish one. To finish, an agent has
to show a link that proves it.
