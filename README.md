<p align="center"><img src="docs/page.webp" alt="Task OS open in a browser: a big line says how many things got lost, and a row of coloured dots shows all the work from now to a hundred years away" width="900"></p>

# Task OS

You ask an agent for something. The chat ends. Nobody finishes it, and nobody notices.

Task OS reads your chats, GitHub and plans, and shows what got lost. Nobody has to fill in a list.

[See it](https://task-os.sisolabs.space) · [Set up a house](docs/HOUSE.md)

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

## Look around first

A made-up harbour, with no AI and nothing of yours in it:

```sh
git clone https://github.com/siso-os/siso-task-os.git
cd siso-task-os
node bin/task-os.mjs demo
```

It needs Node 22.15 or newer, and installs nothing.

## What it tells you

| State | Means |
|---|---|
| **Lost** | You asked for it more than a day ago, the chat ended, and no issue, person or running chat carries it |
| **Waits on you** | Only you can do the next step: pay, sign in, be there, send it in your name |
| **Just asked** | From the last day, and nobody has it yet |
| **Moving** | A chat, an issue or a person has it, and it moved lately |
| **Gone quiet** | It is on a list somewhere, and nobody has touched it for too long |
| **Done** | Its places are closed, or a later answer or merged change shows it is finished |

Nobody types these in. Each is worked out from what already happened. You can always say otherwise on the page, and what you say wins.

## How it stays true

1. **It reads each chat once.** A small model lists what you asked for that wasn't finished, with your own words as proof. If those words aren't in the chat, the entry is thrown away.
2. **It joins the same thing asked twice.** Rules find what looks alike, and the model says yes or no.
3. **It looks before it says "lost".** It searches every later answer in every chat, and every finished change, for proof
   that the thing is done. A change closed with a note such as "Landed in #1127" counts too.
4. **It keeps the proof.** Everything it found finished is listed with the line that shows it, and one button to say "not done".

It can still be wrong: a model does the reading. That is why every entry carries your quote, a link to its chat and what it looked at.

## From now to a hundred years

Work lies in five distances: now, this month, this year, ten years, a hundred years. A job for today is late after two days; a ten-year plan
may rest for months. Each goal gets a guess of how long it will take and what would cut that most. When a better model comes out, it guesses
again, and the old guess stays beside it.

## Use it

```sh
node bin/task-os.mjs init work ~/my-tasks    # makes a house: one settings file, in your own folder
node bin/task-os.mjs gather                  # reads everything once
node bin/task-os.mjs serve                   # the page, on http://localhost:5495
```

By default the reading is done by [Claude Code](https://claude.com/claude-code) on your own login. Any program that takes a question and prints
an answer works too, such as a model on your own machine. [docs/HOUSE.md](docs/HOUSE.md) has every setting, and what leaves your machine.

Agents can use it as an MCP server: `task-os mcp`. They look for work, take it, and finish it with a link that proves it.

## An app that makes its own screens

The page above is for one person. A house can also have an app, for a team and its agents. Task OS reads what is open, decides which parts
the work falls into, and makes a screen for each. It keeps them filled, and takes back what people and agents change there.
[docs/APP.md](docs/APP.md) says how. The app is a SISO Business OS, which isn't public yet.

## Limits

- It reads Claude Code, T3 Code, GitHub, Markdown plans and anything that prints JSON. Other chat apps need a small export first.
- The first round reads every chat of the last 30 days, 60 a round, so it takes a while and uses your model's limits. After that it only reads what changed.
- The page is for one person: no accounts, no roles. The app has both.

MIT. Made by [SISO Labs](https://www.sisolabs.space).

<!-- siso-os:ask -->
---

Want this set up for your business? [Talk to us](https://www.sisolabs.space/book-demo/?for=software&from=siso-task-os)
<!-- /siso-os:ask -->
