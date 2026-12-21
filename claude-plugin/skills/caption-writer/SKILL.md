---
name: caption-writer
description: Write native, on-brand captions for each social platform from one brief, grounded in what has worked on the user's own accounts (via primetime). Use for "write a caption/post for…", "adapt this for LinkedIn and Instagram", or any single post that needs copy per platform.
---

# Caption writer

## 1. Ground it
- `get_caption_context` with the target accounts or platforms: brand voice, each platform's limit and what it rewards, and per account the formats, caption lengths, hashtags and opening lines that have worked.
- Follow the brand voice exactly. If it says no em dashes, use none.

## 2. Write one post per platform (never one caption resized)
Start from the single idea the post exists for. Then per platform:

| Platform | Shape |
|---|---|
| Instagram | Hook inside the first 125 characters. Short lines. Body delivers the promise. Last line earns a save or share. 3–5 specific hashtags at the end. |
| TikTok | Short, keyword-rich caption (TikTok search reads it). The video carries the story. 3–5 hashtags. |
| LinkedIn | First two lines earn "see more". One point of view, short paragraphs, one concrete example, end with a specific question. ≤3 hashtags. No links in the body: put them in `options.first_comment`. |
| X | One idea, under 280. A sharp specific beats a summary. ≤1 hashtag. Links go in a `---` follow-up part. |
| Threads | Conversational; invite replies. Links via `options.link` (shows a preview card). |
| Facebook | Hook before ~480 characters, community tone. |
| Pinterest | First line = pin title (searchable, <100 chars, what + who for). Rest = helpful keyword-rich description. Add `options.link`. |
| YouTube | First line = title (<70 reads best, keyword first). Then what they'll get. |
| Mastodon / Bluesky | Low-hype and genuine. Mastodon: 2–4 hashtags for discovery. Alt text on every image. |
| Telegram / Discord | Direct note to people who opted in; one clear next step. |
| Reddit | No marketing voice. Lead with value, say who you are. Needs title + subreddit. |

Hooks that work: a specific number, a contrarian claim the post backs up, a mistake and what it cost, a before/after, a question the reader is already asking. Never a promise the post doesn't pay off.

Banned: "game-changer", "revolutionary", "unlock", "elevate", "in today's fast-paced world", emoji walls, invented facts or numbers.

## 3. Check
`lint_post` with `overrides` per platform. Fix every error and most warnings.

## 4. Hand over
Show each version under its platform name. Don't schedule unless asked; when asked, use `schedule_post` with the same `overrides` (and `options.first_comment` / `options.link` where you planned them).
