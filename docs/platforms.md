# Platform setup

Each platform needs a developer app of your own. You register it once, paste its keys into **Settings → Platform apps** (or `~/.primetime/.env`), then press **Connect** on the Accounts page.

The redirect URL to register is always `<your primetime address>/oauth/callback/<provider>`. The Accounts page shows the exact one for each platform. Most platforms accept `http://localhost:4100/...` while testing; TikTok and Threads need HTTPS, so set up a public URL first ([public-url.md](public-url.md)).

Platform rules change often. The steps below were current in December 2026.

---

## Meta: Instagram and Facebook Pages

One Meta app and one sign-in connects every Page you manage and the Instagram professional accounts linked to them.

1. Your Instagram account must be a **professional account** (Business or Creator) **linked to a Facebook Page** (Instagram app → Settings → Account type and tools; then link the Page in Meta Business Suite).
2. Go to [developers.facebook.com](https://developers.facebook.com) → **My Apps → Create app** → type **Business**.
3. Add **Facebook Login for Business** and **Instagram** (the "Instagram API with Facebook Login" setup).
4. Facebook Login → Settings → **Valid OAuth Redirect URIs**: `https://<your address>/oauth/callback/meta`.
5. App settings → Basic: copy **App ID** and **App Secret** into `META_APP_ID` / `META_APP_SECRET`.
6. In **Development mode** the app works for people with a role on it, which includes you. You don't need App Review to post to your own Pages and accounts.
7. Connect. In the Facebook dialog, select every Page and Instagram account you want. primetime stores non-expiring Page tokens.

Scopes requested: `pages_show_list, pages_read_engagement, pages_manage_posts, read_insights, business_management, instagram_basic, instagram_content_publish, instagram_manage_insights, instagram_manage_comments`.

Notes
- Instagram fetches images from a URL, so images need a public primetime address or media that is already online. Videos and reels upload directly, with no URL needed.
- Instagram takes JPEG only for feed images; primetime converts PNG/WebP with ffmpeg.
- Instagram allows 100 API posts per 24 hours per account; primetime checks the quota before each post.
- No developer app? Use the token option: create a user token in Graph API Explorer with the scopes above and paste it. primetime swaps it for Page tokens.

## Threads

1. In the same Meta app (or a new one) add the **Access the Threads API** use case.
2. Threads API → Settings: redirect URI `https://<your address>/oauth/callback/threads`. Copy the **Threads App ID / Secret** into `THREADS_APP_ID` / `THREADS_APP_SECRET`.
3. App roles → Roles → **Add Threads testers**, add your Threads username, then accept the invite in the Threads app (Settings → Account → Website permissions → Invites).
4. Connect. Tokens last 60 days and primetime refreshes them automatically.

## X

1. [developer.x.com](https://developer.x.com) → create a Project and App.
2. App → **User authentication settings**: OAuth 2.0, type **Web App**, permissions **Read and write**, callback `…/oauth/callback/x`, any website URL.
3. Keys and tokens → OAuth 2.0 **Client ID** and **Client Secret** → `X_CLIENT_ID` / `X_CLIENT_SECRET`.
4. Buy API credits. X uses pay-per-use pricing: posting costs about $0.015 a post, $0.20 if the post contains a link; reading metrics costs per read. primetime only reads X metrics at 1 day and 7 days to keep costs down, and warns about links (put them in a `---` reply instead).
5. If the account has Premium (longer posts), set `X_MAX_CHARS=25000`.

## LinkedIn

1. [linkedin.com/developers](https://www.linkedin.com/developers/apps) → **Create app**. LinkedIn requires a Company Page to attach it to (your Old Port page works).
2. Products: add **Share on LinkedIn** and **Sign In with LinkedIn using OpenID Connect**. Both are granted instantly.
3. Auth tab: add the redirect URL `…/oauth/callback/linkedin`; copy Client ID / Secret.
4. Connect. Tokens last 60 days; LinkedIn only gives refresh tokens to approved partners, so primetime alerts you a few days before expiry and you press Connect again.

Company pages and post analytics
- Posting as a company page and reading post analytics need the **Community Management API**, which LinkedIn approves separately and requires a dedicated app. Once approved, set
  `LINKEDIN_EXTRA_SCOPES="w_organization_social r_organization_social rw_organization_admin r_member_postAnalytics"` and reconnect; your pages appear as extra accounts.
- Without it, record numbers by hand on a published post (or ask Claude to `record_metrics`) so the timing model still learns.

## TikTok

1. [developers.tiktok.com](https://developers.tiktok.com) → Manage apps → create an app.
2. Add **Login Kit** and **Content Posting API**; in Content Posting API turn on **Direct Post**.
3. Login Kit redirect URI: `https://<your address>/oauth/callback/tiktok` (HTTPS only).
4. Scopes: `user.info.basic, video.publish, video.upload, video.list`.
5. Photo posts pull images from your server: in the app's URL properties, verify your primetime domain.
6. Copy the Client Key / Secret → `TIKTOK_CLIENT_KEY` / `TIKTOK_CLIENT_SECRET`, then connect.

Until TikTok audits your app, everything it posts directly is private (only you can see it), and the account must be private. Three ways forward:
- **Inbox mode** (post option "Send to my TikTok inbox"): at the scheduled time the video lands in your TikTok inbox as a draft; you tap Post. Works without the audit.
- **Chrome mode** for the account.
- Apply for the audit (TikTok expects apps for a broad audience, so a personal tool may not pass).

## YouTube

1. [console.cloud.google.com](https://console.cloud.google.com) → new project → enable **YouTube Data API v3**.
2. OAuth consent screen: External, add yourself as a test user, then **Publish app** (set to In production). Leaving it in Testing makes Google expire refresh tokens after 7 days. An unverified app shows a warning screen when you sign in; that's fine for your own use.
3. Credentials → Create OAuth client ID → **Web application**, redirect URI `…/oauth/callback/youtube`.
4. Client ID / Secret → `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`, then connect.

Uploads from API projects that haven't passed Google's audit are locked to **private**. Apply for the audit in the YouTube API Services form, or use Chrome mode for YouTube in the meantime. Vertical videos up to 3 minutes go out as Shorts.

## Pinterest

1. [developers.pinterest.com](https://developers.pinterest.com) → My apps → **Connect app** (needs a Pinterest business account).
2. Redirect URI: `…/oauth/callback/pinterest`. Copy the App ID and secret into `PINTEREST_APP_ID` / `PINTEREST_APP_SECRET`.
3. New apps start with **Trial access**: they can only act for the app owner (you), which is all primetime needs. Pinterest may route trial writes to the sandbox; if pins don't appear, set `PINTEREST_SANDBOX=1` while you apply for Standard access.
4. Connect, then pick the default **board** for the account on the Accounts page (or pass `options.board_id` per post).

Notes: single images upload directly (no public URL needed); carousels (2–5 images) and video covers load from URLs, so they need `PRIMETIME_PUBLIC_URL`. The first line of the text becomes the pin title (max 100 characters); add `options.link` so the pin sends people to your site. Access tokens last 30 days and refresh automatically.

## Telegram (channels and groups)

No developer app.
1. In Telegram, message **@BotFather** → `/newbot` → copy the bot token.
2. Add the bot to your channel as an **administrator** with permission to post.
3. Accounts → Telegram → paste the token and the channel (`@yourchannel` or its numeric id).

Bots can't read view counts, so enter numbers by hand on important posts if you want timing to learn from Telegram.

## Discord (announcement channels)

No developer app. Channel → Edit channel → Integrations → **Webhooks** → New webhook → copy URL → Accounts → Discord. One webhook per channel. @everyone/@here are sent as plain text unless a post sets `options.allow_mentions`.

## Mastodon

No developer app registration with primetime. On your server: Preferences → Development → **New application**, scopes `read:statuses write:statuses write:media read:accounts`, then copy **Your access token**. Accounts → Mastodon → server URL + token. primetime reads your server's character limit, threads posts split with `---`, and uses idempotency keys so a retried request can't post twice.

## Reddit

Reddit now approves every API app by hand under its Responsible Builder Policy and stopped accepting new public API requests on 31 October 2026. If you already have an approved app, enter `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, `REDDIT_USERNAME` and use redirect `…/oauth/callback/reddit`. Otherwise add Reddit as a **Chrome** account.

Over the API primetime posts text and link posts (title and subreddit required). Image posts go through Chrome. Read each subreddit's rules; most remove self-promotion from accounts that don't take part.

## Bluesky

No developer app. Bluesky → Settings → Privacy and security → **App passwords** → create one, then on primetime's Accounts page use **Connect with an app password** with your handle.
