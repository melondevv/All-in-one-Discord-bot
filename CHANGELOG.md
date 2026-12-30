# Changelog

All notable changes to Melon are listed here. Releases follow semantic versioning: patch versions
(x.y.Z) are fixes, minor versions (x.Y.0) add features without breaking existing installs.

## 1.10.0 — Advanced Server Analytics & Staff Management 2.0

### Added — Advanced Server Analytics
- Per-channel and per-member daily activity tracking (`analytics_channels`, `analytics_members`),
  flushed with the existing analytics timer and pruned after 90 days like the daily totals.
- Member growth graph on **Insights**: estimated total members per day alongside the joins/leaves chart.
- Message activity statistics: total, average per day, peak day with count, busiest channel.
- **Most active channels** table with message counts, share of all messages and activity bars.
- **Staff performance** table: messages, staff actions, tickets closed, applications reviewed,
  active warnings, average review rating, combined score and a "Ready" promotion mark.
- **Join & leave predictions**: a deterministic stay/leave percentage per member from fixed,
  visible factors (recent messages, voice minutes, week-over-week momentum, recency, tenure).
  Low-confidence rows are labelled; the same data always gives the same percentage.

### Added — Staff Management 2.0
- New **Safety › Staff Management** dashboard page with Team, Warnings, Promotions, Reviews and
  Settings tabs.
- Staff warnings (1–10 points, reason, issuer) with optional DM notification, optional warning log
  channel and revoke action with confirmation.
- Staff promotions with a configurable **automatic announcement message**: channel, message
  template with `{user}`, `{user.name}`, `{from}`, `{to}`, `{server}`, `{note}` placeholders, live
  preview, and automatic posting when a promotion is recorded. Mass mentions are broken up.
- Performance reviews: 1–5 star rating, strengths, areas to improve, reviewer and period, with
  delete confirmation.
- Staff leaderboard scored from recorded numbers only:
  `messages + 2×staff actions + 2×closed tickets + 3×application reviews + 2×review stars − 5×active warnings`
  (minimum 0). "Ready to promote" marks use a configurable score target and require no active warnings.
- Staff application template: one click creates a ready-made "Staff Application" form in the
  Applications module (questions, review queue, panels and exports come from Applications).
- `/staff` slash command group: `warn`, `warnings`, `remove-warning`, `promote`, `review`,
  `leaderboard`, `profile` (requires Manage Server).
- Staff Management config lives in server settings (`staffmgmt`), so it is validated, audited and
  included in settings export/import. Staff roles fall back to Staff Accountability's roles when
  none are chosen here.

### Documentation
- Added `CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md`, `docs/PERMISSIONS.md`,
  `docs/UPGRADING.md`, `docs/ANALYTICS.md` and a module-by-module guide directory in `docs/modules/`.
- Fixed outdated version and command-count references: docs now describe 1.10.0 and 75 slash and
  context-menu commands.

### Tests
- Added `scripts/test-staff-analytics.js` (7 checks) covering analytics breakdowns, growth and
  message stats, retention predictions, staff config/warnings/promotions/reviews, leaderboard
  scoring, staff application template, settings/module/route/command wiring.

## 1.9.2
- Ticket type emoji and color customization: emoji picker with none/default/Unicode/server/bot/custom
  emojis, colour picker with hex input and reset, previews that match Discord output.

## 1.9.1
- Bulk Rename: category/channel exclusions, code-block prompt instructions, rollback button.

## 1.9.0
- Bulk Rename dashboard tool with ChatGPT prompt, pasted plan parsing, inline preview and undo history.

## 1.8.0
- Ticket upgrades (tags, priority, saved replies, auto-close, response stats, transcript search),
  moderation utilities (ghost pings, keyword alerts, `/clean`, `/inactive`), mass DM broadcasts and
  New Year countdown.

## 1.7.0
- Auto partnerships with private ticket threads, invite validation, ping negotiation, staff approval
  and automatic ad posts.

## 1.6.3
- Preserve custom branding across updates, separate approval requests module, fix approval/preset
  settings and configurable update messages.

## 1.6.2
- Fix archive update crash on embedded installs, preserve profile DBs and updater retry.

## 1.6.1
- Honeypot trap dashboard setup, update notification recipients, reaction roles, embed compatibility
  and bug fixes.

## 1.5.0
- Embed Studio, Customization Studio, Control Center & 10-scope backups, Monitoring & public status
  pages, Support Inbox & Melon Shield, Applications, Member Directory, custom punishments, Staff
  Accountability, workflows v2, webhook gateway, Server Doctor and more.

## Earlier releases
- **1.2.1** — Icon set switched to Tabler Icons.
- **1.2.0** — Wordle, Hangman, Word scramble, Minesweeper, 2048, Memory match, Battleship, Blackjack,
  Higher or Lower.
- **1.1.2** — Keep sidebar scroll position; stop section links jumping to the top.
- **1.1.1** — Fix dashboard showing the old version after an update.
- **1.1.0** — Rate limits, Cloudflare Tunnel, automod fixes, counting, stats channels, invite
  tracker, voice XP, games, insights, staff access, setup wizard, branding, permission editor,
  workflows, MEE6 import.
- **1.0.0** — First release with auto-updater, cards, embed builder, automation, integrations,
  Tickets v2, sticky messages, setup guide and startup check.
