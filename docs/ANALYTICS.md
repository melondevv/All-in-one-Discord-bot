# Analytics guide (Insights page)

**Server › Insights** shows what is happening in your server right now and how it changed over the
last 7, 30 or 90 days. All numbers come from Melon's own SQLite database. Nothing is sent anywhere
and there are no AI features: every score and percentage is a fixed formula over recorded rows.

## What is recorded

Every minute, buffered counts are flushed into SQLite and the live "Now" panel updates:

| Table | What it stores |
|---|---|
| `analytics_daily` | Per server, per day: joins, leaves, messages, voice minutes, commands |
| `analytics_channels` | Per server, per day, per channel: message count |
| `analytics_members` | Per server, per day, per member: message count and voice minutes |

Rows older than 90 days are pruned automatically. Bots and webhook messages are never counted.
Counts are buffered in memory for up to a minute, so a restart can lose at most the last few
seconds of activity.

## Panels

- **Right now:** total members, members in voice, and messages sent in the last 5 minutes.
- **Totals strip:** messages, average per day, peak day, busiest channel, joins, leaves, net growth,
  voice time and command runs for the selected range.
- **Charts:** messages over time, member joins vs leaves, voice activity, commands used, and an
  estimated **member growth** line (anchored to the current member count when possible; otherwise
  drawn from recorded net growth).
- **Most active channels:** top 10 channels by messages with share of all messages and an activity
  bar.
- **Staff performance:** the Staff Management roster with messages, staff actions, tickets closed,
  applications reviewed, active warnings, average review rating and the combined score. Staff roles,
  warnings and reviews are managed on **Safety › Staff Management**.
- **Join & leave predictions:** see below.

## Score formula (staff performance and leaderboard)

```
score = messages
      + 2 × staff actions
      + 2 × closed tickets
      + 3 × application reviews
      + 2 × review stars (sum of ratings)
      − 5 × active warnings
minimum 0
```

Every input is a stored row: messages and voice come from analytics, staff actions from Staff
Accountability's recorded activity, tickets from closed ticket transcripts claimed by that staff
member, application reviews from accepted/denied submissions reviewed by them, review stars from
Staff Management reviews, and active warnings from Staff Management warnings that have not been
revoked. The same numbers always give the same score.

## Join & leave predictions

For each member with activity on record (and up to 500 cached members), Melon starts from a neutral
**50%** chance to stay and applies fixed adjustments:

| Factor | Adjustment |
|---|---|
| Messages in the last 7 days | +2 each, up to +20 |
| Voice minutes in the last 7 days | +1 per 10 minutes, up to +5 |
| Momentum: this week vs the week before | ±15 scaled by the change; +5 when newly active; −20 when no messages in 14 days |
| Recency of last recorded activity | +15 (today/yesterday), +8 (2–3 days), 0 (4–7 days), −10 (8–13 days), −20 (14–29 days), −25 (30+ days or none) |
| Tenure | −10 if joined under 7 days ago; +5 if in the server 30+ days |

The result is clamped to 5–95% stay chance; leave chance is the remainder. Confidence is **high**
when there are 10+ messages in the last 14 days or 30+ voice minutes this week, **medium** when
there is some recorded activity, and **low** otherwise. The Insights page shows the factors behind
each percentage, and breaks them into "At risk of leaving" (50%+ leave chance) and "Most likely to
stay" (65%+ stay chance), with low-confidence rows labelled.

Predictions describe recorded activity only. A quiet lurker can score as high risk even if they are
happy; use them as a prompt to check in, not as a verdict.
