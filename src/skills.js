// Writing skills. Each one runs on the built-in AI (dashboard, API) and is also published as an MCP
// prompt, so Claude can run the same playbook with its own model and primetime's data tools.
import { SPECS } from './platforms/specs.js';

const list = (xs) => [].concat(xs || []).filter(Boolean);
const platNames = (ps) => list(ps).map((p) => SPECS[p]?.name || p).join(', ');

export const PLATFORM_CRAFT = `Platform craft:
- Instagram: hook in the first 125 characters (that's all that shows), line breaks for rhythm, end with a save- or share-worthy line, 3-5 specific hashtags at the very end.
- TikTok: caption is short and keyword-rich (TikTok search reads it), 3-5 hashtags, the video does the talking.
- LinkedIn: first two lines must earn the "see more" click; short paragraphs; a real point of view; ask a specific question to earn comments; at most 3 hashtags; no links in the post (they go in the first comment).
- X: one idea, under 280 characters, no hashtag or one, no links in the first post; a strong opinion or useful specific beats a summary.
- Threads: conversational, like texting a smart friend; invite replies.
- Facebook: lead with the hook, keep it under ~480 characters before the fold, community tone.
- Pinterest: first line is the pin title (searchable, under 100 characters, what it is + who it's for); description is keyword-rich and helpful.
- YouTube: first line is the title (under 70 characters reads best, keyword first); description explains what they get.
- Reddit: no marketing voice at all; lead with value, be transparent about who you are.
- Mastodon/Bluesky: genuine, low-hype, 2-4 hashtags on Mastodon for discovery, alt text matters.
- Telegram/Discord: direct announcement to people who already opted in; clear next step.`;

export const SKILLS = {
  captions: {
    title: 'Write captions per platform',
    description: 'Native copy for each platform from one brief, grounded in what has worked on your accounts.',
    args: [{ name: 'brief', description: 'What the post is about, key facts, any link', required: true }, { name: 'platforms', description: 'Comma-separated platforms, e.g. instagram,linkedin,x' }, { name: 'goal', description: 'reach, engagement, clicks, followers or leads' }],
    async run({ brief, platforms, goal = 'reach', tone, language, cta, link }, { ctx, complete, system, parse, fitToLimit }) {
      const ps = list(platforms).length ? list(platforms) : Object.keys(ctx.platforms);
      if (!brief) throw new Error('Write a brief first.');
      const out = parse(await complete({
        system: system(PLATFORM_CRAFT),
        prompt: `Brief:\n${brief}\n${link ? `Link: ${link}\n` : ''}Goal: ${goal}.${tone ? ` Tone: ${tone}.` : ''}${cta ? ` Call to action: ${cta}.` : ''}${language ? ` Write in ${language}.` : ''}
Write one post for each of: ${ps.join(', ')}. Each must be native to its platform, not a resized copy of the others.
Return JSON only: {"variants": {"<platform>": "<post text>"}, "notes": "<one sentence on the angle you chose>"}`,
        maxTokens: 3500,
      }));
      const variants = {};
      for (const p of ps) if (out.variants?.[p]) variants[p] = await fitToLimit(p, String(out.variants[p]).trim(), ctx);
      return { variants, notes: out.notes || '' };
    },
    prompt: ({ brief = '', platforms = '' }) => `Write native social posts with primetime.
1. Call get_caption_context for ${platforms || 'the platforms I want'} to get my brand voice, platform rules and what has worked on my accounts.
2. Write one post per platform from this brief, each native to its platform (not a resized copy):\n${brief}
${PLATFORM_CRAFT}
3. Run lint_post on each and fix every error.
4. Show me the posts. Don't schedule until I say so.`,
  },

  plan: {
    title: 'Plan posts from your pillars',
    description: 'A batch of new posts spread over the brand\'s content pillars, avoiding what was said recently.',
    args: [{ name: 'days', description: 'How many days to cover, default 14' }],
    async run({ pillars, avoid = [], platforms, language }, { ctx, complete, system, parse, fitToLimit }) {
      const slots = list(pillars);
      const ps = list(platforms).length ? list(platforms) : Object.keys(ctx.platforms);
      if (!slots.length) throw new Error('Add content pillars first.');
      const out = parse(await complete({
        system: system(PLATFORM_CRAFT),
        prompt: `Write ${slots.length} new posts, one for each numbered slot. The notes under a pillar are the only facts you may use about the brand; if they don't support a claim, write an opinion, a question or a practical tip instead.
${slots.map((p, i) => `${i + 1}. Pillar "${p.name}"${p.notes ? `. Notes: ${p.notes}` : ''}`).join('\n')}

Every post needs its own angle, also when two slots share a pillar. Vary the openings and formats (tip, story, opinion, question, list, myth vs fact).
${avoid.length ? `Already posted recently, don't repeat these ideas or openings:\n- ${avoid.slice(0, 40).join('\n- ')}\n` : ''}${language ? `Write in ${language}.\n` : ''}Write each post for: ${ps.join(', ')}, native to each platform.
Return JSON only: {"posts": [{"slot": 1, "variants": {"<platform>": "<post text>"}}]}`,
        maxTokens: Math.min(16000, 1200 + slots.length * ps.length * 450),
      }));
      const posts = [];
      for (const [i, p] of list(out.posts).entries()) {
        const slot = slots[(Number(p.slot) || i + 1) - 1] || slots[i];
        if (!slot) continue;
        const variants = {};
        for (const pl of ps) if (typeof p.variants?.[pl] === 'string' && p.variants[pl].trim()) variants[pl] = await fitToLimit(pl, p.variants[pl].trim(), ctx);
        if (Object.keys(variants).length) posts.push({ pillar: slot.name, variants });
      }
      if (!posts.length) throw new Error('The model returned nothing usable; try again.');
      return { posts };
    },
    prompt: ({ days = '14' }) => `Fill my queue for the next ${days} days with primetime.
1. Call content_plan: it has my pillars and their notes, how recent posts were spread, what each account still needs, quiet days and recent openings.
2. Call get_caption_context for my voice, limits and what has worked.
3. Write the missing posts, balanced across pillars by their share, one distinct idea each, native per platform. Use only facts from the pillar notes. Don't repeat recent openings. For Instagram, TikTok, YouTube and Pinterest, use list_media for a fitting file or tell me what to shoot.
4. lint_post each and fix every error, then show me the plan as a table.
5. On my yes, schedule_batch with when="queue" and the pillar set on each post.`,
  },

  hooks: {
    title: 'Hook ideas',
    description: 'Opening lines in different styles for one topic.',
    args: [{ name: 'topic', description: 'What the post is about', required: true }, { name: 'platform', description: 'Where it will run' }],
    async run({ topic, platform = 'instagram', count = 8 }, { complete, system, parse }) {
      if (!topic) throw new Error('Give a topic.');
      return parse(await complete({
        system: system(),
        prompt: `Topic: ${topic}\nPlatform: ${platform}\nWrite ${count} different opening lines (hooks) for a post. Mix styles: specific number, contrarian take, question, mini-story, mistake/lesson, before/after, how-to promise, bold claim backed by the brief. Each under 110 characters, no clickbait that the post can't pay off.
Return JSON only: {"hooks": [{"text": "...", "style": "..."}]}`,
        maxTokens: 1200,
      }));
    },
    prompt: ({ topic = '' }) => `Give me 8 hooks for a post about: ${topic}. Use get_caption_context first to see which openings have worked on my accounts, then mix styles (number, contrarian, question, story, mistake, before/after, how-to). Under 110 characters each.`,
  },

  hashtags: {
    title: 'Hashtags',
    description: 'Hashtag sets per platform, mixing ones that worked for you with relevant new ones.',
    args: [{ name: 'text', description: 'The post', required: true }, { name: 'platforms', description: 'Comma-separated platforms' }],
    async run({ text, platforms }, { ctx, complete, system, parse }) {
      const ps = list(platforms).length ? list(platforms) : Object.keys(ctx.platforms);
      const counts = { instagram: 5, tiktok: 5, linkedin: 3, x: 1, threads: 1, facebook: 2, pinterest: 5, mastodon: 4, bluesky: 2, youtube: 3 };
      const out = parse(await complete({
        system: system(),
        prompt: `Post:\n${text}\n\nSuggest hashtags for: ${ps.map((p) => `${p} (${counts[p] ?? 3})`).join(', ')}.
Prefer specific, mid-size tags over generic giants (#love, #instagood). Reuse tags from "what has worked" when relevant. Include a local tag if the brand is local.
Return JSON only: {"<platform>": ["#tag", ...]}`,
        maxTokens: 800,
      }));
      return Object.fromEntries(ps.map((p) => [p, list(out[p]).map((t) => (String(t).startsWith('#') ? t : '#' + t))]));
    },
    prompt: ({ text = '' }) => `Suggest hashtags for this post. First call suggest_hashtags (my own data) and get_caption_context, then combine proven tags with relevant specific ones. Platform counts: Instagram/TikTok 3-5, LinkedIn up to 3, X at most 1.\n\n${text}`,
  },

  rewrite: {
    title: 'Rewrite',
    description: 'Shorter, punchier, friendlier, more professional, add a call to action, fix grammar, or fit a platform.',
    args: [{ name: 'text', description: 'The post', required: true }, { name: 'instruction', description: 'shorter | punchier | friendlier | professional | cta | grammar | no-hashtags | or your own words' }],
    async run({ text, instruction = 'punchier', platform }, { complete, system, fitToLimit, ctx }) {
      const presets = {
        shorter: 'Cut it by about 40% without losing the point or the hook.',
        punchier: 'Make it punchier: stronger first line, shorter sentences, cut filler.',
        friendlier: 'Make it warmer and more conversational.',
        professional: 'Make it more polished and credible for a professional audience.',
        cta: 'Add one clear, specific call to action at the end that fits the platform.',
        grammar: 'Fix grammar, spelling and punctuation only. Change nothing else.',
        'no-hashtags': 'Remove all hashtags and fix any sentence that relied on them.',
      };
      if (!text) throw new Error('Nothing to rewrite.');
      let out = (await complete({ system: system(PLATFORM_CRAFT), prompt: `${presets[instruction] || instruction}${platform ? ` It is for ${SPECS[platform]?.name || platform}.` : ''}\nReturn only the rewritten post.\n\n${text}`, maxTokens: 1500 })).trim();
      if (platform && SPECS[platform]) out = await fitToLimit(platform, out, ctx);
      return { text: out };
    },
    prompt: ({ text = '', instruction = 'punchier' }) => `Rewrite this post (${instruction}). Keep my voice from get_caption_context, then lint_post it.\n\n${text}`,
  },

  translate: {
    title: 'Translate',
    description: 'Natural translation for a local audience (Arabic by default), keeping hashtags and links.',
    args: [{ name: 'text', description: 'The post', required: true }, { name: 'language', description: 'Target language, default Arabic' }],
    async run({ text, language = 'Arabic', dialect = 'Modern Standard Arabic, natural for a Gulf audience' }, { complete, system }) {
      if (!text) throw new Error('Nothing to translate.');
      const out = await complete({
        system: system(),
        prompt: `Translate this social post into ${language}${/arab/i.test(language) ? ` (${dialect})` : ''}. Rewrite idioms so they sound native, keep brand names, links, @handles and numbers unchanged, translate hashtags only when a native-language tag is commonly used (keep the original too). Return only the translated post.\n\n${text}`,
        maxTokens: 2000,
      });
      return { text: out.trim(), language };
    },
    prompt: ({ text = '', language = 'Arabic' }) => `Translate this post into natural ${language} for a UAE audience. Keep brand names, links, handles and numbers. Then lint_post it for the target platforms.\n\n${text}`,
  },

  alt_text: {
    title: 'Alt text',
    description: 'Describes an image for screen readers (and for platforms that reward it).',
    args: [{ name: 'media_id', description: 'Media id from the library', required: true }],
    async run({ media_id }, { complete, system, imageOf }) {
      const img = imageOf(media_id);
      const out = await complete({ system: system(), images: [img], prompt: 'Write alt text for this image: what someone who can\'t see it needs to know, in one or two plain sentences under 250 characters. Include any visible text verbatim. No "image of". Return only the alt text.', maxTokens: 400 });
      return { alt: out.trim().replace(/^"|"$/g, '').slice(0, 1000), media_id };
    },
  },

  repurpose: {
    title: 'Repurpose into a series',
    description: 'Turn an article, transcript or page into a series of posts with different angles.',
    args: [{ name: 'source', description: 'Text, or a URL to read' }, { name: 'platforms', description: 'Comma-separated platforms' }, { name: 'count', description: 'How many posts (default 5)' }],
    async run({ source, url, platforms, count = 5 }, { ctx, complete, system, parse, fitToLimit, fetchSource }) {
      let material = source || '';
      if (!material && url) material = await fetchSource(url);
      if (!material && /^https?:\/\//.test(source || '')) material = await fetchSource(source);
      if (material.length < 80) throw new Error('Give the article text or a link to read.');
      const ps = list(platforms).length ? list(platforms) : Object.keys(ctx.platforms);
      const n = Math.min(14, Math.max(1, Number(count) || 5));
      const out = parse(await complete({
        system: system(PLATFORM_CRAFT),
        prompt: `Source material:\n"""${material.slice(0, 18000)}"""\n${url ? `Original link: ${url}\n` : ''}
Pull out ${n} distinct, specific ideas from it (a stat, a lesson, a contrarian point, a how-to step, a story, a quote) and write a post for each idea for: ${ps.join(', ')}. Each idea stands alone; don't summarise the whole piece in every post. Only use facts that are in the source.
Return JSON only: {"posts": [{"angle": "<the idea in a few words>", "variants": {"<platform>": "<post>"}}]}`,
        maxTokens: 6000,
      }));
      const posts = [];
      for (const p of list(out.posts).slice(0, n)) {
        const variants = {};
        for (const pl of ps) if (p.variants?.[pl]) variants[pl] = await fitToLimit(pl, String(p.variants[pl]).trim(), ctx);
        posts.push({ angle: p.angle, variants });
      }
      return { posts };
    },
    prompt: ({ source = '', platforms = '' }) => `Repurpose this into a series of posts for ${platforms || 'my platforms'} with primetime.
1. get_caption_context and get_insights for those accounts.
2. Pull out 5-10 distinct ideas (stat, lesson, contrarian point, how-to, story). One idea per post, native per platform, only facts from the source.
3. lint_post each, then show me the series as a table. On my yes, schedule_batch with when="queue" and one campaign name.

Source:\n${source}`,
  },

  carousel: {
    title: 'Carousel slides',
    description: 'Slide-by-slide text for an Instagram/LinkedIn carousel plus its caption.',
    args: [{ name: 'topic', description: 'Topic or source text', required: true }, { name: 'slides', description: 'Number of slides (default 7)' }],
    async run({ topic, slides = 7, platform = 'instagram' }, { complete, system, parse }) {
      if (!topic) throw new Error('Give a topic.');
      return parse(await complete({
        system: system(PLATFORM_CRAFT),
        prompt: `Write a ${slides}-slide ${platform} carousel about:\n${topic}\nSlide 1 is the hook (big promise or tension, under 10 words). Middle slides deliver one point each (headline under 8 words + one or two short lines). Last slide is the payoff and a save/share/comment prompt. Then write the caption.
Return JSON only: {"slides": [{"headline": "...", "body": "..."}], "caption": "..."}`,
        maxTokens: 2500,
      }));
    },
    prompt: ({ topic = '' }) => `Write a 7-slide carousel about: ${topic}. Hook slide, one point per slide, payoff slide with a save prompt, plus a caption. Use get_caption_context for my voice and what has worked.`,
  },

  video_script: {
    title: 'Short video script',
    description: 'Reel/TikTok/Shorts script: hook, beats with on-screen text, and caption.',
    args: [{ name: 'topic', description: 'What the video is about', required: true }, { name: 'seconds', description: 'Length, default 30' }],
    async run({ topic, seconds = 30, platform = 'tiktok' }, { complete, system, parse }) {
      if (!topic) throw new Error('Give a topic.');
      return parse(await complete({
        system: system(PLATFORM_CRAFT),
        prompt: `Write a ${seconds}-second ${platform} video script about:\n${topic}\nThe first 2 seconds must stop the scroll (say it and show it). Then beats every 3-6 seconds. Include on-screen text for viewers watching without sound, and a closing line that earns a share or follow. Then the caption.
Return JSON only: {"hook": "...", "beats": [{"time": "0-3s", "say": "...", "on_screen": "...", "shot": "..."}], "caption": "..."}`,
        maxTokens: 2500,
      }));
    },
    prompt: ({ topic = '' }) => `Write a 30-second reel/TikTok script about: ${topic}. Hook in 2 seconds, beats with on-screen text and shot notes, closing line, caption. Use get_caption_context first.`,
  },

  thread: {
    title: 'Thread',
    description: 'A thread for X or Threads, split with --- so primetime posts it as a chain.',
    args: [{ name: 'topic', description: 'Topic or source text', required: true }, { name: 'platform', description: 'x or threads' }],
    async run({ topic, platform = 'x', parts = 6 }, { complete, system, ctx }) {
      if (!topic) throw new Error('Give a topic.');
      const max = SPECS[platform]?.maxChars() || 280;
      const text = await complete({ system: system(PLATFORM_CRAFT), prompt: `Write a ${parts}-part ${SPECS[platform]?.name || platform} thread about:\n${topic}\nPart 1 is the hook and promise. Each part under ${max - 20} characters and stands on its own. Last part: the takeaway and a soft follow prompt. Separate parts with a line containing only ---. Return only the thread.`, maxTokens: 2500 });
      return { text: text.trim() };
    },
    prompt: ({ topic = '', platform = 'x' }) => `Write a 6-part ${platform} thread about: ${topic}. Separate parts with a line containing only --- (primetime posts it as a chain). Hook first, takeaway last. lint_post it.`,
  },

  review: {
    title: 'Performance review',
    description: 'Plain-language summary of what worked and three changes to make.',
    args: [{ name: 'account', description: 'Account id or platform:handle' }],
    async run({ insights }, { complete, system, parse }) {
      if (!insights) throw new Error('No insights to review.');
      return parse(await complete({
        system: system(),
        prompt: `Here are performance insights for one social account (lift % is vs the account's typical post):\n${JSON.stringify(insights).slice(0, 12000)}
Write a short review for the owner: what is working and why (be specific, cite the numbers), what isn't, and exactly three changes for next week. No generic advice.
Return JSON only: {"summary": "...", "changes": ["...", "...", "..."]}`,
        maxTokens: 1500,
      }));
    },
    prompt: () => `Review my social performance with primetime: list_posts for anything failed/needs attention, then get_insights per account. Tell me what worked (with numbers vs typical post), what didn't, and three specific changes for next week.`,
  },
};

export const SKILL_LIST = Object.entries(SKILLS).map(([name, s]) => ({ name, title: s.title, description: s.description, args: s.args || [] }));
