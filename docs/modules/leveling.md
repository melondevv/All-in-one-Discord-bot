# Leveling

Chat and voice XP, levels, rank cards and level rewards.

- **Module ID:** `leveling`
- **Category:** Community
- **Default for new servers:** On
- **Slash commands:** `/rank`, `/leaderboard`, `/xp`
- **Dependencies:** None
- **Background tasks:** Yes (timers or listeners run while the module is on)
- **Settings:** `announce`, `channel`, `message`, `rankCard`, `xpMin`, `xpMax`, `cooldown`, `voiceXp`, `voiceXpAmount`, `rewards`, `stackRewards`, `ignoredChannels`, `ignoredRoles`

## Where to configure it

Open your server in the dashboard and find the matching page in the sidebar (the module switch is next to the page title). Whole-server switches are also on **Server › Modules**. Settings are validated, saved to SQLite, audited and included in **Server › Import / Export**.

## Related docs

- [Documentation index](../README.md)
- [Permissions & intents](../PERMISSIONS.md)
- [Upgrading & migration](../UPGRADING.md)
- [Changelog](../../CHANGELOG.md)
