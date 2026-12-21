# Putting primetime online at primetime.oldport.ae

primetime has to stay awake around the clock to post on time, so it runs on a small virtual server (VPS), not on regular web hosting. Hostinger's web and cloud hosting stops Node apps when nobody is visiting and ends background jobs on every restart, so scheduled posts would be missed there.

What you end up with: primetime and Caddy (which handles HTTPS certificates by itself) running in Docker on a Hostinger VPS. Only ports 22, 80 and 443 are open, and a backup is taken every night.

Time needed: about 30 minutes, most of it waiting for DNS.

## 1. Get the VPS

hPanel → **VPS** → buy **KVM 1** (1 CPU, 4 GB RAM, 50 GB disk is plenty). While setting it up:

- **Operating system:** *Ubuntu 24.04 with Docker* (plain Ubuntu 24.04 also works; the installer adds Docker).
- **Location:** any. The server only talks to the platforms' APIs, so its location doesn't affect your reach. A location close to Dubai (India) keeps the dashboard snappy.
- **Root password:** set a strong one. Adding your SSH key is even better.

Write down the server's **IP address** from the VPS overview page.

## 2. Point primetime.oldport.ae at the server

`primetime.oldport.ae` already exists as a subdomain on your web hosting (it shows a Hostinger "403 Forbidden" page right now). That has to go first, or hPanel keeps the address pointed at the hosting CDN.

1. hPanel → **Websites** → oldport.ae → **Domains → Subdomains**: delete `primetime`.
2. hPanel → **Domains** → oldport.ae → **DNS / Nameservers** → **DNS records**:
   - delete every record whose name is `primetime` (A, AAAA, CNAME or ALIAS),
   - add: **Type** A, **Name** `primetime`, **Points to** your VPS IP, **TTL** 300.
3. Check from PowerShell on your PC (repeat until it shows only your VPS IP):
   ```powershell
   Resolve-DnsName primetime.oldport.ae -Type A
   ```

This touches only `primetime`. Your website, Zoho Mail and the other subdomains are unaffected.

## 3. Copy primetime to the server

In PowerShell, from the folder that holds `primetime.zip` (Windows has `scp` and `ssh` built in):

```powershell
scp .\primetime.zip root@YOUR_VPS_IP:/opt/
ssh root@YOUR_VPS_IP
```

## 4. Install

On the server (after `ssh`):

```bash
apt-get update && apt-get install -y unzip
cd /opt && unzip -o primetime.zip
cd /opt/primetime/deploy
bash install.sh
```

The installer asks a few questions (press Enter to accept the suggested answer):

| Question | Answer |
|---|---|
| Address for primetime | `primetime.oldport.ae` |
| Email for HTTPS certificate notices | `aijacob@oldport.ae` |
| Your email (sign-in name) | `aijacob@oldport.ae` |
| Your name, brand name | as you like |
| Password | at least 10 characters; it isn't shown as you type |

It checks the DNS, opens the firewall for SSH, HTTP and HTTPS only, builds and starts primetime, creates your owner account, schedules nightly backups, and finally checks `https://primetime.oldport.ae` from outside. It also prints an **API key** for Claude Code. Copy it somewhere safe.

## 5. First sign-in

Open **https://primetime.oldport.ae** and sign in.

1. **Your account → Two-step sign-in**: turn it on now. The site is on the public internet.
2. **Settings → App keys**: add each platform's developer keys. In every developer app, the redirect URL is:

   | Platform | Redirect URL |
   |---|---|
   | Facebook + Instagram | `https://primetime.oldport.ae/oauth/callback/meta` |
   | Threads | `https://primetime.oldport.ae/oauth/callback/threads` |
   | X | `https://primetime.oldport.ae/oauth/callback/x` |
   | LinkedIn | `https://primetime.oldport.ae/oauth/callback/linkedin` |
   | TikTok | `https://primetime.oldport.ae/oauth/callback/tiktok` |
   | YouTube | `https://primetime.oldport.ae/oauth/callback/youtube` |
   | Pinterest | `https://primetime.oldport.ae/oauth/callback/pinterest` |
   | Reddit (existing apps only) | `https://primetime.oldport.ae/oauth/callback/reddit` |

   Step-by-step for each platform: [platforms.md](platforms.md). Meta and TikTok also ask for an app domain (`oldport.ae`) and a privacy policy page on your site.
3. **Settings → AI**: paste your Anthropic API key.
4. **Accounts**: connect each account. **Team**: invite Gautham or others.

## 6. Connect Claude

- **Claude Code / Claude Desktop on your PC:**
  ```powershell
  claude mcp add --transport http primetime https://primetime.oldport.ae/mcp --header "Authorization: Bearer pt_YOUR_KEY"
  ```
  Make a new key any time under **Your account → API keys**.
- **claude.ai projects:** Settings → Connectors → *Add custom connector* → `https://primetime.oldport.ae/mcp`, then sign in with your primetime email, password and code. Paste the project instructions from [claude.md](claude.md).

## Everyday commands

Run these on the server inside `/opt/primetime/deploy`:

| What | Command |
|---|---|
| Is everything fine? | `docker compose exec primetime primetime doctor` |
| Live log | `docker compose logs -f primetime` |
| HTTPS problems | `docker compose logs caddy --tail 50` |
| Restart | `docker compose restart` |
| Forgot password or lost phone | `docker compose exec primetime primetime user reset-password --email aijacob@oldport.ae --clear-2fa` |
| Backup right now | `docker compose exec primetime primetime backup --dir /backups --media` |

## Updating to a new version

From PowerShell: `scp .\primetime.zip root@YOUR_VPS_IP:/opt/`. Then on the server:

```bash
cd /opt && unzip -o primetime.zip
cd /opt/primetime/deploy && bash update.sh
```

`update.sh` backs up first (database, key and media), rebuilds and restarts. Your data, settings (`deploy/.env`), certificates and backups are kept. Unzip over the old folder; don't delete it first, or `deploy/.env` goes with it.

## Backups

- Every night at 03:15 server time, the database and its encryption key are copied to `/opt/primetime/deploy/backups`. The newest 14 are kept.
- The key matters: without `secret.key` the saved platform tokens can't be decrypted, and you would have to reconnect every account.
- Keep a copy off the server now and then. From PowerShell:
  ```powershell
  scp -r root@YOUR_VPS_IP:/opt/primetime/deploy/backups .\primetime-backups
  ```
- Hostinger's own VPS snapshots (hPanel → VPS → Snapshots & backups) are a good second layer.

**Restoring:** stop primetime, restore, start it again. The database you replace is kept in the data folder as `pre-restore-<date>.db`, just in case.

```bash
cd /opt/primetime/deploy
docker compose stop primetime
docker compose run --rm --no-deps primetime primetime restore --from /backups/primetime-YYYYMMDD-HHMMSS
docker compose start primetime
```

## Good to know

- **Chrome-mode accounts** (posting through a browser instead of an API) need a screen and your sign-ins, so they can't run on the server. Keep using API connections on the server; if you need Chrome mode for one platform, run primetime on your PC for that account only.
- **Security on the server:** only ports 22, 80 and 443 are open; primetime itself is reachable only through Caddy. First-account setup is disabled over the internet (the installer does it from inside the server). Turning on SSH keys and switching off password log-in for SSH adds one more lock: hPanel → VPS → Settings → SSH keys.
- **Cost:** KVM 1 is about $6.49 a month on Hostinger's 24-month term and renews at about $11.99 a month. Check hPanel for current prices.
