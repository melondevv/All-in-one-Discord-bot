# Automod

Scam links, invites, bad words, spam, caps and mention limits, plus account-age checks.

- **Module ID:** `automod`
- **Category:** Moderation
- **Default for new servers:** Off
- **Slash commands:** None
- **Dependencies:** `moderation`
- **Background tasks:** Yes (timers or listeners run while the module is on)
- **Settings:** `scamLinks`, `invites`, `links`, `allowedDomains`, `words`, `mentions`, `caps`, `spam`, `action`, `timeoutMinutes`, `minAccountAgeDays`, `exemptRoles`, `exemptChannels`

## Where to configure it

Open your server in the dashboard and find the matching page in the sidebar (the module switch is next to the page title). Whole-server switches are also on **Server › Modules**. Settings are validated, saved to SQLite, audited and included in **Server › Import / Export**.

## Related docs

- [Documentation index](../README.md)
- [Permissions & intents](../PERMISSIONS.md)
- [Upgrading & migration](../UPGRADING.md)
- [Changelog](../../CHANGELOG.md)
