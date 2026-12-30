# Contributing to Melon

Thanks for helping improve Melon. This guide covers the development setup, the checks every change
must pass, and how to open a pull request.

## Development setup

Requirements: Node.js 22.13 or newer and git. No build step, no bundler — the bot and dashboard are
plain Node.js ESM and browser ES modules.

```bash
git clone https://github.com/melondevv/All-in-one-Discord-bot.git
cd All-in-one-Discord-bot
npm ci
npm run check
```

You do not need a Discord token to run the checks. `npm run check` loads every feature, builds every
slash command and runs the unit, settings, UI and phase test suites against a temporary SQLite
database.

To run the bot locally, copy `.env.example` to `.env`, fill in `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`,
`DISCORD_CLIENT_SECRET` and `DASHBOARD_URL`, then `npm start`. The full setup walkthrough is in
[README.md](README.md#setup). A `DEV_GUILD_ID` in `.env` registers slash commands instantly in one
server instead of globally.

## Before you open a pull request

1. **Run the checks:** `npm run check` must pass with no failures.
2. **Syntax-check changed files:** `node --check <file>` on every changed `.js` file (CI runs it over
   all of `src/` and `scripts/`).
3. **Follow the dashboard CSP rules.** Dashboard scripts (`src/dashboard/public/**`) are plain ES
   modules: build DOM with `h()` from `/ui.js`, never use `innerHTML`, `insertAdjacentHTML`, `eval`,
   `new Function` or inline `style="..."` attributes. Dynamic styles go through `style: { ... }`
   objects on `h()` (CSSOM). Only use icon names that exist in `src/icons.js`.
4. **Add or update tests** for logic changes. Standalone suites in `scripts/test-*.js` are run by
   `npm run check` automatically when listed in `scripts/check.js`.
5. **Keep changes focused.** One fix or feature per pull request makes review and rollback easier.

## Project layout

| Path | What lives there |
|---|---|
| `index.js`, `src/main.js` | Supervisor and worker entrypoint |
| `src/bot.js` | Discord client, feature registry and interaction router |
| `src/features/` | Discord-side features (slash commands, components, event listeners) |
| `src/*.js` | Feature logic, storage, settings and shared helpers (`settings.js`, `analytics.js`, `staffmgmt.js`, …) |
| `src/dashboard/` | Express API routes (`*-routes.js`), auth gate, rate limits |
| `src/dashboard/public/` | Dashboard app: `index.html`, `app.js`, `sections.js`, `pages/*.js`, styles |
| `scripts/` | Self-check suite and feature tests |
| `docs/` | Documentation, module guides and the roadmap |

### How a feature is wired

- **Settings** live in `src/settings.js` (`MODULES`, `guildSchema`, `botSchema`) so the API validates
  them and export/import works. Anything a server admin may change should be a validated setting.
- **Modules** need metadata in `src/module-manager.js` (`MODULE_META`), an entry in `MODULES`, and
  `MODULE_INFO` in `src/dashboard/public/sections.js` for the dashboard.
- **Discord features** go in `src/features/<name>.js` and are registered in `src/bot.js`
  (`ALL_FEATURE_ENTRIES`). A feature exports `name`, `slot`, `module`, `commands`, `components` and
  optionally `register(client)`.
- **Dashboard pages** are added to `src/dashboard/public/sections.js` and, for page-grantable
  pages, to `STAFF_PAGE_KEYS` in `src/settings.js` plus `MODULE_PAGE` and route patterns in
  `src/access.js`. Every guild route reads `req.guild.id`, never `req.params.guildId`, and re-checks
  `canViewPage` / `canEditPage`.
- **Storage** is SQLite through `src/db.js` (`sql`, `db`). New tables are additive
  (`CREATE TABLE IF NOT EXISTS`) so upgrading is always safe.

## Pull request checklist

- [ ] `npm run check` passes.
- [ ] New behaviour has tests, or the PR explains why none apply.
- [ ] Destructive actions ask for confirmation in the dashboard.
- [ ] Error messages say what went wrong and how to fix it.
- [ ] Documentation updated when user-facing behaviour changes (README, `docs/`, `CHANGELOG.md`).

## Reporting bugs and security issues

Open a GitHub issue for bugs and feature requests with steps to reproduce and what you expected.
Do **not** open a public issue for security problems — follow [SECURITY.md](SECURITY.md) instead.
