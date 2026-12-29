# primetime

Self-hosted social media autopilot. Queue weeks or months of posts once; primetime publishes each one when that account's audience is most likely to see it, measures how it did, and moves future posts toward the hours, formats and captions that work. It writes with you (Claude or any OpenAI-compatible model, grounded in your own results), runs as a team with roles and two-step sign-in, and plugs into Claude over MCP.

**13 platforms:** Instagram, Facebook Pages, X, LinkedIn (profile and company pages), TikTok, Threads, YouTube (Shorts and videos), Pinterest, Reddit, Bluesky, Mastodon, Telegram channels and Discord channels. Plus Chrome-driven posting for any account without API access.

![Guide view](docs/guide.png)

![Calendar view](docs/calendar.png)

## What it does

- **A queue that runs itself.** Each account has a cadence (posts a day; 0.5 means every other day), a minimum gap, active hours and an audience time zone. Drop posts in the queue and primetime deals them into the best open slots, in order, for as long as the queue lasts, and warns you when an account is running low.
- **Peak hours learned from your own results.** Every weekday-hour slot has an estimate of how much better a post there does than the account's typical post. It starts from platform norms and learns from your published posts' views, saves, shares and replies, collected automatically at 1 hour, 1 day, 3 days and 7 days. Promising slots still get tried now and then (Thompson sampling), so the schedule keeps learning. Gulf workweeks are handled (UAE Mon–Fri, Saudi Sun–Thu).
- **Autopilot.** Describe what the brand talks about in a few pillars, with the facts it may use. When an account has fewer posts lined up than its cadence needs, primetime drafts the missing ones in your brand voice, balanced across the pillars, and holds them for your approval. Without an AI key, Claude can fill the queue from the same pillars.
- **Calendar.** The whole month at a glance. Drag a post to another day and it keeps its time; click one to rewrite, move or cancel it. Quiet days (holidays, days of mourning) take no posts, and queued ones move out of the way.
- **Several brands.** Each brand has its own accounts, voice, time zone, quiet days, autopilot and reports, with a switcher at the top of the menu.
- **Analysis you can act on.** Per account: an hour-by-weekday map, which formats win, caption length, hashtags that keep showing up on strong posts, best and weakest posts, campaign results, follower growth, and plain recommendations (or an AI-written review). A monthly report you can print to PDF for a client, a CSV export, and an optional summary every Monday. Links to your own site get campaign tags, so your site analytics show which platform sent each visit.
- **AI writing, grounded in your data.** Write for each platform from one brief, hooks, hashtags (mixing your proven tags with new ones), shorter/punchier/more professional rewrites, a call to action, grammar fixes, natural Arabic for a UAE audience, alt text from the image itself, and turning an article or link into a series. Every prompt carries your brand voice and what has actually worked on your accounts. Works with Claude or any OpenAI-compatible server (OpenAI, OpenRouter, a local Ollama).
- **Live previews and checks.** See roughly how the post will look on each platform (including where "more" cuts it off), with hard limits (length, media rules, Reddit title and subreddit, X's weighted count, Threads emoji bytes, Bluesky graphemes, Pinterest titles) blocking the post and reach advice as warnings.
- **Team and security.** Sign up by invite only, four roles (owner, admin, editor, viewer), editors' posts wait for approval, two-step sign-in with recovery codes, per-person API keys, session management, an audit log, rate limits and lockout, strict browser security headers, upload content checks and SSRF protection. Details: [docs/security.md](docs/security.md).
- **Safe failure.** Network blips retry with backoff. If a publish call might have gone through, primetime stops and asks you instead of risking a double post. A thread that stops halfway carries on from the part that failed. Posts that miss their window are re-slotted instead of going out hours late. One button pauses every account at once, and the database is backed up daily.
- **Claude connection.** 29 MCP tools and 11 writing prompts for Claude Code, Claude Desktop and claude.ai projects, plus a Claude plugin with nine skills (plan a month, weekly review, captions, hooks, hashtags, repurposing, carousels, video scripts, Arabic localisation).
- **Articles and releases into posts**: watch your blog's feed (WordPress or any RSS/Atom) or a GitHub repository, and each new article or release is drafted for approval.
- **Drafts** that survive a closed tab, **evergreen posts** that come back later in a different wording, **media library** with alt text, **CSV import** of whole content calendars, **alerts** to Discord, Slack or ntfy (signed for generic webhooks), light and dark themes, and keyboard shortcuts (n new post, g guide, c calendar, p posts, i insights, l library).

## Quick start (Windows)

1. Unzip primetime somewhere permanent, for example `C:\primetime`.
2. Double-click **`windows\install.cmd`**. It installs Node.js and ffmpeg if needed, sets up your owner account, runs primetime in the background (from Windows start-up, so posts still go out after an update restart) and opens the dashboard at http://localhost:4100.
3. Turn on two-step sign-in (Your account), add each platform's app keys (Settings, see [docs/platforms.md](docs/platforms.md)), then connect accounts (Accounts). Bluesky, Mastodon, Telegram and Discord need no developer app.
4. For a public address like **primetime.oldport.ae** (needed for Instagram/Threads images, TikTok and claude.ai), put the domain on Cloudflare and double-click **`windows\setup-tunnel.cmd`**. Full walkthrough: [docs/run-on-windows.md](docs/run-on-windows.md).

The PC has to be on for posts to go out; primetime keeps it from sleeping on its own while it runs. For hands-off posting on a server instead, see [Run it on a server](#run-it-on-a-server).

macOS and Linux: `npm install && npm link && primetime init && primetime start`.

## Platforms at a glance

| Platform | Connect with | Posting | Numbers primetime reads | Catch |
|---|---|---|---|---|
| Instagram | Facebook Login (Meta app) | Feed, carousels, reels, stories | Views, reach, saves, shares | Professional account linked to a Page; images need a public URL |
| Facebook Pages | same login | Text, photos, albums, videos, reels | Reactions, comments, shares, views where Meta allows | |
| Threads | Threads API (Meta app) | Text, link cards, images, video, carousels, threads | Views, likes, replies, reposts | Add yourself as a Threads tester |
| X | OAuth 2.0 | Text, images, video, threads | Impressions, replies, reposts, bookmarks | Pay-per-use: about $0.015 a post, $0.20 with a link |
| LinkedIn | OAuth | Text, images, multi-image, video, link posts | Company pages; personal posts need extra approval | Tokens last 60 days; primetime reminds you |
| TikTok | Login Kit + Content Posting API | Video, photo posts, or drafts to your inbox | Views, likes, comments, shares | Public direct posts need TikTok's audit; inbox mode or Chrome until then |
| YouTube | Google OAuth | Shorts and videos | Views, likes, comments | Unaudited Google projects upload as private |
| Pinterest | OAuth (API v5) | Image, carousel and video pins with links | Impressions, saves, clicks | Trial apps act only for you (that's enough) |
| Reddit | OAuth | Text and link posts | Score, comments | New API access closed on 31 Oct 2026; use Chrome unless you already have it |
| Bluesky | App password | Text, images, link cards, threads | Likes, replies, reposts | None |
| Mastodon | Access token | Text, images, video, threads | Favourites, boosts, replies | None |
| Telegram | Bot token | Text, photos, videos, albums | None (bots can't see views) | Add the bot as a channel admin |
| Discord | Channel webhook | Text and files | None | One webhook per channel |

Step-by-step setup: [docs/platforms.md](docs/platforms.md). Instagram/Threads images, TikTok sign-in, Pinterest carousels and claude.ai need a public HTTPS address: [docs/public-url.md](docs/public-url.md).

### Posting through Chrome

For an account without API access, add it under **Accounts → Post through Chrome** and sign in once inside primetime's own Chrome profile. At the scheduled time Chrome opens the composer and fills in the text and files. By default you review and press Post; "press Post for me" is available, but most platforms' terms forbid automated posting from scripts, so use it knowingly. primetime never tries to get past a login wall or a "prove you're human" check; it stops and tells you.

## Using it with Claude

- **Claude Code / Desktop:** `claude mcp add primetime -- primetime mcp`, or over HTTP with your API key: `claude mcp add --transport http primetime http://localhost:4100/mcp --header "Authorization: Bearer pt_…"`.
- **Plugin:** install the `claude-plugin` folder for `/primetime:plan-month`, `weekly-review`, `caption-writer`, `hook-writer`, `hashtag-strategy`, `repurpose`, `carousel-writer`, `video-script` and `arabic-localize`.
- **claude.ai projects:** add `https://your-public-url/mcp` as a custom connector and sign in with your primetime email, password and code. Paste the project instructions from [docs/claude.md](docs/claude.md).

Claude acts with your role, reads your results through `get_insights`, `get_caption_context` and `suggest_hashtags`, checks every post, shows you the plan, and schedules only after you say yes.

## Bulk import

CSV columns `date, time, platforms, text, media, title, subreddit, first_comment, campaign` ([example](examples/calendar.csv)). Separate platforms and media with `|`; leave the date empty to let the optimizer place the post.

```
primetime import calendar.csv --dry-run
primetime import calendar.csv
```

## CLI

```
primetime post "Text" --to instagram,x --media card.jpg --best
primetime queue --days 14
primetime best linkedin
primetime insights
primetime user list | add --email x --role editor | reset-password --email x --clear-2fa
primetime apikey --email you@company.com --read
primetime pause "reason" | resume                    (stop every account at once)
primetime report --days 30
primetime backup --keep 14 | restore --from <folder>
primetime autostart --before-login | stop | restart     (Windows background running)
primetime doctor
```

## Run it on a server

For posting that doesn't depend on your PC being awake, run primetime on a small VPS. The `deploy/` folder has everything for that: Docker Compose with Caddy for automatic HTTPS, an install script for Ubuntu (Docker, firewall, owner account, nightly backups) and an update script.

```
cd deploy
bash install.sh      # first time
bash update.sh       # after copying a new version over it
```

Step-by-step for **primetime.oldport.ae on a Hostinger VPS**, including DNS and redirect URLs: [docs/deploy-hostinger.md](docs/deploy-hostinger.md). Regular shared web hosting can't run it, because it stops idle Node apps and background jobs.

A server can't drive your desktop Chrome, so Chrome-mode accounts need primetime on your computer.

## How the timing model works

A post's score is `log(views or reach) + ½·log(weighted engagement)`, with engagement weighted toward what each platform rewards (saves and shares on Instagram, shares on TikTok, replies and bookmarks on X, comments on LinkedIn, saves and clicks on Pinterest). Scores are compared with the account's own median, so "+40%" means 40% better than a typical post for that account, whatever its size.

Each weekday-hour slot blends a prior (platform norms in the audience's time zone, worth about two posts) with your results, smoothed across neighbouring hours and similar days, borrowing a little from your other accounts on the same platform. Queue placement samples from each slot's uncertainty, which spreads early posts across plausible hours and concentrates on the winners as evidence grows. Expect the timing to become your own after roughly 15 posts spread over different hours.

## Tests

```
npm test
```

82 tests: time zones and limits; the queue (cadence, gaps, order over a 30-post run); the optimizer learning a planted pattern; failure handling; **contract tests for every platform driver** against fake APIs that answer like the documented ones (call order, endpoints, headers, payloads, metrics parsing, error classification); sign-up by invite, roles, lockout, two-step sign-in with replay and recovery codes, sessions, CSRF and origin checks, forwarded-IP trust, the Windows background runner, upload type checks and SSRF blocking; MCP over HTTP and stdio including prompts and role-filtered tools; the claude.ai OAuth flow; AI writing with both providers; the Chrome driver against a local page; autopilot, feeds, reports, quiet days, pause, drafts and brands; and a regression test for every problem found in the v0.3 audit. CI runs them on Ubuntu and Windows with Node 22 and 24.

## License

Apache 2.0. Built by Athul Iyju Jacob.

**Using primetime in your own project?** If you share it or something built on it, keep the [NOTICE](https://github.com/aijacob/primetime/blob/main/NOTICE) file with it, as the license asks. A visible credit is optional and always welcome:

```md
[![Made with primetime](https://img.shields.io/badge/made_with-primetime-blue)](https://github.com/aijacob/primetime)
```
