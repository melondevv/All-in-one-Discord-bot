# Honeypot trap

Decoy channel that traps compromised accounts, purges spam, and sends a recovery DM.

- **Module ID:** `honeypot`
- **Category:** Moderation
- **Default for new servers:** On
- **Slash commands:** `/honeypot`
- **Dependencies:** `moderation`
- **Settings:** `channel`, `channelName`, `messageId`, `action`, `deleteMessageSeconds`, `timeoutMinutes`, `sendDm`, `includeInvite`, `inviteUrl`, `dmTitle`, `dmMessage`, `embedTitle`, `embedDescription`, `ignoreStaff`, `exemptRoles`, `logChannel`

## Where to configure it

Open your server in the dashboard and find the matching page in the sidebar (the module switch is next to the page title). Whole-server switches are also on **Server › Modules**. Settings are validated, saved to SQLite, audited and included in **Server › Import / Export**.

## Related docs

- [Documentation index](../README.md)
- [Permissions & intents](../PERMISSIONS.md)
- [Upgrading & migration](../UPGRADING.md)
- [Changelog](../../CHANGELOG.md)
