# Connecting Claude

primetime exposes 29 tools and 11 writing prompts over MCP.

- **Tools**: `content_plan` (your pillars, what each account still needs, quiet days), set pillars, quiet days, pause everything, follower growth, performance report, list accounts, best times, insights, `get_caption_context` (brand voice, limits and what has worked, for writing), `suggest_hashtags` (from your own results), lint, upload media, media library, schedule one post or a whole calendar, list, edit, reschedule, approve, cancel, publish now, mark published, record metrics, campaign results, configure accounts, queue runway, and `ai_write` (primetime's own AI, if you set one up).
- **Prompts** (show up in Claude's prompt menu): plan (fill the queue from your pillars), captions, hooks, hashtags, rewrite, translate, repurpose, carousel, video script, thread, review.
- Every tool is marked read-only or destructive, and runs with **your role**: viewers and read-only keys only see read tools; editors' posts wait for approval if your workspace says so.

## Claude Code

Pick one:

```bash
# stdio: runs primetime inside Claude Code; also publishes due posts while Claude is open
claude mcp add primetime -- primetime mcp

# HTTP: talks to a running `primetime start` (same machine or your server)
claude mcp add --transport http primetime http://localhost:4100/mcp --header "Authorization: Bearer pt_your_api_key"
```

Make a key on the dashboard (Your account → API keys, or the Claude page) or with `primetime apikey`. The stdio option runs as the local owner, so only use it on your own computer.

### Plugin

The `claude-plugin` folder is a Claude Code plugin with the MCP server and nine skills:

- `/primetime:plan-month`: reads insights, writes per-platform copy, dry-runs every post, shows you the plan, schedules on your yes.
- `/primetime:weekly-review`: what needs you, what worked and why, three changes for next week, runway.
- `/primetime:caption-writer`, `hook-writer`, `hashtag-strategy`, `repurpose`, `carousel-writer`, `video-script`, `arabic-localize`: writing playbooks grounded in your own results via `get_caption_context` and `suggest_hashtags`.

Install it from a local marketplace or by pointing Claude Code at the folder (`claude --plugin-dir ./claude-plugin`).

## Claude Desktop

Settings → Developer → Edit config, then add:

```json
{
  "mcpServers": {
    "primetime": { "command": "primetime", "args": ["mcp"] }
  }
}
```

## claude.ai projects

1. Give primetime a public HTTPS address ([public-url.md](public-url.md)).
2. In Claude: Settings → Connectors → **Add custom connector** → URL `https://<your address>/mcp`.
3. Claude opens a primetime page; sign in with your email, password and two-step code. Claude then acts with your role. (Disconnect it any time under Your account.)
4. Enable the connector in your project chats and paste these project instructions:

```
You manage my social media through the primetime connector.

Before planning: call content_plan for my pillars and what each account still needs, then get_insights and get_caption_context for the accounts involved, and list_posts for what is already scheduled. Base timing, formats, caption length and hashtags on those insights, not generic advice.

Writing: native copy per platform via `overrides` (never the same caption everywhere). Hook in the first line. Instagram/TikTok need media from me; never invent media. Links go in options.first_comment on LinkedIn/Instagram, or a "---" follow-up on X/Threads. 3–5 specific hashtags on Instagram/TikTok, up to 3 on LinkedIn, at most 1 on X. My voice: plain and specific, no hype words, no em dashes.

Scheduling: dry-run with schedule_batch first and fix every error. Show me a table (date or "queue", accounts, first line, media, time zone) and wait for my yes. Use when: "queue" unless a post is tied to a date. Group runs with `campaign`. Never publish_now, cancel or change cadence unless I ask.

Reviews: lead with anything that needs me (failures, approvals, expiring tokens), then what worked against each account's typical post, then three specific changes.
```

## Example requests

- "Plan the next 4 weeks for Old Port on Instagram, LinkedIn and Threads from these three case studies. Two reels a week on Instagram."
- "Turn this article into a week of posts for X and LinkedIn and queue them."
- "My unbot release is out: draft launch posts for X, LinkedIn, Bluesky and r/SideProject, then wait for my approval."
- "What should I change about my posting next week?"
