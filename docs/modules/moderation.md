# Moderation

Bans, kicks, timeouts, warnings, cases and temporary roles.

- **Module ID:** `moderation`
- **Category:** Moderation
- **Default for new servers:** On
- **Slash commands:** `/ban`, `/unban`, `/kick`, `/timeout`, `/untimeout`, `/warn`, `/unwarn`, `/cases`, `/purge`, `/slowmode`, `/lock`, `/unlock`, `/role`, `/temprole`
- **Dependencies:** None
- **Background tasks:** Yes (timers or listeners run while the module is on)
- **Settings:** `dmOnAction`, `requireReason`

## Where to configure it

Open your server in the dashboard and find the matching page in the sidebar (the module switch is next to the page title). Whole-server switches are also on **Server › Modules**. Settings are validated, saved to SQLite, audited and included in **Server › Import / Export**.

## Related docs

- [Documentation index](../README.md)
- [Permissions & intents](../PERMISSIONS.md)
- [Upgrading & migration](../UPGRADING.md)
- [Changelog](../../CHANGELOG.md)
