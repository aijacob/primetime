---
name: repurpose
description: Turn a blog post, case study, transcript, podcast notes or a web page into a series of native posts across platforms and queue them in primetime. Use for "turn this into posts", "repurpose this article", "a week of content from this".
---

# Repurpose into a series

1. Get the material: text the user gave, or read the link they shared. Only use facts that are in it.
2. `get_caption_context` and `get_insights` for the target accounts.
3. Pull out 5–12 **distinct** ideas: a stat, a lesson, a contrarian point, a how-to step, a quote, a short story, a before/after, a common mistake. One idea per post; never summarise the whole piece in every post.
4. Pick a format per idea based on what wins in insights: carousel (steps, lists), short video (story, demo; write a script with the video-script skill), single image (quote, stat), text (opinion, question), thread (how-to).
5. Write native copy per platform for each idea (caption-writer rules). Link back to the source only in places that allow it (first comment, follow-up part, Pinterest/Threads link).
6. `schedule_batch` with `dry_run: true`, fix errors, then show the plan as a table (idea, format, platforms, first line). On a yes: `schedule_batch` with `when: "queue"`, a shared `campaign` name, and `not_before` if it should start later.
7. Media: if a post needs an image or video the user hasn't given, list it as "needs media" instead of inventing one; Instagram, TikTok, Pinterest and YouTube can't take text-only posts.
