// Feeds turn activity elsewhere into draft posts that wait for approval:
//   github_releases: ship a release of one of your repos and launch posts are drafted
//   rss: a new article on your blog or site (any RSS or Atom feed, WordPress included) gets drafted posts
// With an AI key the drafts are written per platform; without one they are a plain title and link.
import { all, run, event } from './db.js';
import { id, nowIso, parseJson, log, http } from './util.js';
import { appCred } from './secrets.js';
import { createPost } from './service.js';
import { resolveAccounts, ensureDefaultProject } from './accounts.js';
import { adaptCopy, aiAvailable, htmlToText } from './ai.js';
import { importUrl, safeText } from './media.js';
import { SPECS } from './platforms/specs.js';

export function listFeeds() { return all('SELECT * FROM feeds ORDER BY created_at').map((f) => ({ ...f, config: parseJson(f.config, {}) })); }

export async function addFeed({ project_id, kind = 'github_releases', config = {} }) {
  config = { when: 'queue', approval: 'required', ...config };
  let seen = null;
  if (kind === 'github_releases') {
    if (!/^[\w.-]+\/[\w.-]+$/.test(config.repo || '')) throw new Error('The repository looks like "owner/repo".');
  } else if (kind === 'rss') {
    const { title, items } = parseFeed(await safeText(config.url), config.url);
    if (!items.length) throw new Error('No articles found at that address. WordPress feeds end in /feed/.');
    config.title = title || new URL(config.url).hostname;
    seen = JSON.stringify(items.map((i) => i.id).slice(0, 100)); // start from what's published next
  } else throw new Error('Feeds are github_releases or rss.');
  if (!config.accounts?.length) throw new Error('Pick at least one account for the drafts.');
  resolveAccounts(config.accounts);
  const fid = id('f_');
  run('INSERT INTO feeds(id, project_id, kind, config, last_seen, created_at) VALUES(?,?,?,?,?,?)', fid, project_id || ensureDefaultProject().id, kind, JSON.stringify(config), seen, nowIso());
  return listFeeds().find((f) => f.id === fid);
}

export function removeFeed(fid) { run('DELETE FROM feeds WHERE id = ?', fid); }

function summarize(md = '') {
  const bullets = md.split('\n').map((l) => l.trim()).filter((l) => /^[-*] /.test(l)).map((l) => l.replace(/^[-*] /, '').replace(/\*\*/g, '')).slice(0, 3);
  if (bullets.length) return bullets.map((b) => `• ${b}`).join('\n');
  return md.replace(/[#*`>]/g, '').split('\n').filter(Boolean).slice(0, 2).join(' ').slice(0, 220);
}

const unwrap = (s) => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
const decode = (s) => s.replace(/&#x([0-9a-f]+);/gi, (_, x) => String.fromCodePoint(parseInt(x, 16))).replace(/&#(\d+);/g, (_, x) => String.fromCodePoint(Number(x))).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** RSS 2.0 and Atom, without an XML dependency: only the handful of fields a post needs. */
export function parseFeed(xml, base) {
  const tag = (block, name) => unwrap(block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'))?.[1]);
  const abs = (u) => { try { const x = new URL(decode(u), base); return /^https?:$/.test(x.protocol) ? x.toString() : null; } catch { return null; } };
  const items = [...String(xml).matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi)].map(([, , b]) => {
    const links = [...b.matchAll(/<link\s([^>]*)>/gi)].map((m) => ({ rel: m[1].match(/rel=["']([^"']+)/i)?.[1] || 'alternate', href: m[1].match(/href=["']([^"']+)/i)?.[1] }));
    const link = abs(tag(b, 'link') || links.find((l) => l.rel === 'alternate')?.href || '');
    const html = decode(tag(b, 'content:encoded') || tag(b, 'content') || tag(b, 'description') || tag(b, 'summary'));
    const image = b.match(/<(?:enclosure|media:content|media:thumbnail)\s[^>]*url=["']([^"']+)["'][^>]*>/gi)?.map((m) => ({ u: m.match(/url=["']([^"']+)/i)[1], ok: !/type=["'](?!image)/i.test(m) })).find((x) => x.ok)?.u || html.match(/<img\s[^>]*src=["']([^"']+)/i)?.[1];
    const title = htmlToText(decode(tag(b, 'title')));
    return { id: decode(tag(b, 'guid') || tag(b, 'id') || link || title), title, link, text: htmlToText(html).slice(0, 6000), image: image ? abs(image) : null };
  }).filter((i) => i.id && i.title && i.link);
  return { title: htmlToText(decode(tag(String(xml).split(/<(?:item|entry)[\s>]/i)[0], 'title'))), items };
}

export async function pollFeeds() {
  for (const f of listFeeds()) {
    try { await (f.kind === 'rss' ? pollRss(f) : pollReleases(f)); }
    catch (e) { log('warn', `feed ${f.config.repo || f.config.url}: ${e.message}`); event('warn', 'feed', `${f.config.title || f.config.repo || f.config.url}: ${e.message}`); }
  }
}

/** Accounts of this feed that still exist and can take this kind of post. */
function accountsFor(f, hasImage) {
  return (f.config.accounts || []).flatMap((ref) => { try { return resolveAccounts([ref]); } catch { return []; } })
    .filter((a) => a.status !== 'paused' && !SPECS[a.platform]?.requiresVideo && (hasImage || !SPECS[a.platform]?.requiresMedia) && (a.platform !== 'reddit' || f.config.subreddit));
}

async function draft(f, accounts, { brief, plain, link, campaign, source, title, media }) {
  let overrides;
  if (aiAvailable()) {
    try { overrides = await adaptCopy({ brief, platforms: [...new Set(accounts.map((a) => a.platform))], link, project: f.project_id }); }
    catch (e) { log('warn', `AI copy for ${campaign}: ${e.message}`); }
  }
  const p = await createPost({ text: plain, accounts: accounts.map((a) => a.id), overrides, media, when: f.config.when, approval: f.config.approval, project: f.project_id, campaign, source, options: { link }, platform_options: { reddit: { title, subreddit: f.config.subreddit } } });
  event('info', 'feed.draft', `Drafted posts for ${campaign}`, { data: { post_id: p.id } });
}

async function pollReleases(f) {
  const headers = { accept: 'application/vnd.github+json' };
  if (appCred('GITHUB_TOKEN')) headers.authorization = `Bearer ${appCred('GITHUB_TOKEN')}`;
  const releases = (await http(`https://api.github.com/repos/${f.config.repo}/releases`, { headers, query: { per_page: 10 } })).data;
  const published = releases.filter((r) => !r.draft && (!r.prerelease || f.config.include_prereleases));
  if (!published.length) return;
  const mark = (rid) => run('UPDATE feeds SET last_seen = ? WHERE id = ?', String(rid), f.id);
  if (!f.last_seen) return void mark(Math.max(...published.map((r) => r.id)));
  // Release ids only go up, so this also holds when the last one we saw has been deleted.
  for (const r of published.filter((x) => x.id > Number(f.last_seen)).sort((a, b) => a.id - b.id)) {
    const accounts = accountsFor(f, false);
    const name = f.config.name || f.config.repo.split('/')[1];
    if (accounts.length) {
      try {
        await draft(f, accounts, {
          brief: `Release ${r.tag_name} of ${name} (${f.config.repo}).\n\n${r.name || ''}\n${r.body || ''}`, plain: `${name} ${r.tag_name} is out.\n\n${summarize(r.body)}\n\n${r.html_url}`,
          link: r.html_url, campaign: `${name} ${r.tag_name}`, title: `${name} ${r.tag_name}`, source: 'github',
        });
      } catch (e) { log('warn', `feed post ${f.config.repo}: ${e.message}`); }
    }
    mark(r.id);
  }
}

async function pollRss(f) {
  const { items } = parseFeed(await safeText(f.config.url), f.config.url);
  const seen = new Set(parseJson(f.last_seen, []));
  const fresh = items.filter((i) => !seen.has(i.id)).slice(0, 3).reverse();
  for (const it of fresh) {
    let media = [];
    if (it.image && f.config.images !== false) { try { media = [(await importUrl(it.image)).id]; } catch (e) { log('debug', `feed image: ${e.message}`); } }
    const accounts = accountsFor(f, media.length > 0);
    if (!accounts.length) continue;
    try { await draft(f, accounts, { brief: `New article: ${it.title}\n\n${it.text}`, plain: `${it.title}\n\n${it.link}`, link: it.link, campaign: it.title.slice(0, 80), title: it.title.slice(0, 300), source: 'rss', media }); }
    catch (e) { event('warn', 'feed', `${it.title}: ${e.message}`); }
  }
  if (items.some((i) => !seen.has(i.id))) run('UPDATE feeds SET last_seen = ? WHERE id = ?', JSON.stringify([...items.map((i) => i.id), ...seen].slice(0, 200)), f.id);
}
