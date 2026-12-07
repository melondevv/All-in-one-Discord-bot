# Melon 2.0 – 5.0 Roadmap: The Bot Members Love

This roadmap covers the nineteen releases from **2.0** to **5.0**. Every one of them is about the same thing: what a member actually sees, hears and enjoys in chat and voice.

Melon stays a Discord bot. It does not turn into a hosting platform, a protocol, or a marketplace. Each release grows the parts members touch, and each part is configurable from the dashboard with a live preview, so a server owner never has to read code or edit files to use it.

## What stays true in every release

1. **100% free and self-hosted.** No paid tiers, no feature locks, no licence keys, no telemetry. Clone it, run it, own the data.
2. **Zero AI features.** Every rule, score, report and reward is deterministic. The same inputs always produce the same output, and anyone can explain why a member got what they got.
3. **Runs on a cheap host.** SQLite by default, one `node index.js`, no build step. Pterodactyl (generic Node.js egg) and Docker remain first-class targets.
4. **The dashboard is enough.** Every new feature ships with a settings page and a live preview of what members will see. Nothing requires editing source files.
5. **Moderation stays at its 1.5 level.** Bug fixes and polish only. No new moderation commands, except **Staff Accountability**, which is actively kept and maintained because a deterministic record of staff actions, with threshold alerts for a human to review, is genuinely useful.
6. **Settings, not code.** Anything a server admin might want to change is a validated setting with a sensible default.

## At a glance

| Era | Releases | Theme | Compatibility break |
|---|---|---|---|
| 1 | 2.0 – 2.5 | Redesign and Play | Message format |
| 2 | 3.0 – 3.5 | Living Server | Shared server-level and goal data model |
| 3 | 4.0 – 4.5 | Beyond the Channel | Profile model: one per server becomes one per member |
| 4 | 5.0 | Melon App and Experiences | Content format: unified Experience format |

Only `.0` releases break compatibility, and each one ships a migration that runs automatically on boot, after taking a database backup. Minor releases upgrade in place without manual steps.

Total: **19 releases**.

---

## Era 1 (2.0 – 2.5): Redesign and Play

**Break:** the message format. Every bot message moves to one template system, and the old hard-coded strings are removed.

### 2.0 – Redesign

- **Components V2 redesign.** Messages are built from Discord's current component system, so buttons, selects and containers look consistent across the bot.
- **Click-to-edit preview.** In the dashboard, click any element of a message preview to jump straight to the setting that controls it.
- **Per-server bot identity.** Name, avatar, accent colour, footer and links per server, not just bot-wide.
- **Card designer.** Build welcome, rank and milestone cards visually: layout, colours, fonts, overlays, server mascot slot.
- **Message templates.** Every message the bot sends is editable from one page, with placeholders and a live preview.
- **Command customization.** Rename commands, edit descriptions, hide commands a server never uses.
- **Melon Packs.** Import and export a whole server's appearance and settings as one portable file.
- **Modular resource controls.** Server and instance owners can switch off entire systems and their background tasks, cutting RAM and CPU use on small hosts. A 1 GB container stays comfortable.
- **Automated GitHub Actions CI.** Established in 1.5.0 and extended here: every change runs the checks, the settings tests and a stub smoke test before it can ship.

**Gate:** every bot message renders from the new templates, and a real community feedback check happens before work on 2.1 is locked.

### 2.1 – Play and Unified Progress

- **Unified Progress System**, moved forward from 3.0. One progress record per member from day one, combining XP, coins, items, badges and quests. This avoids rebuilding the economy and leveling database in 3.0.
- **Economy.** Fictional coins only. Anti-farming rules, balances, transfers, and a deterministic ledger.
- **Shop and inventory.** Server-defined items, prices and stock, with optional role items that respect role hierarchy checks.
- **Daily quests and streaks.** Deterministic objectives, reset on the server's timezone.
- **Melon Arcade.** Voice Discord Activity with small multiplayer games.
- **Game night mode.** Brackets, scheduling and prizes for one evening of play.
- **Trivia packs.** Bundled and server-made question packs, no generated content.

### 2.2 – Levels, Profiles and Minecraft

- **Profile cards** through `/profile`: level, rank, badges, favourite game, clan.
- **Badges and achievements.** Earned from deterministic conditions, displayed on the card.
- **XP boosts.** Time-limited, role-based or event-based multipliers.
- **Seasons.** Reset cosmetic progress on a schedule while keeping lifetime totals.
- **Optional public leaderboard pages.** Off by default, opt-in per server, no personal data beyond display name and score.
- **Clans.** Small groups with a shared tag, roster and clan level.
- **Minecraft integration**, moved forward from 4.5. Account linking, playtime and stats, live status cards (2.0 cards reused here), and cross-platform role and console rewards through a small companion plugin. Minecraft communities are a large part of the audience, and they should not wait three more eras for this.

### 2.3 – Music and Voice

- **Web music player:** queue, search, drag-to-reorder, all from the dashboard.
- **Playlists.** Saved per server, shareable, with import from a text list.
- **24/7 radio.** A channel that always has something playing.
- **Guess the song voice quiz.** Deterministic rounds, scoring and a winner card.
- **Voice room panel.** One message that creates and manages temporary rooms.
- **Now-playing voice status.** The bot's voice channel status shows the current track.
- Lavalink remains **optional**. Without it, everything else works and music commands explain what is missing.

### 2.4 – Creators and Alerts

- **More feeds:** Kick, Bluesky, Reddit, RSS and GitHub releases, alongside the existing YouTube and Twitch alerts.
- **Live cards** that update themselves and switch to the VOD when the stream ends.
- **Creator schedule.** A weekly calendar of streams and uploads, rendered as a card and a message.
- **Supporter roles** synced from Ko-fi, Patreon and Twitch. Melon never handles payments and never stores payment data.
- **Showcase channel and community voting.** Members submit, members vote, staff decide.

### 2.5 – Community Tools

- **Welcome journeys.** Multi-step onboarding: greet, suggest channels, ask a question, grant a role.
- **Birthdays.** Expanded card and role polish on the existing birthday support.
- **Event RSVPs.** Yes / no / maybe, with a reminder before the event.
- **Question of the day.** A scheduled prompt with member answers collected in a thread.
- **Suggestions 2.0.** Statuses, staff notes, duplicate merging, and a public changelog of accepted ideas.
- **Starboard 2.0.** Multiple boards, per-channel rules, and a top-posts view in the dashboard.

---

## Era 2 (3.0 – 3.5): Living Server

**Break:** the shared server-level and goal data model. Member progress is already unified since 2.1, so this release does not touch it.

### 3.0 – Living Server

- **Server level.** A shared XP bar for the whole server that unlocks server perks, not member rewards.
- **Community goals.** A live progress message that everyone can watch move.
- **Server mascot.** Customizable in the card designer and shown across cards.
- **Weekly server recap card.** Messages, joins, top members, goals reached, in one card.
- **Member milestones.** Join, message and level anniversaries, announced once and recorded.

### 3.1 – Squads

- **Looking for group.** Members post what they want to play; a voice room opens automatically when the group fills.
- **Squad finder.** A browsable list of open squads with roles, schedule and size.

### 3.2 – Arcade 2

- **Original voice Activity party games:** drawing and guessing, word games, card games.
- **Arcade tournaments.** Brackets, rounds and results computed by rules, not chance.

### 3.3 – Events

- **Seasonal events engine.** Event quests, temporary currency, limited items and an event leaderboard.
- **Themed takeovers.** Automatic theme, mascot and card swap for the duration of an event.

### 3.4 – Collectibles

- **Server-made collectibles**, created with artist consent and earned from events and quests.
- **Safe two-step trading.** Both sides confirm, server rules apply, and there are no random paid packs and no real money ever.

### 3.5 – Creators

- **Watch parties.** Synchronised video nights with a queue and a countdown.
- **Community challenges.** Server-wide goals with shared rewards.

---

## Era 3 (4.0 – 4.5): Beyond the Channel

**Break:** the profile model changes from one profile per server to one profile per member, with per-server sections and privacy controls.

### 4.0 – Melon Passport

- **Passport profile** across servers on the same install, with the server's own section on top.
- **Shared collection.** Items and badges travel with the member where the server allows it.
- **Melon in your pocket.** A user-installable Discord app for `/profile`, `/inventory`, reminders and music lookups in DMs.
- **Granular privacy controls and data export/delete.** A member can see, export and remove their own data without asking staff.
- **Server directory.** An opt-in list of servers on the install.

### 4.1 – Member App

- **Installable PWA** for members: profile, inventory, shop, quests, events and a music remote.
- **Notification preferences.** Per-category, per-server, quiet hours.

### 4.2 – Game Builder

- **No-code mini-game builder** assembled from safe blocks: prompt, choice, score, timer, reward.
- **Story-like quest chains.** Connected steps with conditions and rewards, all validated on save.

### 4.3 – Live Shows

- **Stage show run-of-show.** Ordered segments with timings and owners.
- **Audience Q&A voting**, live polls and a fair speaker queue.
- **Show recaps.** Attendance, top questions and results as one card.

### 4.4 – Languages

- **Member Discord-language localization**, with community translations and per-server defaults.
- **Multi-language announcement rooms.** One message, one channel per language, kept in sync.

### 4.5 – Expanded Game Links

- **Steam and other game account links**, expanding on the early Minecraft integration from 2.2.
- Playtime, achievements and a shared games card, all opt-in.

---

## Era 4 (5.0): Melon App and Experiences

**Break:** the content format. Quests, games and events unify into one **Experience** format.

### 5.0 – Melon App

- **All-in-one Discord Activity:** profile, shop, quests, collection, arcade, music player and events in one place. Slash commands stay intact and unchanged.
- **Unified shareable Experiences.** One file describes a quest, a game or an event, and it runs anywhere Melon runs.
- **GitHub-hosted Experience gallery.** Browse, install and update from the repository, reviewed before listing.
- **Member creators.** Members can publish Experiences after admin approval.
- **Safe by design.** Block-based, no untrusted code execution, no arbitrary scripts, and every Experience runs inside the same validated engine.

---

## Delivery Process and Community Feedback Gates

The roadmap is a direction, not a fixed script. Melon does **not** build all nineteen releases in isolation and reveal them at the end.

- **Real communities test between every release.** Each shipped version goes to live servers, and the feedback from those servers shapes the next minor release before its scope is locked.
- **Telemetry-free input.** There is no analytics agent, no phone-home, no usage counters. Feedback comes from people talking to the maintainers, from the repository, and from watching real servers use the bot.
- **Automated CI on every change.** GitHub Actions runs the checks, schema tests and a stub-client smoke test, so a release candidate is already known to boot and validate before anyone installs it.
- **Modular resource budgets.** Each release must fit the smallest supported host profile (a 1 GB container, SQLite, one process). If a feature cannot meet the budget, it ships behind a modular resource control or it waits.
- **Deterministic acceptance.** A release is done when a rule produces the documented output for a documented input, on a real server, with a live preview in the dashboard that matches.

## Flow

```mermaid
flowchart TD
    SHIP["1.5.0 shipped: foundation, CI, dashboard"] --> G1{"Community feedback gate"}
    G1 --> E1["Era 1: 2.0 - 2.5<br/>Redesign and Play"]
    E1 --> G2{"Community feedback gate"}
    G2 --> E2["Era 2: 3.0 - 3.5<br/>Living Server"]
    E2 --> G3{"Community feedback gate"}
    G3 --> E3["Era 3: 4.0 - 4.5<br/>Beyond the Channel"]
    E3 --> G4{"Community feedback gate"}
    G4 --> E4["Era 4: 5.0<br/>Melon App and Experiences"]

    CI["GitHub Actions CI<br/>checks, schema tests, smoke test"] -.-> E1
    CI -.-> E2
    CI -.-> E3
    CI -.-> E4

    BUD["Modular resource controls<br/>1 GB host budget"] -.-> E1
    BUD -.-> E2
    BUD -.-> E3
    BUD -.-> E4
```

## What Changed: Dropped or Deferred

Earlier plans carried ideas that do not serve members in chat and voice, or that turn Melon into a hosting product. This is the honest accounting.

| Item | Status | Why |
|---|---|---|
| **Staff Accountability** | **Kept and maintained** | A deterministic record of staff actions with threshold alerts for human review is genuinely useful, so it survives the moderation freeze. |
| Moderation feature growth | Frozen at 1.5 level | Bug fixes and polish only. No new moderation command bloat. |
| **Unified Progress System** | **Moved earlier: 3.0 to 2.1** | One member record from day one, so the economy and leveling database never need a 3.0 rebuild. |
| **Minecraft Integration** | **Moved earlier: 4.5 to 2.2** | Minecraft communities are a core audience. They should not wait three eras. |
| **Modular Resource Controls** | **Added** | Owners can disable entire systems and background tasks to lower RAM and CPU use. |
| **Automated GitHub Actions CI** | **Added** | Established in 1.5.0, before the codebase grows larger. |
| Capability-based permission rewrite | Dropped | The existing permission checks are correct and auditable. A rewrite adds risk without member-visible value. |
| Unified search, incident mode, ticket routing | Dropped | Feature bloat inside moderation, which is frozen. |
| Plugin system, public REST API, Melon Hub | Deferred | Interesting later, but a distribution platform is not a member experience. |
| Fleet manager, multi-tenant hosting, provisioning API | Dropped | Melon is self-hosted software, not a hosting business. |
| Full member portal website | Reduced | Replaced by optional leaderboard and profile pages plus the 4.1 member app. |
| Matrix and multi-platform identity | Dropped | Melon is a Discord bot. Identity spanning platforms is not worth the support cost. |
| Event-sourced protocol | Dropped | SQLite plus deterministic rules is simpler and easier to self-host. |
| Owner councils | Dropped | Feedback comes from real communities between releases, not a governance layer. |
| Multi-node clustering | Dropped | Single process, no sharding, by design. Add sharding only past a few thousand servers. |

## Compatibility promise

- **Minor releases** (`2.1`, `2.2`, ...) upgrade in place: no manual steps, no data loss.
- **`.0` releases** (`3.0`, `4.0`, `5.0`) may break the previous format. Each ships a migration that runs automatically on boot, after a database backup, and reports what it changed in plain words.
- **Settings stay validated.** A new setting is added to the single schema, so the dashboard rejects bad values with a readable message before they reach the database.

---

Back to the [documentation index](./README.md) and the [main README](../README.md).
