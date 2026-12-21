---
name: carousel-writer
description: Write slide-by-slide carousel copy (Instagram, LinkedIn document posts, TikTok photo mode, Pinterest) plus its caption. Use for "make a carousel about…", "turn this into slides".
---

# Carousel writer

1. `get_caption_context`: check whether carousels win for this account and how long captions should be.
2. Structure (7–10 slides):
   - **Slide 1, hook**: a promise or tension in under 10 words. It's the thumbnail; it has to stop the scroll.
   - **Slide 2, setup**: why this matters to the reader, one line.
   - **Middle slides**: one point each. Headline under 8 words + one or two short lines. Concrete examples over abstractions.
   - **Second-last slide, payoff**: the summary or the result.
   - **Last slide**: one action: save, share with someone, comment a word, follow for part two.
3. Design notes per slide in brackets when useful: [big number], [before/after split], [checklist].
4. Caption: hook line that complements (not repeats) slide 1, two or three lines of context, a save/share prompt, hashtags per hashtag-strategy.
5. Slides become images outside primetime; once the user exports them, `upload_media` each file and `schedule_post` with all media ids in order (`format: "carousel"`).
