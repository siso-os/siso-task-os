# The app of a house

A house can have an app of its own: tabs along the top, one screen for each part of its work, on a phone or a desk. Nobody designs it. Task OS
reads what is open and decides which parts it falls into. For each part it picks what helps there: a list to work down, a board, tickets, a
chart, big numbers. The app draws them from its own kit, so they look like one product.

```
chats, GitHub, plans  →  Task OS  →  the app  ←  people sign in, agents connect
                            ↑            ↓
                            └── what they change there
```

The app is a SISO Business OS. It isn't public yet, so for now this part is only for houses that have one.

## Set it up

1. Make an empty one and put it where people can reach it. With the `siso` command:

   ```sh
   siso uihub os new ./quay --name Quay --look '#1f69ff' --places home,docs,tables,screens,talk,agents
   siso online ./quay                 # https://quay.sisolabs.space, free, with a sign-in
   ```

   Work that may not leave your machine: `npm run build && npm start` there, and open it over your own network.
2. Tell the house how to get a way in:

   ```json
   "app": { "link": ["siso", "online", "link", "quay"], "page": "http://localhost:5495", "home": ["Aldous", "Harbour Inn"] }
   ```
3. `task-os app`. The first round makes the tables and the screens. From then on every `task-os gather` ends by keeping them true.

| Field | What it does |
|---|---|
| `link` | A command that prints a way in for the owner. The page uses it for its "Open the app" button |
| `page` | Where your Task OS page is, so a piece in the app leads back to it |
| `home` | Words that keep a piece at home, such as the names of your clients |
| `all` | `true` sends everything but what is `private` or matches a `never`, with your own words. Only for an app on your own machine |
| `localOnly` | `true` sends no work to an address outside this machine and your own network |
| `max_changes_per_round` | How many rows one round may write. Left out, 250 |
| `max_deeds_per_hour` | How many calls an hour may make. Left out, 400 |

## What leaves the house

Never what somebody said: quotes stay in Task OS. A small model looks at each piece, and one that names a customer, a private person, or
somebody's health, family, home or money stays at home. So does one with a word from `home`. Until it has been looked at, it stays too. A model
can be wrong, so name your clients in `home`, and use an app on your own machine for work that is mostly about people.

Two things never go, not even with `all`: work marked `private` by its source, and work that matches a `never` ([HOUSE.md](HOUSE.md)). A pattern
that can't be read keeps everything home. When something shown waits for something kept back, the app says "something kept at home", with no number
and no title.

## What a row says

| Field | What it holds |
|---|---|
| State | To do, Triage, To check, Blocked, Gone quiet, Stuck (it waits on a person), Lost, Moving, Done, Let go, Later |
| Priority | P0 to P3, when it has one |
| Score | How pressing it is, worked out again each round. The list of open work starts with the highest |
| Waits for | The work that has to finish first |
| Held until | The day the claim on it ends, while somebody has it |
| Due | Its date, when it has one |
| Proof | The link that shows it is done |

**To check** means an agent says it is done and its proof couldn't be checked. **Blocked** means other open work comes first. **Triage** means it may not
be work at all.

## How it is sent

Each change is written down in the house before it goes, and marked once the app has it. A round that stops half way goes on where it was: what was
marked is not sent again, and each call carries a key (`once`), so the app can tell a repeat from something new.

A call holds 25 rows at most, an hour 400 calls, and a round 250 rows. What doesn't fit waits for the next round, and `task-os app` says how many
are queued.

## Who changes what

| There | Here |
|---|---|
| Moving, or your name in Who | it is yours. An agent claims it, and only one can: if another holds it, or it is blocked, the row goes back and a comment says why |
| Done | it is done. An agent has to put what shows it in Proof, or it is opened again and told why. Proof that can't be checked makes it To check |
| Let go, Later | dropped, put off |
| How far | the distance changes |
| A new row | a new piece of work, which gets its number |

The other states are worked out from what really happened, so setting them by hand does nothing. Priority counts on a new row; after that, change it,
and Due, on the Task OS page. Score, Waits for and Held until are only written from here.

A screen somebody changes in the app is theirs, and Task OS leaves it alone. It thinks about the parts again when more than one piece in six
fits none of them, at most once a day, or when you say `task-os app --force`.

## Let an agent in

```sh
task-os app agent "Builder"        # prints the path of a settings file; the key is in it and is shown nowhere
claude --mcp-config <that file>
```

It can read everything there, change rows, write pages and talk. What costs money, goes to a customer or changes who works there waits for a
person's yes.
