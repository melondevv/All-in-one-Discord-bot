# Module guides

Every module in Melon has a short guide here: what it does, its default state, its slash commands and where to configure it. For deeper guides see:

- [Analytics guide](../ANALYTICS.md) — Insights page, channel rankings, staff performance and stay/leave predictions
- [Permissions & intents](../PERMISSIONS.md)
- [Upgrading & migration](../UPGRADING.md)

## How modules are switched on and off

Each server has its own switch for every module: open the module's page in the dashboard and use the switch next to the page title, or open **Server › Modules** for the whole list. A module that is off hides its commands and stops its background tasks. Dependencies are shown in Module Studio so switching one off never silently breaks another.

## Infrastructure

| Module | What it does | Default | Guide |
|---|---|---|---|
| **Core runtime** | The command router, startup checks and shared services every feature needs. | On | [Core runtime](core.md) |
| **Authentication** | Dashboard sign-in, sessions and signed dashboard passes. | On | [Authentication](auth.md) |
| **Permissions** | Who may open the dashboard and what each staff role may see or edit. | On | [Permissions](permissions.md) |
| **Access control** | The allowed-server list and the dashboard gate. | On | [Access control](access.md) |
| **Security** | Rate limits, input checks and the guarantees the dashboard relies on. | On | [Security](security.md) |
| **Owner controls** | Bot-owner commands, updates, restarts and bot-wide settings. | On | [Owner controls](owner.md) |

## Moderation

| Module | What it does | Default | Guide |
|---|---|---|---|
| **Moderation** | Bans, kicks, timeouts, warnings, cases and temporary roles. | On | [Moderation](moderation.md) |
| **Moderation tools** | Ghost ping catcher, keyword alerts, bulk channel cleaner and inactive member reports. | On | [Moderation tools](modtools.md) |
| **Approval requests** | Punishment requests that wait for enough staff approvals before they run. | On | [Approval requests](approvals.md) |
| **Automod** | Scam links, invites, bad words, spam, caps and mention limits, plus account-age checks. | Off | [Automod](automod.md) |
| **Honeypot trap** | Decoy channel that traps compromised accounts, purges spam, and sends a recovery DM. | On | [Honeypot trap](honeypot.md) |
| **Logging** | Log channels for messages, members, moderation, roles and voice. | On | [Logging](logging.md) |
| **Verification** | A verification panel that grants a role after a member confirms. | On | [Verification](verification.md) |

## Community

| Module | What it does | Default | Guide |
|---|---|---|---|
| **Welcome** | Join and leave messages, welcome cards and automatic roles for new members. | On | [Welcome](welcome.md) |
| **Invite tracker** | Tracks who invited each member, fake joins and invite rewards. | On | [Invite tracker](invites.md) |
| **Leveling** | Chat and voice XP, levels, rank cards and level rewards. | On | [Leveling](leveling.md) |
| **Tickets** | Support ticket panels, private channels, claims and transcripts. | On | [Tickets](tickets.md) |
| **Partnerships** | Partnership applications with private ticket threads, staff approval, ping negotiation and automatic ad posts. | Off | [Partnerships](partnerships.md) |
| **Temp voice** | Join-to-create voice rooms that disappear when everyone leaves. | On | [Temp voice](tempvoice.md) |
| **Suggestions** | Member suggestions with votes and threads. | On | [Suggestions](suggestions.md) |
| **Sticky messages** | Keeps one message at the bottom of a channel. | On | [Sticky messages](stickies.md) |
| **Auto threads** | Creates a thread for every message in chosen channels. | On | [Auto threads](autothreads.md) |
| **Event announcements** | Announces scheduled events, reminders and starts. | On | [Event announcements](events.md) |
| **Server stats** | Member, boost, channel and role counters as channel names. | On | [Server stats](stats.md) |
| **Applications** | Staff application forms with drafts, reviews and decisions. | On | [Applications](applications.md) |
| **Modmail** | Private member-to-staff DM threads with snippets, internal notes and transcripts. | On | [Modmail](modmail.md) |
| **Mass DM** | Mass DM broadcasts with member filters, test previews, paced delivery and opt-outs. | Off | [Mass DM](broadcasts.md) |
| **New Year countdown** | Automatic New Year countdown and midnight announcements in your server timezone. | Off | [New Year countdown](newyear.md) |

## Utility

| Module | What it does | Default | Guide |
|---|---|---|---|
| **Music** | Lavalink playback, queues, filters and now-playing. | On | [Music](music.md) |
| **Schedules** | Recurring and one-off messages with time zones. | On | [Schedules](schedules.md) |
| **Custom commands** | Server-made slash commands with their own responses. | On | [Custom commands](customcommands.md) |
| **Minecraft** | Live Minecraft server status panels and player lookups. | On | [Minecraft](minecraft.md) |

## Engagement

| Module | What it does | Default | Guide |
|---|---|---|---|
| **Giveaways** | Timed giveaways, entries, rerolls and winners. | On | [Giveaways](giveaways.md) |
| **Auto responses** | Reply automatically when a message matches a rule. | On | [Auto responses](autoresponder.md) |
| **Role menus** | Button and dropdown role pickers, including colour menus. | On | [Role menus](rolemenus.md) |
| **Workflows** | If-this-then-that rules for messages, joins, reactions and schedules. | On | [Workflows](workflows.md) |
| **Counting** | A counting channel with a high score and wrong-number handling. | On | [Counting](counting.md) |
| **Starboard** | Pins the most reacted messages to a starboard channel. | Off | [Starboard](starboard.md) |
| **Social alerts** | Posts when a YouTube channel or Twitch streamer goes live. | On | [Social alerts](alerts.md) |
| **Fun** | Quick commands like /8ball, /roll and /choose. | On | [Fun](fun.md) |
| **Games** | Wordle, hangman, 2048, blackjack and more, plus scramble rounds. | On | [Games](games.md) |

## Staff

| Module | What it does | Default | Guide |
|---|---|---|---|
| **Monitoring** | Health, error rates and background-task visibility for the whole bot. | On | [Monitoring](monitoring.md) |
| **Accountability** | Who did what, with staff actions tied back to moderation cases. | On | [Accountability](accountability.md) |
| **Staff management** | Staff warnings, promotions, performance reviews, applications and a points leaderboard. | On | [Staff management](staffmgmt.md) |
