# Changelog

## Unreleased

- The license is now Apache 2.0 instead of MIT, with a NOTICE file that credits Athul Iyju Jacob. Versions already released stay under MIT.

## 0.3.0

### Fixed
- One malformed web request could stop the server. Bad addresses now get a normal error.
- "Every new post waits for approval" did nothing for posts written in the dashboard, and editors could get around approval by editing or moving an approved post, or by publishing through Claude.
- A read-only API key could create a read-and-write one.
- Two people using Claude at the same moment could act with each other's role.
- Bot tokens and webhook addresses could show up in error messages, and the alert webhook was visible to every role.
- Importing media or an article could be steered to private network addresses through a redirect or an IPv6 form of the address. Editors could import files from the computer running primetime.
- Threads that failed halfway could post their first parts again. Threads sent through Chrome lost everything after the first part without saying so; the check now refuses them.
- TikTok: a failed status check could lead to a second post, and unaudited apps could post privately without telling you.
- A short network problem marked accounts as disconnected. Posts now also resume by themselves after you reconnect one.
- A restart in the middle of publishing left posts stuck.
- Cadences under one a day ignored earlier posts, active hours past midnight ("20-2") never scheduled anything, and new posts pulled the timing model down before their numbers had settled.
- Calendars exported from Excel (semicolons, byte order mark) now import. Times with seconds are read in the right time zone.
- `primetime queue` and `primetime post` show times in your time zone instead of UTC.
- The word "null" no longer shows up under More options.
- Facebook numbers use the metrics that replaced the ones Meta removed in 2026.

### Added
- Autopilot: content pillars per brand, drafts for accounts that are running low.
- Month calendar with drag and drop, and editing a planned post's text.
- Several brands with a switcher.
- Quiet days, and one button to pause everything.
- Blog feeds (RSS and Atom) next to GitHub releases.
- Follower growth, a printable report, CSV export, and a Monday summary.
- Campaign tags on links to your own site.
- Saved drafts, autosave, evergreen posts with alternate versions, and Bluesky threads.
- Daily backups with a "Back up now" button, and a test button for alerts.
- Six more MCP tools and a "plan" prompt.

## 0.2.0
Sign-in, roles, two-step sign-in, AI writing, more platforms, a new dashboard, a server kit and a Windows installer.
