# Music

Lavalink playback, queues, filters and now-playing.

- **Module ID:** `music`
- **Category:** Utility
- **Default for new servers:** On
- **Slash commands:** `/play`, `/pause`, `/skip`, `/stop`, `/volume`, `/loop`, `/shuffle`, `/seek`, `/remove`, `/filter`, `/nowplaying`, `/queue`
- **Dependencies:** None
- **Background tasks:** Yes (timers or listeners run while the module is on)
- **Settings:** `djRole`, `defaultVolume`, `announce`, `maxQueue`

## Where to configure it

Open your server in the dashboard and find the matching page in the sidebar (the module switch is next to the page title). Whole-server switches are also on **Server › Modules**. Settings are validated, saved to SQLite, audited and included in **Server › Import / Export**.

## Related docs

- [Documentation index](../README.md)
- [Permissions & intents](../PERMISSIONS.md)
- [Upgrading & migration](../UPGRADING.md)
- [Changelog](../../CHANGELOG.md)
