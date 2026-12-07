// Compatibility shim for installs that tracked the project under its old GitHub location.
//
// Early copies of the bot were installed from jagvijayt-bot/All-in-one-Discord-bot. The project
// now lives at melondevv/All-in-one-Discord-bot, so a saved UPDATE_REPO or a git remote that
// still points at the old home has to be redirected before an update check runs. Otherwise those
// installs either look for a repository that no longer moves or pull from a fork that has stopped.

export const CURRENT_REPO = 'melondevv/All-in-one-Discord-bot';

// Lowercase on purpose: GitHub owner and repository names are case-insensitive, so the check below
// compares against this set in lowercase rather than doing a case-sensitive lookup.
export const LEGACY_REPOS = new Set(['jagvijayt-bot/all-in-one-discord-bot']);

// A git remote URL for either repository, in any of the shapes git accepts:
//   https://github.com/owner/repo(.git)
//   http://github.com/owner/repo(.git)
//   git://github.com/owner/repo(.git)
//   ssh://git@github.com/owner/repo(.git)
//   git@github.com:owner/repo(.git)
const LEGACY_REPO_URL_RE =
  /^(?:https?|git|ssh):\/\/(?:[^@/]+@)?(?:www\.)?github\.com[/:]jagvijayt-bot\/all-in-one-discord-bot(?:\.git)?\/?$/i;
const SCP_LEGACY_REPO_URL_RE = /^(?:[^@/]+@)?github\.com:jagvijayt-bot\/all-in-one-discord-bot(?:\.git)?\/?$/i;

// Maps a stored repository setting onto the repository the updater should track.
// Anything that is not a known legacy name is returned trimmed and untouched, and a missing value
// stays an empty string so callers can fall back to their own default.
export function normalizeUpdateRepo(repo) {
  if (typeof repo !== 'string') return '';
  const trimmed = repo.trim();
  if (LEGACY_REPOS.has(trimmed.toLowerCase())) return CURRENT_REPO;
  return trimmed;
}

// True when a git remote URL still points at the old repository.
export function isLegacyRepoUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  return LEGACY_REPO_URL_RE.test(trimmed) || SCP_LEGACY_REPO_URL_RE.test(trimmed);
}

// Points this checkout's `origin` at the current repository when it still tracks the old one.
// `runGit(args, options)` is the caller's git runner, so this stays testable and needs no child
// process import here. A missing origin, or any git failure while reading it, is not an error:
// release/tarball installs have no git metadata and simply report `{ migrated: false }`.
export function migrateGitOriginIfLegacy(rootDir, runGit) {
  if (typeof runGit !== 'function') return { migrated: false };

  let originUrl = null;
  try {
    const output = runGit(['remote', 'get-url', 'origin'], { cwd: rootDir });
    originUrl = typeof output === 'string' ? output.trim() : '';
  } catch {
    // No origin remote (or not a git checkout at all).
    return { migrated: false };
  }

  if (!originUrl || !isLegacyRepoUrl(originUrl)) return { migrated: false };

  const to = `https://github.com/${CURRENT_REPO}.git`;
  runGit(['remote', 'set-url', 'origin', to], { cwd: rootDir });
  return { migrated: true, from: originUrl, to };
}

export default { CURRENT_REPO, LEGACY_REPOS, normalizeUpdateRepo, isLegacyRepoUrl, migrateGitOriginIfLegacy };
