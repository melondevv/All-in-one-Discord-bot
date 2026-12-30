# Security policy

## Supported versions

Security fixes go into the latest released version on the `main` branch. If you are running an older
version, update to the latest release first (`git pull` or your host's update button, then restart).

## Reporting a vulnerability

Please **do not** open a public GitHub issue for security problems.

Report it privately through GitHub's **Report a vulnerability** button on the repository's Security
tab (Security advisories), or contact the maintainer directly on Discord or through
[melondev.shop](https://melondev.shop). Include:

- the version or commit you are running,
- what you found and how it can be triggered,
- any proof of concept, logs or screenshots,
- the impact you think it has.

You should get a response within a few days. Please give the fix time to ship before disclosing the
issue publicly.

## What is in scope

- Authentication and the dashboard gate (`src/access.js`, `src/dashboard/server.js`): anything that
  lets someone view or change a server's dashboard, bot-owner settings, or another server's data
  without the right permission.
- Granular staff page permissions and role grant checks: bypassing page grants, or making the bot
  hand out roles with admin-level permissions.
- Secret handling: leaking `DISCORD_TOKEN`, `DISCORD_CLIENT_SECRET`, `ENCRYPTION_KEY`, webhook tokens,
  signing secrets, vault files, session cookies or backup contents.
- SQL injection, path traversal, SSRF in monitoring checks or webhooks, XSS or CSP bypasses in the
  dashboard, public appeal page or public status page.
- Privilege escalation through moderation features, approvals, applications or workflows.

## What is not in scope

- Issues that require a Discord account with Administrator or Manage Server on the server (they can
  already configure the bot).
- Self-XSS, missing security headers that have no practical impact, or rate-limit findings on
  endpoints that require authentication.
- Vulnerabilities in Discord itself, Lavalink, or third-party dependencies that are already fixed
  upstream and only affect old pinned versions (report them and we will bump the dependency).
- The bot's own logs or data directory being readable by someone who already has shell access to
  the machine.

## How we handle secrets

Never post real tokens, keys or `.env` contents in issues, pull requests or screenshots. If you
accidentally committed a secret, rotate it immediately in the Discord Developer Portal or the
relevant service, then tell us so we can help clean it up.

## Safe defaults you can rely on

- The dashboard hides itself without a session or signed pass and answers `Error` to everyone else.
- `ALLOWED_GUILDS` keeps the bot on your servers.
- Destructive modules start off and role grants refuse admin-level roles.
- Templates never ping `@everyone`, and promotion messages break up mass mentions.
- Staff page grants never include Staff access, Bot settings, export/import or the permission editor.
