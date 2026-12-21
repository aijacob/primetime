# Giving primetime a public HTTPS address

primetime works on `http://localhost:4100` for most things. A public HTTPS address is needed for:

- Instagram and Threads **image** posts (Meta downloads the image from primetime),
- TikTok sign-in (HTTPS redirect only) and TikTok photo posts,
- connecting **claude.ai** (Claude's servers call primetime's `/mcp`).

Set it in `~/.primetime/.env` and restart:

```
PRIMETIME_PUBLIC_URL=https://primetime.oldport.ae
```

Then update the redirect URLs in each developer app to use that address.

Only signed links to media (`/m/<id>/<random token>/…`), the OAuth endpoints and `/mcp` (which needs a token) are useful to outsiders. The dashboard still needs your password, and first-time setup only works from the computer itself.

## Option A: Cloudflare Tunnel from your PC (free)

Your PC keeps running primetime; Cloudflare gives it a stable HTTPS name. The domain's DNS has to be on Cloudflare. On Windows, `windows\setup-tunnel.cmd` does the whole setup and runs the tunnel in the background next to primetime. Walkthrough, including moving oldport.ae's DNS safely: [run-on-windows.md](run-on-windows.md).

A quick tunnel (`cloudflared tunnel --url http://localhost:4100`) gives a random `trycloudflare.com` name that changes every run, which breaks registered redirect URLs. Use it only for a quick test.

## Option B: a small server (recommended)

Run primetime on a VPS with the deploy kit in `deploy/`: Caddy gets the HTTPS certificate by itself, and `install.sh` sets up the firewall, your owner account and nightly backups. Full walkthrough for primetime.oldport.ae on Hostinger: [deploy-hostinger.md](deploy-hostinger.md).

This is the most reliable way to post on time, because it doesn't depend on your PC being awake. Chrome-mode accounts still need primetime on your desktop; keep those accounts on the desktop install.
