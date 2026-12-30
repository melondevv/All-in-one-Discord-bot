# Upgrading and migration guide

Melon keeps your data in SQLite (`data/melon.db`) and applies schema changes automatically on boot.
Every table change is additive (`CREATE TABLE IF NOT EXISTS` or a nullable column), so an existing
database works with a newer version without manual SQL. Updating is always: get the new files,
install dependencies if they changed, restart.

## Before you upgrade

1. **Back up your data.** Bot owners can create a backup under **Bot settings › Backups & Migration**
   (or in **Control Center**), or simply copy the `data/` folder while the bot is stopped. The
   updater also takes a database backup before applying an update.
2. **Read the [CHANGELOG](../CHANGELOG.md)** for the versions you skipped, especially for anything
   marked as a configuration change.

## How to upgrade

### Git install (VPS, local, Pterodactyl git)

```bash
git pull
npm ci --omit=dev    # only needed when package.json or package-lock.json changed
# restart the bot (or use the dashboard's Restart button / /bot update)
```

If you use the built-in auto-updater (Bot settings › Updates), it can notify you or apply updates
itself and rolls back automatically if the new build crashes on boot.

### Pterodactyl

Pull the new files into the server directory (or re-import the updated egg only if you changed the
startup variables), run `npm ci` from the console if dependencies changed, then restart. Your
`data/` folder and `.env`/startup variables are preserved.

### Docker

```bash
git pull
docker compose up -d --build
```

Your database lives in the `data` volume, which is kept across rebuilds. In Docker the auto-updater
only notifies; it does not replace the container image.

## Upgrading to 1.10.0

- **Database:** two new analytics tables (`analytics_channels` and `analytics_members`) are created
  automatically on boot. No existing table is changed. Activity from before the upgrade has no
  per-channel or per-member breakdown, so channel rankings, staff performance message counts and
  stay/leave predictions start filling in from the first message and voice minute after the restart.
  Daily totals (joins, leaves, messages, voice, commands) keep their history.
- **Staff Management settings** are new server settings (`staffmgmt`) with defaults: no staff roles,
  no announcement channel, promotion target 100 points, warning DMs on. Existing servers keep
  working without touching anything. If you already set staff roles under Staff Accountability, the
  Staff Management roster uses them until you choose its own roles.
- **New command:** `/staff` (requires Manage Server). Existing commands are unchanged.
- **New dashboard page:** **Safety › Staff Management**; **Insights** gains the new analytics
  sections. Existing page grants do not include Staff management until you grant it.
- **Config export/import:** Staff Management settings are part of server settings, so they travel
  with export/import like the rest.

## Moving a server to another host or server

1. On the old server, open **Bot settings › Backups & Migration** and export a migration bundle (or
   copy the `data/` folder while the bot is stopped).
2. On the new server, install the same version, start it once so `data/` is created, stop it, then
   import the bundle from the dashboard (or place the copied `data/` folder in the install
   directory).
3. Start the bot and check **Server Doctor** for missing permissions on the new host.

## Moving settings between Discord servers

Server settings can be copied without moving data: **Server › Import / Export** exports a server's
settings as JSON. Enable **strip IDs** on import to clear channel and role IDs (then pick the new
server's channels), or keep them if the servers share the same IDs. A dry-run preview shows every
change before anything is saved, and role-grant safety checks run again on import. This includes the
Staff Management configuration (staff roles, channels, message template and promotion target).

## Rolling back

- **Auto-updater rollback:** if a freshly updated build crashes on boot, the supervisor restores the
  previous build and database backup automatically and shows a rollback report in the dashboard.
- **Manual rollback:** check out the previous release (`git checkout <tag-or-commit>`), reinstall
  dependencies if needed, restore the `data/melon.db` backup taken before the upgrade, and restart.
  Schema changes are additive, but restoring the backup is the safest way to go back.
