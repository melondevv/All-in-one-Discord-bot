# Melon Documentation

Melon is an open-source, all-in-one Discord bot by [melondev.shop](https://melondev.shop): moderation, automod, logging, welcome messages, invites, leveling, music, tickets, giveaways, temporary voice rooms, role menus, suggestions, starboard, schedules, Minecraft status, social alerts, counting, server stats, workflows and button games, all configured from a web dashboard with live previews.

It runs as a single `node index.js` process with SQLite storage, so one small Pterodactyl container or VPS is enough. Music is the only optional extra service (Lavalink).

## Documentation map

| Document | What it covers |
|---|---|
| [Main README](../README.md) | Install, configuration, commands, environment variables, dashboard, troubleshooting |
| [Roadmap (2.0 – 5.0)](./ROADMAP.md) | The four eras of the roadmap, delivery process, community feedback gates, and what changed or was dropped |
| [`.env.example`](../.env.example) | Every environment variable with comments |
| [Lavalink config](../lavalink/application.yml) | A working Lavalink v4 configuration for music |
| [Pterodactyl egg](../pterodactyl/egg-melon.json) | Importable egg for a Pterodactyl panel |
| [Docker Compose](../docker-compose.yml) | Bot plus an optional Lavalink container |

## Version 1.5.0

Current release. Highlights:

- **Bot and dashboard together.** Discord login, server list, per-server modules, appearance (colours and 57 emoji slots), and a live preview of the exact message the bot will send on every page.
- **54 slash commands.** Moderation with numbered cases, automod with a shared scam-link list, logging, welcome and goodbye with PNG banners, invite tracking with reward roles, leveling with `/rank` cards and voice XP, music through Lavalink, tickets v2, giveaways, temporary voice rooms and temporary roles, role menus and colour roles, sticky messages, suggestions, starboard, timezone-aware scheduled announcements, custom per-server slash commands, auto responses, auto threads, event announcements, Minecraft status panels, YouTube and Twitch alerts.
- **Games that run on buttons.** Tic-tac-toe, Connect4, Battleship, Memory, Minesweeper, 2048, Blackjack, High-Low, Hangman, Werewolf, Imposter, Wordle and word scramble, plus a counting channel.
- **Server stats channels** that update only when a count changes, and **workflows**: when this happens, if these conditions hold, do these actions.
- **Supervisor and auto-updater.** Exit-code 75 restart loop, SQLite backups, git and tarball updates, automatic rollback when a new build crashes on boot, a signed GitHub webhook, and `/bot status|check|update|restart`.
- **Embed builder, audit log and config templates.** Visual builder with live preview and in-place editing of sent messages, per-server change history, and JSON export/import with optional ID stripping and a dry-run preview.
- **Tickets v2.** Multi-category panels, modal intake questions, staff claim and unclaim, star ratings after close, and an in-dashboard transcript viewer with search and download.
- **Insights and MEE6 import.** 90 days of joins, leaves, messages, voice minutes and command counts with charts, and a one-step import of a public MEE6 level leaderboard.
- **Granular dashboard permissions.** View-only or edit access per page for chosen roles, a visual permission editor, and a setup wizard that creates the welcome, log and ticket channels.
- **Private by default.** `ALLOWED_GUILDS` keeps the bot on your servers, `/dashboard` hands out signed links only to people who may use them, and the dashboard looks like a dead site to everyone else.
- **Startup setup check.** Before login the bot asks Discord about the application and prints `[setup]` lines for a bad token, disabled privileged intents, a wrong OAuth2 redirect or a mismatched dashboard port.
- **Role grant safety.** Role menus, join roles, level rewards and workflow actions refuse roles with admin-level permissions, and refuse roles at or above the editor's own top role.
- **Staff Accountability.** A deterministic record of what staff do with their tools, with threshold alerts that a human reviews. Kept and maintained because the rules are explainable.

`npm run check` validates commands, settings, theme, durations, leveling, giveaways, automod, autoresponder, seek parsing and the emoji pack.

## Self-hosting

The [main README](../README.md) is the full guide. Short paths:

- **Pterodactyl:** import [`pterodactyl/egg-melon.json`](../pterodactyl/egg-melon.json), set the variables, start. The egg runs `node index.js` with no build step.
- **Docker:** [`docker-compose.yml`](../docker-compose.yml) runs the bot, with Lavalink as an optional service.
- **VPS or local:** clone the repository, copy [`.env.example`](../.env.example) to `.env`, fill in the token, client ID and `DASHBOARD_URL`, then `npm install && npm start`.
- **Music:** start a Lavalink v4 server with [`lavalink/application.yml`](../lavalink/application.yml) and set `LAVALINK_*` in `.env`. Without it, every other feature works and music commands explain what is missing.
- **Dashboard:** sign in with Discord once OAuth2 is configured. Admins see the servers where they have Manage Server; the application owner also sees bot-wide settings.

Requirements: Node.js 22.13 or newer, the Server Members and Message Content privileged intents enabled in the Discord Developer Portal, and an OAuth2 redirect that matches `DASHBOARD_URL`.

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
