# Security

primetime holds the keys to your social accounts, so it is locked down by default.

## Accounts and access
- **Sign-in with email and password.** The first account (owner) can only be created on the computer running primetime (localhost) or with `primetime init`. After that, people join only through **invite links** (single use, 7-day expiry, optionally tied to one email).
- **Roles.** Owner (everything), Admin (everything except changing the owner), Editor (writes and schedules; posts wait for an admin by default), Viewer (read-only). Roles are checked in one place shared by every way in, so an editor can't get around approval by editing or moving an approved post. They apply everywhere: dashboard, API keys, Claude Code and claude.ai.
- **Two-step sign-in (TOTP)** with any authenticator app, plus 8 single-use recovery codes. Codes can't be replayed. The owner can require it for all admins.
- **Passwords**: at least 10 characters, common passwords and your email name refused, hashed with scrypt (N=32768). Eight wrong passwords lock the account for 15 minutes; sign-in attempts are rate-limited per IP. Forwarded IP headers are ignored unless you say a proxy is in front (`PRIMETIME_TRUST_PROXY=1` for Caddy or nginx, `cloudflare` for Cloudflare), so nobody can dodge the limit by inventing an IP.
- **Sessions** are random tokens stored as hashes, in an HttpOnly, SameSite=Lax cookie (Secure on HTTPS), 14 days by default. See and end your sessions on the account page; changing your password signs out your other devices.
- **API keys** can post and read, but can't create other keys, change passwords or end sessions; that takes a signed-in browser. They are per person, read-only or read-and-write, shown once, stored as hashes, revocable, and show when they were last used.
- **claude.ai** connects with OAuth 2.1 + PKCE; you approve with your email, password and two-step code. Access tokens last a day and refresh; you can disconnect any client.
- **Audit log** of sign-ins, failed sign-ins, invites, role changes, connected accounts, settings changes, approvals, publishes-now and cancellations.

## Data
- Platform tokens and app secrets are encrypted with AES-256-GCM (key in `~/.primetime/secret.key`, or `PRIMETIME_SECRET`).
- Alerts to generic webhooks carry an `x-primetime-signature` HMAC (SHA-256).
- Everything stays in `~/.primetime`. primetime backs up its database and key to `~/.primetime/backups` every day and keeps the newest 14 (Settings, Backups). They are on the same disk, so copy one elsewhere now and then, and keep it private: it contains `secret.key`.
- Bot tokens and webhook addresses are cut out of error messages and logs. The alert webhook is shown to admins only.

## Web hardening
- Strict Content-Security-Policy (only this server, Google Fonts, and one pinned jsDelivr script with Subresource Integrity for QR codes), `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `nosniff`, a strict referrer policy and HSTS on HTTPS.
- Cookie-authenticated writes need a custom header and a same-origin `Origin`, so other sites can't make your browser act.
- Uploads are checked by content (JPEG, PNG, GIF, WebP, HEIC, MP4, MOV, WebM only) and size-limited while streaming.
- Importing media by URL or reading an article or feed refuses private, loopback and cloud-metadata addresses, also when a redirect points there (SSRF). Importing local files (MCP/CLI) is limited to your home folder (or `PRIMETIME_IMPORT_DIRS`) and never primetime's own data folder.
- Public media links contain a random per-file token and only serve files you uploaded.
- Connecting a social account via OAuth requires an admin session in the same browser that started it.

## Publishing safety
- If a publish call might have gone through (timeout, 5xx), primetime never retries on its own; it marks the post "needs attention" for you to check.
- Mastodon posts use idempotency keys; Instagram's daily quota is checked before posting.
- A thread that breaks off halfway resumes at the part that failed, so no part is posted twice.
- **Pause everything** (Guide, `primetime pause`, or ask Claude) stops every account at once.
- Posts that miss their window by hours are re-slotted, not sent late.

## If you lose access
On the host machine: `primetime user reset-password --email you@example.com --clear-2fa`.

## On a server
The deploy kit in `deploy/` ([guide](deploy-hostinger.md)) runs primetime behind Caddy with automatic HTTPS. primetime has no open port of its own, the firewall allows only SSH, HTTP and HTTPS, the owner account is created from inside the server, and the database and its key are backed up every night (`primetime backup`, `primetime restore`).

