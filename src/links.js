// Campaign tags on your own links, so website analytics show which platform and campaign sent the visit.
// Only links to the domains listed for the brand are touched; links that already carry utm_source stay as they are.
const URL_RE = /https?:\/\/[^\s<>"'()[\]]+/g;
const slug = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 60);
export const domainList = (s) => String(s || '').toLowerCase().split(/[\s,;]+/).map((d) => d.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '')).filter(Boolean);

export function tagUrl(url, { domains, platform, campaign }) {
  let u;
  try { u = new URL(url); } catch { return url; }
  const host = u.hostname.replace(/^www\./, '');
  if (!domains.some((d) => host === d || host.endsWith(`.${d}`)) || u.searchParams.has('utm_source')) return url;
  u.searchParams.set('utm_source', platform);
  u.searchParams.set('utm_medium', 'social');
  u.searchParams.set('utm_campaign', slug(campaign) || 'primetime');
  return u.toString();
}

export function tagLinks(text, ctx) {
  if (!ctx.domains.length) return text;
  return String(text || '').replace(URL_RE, (m) => {
    const tail = m.match(/[.,!?;:]+$/)?.[0] || '';
    return tagUrl(m.slice(0, m.length - tail.length), ctx) + tail;
  });
}
