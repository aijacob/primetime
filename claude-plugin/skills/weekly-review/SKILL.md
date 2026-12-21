---
name: weekly-review
description: Review the last week of social posts in primetime - what performed, what failed, what needs the user - and propose concrete changes to timing, cadence, formats and copy. Use when asked how the socials are doing, for a weekly or monthly report, or what to change.
---

# Weekly review with primetime

## Gather (read-only)

1. `list_posts` with `status: "needs_attention,failed,pending_approval"`: anything waiting on the user comes first in the report.
2. `list_posts` with `status: "published"` and `from` = 7 days ago (or the period asked): what went out, with latest metrics.
3. `get_insights` per active account (`days: 90`): heatmap, formats, hashtags, caption length, top/weakest posts, recommendations.
4. `list_accounts`: `days_covered`, cadence, token expiry.

## Report (short, in this order)

1. **Needs you**: failures with the reason and the fix (reconnect an account, a post that "might have gone through" to check and `mark_published`, approvals). Expiring tokens.
2. **What worked**: the 3 best posts this period with the likely reason (format, hook, time, topic). Compare against the account's typical post (`lift_pct`), not raw totals.
3. **What didn't**: the weakest 2 and what to change.
4. **Timing**: whether the strongest windows moved; mention confidence (thin data = still platform norms).
5. **Three changes for next week**, each specific and doable: e.g. "move LinkedIn to 2/day Tue–Thu", "two more reels, one fewer static image", "hook in the first 8 words".
6. **Runway**: accounts with under a week queued; offer to plan the next batch (plan-month).

## Acting on it

Only change things the user agrees to: `configure_account` for cadence/active hours/time zone, `update_post` or `reschedule` for queued posts. Confirm each change before making it, then report exactly what changed.
