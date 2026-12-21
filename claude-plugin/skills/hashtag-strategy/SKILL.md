---
name: hashtag-strategy
description: Choose hashtags per platform from the user's own results (primetime suggest_hashtags) plus relevant, specific new tags. Use for "which hashtags", "hashtags for this post", or a hashtag audit.
---

# Hashtag strategy

1. `suggest_hashtags` (optionally for the account or platform): tags already used, with how posts carrying them did against that account's typical post. Keep the winners with 3+ posts; drop tags that keep showing up on weak posts.
2. Add specific, mid-size tags that describe the post for someone searching: topic + audience + place (e.g. #brandstrategy #startupsuae #dubaidesign). Avoid giant generic tags (#love, #instagood, #explore); they bury you.
3. Counts: Instagram 3–5, TikTok 3–5, LinkedIn ≤3, X 0–1, Threads 0–1 (or a topic tag via `options.topic_tag`), Pinterest 2–5 in the description, Mastodon 2–4 (that's how discovery works there), YouTube 2–3.
4. Rotate: don't paste the identical set on every post; primetime's insights compare posts, and identical sets hide what works.
5. Put hashtags at the end, never mid-sentence on LinkedIn/X. Run `lint_post` to confirm counts.
