# Chat

The front door. Talk to any agent in the workspace directly; no node, no task,
no setup.

## What you can point it at

- **An agent** — one agent answers.
- **A flow** — the whole graph runs, with per-node streaming.
- **A team** — the roster works the request over its shared board.

The picker defaults to the workspace's default chat agent, which is the Main
Agent unless you changed it.

A conversation with nothing in it yet opens on the message box in the middle
of the page: above it who the message goes to, under it example requests of
that agent or flow (a click puts one into the box to be edited and sent).
After the first message the box is at the foot of the conversation. On a
phone it is there from the start, with the examples above it.

**On a phone** the page is laid out for one narrow column. An answer is the
text on the page, from edge to edge, with no bubble around it, and the files
it touched follow the text with no rule between them; your own message
keeps its bubble. The message box has no placeholder and no line
under it. Its plus button opens a sheet up from the foot of the screen, as
wide as the screen and over the box, headed **Session** with a cross of its
own, that holds the chat's settings as well as what attaches. What attaches
is three buttons across its top: a file from the phone, a file of the
workspace, and a record of the hub. Each of the last two opens a window
that is the whole screen, and leaving it with nothing picked goes back to
the sheet. Under the buttons: a switch across the sheet for whether an
agent, a flow or a team answers, then rows for the one that does, the
project and the view (Chat or Build), each naming what is chosen and
opening its list in the sheet's place at its height, the view's with a line
on what each is; then auto mode and how full the context is. Switching to
flows or teams takes the first there is; with none, nothing can be sent or
attached, and that is written over the three buttons. The app's top bar is
all the heading there is: its first button, the menu's on other pages,
opens the list of chats, then comes the name of who answers, by the sign of
its kind and cut to the room left (a tap on it opens the sheet), then the
buttons of the Process panel and the Artifacts, whose own headings are as
tall as that bar. The list of chats is a drawer that slides in from the
left: its heading has the menu's button in the same corner, the page's title
and the search, and **New chat** is at its foot, in the middle. The menu
slides in over the list, which stays under it, so the menu's cross is a step
back to the list.

## Where a turn runs

The backend does not run the agent itself. A turn is handed to an instance of a
[service](services.md): the agent's own service in the workspace when it has
one, else the workspace's runner, a process kept warm for exactly this. The
instance runs the whole pipeline (prompt, attachments, compaction, tools,
handoffs, the run record) and streams its events back; the page sees what it
always saw. The first turn in a workspace that has no runner yet waits for
one to boot, up to `AGENTS_HUB_TURN_START_TIMEOUT` seconds; after that the
runner stays up (`AGENTS_HUB_RUNNER_MIN`, default 1). Set
`AGENTS_HUB_CHAT_EXECUTION=inprocess` (Settings, "Chat execution") to run
turns inside the backend instead.

## What the agent sees

The conversation so far, plus its own system prompt. It does **not** see other
conversations, other workspaces, or what you told a different agent.

The history travels as messages, one per turn, not as a transcript pasted in
front of your new message. The model reads it as a conversation, and the part of
the prompt that does not change from turn to turn stays identical, which is what
makes the provider caches below work. The last 40 turns are sent, each capped at
4,000 characters, up to 60,000 characters in all; what is older is dropped, or
folded into a summary once compaction kicks in.

Attachments, referenced entities and the project-scope note belong to the turn
that carried them, so they sit in that turn's message rather than in the system
prompt.

## Compaction

A long conversation eventually stops fitting the model. Rather than letting the
turn fail, the older part is folded into a single summary and only the recent
tail is sent verbatim.

- **When.** Once the conversation plus the system prompt passes 60 percent of
  the model's context window. When the window is unknown (a local model, a
  gateway that reports nothing) the threshold is 60,000 characters. The 60,000
  character bound on the history itself is reached first on a big-window model,
  so in practice folding happens on a small window, behind a long system prompt,
  or when a provider refuses the turn.
- **What is kept.** The most recent turns, always at least four of them, are
  sent word for word. Everything before them becomes the summary.
- **Who writes it.** The same provider and model the agent runs on, in one call
  with no tools and an answer capped at about 800 tokens. If that call fails,
  a lossy stand-in takes its place: the opening request, the last couple of
  folded turns, and a marker saying how many messages were dropped without a
  summary. The agent can then ask about the gap instead of inventing it.
- **Where it lives.** On the session, with the number of messages it speaks for
  and a fingerprint of the last of them, so it is still found in the right place
  once the conversation window has slid. The next turn reads it back rather than
  paying to summarise the same material again, and a later fold extends the same
  summary with whatever has since dropped out of the tail.
- **On an overflow.** If the provider refuses the turn anyway, the history is
  folded and the turn is retried once. Only then does the "context is full"
  error reach you.

The turn that folds a conversation emits a `compaction` event on the stream,
with how many messages were folded and how long the summary is.

How full the model's context is stands under the message box, at the right:
a short bar and a percentage, with the figures and, once it is tight, the
offer to clear the chat under the pointer. On a phone the box has no line
under it, so the reading is under **Settings** in the menu of the box's plus
button, which there holds the chat's settings as well as what attaches (auto
mode is the switch above it); a dot on the plus says the context is getting
tight (amber) or is nearly used up (red).

## Prompt caching

Providers charge a fraction of the input price for a prompt prefix they already
have. Two things make that happen here.

- **Anthropic** caches only what is marked, so the system prompt is sent as a
  block carrying `cache_control: ephemeral`, and the session summary is marked
  behind it. A system prompt under 4,000 characters (about 1,024 tokens) is left
  unmarked: Anthropic ignores a cacheable block that small, so marking it would
  buy a cache write with no read to follow.
- **OpenAI** caches stable prefixes on its own, with nothing to mark. It needs
  the prefix to be byte-identical from call to call, which is what sending the
  history as messages gives it: nothing per-turn is inserted ahead of the
  conversation.

Every other provider is unaffected, and sends exactly what it sent before.

The cache reads come back in the run's token usage and are reported separately
from fresh input. The [costs](costs.md) page prices them at the model's cached
rate, so a long conversation costs what the provider actually charged rather
than what it would have cost with no cache at all.

## Attachments and references

Files can be attached, and workspace entities referenced, so the agent works
from the actual thing rather than your description of it.

A file already stored in the workspace is attached by its id ("From
workspace files" in the attach menu): the server loads it, and it must belong
to the chat's workspace. Ticking "store in workspace" on an upload saves it
as a workspace file at once, so later turns, tasks and memory pools can reuse
it. See [workspace files](files.md).

When the agent answers from a memory pool's documents, the reply lists its
sources and each `[n]` in the text links to one; the `done` event carries
them as `citations`. See [workspace files](files.md#citations).

## Slash commands

`/help`, `/clear`, `/new` and `/config` are handled in the page itself. An agent
may also define its own commands, which appear in the same picker.

## Panels beside the conversation

The right of the top bar holds three switches. In the chat view a **Process**
button comes first: the run's graph, tools and token use. **Chat** or
**Build** picks the view: the messages only, or the whole transcript with
thinking, plan and tool calls inline; the build view already shows the run,
so it has no Process button. **Artifacts** and **Code** open the column
beside the transcript, one at a time (opening one closes the other), and show
how many the conversation has produced: files the runs changed and views they
made in Artifacts, code snippets in Code. The Artifacts column shows the views, snippets
and files one after another, each with its text; a file or snippet longer
than 30 lines shows its first 30, and the line under them (or the button on
its name's line, for any item) opens it whole in a window over the page,
with its editor. The icons in the column's header switch to the other
layout, a list on the left with the selected item on the right, and the
choice is remembered. A phone always shows them one after another and has
no such icons. A file clicked in a reply is scrolled to and outlined. Its header switch picks
**Files** (the default: each file as it is now, read from the workspace
folder, so a deleted file is not listed) or **Diff** (what the runs changed,
deletions included); a view is drawn whole in either. The Process is a column of its own, to the right
of the open panel. Each panel remembers whether it was open.

## Code panel

When an agent hands back a runnable or editable snippet (a `code` view, see
[views](views.md#code)), it opens in its own panel instead of sitting in a code
fence: an editor, plus Copy, Download, Run, Save to project, Discuss and Edit.
The panel lists every code snippet from the session, so you can switch between
several without losing your place. Under them, "From replies" lists the fenced
code blocks of the conversation's replies, named after the file the reply
gave, else the first class or function in the code, else the prompt they
answer. Opening one there (or "Open in Code panel" on the block itself) shows
it in the editor with the same actions a code view has: it runs as it is,
"Save version" keeps its own history (the reply's text is version 1) with a
diff between any two versions, and "Save to project" writes it into a
project's folder as a file. None of that makes a view. "Save as view" does,
on request: the block becomes a code view of the conversation, listed with
its views and with its own run history, and leaves "From replies". The Code
button's count includes the blocks. Editing and running a view both record a
new version. "Discuss" hands the snippet back to the agent with its text;
"Edit" only starts a request about it, so use it while the snippet is still
fresh in the conversation.

## Delegation from chat

`run_agent_tool` is taskless delegation and only works here, not inside a
tracked task. The child runs to completion and its output comes back in the tool
result, so the agent you are talking to can act on it and reply to you.

## Handoffs

An agent can also give the conversation away: with `handoff_to_agent` the agent
it names answers you directly in the same turn and keeps the conversation
afterwards. A divider in the transcript says who took over and why, and the top
bar switches to the new agent. What of the conversation the new agent sees is
set per agent (the whole conversation, a summary, the last messages, or only
your latest message). See [handoffs](handoffs.md).

## Costs and approvals

Anything that spends real money stops and asks. An agent that offers to run a
flow, loop, scenario or team will show the estimate and wait for a clear yes.
"Sounds good" is not approval, and agents are instructed to treat it as
ambiguous.

**Auto mode** takes the asking away for one conversation: the **Auto** toggle
under the input box (on a phone, a switch under **Settings** in the menu of
the box's plus button), or Shift+Tab in the box. While it is on, a banner above
the conversation says so and every confirmation is accepted without a card;
the cards still appear, marked "approved automatically". Rules that refuse a
call still refuse it. An admin can turn auto mode off for a workspace. See
[auto mode](hooks.md#auto-mode).

## The conversation list

The column beside the chat has up to three parts, in one scrolling list:

- **Recent** — the newest conversations of the workspace, whatever project
  they are in: ten at first, ten more with each **Show more**.
- **Projects** — the same conversations by project, a group for every project
  of the workspace, one with no chats yet included. A group is a row with the project's name, folded until you
  click it; a long group has its own **Show more**. The button at the end
  of the row, shown as the pointer comes to it, starts a new chat in that
  project, which is how a project gets its first one.
- **Connectors** — the chats a [connector](connectors.md) keeps (Telegram,
  Slack, Discord, Teams, mail), a group per connector, folded the same way,
  except the one that holds the open chat.

A row is the conversation's title. Under it a badge says only what sets the
conversation apart: its workspace where every workspace is listed, a team or
a flow it talks to, the Assistant, a mirrored copy. The agent and the project
are not named there; the open conversation's top bar shows both. The
search icon beside **New chat** finds a conversation by its title or by a
message. A title too long for its row moves along under a pointer that
rests on it, to its end, and goes back when the pointer leaves.

The three dots on a row (under the pointer; always on a phone) open its menu:
**Rename** turns the title into a field (Enter saves, Escape does not),
**Move to project** lists the projects of the conversation's workspace in a
second menu at its side, **No project** first, and **Delete** asks before it removes the conversation.
A title you give stays: the model no longer names that conversation. Moving
changes the project the conversation's next turns are scoped to; a
conversation of another workspace, where every workspace is listed, is not
offered a move. A mirrored copy can only be deleted, a conversation with the
Assistant has no menu, and one being answered shows its spinner and Stop in
the menu's place. The list does this through `PATCH /api/chats/{id}`
(`title`, `project_id`), which changes that field and leaves the transcript
as it is.

## Conversations with the Assistant

The [Assistant](assistant.md)'s conversations, by voice or text, are listed
here too, as text, like any other chat and in every workspace (they
are the person's own, not a workspace's). Opening one picks the Assistant,
and a message sent there continues the conversation, a past one included
(it becomes the Assistant's live conversation). Picking another agent
instead starts an ordinary conversation that carries the Assistant
conversation's text. The row's menu renames and deletes one like any
chat (it is no project's, so there is no move); deleting the live
conversation drops it, and the next turn starts a new one. A line that was
spoken is marked *spoken*. See
[Assistant, in the Chat page](assistant.md#the-page).

## Voice

The box has two voice buttons, for two different things.

**Dictation** is the microphone beside Send. Click it and speak, and click it
again to finish; or hold it, or hold Space in the empty box or anywhere
outside a text field, and let go. What was said is put into the message as
text, after what is already written, and nothing is sent: you read it over,
correct it and send it like anything typed. While it listens the box says so
above its line (**Recording**, the time, a level meter) and the microphone
is a red stop button; **Cancel** there throws the take away. That line lies over the foot of
the conversation while it is there and does not push it up. The recording
is turned into text by the workspace's transcription model (the
conversation's workspace, through `/api/assistant/transcribe`), or by the
browser's own recognition where the workspace has none. With neither, the
microphone is not shown.

**The voice assistant** is the button in Send's place while the box is
empty. It opens the [Assistant](assistant.md) in this page as a spoken
conversation; the mark comes in softly. At first the page looks like an empty
conversation, with the assistant's live mark where the agent's name stands
and no examples; the microphone is on from the start, so you can just
speak. What you say is sent as said and answered aloud, and it listens
again after the answer. From the first line on the message box is at the
foot and the conversation with the assistant is written out above it, the
mark at its end showing what the assistant is doing. Opened in a
conversation that has already begun, the assistant leaves it on the page
and answers in it: only its mark stands over the message box, showing what
it is doing, and what you say or write is a turn of that conversation with
the Assistant as its agent, as if you had handed the chat to it with
`@assistant`. Your line and the answer are written in the conversation (the
answer is also read aloud), a card that waits for your decision is in the
transcript like any other, and no conversation of the assistant's own is
made. While it is open the chat is the Assistant's; the cross gives it back
to the agent, flow or team it talked to before. The wake phrase said on
this page over such a conversation calls the assistant into it the same
way. The mark lies over the foot of the transcript on a plate of its own,
and the message box keeps its size and its footer (auto mode, the context
meter), so nothing moves; what goes wrong is said in the footer's middle. The box stays the
assistant's meanwhile: a message written there is its turn, the plus button
puts files and hub records with it, and the microphone in it is a switch
that turns the listening off and on. While the assistant works or speaks a
Stop button stands beside the microphone. What goes wrong (a blocked
microphone, nothing heard) is said by the assistant under its mark, not by
the box. While the
assistant is open the box keeps its one line: the text, then the
microphone, Stop while it works, and the cross, which gives way to Send
once something is written. The assistant's own buttons are auto mode (for
the assistant's own conversation; a conversation it was called into keeps
its own switch), its settings, and the sound. On a wide screen they stand
in the box's line, before the microphone, as large as the box's buttons; on
a phone they are in a line over the box, a tenth larger than the box's
buttons, one at each end. The settings come up from the
very foot, over the box and that line, with a heading and a cross of their
own to close them: on a phone a sheet as wide as the screen under a rule of
the brand's colour, as the Session sheet is, on a wide screen a card in the
middle. They are
the settings of its page, less the way of listening, which here is the
box's microphone. *Push to talk* there closes the open microphone: the
microphone in the box is then a larger button that is pressed to speak (a
press starts the take and the next one sends it, or it is held and let
go), and what was said goes to the assistant as it is; taken back, the
conversation is on again. While the mark is the one thing of the assistant
in sight (over a begun conversation, or before anything was said) that
microphone stands in the mark's place and the box has none; while the
assistant works or speaks the mark is back there, showing what it is
doing, and the microphone returns when it is done. *Voice only* there
takes the box away: that line is then at the foot and holds all the
buttons, the assistant's at the left (the settings, then the sound) and
the microphone, Stop and the cross at the right, with nothing to write in
or attach. In a conversation
that has already begun the mark stands in the middle of that line, between
the buttons, its foot level with theirs (on a wide screen, with the text
field, over the box), so with no box it is at the foot of the page, where
it covers least; over the box its shadow falls short, so it does not lie on
the box. Calling the assistant moves nothing: the mark comes over the foot
of the conversation, over the end of the last message if it must. The
transcript then has more room to scroll into, so that scrolled to its end
the last message stops over the mark, and a new answer is followed that
far; when the assistant goes the conversation is back where it was. On a
phone the messages fade out behind the mark, across the stretch between its
top and the box (a wide screen has no such band of shade: the mark's own
shadow sets it off). A cross in the voice assistant button's place, or
picking a chat in the list, goes back to the conversation, which is as you
left it. Sent away while only its mark is on the page (over a begun
conversation, or before anything was said), the assistant stops listening
and speaking at once and the box is the chat's again, while the mark starts
back to rest and fades on the way, in a little over half a second. A box
that was switched off (*Voice only*) is shown only once the mark is gone,
and comes in softly; the mark does not move while it leaves. A phone does the same without leaving the
page. In an empty conversation the message box stays at the foot, as it
always does there, and the mark stands in the middle of the page above it.
In a conversation that has already begun the mark, a smaller one, stands
over the box, and your line and the answer are written in the conversation.
The box has no footer on a phone, so auto mode and the context meter stay
in the plus button's menu (the Session sheet, which rises from the foot of
the screen).
Once anything is typed or attached, Send
is back in the button's place. **Open the Assistant** on a conversation
with the Assistant opens it the same way.

## Telegram

A chat can be bridged to a Telegram chat, so the same conversation continues
from a phone. See [telegram](telegram.md).

Related: [agents](agents.md), [flows](flows.md), [teams](teams.md).
