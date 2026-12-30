# Melon Documentation

Melon is an open-source, all-in-one Discord bot by [melondev.shop](https://melondev.shop): moderation, automod, logging, welcome messages, invites, leveling, music, tickets, giveaways, temporary voice rooms, role menus, suggestions, starboard, schedules, Minecraft status, social alerts, counting, server stats, workflows and button games, all configured from a web dashboard with live previews.

It runs as a single `node index.js` process with SQLite storage, so one small Pterodactyl container or VPS is enough. Music is the only optional extra service (Lavalink).

## Documentation map

| Document | What it covers |
|---|---|
| [Main README](../README.md) | Install, configuration, commands, environment variables, dashboard, troubleshooting |
| [Changelog](../CHANGELOG.md) | What changed in every release |
| [Module guides](./modules/README.md) | One guide per module: what it does, where to configure it, its commands |
| [Analytics guide](./ANALYTICS.md) | Insights page: growth graphs, channel activity, staff performance and stay/leave predictions |
| [Permissions & intents](./PERMISSIONS.md) | Required Discord intents, OAuth2 scopes and per-feature permissions |
| [Upgrading & migration](./UPGRADING.md) | How to upgrade safely, move servers and carry settings across |
| [Contributing](../CONTRIBUTING.md) | How to set up a development copy, run checks and open a pull request |
| [Security policy](../SECURITY.md) | How to report a vulnerability and what is in scope |
| [Roadmap (2.0 – 5.0)](./ROADMAP.md) | The four eras of the roadmap, delivery process, community feedback gates, and what changed or was dropped |
| [`.env.example`](../.env.example) | Every environment variable with comments |
| [Lavalink config](../lavalink/application.yml) | A working Lavalink v4 configuration for music |
| [Pterodactyl egg](../pterodactyl/egg-melon.json) | Importable egg for a Pterodactyl panel |
| [Docker Compose](../docker-compose.yml) | Bot plus an optional Lavalink container |

## Version 1.10.0

Current release. Highlights:

- **Advanced Server Analytics.** The Insights page records messages per channel and per member for 90 days and adds:
  - member growth graphs (joins vs leaves, plus an estimated total-members line),
  - message activity statistics (total, average per day, peak day, busiest channel),
  - a **most active channels** ranking with message counts, share of all messages and activity bars,
  - a **staff performance** table for your staff roster (messages, staff actions, tickets, application reviews, warnings, review rating and combined score),
  - deterministic **join & leave predictions**: a stay/leave percentage for each member from fixed, visible factors (recent messages, voice time, week-over-week momentum, recency, tenure). Same data always gives the same percentage; low-confidence rows are labelled.
- **Staff Management 2.0.** New **Safety › Staff Management** dashboard page and `/staff` commands:
  - **Staff warnings** with 1–10 points, optional DM to the staff member, optional warning log channel and one-click revoke (with confirmation). Active warnings subtract 5 points each and block the "Ready to promote" mark.
  - **Promotions** with a configurable **automatic announcement message**: pick the channel and edit the template (`{user}`, `{user.name}`, `{from}`, `{to}`, `{server}`, `{note}`) with a live preview. Recording a promotion posts it automatically.
  - **Performance reviews** (1–5 stars, strengths, areas to improve) and a **staff leaderboard** scored from recorded numbers only: messages + 2×staff actions + 2×closed tickets + 3×application reviews + 2×review stars − 5×active warnings (minimum 0). Set a score target under Settings to mark staff as "Ready to promote".
  - **Staff applications:** one click creates a ready-made "Staff Application" form in the existing Applications module, with questions, review queue, panels and exports.
  - Staff roles come from the Staff Management settings (falling back to Staff Accountability's staff roles), and the configuration lives in server settings so it is validated, audited and included in settings export/import.
- **75 slash and context-menu commands.** Moderation with numbered cases, automod with a shared scam-link list, logging, welcome and goodbye with PNG banners, invite tracking with reward roles, leveling with `/rank` cards and voice XP, music through Lavalink, tickets v2, giveaways, temporary voice rooms and temporary roles, role menus and colour roles, sticky messages, suggestions, starboard, timezone-aware scheduled announcements, custom per-server slash commands, auto responses, auto threads, event announcements, Minecraft status panels, YouTube and Twitch alerts, and `/staff` for staff management.
- **Games that run on buttons.** Tic-tac-toe, Connect4, Battleship, Memory, Minesweeper, 2048, Blackjack, High-Low, Hangman, Werewolf, Imposter, Wordle and word scramble, plus a counting channel.
- **Server stats channels** that update only when a count changes, and **workflows**: when this happens, if these conditions hold, do these actions.
- **Supervisor and auto-updater.** Exit-code 75 restart loop, SQLite backups, git and tarball updates, automatic rollback when a new build crashes on boot, a signed GitHub webhook, and `/bot status|check|update|restart`.
- **Embed builder, audit log and config templates.** Visual builder with live preview and in-place editing of sent messages, per-server change history, and JSON export/import with optional ID stripping and a dry-run preview.
- **Tickets v2.** Multi-category panels, modal intake questions, staff claim and unclaim, star ratings after close, and an in-dashboard transcript viewer with search and download.
- **Insights and MEE6 import.** 90 days of joins, leaves, messages, voice minutes and command counts with charts, per-channel and per-member breakdowns, staff performance and stay/leave predictions, and a one-step import of a public MEE6 level leaderboard.
- **Granular dashboard permissions.** View-only or edit access per page for chosen roles, a visual permission editor, and a setup wizard that creates the welcome, log and ticket channels.
- **Private by default.** `ALLOWED_GUILDS` keeps the bot on your servers, `/dashboard` hands out signed links only to people who may use them, and the dashboard looks like a dead site to everyone else.
- **Startup setup check.** Before login the bot asks Discord about the application and prints `[setup]` lines for a bad token, disabled privileged intents, a wrong OAuth2 redirect or a mismatched dashboard port.
- **Role grant safety.** Role menus, join roles, level rewards and workflow actions refuse roles with admin-level permissions, and refuse roles at or above the editor's own top role.
- **Staff Accountability.** A deterministic record of what staff do with their tools, with threshold alerts that a human reviews. Kept and maintained because the rules are explainable.

`npm run check` validates commands, settings, theme, durations, leveling, giveaways, automod, autoresponder, seek parsing, analytics tracking, retention predictions, staff management and the emoji pack.

## Self-hosting

The [main README](../README.md) is the full guide. Short paths:

- **Pterodactyl:** import [`pterodactyl/egg-melon.json`](../pterodactyl/egg-melon.json), set the variables, start. The egg runs `node index.js` with no build step.
- **Docker:** [`docker-compose.yml`](../docker-compose.yml) runs the bot, with Lavalink as an optional service.
- **VPS or local:** clone the repository, copy [`.env.example`](../.env.example) to `.env`, fill in the token, client ID and `DASHBOARD_URL`, then `npm install && npm start`.
- **Music:** start a Lavalink v4 server with [`lavalink/application.yml`](../lavalink/application.yml) and set `LAVALINK_*` in `.env`. Without it, every other feature works and music commands explain what is missing.
- **Dashboard:** sign in with Discord once OAuth2 is configured. Admins see the servers where they have Manage Server; the application owner also sees bot-wide settings.

Requirements: Node.js 22.13 or newer, the Server Members and Message Content privileged intents enabled in the Discord Developer Portal, and an OAuth2 redirect that matches `DASHBOARD_URL`. The full list is in [PERMISSIONS.md](./PERMISSIONS.md).

## Principles

- **100% free and self-hosted.** No paid tiers, no licence keys, no locked features. GPL-3.0.
- **Zero AI features.** Scores, quests, reports and rewards come from deterministic rules. The same input always gives the same output.
- **SQLite by default.** One file, no separate database server, comfortable on a 1 GB container.
- **The dashboard is enough.** Every setting has a default, a validation message and a live preview. No code edits required.
- **Safe by default.** Destructive modules start off, role grants are checked against hierarchy, and templates never ping `@everyone`.
- **Rebrand without forking.** Name, colours, emojis, presence and links are settings, per bot and per server.

## Where it goes next

Version 2.0 begins the [2.0 – 5.0 roadmap](./ROADMAP.md): a Components V2 redesign, unified member progress, an economy and arcade, Minecraft integration, music and voice tooling, creator alerts, and community tools, followed by three more eras of living-server, cross-server and app experiences. Moderation stays at its 1.5 level, with Staff Accountability actively maintained.

Every release is tested with real communities before the next one is locked, backed by automated CI and modular resource controls so the bot still fits a cheap host.
