# Staff Management

Staff Management 2.0 gives your staff team warnings, promotions with automatic announcements,
performance reviews, staff applications, a points-based leaderboard and a "ready to promote" mark.
Everything is deterministic: the score and the promotion mark come from recorded numbers only.

- **Module ID:** `staffmgmt`
- **Category:** Staff
- **Default for new servers:** On
- **Slash commands:** `/staff warn`, `/staff warnings`, `/staff remove-warning`, `/staff promote`,
  `/staff review`, `/staff leaderboard`, `/staff profile`
- **Dependencies:** None (it reads messages, voice minutes and attendance recorded by analytics,
  Staff Accountability's staff actions, and Applications when you use the staff application form)
- **Dashboard page:** **Safety › Staff Management** (`staffmgmt` page key, grantable to staff roles
  as view or edit)
- **Settings (in server settings under `staffmgmt`):** `staffRoles`, `announceChannelId`,
  `warnChannelId`, `promotionMessage`, `dmOnWarning`, `promotionScore` — validated by the settings
  schema, audited and included in **Server › Import / Export**

## What it does

| Area | Details |
|---|---|
| **Warnings** | 1–10 points per warning with a required reason. Optional DM to the staff member and an optional warning log channel. Revoking a warning needs confirmation and stops it counting against the score. |
| **Promotions** | Records who was promoted from which rank to which rank, by whom, with an optional note. When an announcement channel is set, the bot posts the promotion message automatically. |
| **Performance reviews** | 1–5 star rating with strengths and areas to improve, tied to the reviewer and date. Each star adds 2 points to the leaderboard score. Deletion asks for confirmation. |
| **Leaderboard** | Ranks staff over the last 7, 30 or 90 days using the score formula below, with a **Ready** mark when the score reaches the target and there are no active warnings. |
| **Staff applications** | The **Create Staff Application form** button creates a ready-made form in the Applications module (about you, why apply, experience, scenario, hours, extra). Edit questions, set reviewer roles or publish a panel from **Community › Applications**. |
| **Roster** | Staff members are everyone with a role from `staffRoles`, plus anyone with a recorded warning, promotion, review or staff action. If `staffRoles` is empty, the Staff Accountability staff roles are used. Bots are skipped. |

## Score formula

```
score = messages
      + 2 × staff actions
      + 2 × closed tickets claimed
      + 3 × application reviews
      + 2 × review stars (sum of ratings)
      − 5 × active warnings
minimum 0
```

- **messages / voice minutes** come from the analytics tables (`analytics_members`) for the selected range.
- **staff actions** come from Staff Accountability's `staff_activity` rows.
- **tickets** are closed `ticket_transcripts` claimed by the staff member in the range.
- **application reviews** are `application_submissions` reviewed by them in the range.
- **review stars** are the sum of ratings from their Staff Management reviews.
- **active warnings** are warnings that were not revoked.

"Ready to promote" means: zero active warnings **and** score ≥ `promotionScore` (default 100).

## Promotion announcement message

The message template supports these placeholders:

| Placeholder | Replaced with |
|---|---|
| `{user}` | Mention of the promoted member |
| `{user.name}` | Display name |
| `{user.id}` | Discord user ID |
| `{from}` | Previous rank text |
| `{to}` | New rank text |
| `{server}` | Server name |
| `{note}` | Promotion note (empty if none) |

The dashboard Settings tab shows a live preview. `@everyone` and `@here` are broken up with a
zero-width space so the bot never mass-pings, and only the promoted member can be mentioned.
If Discord refuses the announcement (missing Send Messages permission or deleted channel), the
promotion is still saved and the dashboard tells you the announcement did not post.

## Slash commands

All `/staff` subcommands require **Manage Server** by default.

| Command | What it does |
|---|---|
| `/staff warn user reason [points]` | Issue a staff warning (points 1–10, default 1); DMs the member if enabled and logs to the warning channel if set |
| `/staff warnings user` | Show a staff member's warnings |
| `/staff remove-warning id` | Revoke a warning by its number |
| `/staff promote user to [from] [note]` | Record a promotion and announce it automatically |
| `/staff review user rating [strengths] [improvements]` | Record a performance review |
| `/staff leaderboard [days]` | Show the staff leaderboard (7, 30 or 90 days) |
| `/staff profile user` | Score, rank, warnings, promotions, last review and promotion readiness |

## Dashboard API

All routes are under `/api/guilds/:guildId/staffmgmt` and require the `staffmgmt` page grant
(view for GET, edit for everything else):

- `GET /overview?days=7|30|90`, `GET /config`, `PUT /config`, `GET /promotion-preview`
- `GET /warnings`, `POST /warnings`, `POST /warnings/:id/revoke`
- `GET /promotions`, `POST /promotions`
- `GET /reviews`, `POST /reviews`, `DELETE /reviews/:id`
- `POST /applications/template`
- `GET /member/:userId?days=`

## Related docs

- [Analytics guide](../ANALYTICS.md) — staff performance table on the Insights page
- [Permissions & intents](../PERMISSIONS.md)
- [Upgrading & migration](../UPGRADING.md)
- [Changelog](../../CHANGELOG.md)
