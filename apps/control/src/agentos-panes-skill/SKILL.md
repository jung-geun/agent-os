---
name: agentos-panes
description: Work with other agent sessions as panes (herdr-style) - find pane ids, start helper agents and collect their results, wait for a pane to settle or print something, read what it did, put an instruction into another conversation or sub-agent, stop one.
---

# AgentOS panes

Every agent session in AgentOS is a **pane** that runs, waits and ends on its own: a conversation, its sub-agents (listed under it),
a project's or an automation's conversation. herdr-core terminals are panes too. You drive them with one tool, `pane`
(load it with `tool_search {names:["pane"]}` if you do not have it yet).

| herdr | AgentOS `pane` |
|---|---|
| `herdr pane list`, `agent list` | `pane {action:"list"}` (tree, states, summary) |
| `herdr pane read <id> --lines 120` | `pane {action:"read", pane, lines:120}` |
| `herdr pane wait-output <id> --regex …` | `pane {action:"wait", pane, until:"output:<regex>"}` |
| `herdr agent wait <id>` | `pane {action:"wait", pane}` (until idle/done/blocked, the default) |
| `herdr agent prompt <id> "…" --wait` | `pane {action:"send", pane, text, wait:true}` |
| `herdr pane split` + `agent start` | `pane {action:"run", task, role}` (same as spawn_agent) |
| `herdr agent send-keys <id> ctrl+c` | `pane {action:"interrupt", pane}` |

## Pane ids

- `s:<first 8 characters of the session id>` — a conversation or a sub-agent. A spawn_agent runId also works.
- `t:<address>` (or `t3`) — a herdr-core terminal.
- Take ids from `pane list` output. Never guess them from titles or order.

States: `working`, `queued` (a sub-agent waiting for a free slot — agent.limits), `blocked` (waiting for an answer to a question or
a confirmation card), `idle` (a conversation with nothing running), `done`, `failed`.

`pane list` shows your own conversation first (marked `(yours)`), then other recent conversations, then terminals. With many panes
use `{state:"working"}`, `{scope:"own"}` or `{offset:40}`; finished sub-agents past five per conversation are folded.

## Recipes

**Start a helper and get its result**

```
pane {action:"run", role:"task", task:"<complete, self-contained task>"}
→ Pane: s:1a2b3c4d
pane {action:"wait", pane:"s:1a2b3c4d", until:"done", timeoutMs:300000}
pane {action:"read", pane:"s:1a2b3c4d", lines:40}
```

Several helpers: run them all first, then wait for each. Over the running limit they are queued and start by themselves; do not
cancel and re-run them for that.

**Wait for something to appear**

```
pane {action:"wait", pane:"s:…", until:"output:tests? passed|FAIL", timeoutMs:600000}
```

The match is searched in what the pane does from now on (pass `since:<#seq>` from an earlier read to include older output).
A wait returns early when the user messages you: read the message first, then wait again if it still matters.

**Read only what is new**

`read` ends with `next since: N`. Pass `since:N` next time to get only the lines after it.

**Put an instruction into another session**

```
pane {action:"send", pane:"s:…", text:"Also update the changelog.", mode:"steer"}
```

- `steer` (default): into the turn it is working on now (read before its next step); if it is idle it becomes its next message.
- `followUp`: after its current work ends.
- The message is shown as `🤖 <you> → …`, so people reading that conversation know an agent wrote it.
- A finished sub-agent continues with your text as its new instruction.
- A conversation bound to a channel (Discord, Telegram, Slack) shows it in that channel too.
- `wait:true` waits for it to settle and returns the end of its output.

**Stop one**

`pane {action:"interrupt", pane}` stops its current run; `cancel` also drops the messages queued for it. Only stop panes you started
or were asked to stop.

## Rules

- Your own conversation tree (your conversation, its sub-agents) is always open to you.
- Other conversations: only from a run of the owner or a manager, and never a guest's or member's conversation.
- Writing into another conversation (send, interrupt, cancel) shows the requester a confirmation card first unless the owner
  switched it off (`agent.paneConfirm`). Reading and waiting never ask.
- You cannot answer another session's question or confirmation card: those answers are the requester's.
- A timeout does not prove an instruction was lost: read the pane before sending it again.
- Do not stop or cancel sessions you did not start unless the user asked.
