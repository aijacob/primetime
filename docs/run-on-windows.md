# Running primetime on your Windows PC, at primetime.oldport.ae

primetime runs quietly in the background on your PC. You use it at `http://localhost:4100`. A free Cloudflare Tunnel makes it reachable at `https://primetime.oldport.ae` too, which Instagram and Threads (to fetch images), TikTok and claude.ai need. No ports are opened on your router: the tunnel connects outward from your PC to Cloudflare.

There are three parts:

1. Install primetime (10 minutes).
2. Move oldport.ae's DNS to Cloudflare (20 minutes of work, then up to a day of waiting).
3. Run the tunnel setup (5 minutes).

Part 1 works on its own. Facebook, X, LinkedIn, YouTube, Pinterest, Bluesky, Mastodon, Telegram, Discord and Instagram videos post fine before parts 2 and 3 are done.

## Part 1: Install

1. Unzip primetime somewhere permanent, for example `C:\primetime`. It runs from that folder, so don't leave it in Downloads.
2. Double-click `windows\install.cmd`. It will:
   - install Node.js and ffmpeg (through winget) if they're missing,
   - install primetime's packages,
   - ask for your email, name, brand and a password, and create your owner account,
   - set primetime to run in the background,
   - add a **primetime** shortcut to your desktop and open the dashboard.
3. When it asks how to start, choose **B** ("when Windows starts, even before sign-in"). It shows one admin prompt. With B, posts keep going out after Windows restarts for an update overnight. With A, nothing posts until you sign in again.
4. Sign in at `http://localhost:4100` and turn on **two-step sign-in** under **Your account**.

While primetime runs, it keeps Windows from going to sleep on its own; the screen still turns off as usual. A laptop still sleeps when you close the lid unless you change that (Settings → System → Power → Lid, power and sleep button controls, or "Choose what closing the lid does" in the Control Panel).

## Part 2: Move oldport.ae's DNS to Cloudflare

Cloudflare can only route `primetime.oldport.ae` to your PC if it answers DNS for the whole of oldport.ae. Moving DNS doesn't move your websites or email: they stay on Hostinger and Zoho. Cloudflare just becomes the phone book that points to them. The free plan is enough.

The one thing to get right is that every existing record is copied exactly. Do this calmly, in order.

### 2a. Write down what you have now

hPanel → **Domains** → oldport.ae → **DNS / Nameservers** → **DNS records**. Take screenshots of the whole list. You should see at least:

- **A** (and maybe AAAA) records for `@`, `www`, `gameharbor`, `mindharbor` and any other subdomain sites,
- **MX** records for Zoho Mail (`mx.zoho.com`, `mx2.zoho.com`, `mx3.zoho.com`, or the `.eu`/`.in` versions),
- **TXT** records: SPF (`v=spf1 include:zohomail.com ...`), DKIM (a name like `zmail._domainkey`), maybe DMARC (`_dmarc`) and verification codes,
- a `primetime` record (pointing at Hostinger right now; this one will be replaced).

### 2b. Add oldport.ae to Cloudflare

1. Sign up at dash.cloudflare.com (free) and choose **Add a domain** → `oldport.ae` → **Free** plan.
2. Cloudflare scans and imports the existing records. Compare its list with your screenshots, line by line:
   - Add anything missing, exactly as in hPanel. MX and TXT records matter most, because mail breaks without them.
   - Set **every A, AAAA and CNAME record to "DNS only"** (grey cloud), not "Proxied" (orange). This keeps your Hostinger sites working exactly as they do today, including their SSL certificates.
   - Delete the `primetime` record(s). The tunnel setup in part 3 creates the right one.
3. Cloudflare shows you **two nameservers**, like `ada.ns.cloudflare.com` and `rob.ns.cloudflare.com`. Keep that page open.

### 2c. Switch the nameservers

Where oldport.ae is registered (if that's Hostinger: hPanel → Domains → oldport.ae → **DNS / Nameservers** → **Change nameservers**), replace the current nameservers with Cloudflare's two.

- If **DNSSEC** is switched on for oldport.ae at the registrar, switch it off first, or the domain stops resolving. You can turn it on again later through Cloudflare.
- The switch usually takes effect within an hour and can take up to 24 hours. Cloudflare emails you when oldport.ae is **Active**.

### 2d. Check everything still works

Once Cloudflare says Active:

- open oldport.ae, www.oldport.ae, gameharbor.oldport.ae and mindharbor.oldport.ae,
- send an email to aijacob@oldport.ae from another address and reply to it.

If a Hostinger site doesn't load, open it in hPanel (Websites → the site): hPanel shows the A record IP it expects for "pointing" a domain. Put that IP in the record in Cloudflare (DNS only).

In Cloudflare, leave **Bot Fight Mode** off (Security → Bots), so Meta and TikTok can fetch your images.

## Part 3: The tunnel

Double-click `windows\setup-tunnel.cmd`. It will:

1. check that oldport.ae is on Cloudflare,
2. install `cloudflared` (Cloudflare's connector),
3. open a browser so you can sign in to Cloudflare and pick oldport.ae (once),
4. create a tunnel named `primetime` and the `primetime.oldport.ae` DNS record,
5. tell primetime its public address and restart it, with the tunnel running alongside it in the background,
6. check `https://primetime.oldport.ae` from outside and list the redirect URLs for each platform's developer app.

After that:

- **Developer apps:** use `https://primetime.oldport.ae/oauth/callback/<platform>` as the redirect URL (the script prints them all; steps in [platforms.md](platforms.md)).
- **claude.ai:** Settings → Connectors → Add custom connector → `https://primetime.oldport.ae/mcp`, then sign in with your primetime email, password and code.
- **Claude Code on this PC** can keep using `http://localhost:4100/mcp` (or `primetime mcp`), which doesn't depend on the tunnel.

Uploading big videos: use the dashboard at `http://localhost:4100` on your PC. Cloudflare's free plan caps uploads through the public address at 100 MB.

## Everyday use

Open a new terminal (PowerShell) for these:

| What | Command |
|---|---|
| Is everything fine? | `primetime doctor` |
| Restart (after changing settings) | `primetime restart` |
| Stop until next restart or sign-in | `primetime stop` |
| Stop starting automatically | `primetime autostart --off` |
| Turn it back on | `primetime autostart --before-login` |
| Log | `%USERPROFILE%\.primetime\primetime.log` (tunnel: `tunnel.log`) |
| Backup | `primetime backup` (copies to `%USERPROFILE%\.primetime\backups`) |
| Forgot password or lost phone | `primetime user reset-password --email aijacob@oldport.ae --clear-2fa` |

If the `primetime` command isn't found, use `node bin\primetime.js ...` from the primetime folder.

**Updating:** unzip the new version over the old folder, then double-click `windows\install.cmd` again. Your account, settings, posts and tunnel are kept.

**Backups:** your data lives in `%USERPROFILE%\.primetime`. Copy `primetime backup`'s folders to OneDrive or a USB drive now and then. Each backup holds the database and `secret.key`, the key that unlocks your saved platform sign-ins.

## Good to know

- **When the PC is off, nothing posts.** Posts that miss their time by more than 6 hours are moved to the next good slot, not sent late. For posting that never depends on your PC, the same setup runs on a small server: [deploy-hostinger.md](deploy-hostinger.md).
- **Chrome-mode accounts** need Chrome to open on your screen, so they need you signed in to Windows. If you rely on Chrome mode, choose option A (start at sign-in) instead of B.
- **Security:** the dashboard asks for your password (and code) from anywhere, including through the tunnel. First-time setup only works on the PC itself. Sign-in limits use the visitor's real IP, which Cloudflare passes along.
