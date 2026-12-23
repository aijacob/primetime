// Built-in AI writing. Providers: Anthropic (Claude) or any OpenAI-compatible endpoint (OpenAI,
// OpenRouter, a local Ollama/LM Studio server). Every writing skill gets the brand voice, the
// platform rules and what has actually worked on your accounts, so copy is grounded in your data.
import { getSetting, setSetting, get } from './db.js';
import { appCred } from './secrets.js';
import { SPECS } from './platforms/specs.js';
import { http, splitThread } from './util.js';
import { lintPost, lengthFor, THREADABLE } from './lint.js';
import { getMedia, readBytes, safeText } from './media.js';
import { listAccounts } from './accounts.js';
import { accountInsights } from './analytics.js';
import { rateLimit } from './auth.js';
import { SKILLS } from './skills.js';

export function aiConfig() {
  const provider = getSetting('ai_provider', process.env.PRIMETIME_AI_PROVIDER || (appCred('ANTHROPIC_API_KEY') ? 'anthropic' : appCred('OPENAI_API_KEY') ? 'openai' : 'anthropic'));
  const model = getSetting('ai_model', null) || process.env.PRIMETIME_AI_MODEL || (provider === 'anthropic' ? 'claude-sonnet-5-6' : 'gpt-5-mini');
  const baseUrl = (getSetting('ai_base_url', null) || process.env.PRIMETIME_AI_BASE_URL || (provider === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1')).replace(/\/$/, '');
  const key = provider === 'anthropic' ? appCred('ANTHROPIC_API_KEY') : appCred('OPENAI_API_KEY');
  const local = /localhost|127\.0\.0\.1/.test(baseUrl);
  return { provider, model, baseUrl, available: !!key || (provider === 'openai' && local), key };
}
export const aiAvailable = () => aiConfig().available;
export function setAiConfig({ provider, model, base_url }) {
  if (provider !== undefined) { if (!['anthropic', 'openai'].includes(provider)) throw new Error('provider is anthropic or openai'); setSetting('ai_provider', provider); }
  if (model !== undefined) setSetting('ai_model', model || null);
  if (base_url !== undefined) {
    if (base_url && !/^https?:\/\//.test(base_url)) throw new Error('Base URL must start with http(s)://');
    setSetting('ai_base_url', base_url || null);
  }
  const { key, ...rest } = aiConfig();
  return rest;
}

/** One model call. images: [{ mime, data(base64) }] */
export async function complete({ system, prompt, images = [], maxTokens = 2500 }) {
  const c = aiConfig();
  if (!c.available) throw Object.assign(new Error('AI writing is off. Add an Anthropic or OpenAI-compatible key in Settings → AI.'), { status: 400 });
  if (c.provider === 'anthropic') {
    const content = [...images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.data } })), { type: 'text', text: prompt }];
    const { data } = await http(`${c.baseUrl}/v1/messages`, {
      method: 'POST', timeout: 180000,
      headers: { 'x-api-key': c.key, 'anthropic-version': '2023-06-01' },
      json: { model: c.model, max_tokens: maxTokens, system, messages: [{ role: 'user', content }] },
    });
    return (data.content || []).map((b) => b.text || '').join('');
  }
  const content = images.length ? [...images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.data}` } })), { type: 'text', text: prompt }] : prompt;
  const { data } = await http(`${c.baseUrl}/chat/completions`, {
    method: 'POST', timeout: 180000,
    headers: c.key ? { authorization: `Bearer ${c.key}` } : {},
    json: { model: c.model, max_completion_tokens: maxTokens, messages: [{ role: 'system', content: system }, { role: 'user', content }] },
  });
  return data.choices?.[0]?.message?.content || '';
}

export function parseJsonLoose(text) {
  const t = String(text).replace(/```(?:json)?/g, '');
  const start = Math.min(...['{', '['].map((ch) => { const i = t.indexOf(ch); return i < 0 ? Infinity : i; }));
  if (start === Infinity) throw new Error('The model did not return JSON.');
  const end = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
  return JSON.parse(t.slice(start, end + 1));
}

/** What the writer should know: voice, platform rules, and what has worked per account. */
export async function writingContext({ platforms = [], accountIds = [], project } = {}) {
  const proj = project ? get('SELECT * FROM projects WHERE id = ? OR name = ?', project, project) : get('SELECT * FROM projects ORDER BY created_at LIMIT 1');
  const accts = listAccounts().filter((a) => (accountIds.length ? accountIds.includes(a.id) : platforms.includes(a.platform)));
  const plats = [...new Set([...platforms, ...accts.map((a) => a.platform)])].filter((p) => SPECS[p]);
  const learned = {};
  for (const a of accts.slice(0, 8)) {
    try {
      const i = await accountInsights(a.id, { days: 120 });
      if (i.measured_posts < 4) continue;
      learned[`${a.platform}:${a.handle}`] = {
        best_formats: i.formats.slice(0, 2).map((f) => `${f.key} (${f.lift_pct >= 0 ? '+' : ''}${f.lift_pct}%)`),
        best_caption_length: i.caption_length[0]?.key,
        winning_hashtags: i.hashtags.filter((h) => h.lift_pct > 0).slice(0, 6).map((h) => '#' + h.key),
        top_post_openings: i.top_posts.slice(0, 3).map((p) => p.excerpt.split('\n')[0].slice(0, 90)),
      };
    } catch { /* skip */ }
  }
  return {
    brand: proj?.name, voice: proj?.voice || '',
    platforms: Object.fromEntries(plats.map((p) => [p, { max_chars: SPECS[p].maxChars(), rewards: SPECS[p].signal, needs_media: !!SPECS[p].requiresMedia }])),
    learned,
  };
}

const BASE_RULES = `You are the social media writer for a brand. Write like a sharp human editor, not a marketer: concrete, specific, plain words.
Never use: "revolutionary", "game-changer", "unlock", "elevate", "dive in", "in today's fast-paced world", "look no further", or em dashes.
No emoji walls; at most one or two emoji when the platform norm calls for it. Never invent facts, numbers, prices, dates or quotes that are not in the brief.`;

function systemFor(ctx, extra = '') {
  return `${BASE_RULES}
${ctx.voice ? `Brand voice and rules (follow exactly, they override the defaults): ${ctx.voice}` : ''}
${ctx.brand ? `Brand: ${ctx.brand}.` : ''}
Platform rules: ${JSON.stringify(ctx.platforms)}
${Object.keys(ctx.learned).length ? `What has worked on these accounts (use it): ${JSON.stringify(ctx.learned)}` : ''}
${extra}`.trim();
}

/** Ask for a shorter version when a draft breaks a platform limit. */
async function fitToLimit(platform, text, ctx) {
  const max = SPECS[platform].maxChars();
  const longest = Math.max(...(THREADABLE.includes(platform) ? splitThread(text) : [text]).map((t) => lengthFor(platform, t)));
  if (longest <= max) return text;
  const out = await complete({ system: systemFor(ctx), prompt: `Shorten this ${SPECS[platform].name} post to under ${Math.floor(max * 0.9)} characters. Keep the hook and the point. Return only the post text.\n\n${text}`, maxTokens: 1200 });
  return out.trim();
}

export async function runSkill(skillName, input = {}, { userId } = {}) {
  const skill = SKILLS[skillName];
  if (!skill || !skill.run) throw Object.assign(new Error(`Unknown writing skill "${skillName}"`), { status: 404 });
  if (userId) {
    const wait = rateLimit(`ai:${userId}`, Number(process.env.PRIMETIME_AI_PER_HOUR || 120), 3600e3);
    if (wait) throw Object.assign(new Error('AI limit reached for this hour.'), { status: 429 });
  }
  const platforms = [].concat(input.platforms || []).filter((p) => SPECS[p]);
  const ctx = await writingContext({ platforms, accountIds: input.accounts || [], project: input.project });
  const out = await skill.run(input, { ctx, complete, system: (extra) => systemFor(ctx, extra), parse: parseJsonLoose, fitToLimit, lintPost, fetchSource, imageOf });
  return String(input.text || '').includes('—') ? out : tidy(out);
}

/** Models slip em dashes in even when told not to. */
function tidy(v) {
  if (typeof v === 'string') return v.replace(/[ \t]*—[ \t]*/g, ', ').replace(/^, /gm, '');
  if (Array.isArray(v)) return v.map(tidy);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, tidy(x)]));
  return v;
}

async function fetchSource(url) {
  const text = htmlToText(await safeText(url));
  return text.slice(0, 20000);
}

export function htmlToText(html) {
  return html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<nav[\s\S]*?<\/nav>|<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
}

function imageOf(mediaId) {
  const m = getMedia(mediaId);
  if (!m) throw new Error('Media not found');
  if (m.kind !== 'image') throw new Error('Alt text needs an image (for video, describe the cover frame yourself).');
  if (m.bytes > 5 * 1024 * 1024) throw new Error('Image is over 5 MB; use a smaller copy for alt text.');
  return { mime: m.mime === 'image/heic' ? 'image/jpeg' : m.mime, data: readBytes(m).toString('base64'), media: m };
}

/** Kept for the GitHub release feed: per-platform copy from a brief. */
export async function adaptCopy({ brief, platforms, project, link }) {
  const r = await runSkill('captions', { brief, link, platforms, project });
  return r.variants;
}
