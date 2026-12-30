# Invite tracker

Tracks who invited each member, fake joins and invite rewards.

- **Module ID:** `invites`
- **Category:** Community
- **Default for new servers:** On
- **Slash commands:** `/invites`
- **Dependencies:** None
- **Background tasks:** Yes (timers or listeners run while the module is on)
- **Settings:** `fakeAgeDays`, `log`, `rewards`, `stackRewards`

## Where to configure it

Open your server in the dashboard and find the matching page in the sidebar (the module switch is next to the page title). Whole-server switches are also on **Server › Modules**. Settings are validated, saved to SQLite, audited and included in **Server › Import / Export**.

## Related docs

- [Documentation index](../README.md)
- [Permissions & intents](../PERMISSIONS.md)
- [Upgrading & migration](../UPGRADING.md)
- [Changelog](../../CHANGELOG.md)
