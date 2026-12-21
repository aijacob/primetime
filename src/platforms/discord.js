// Discord channel announcements through a webhook (Server settings → Integrations → Webhooks).
import { http, PlatformError } from '../util.js';
import { readBytes } from '../media.js';

const valid = (u) => /^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(u || '');

async function publish({ account, creds, body, options, media }) {
  const url = `${creds.webhook_url}?wait=true`;
  const payload = { content: body.slice(0, 2000), username: options.discord_username || account.meta?.username || undefined, allowed_mentions: { parse: options.allow_mentions ? ['everyone', 'roles', 'users'] : [] } };
  let msg;
  if (!media.length) msg = (await http(url, { method: 'POST', json: payload, commit: true })).data;
  else {
    const fd = new FormData();
    fd.set('payload_json', JSON.stringify({ ...payload, attachments: media.slice(0, 10).map((m, i) => ({ id: i, filename: m.filename, description: m.alt || undefined })) }));
    media.slice(0, 10).forEach((m, i) => fd.set(`files[${i}]`, new Blob([readBytes(m)], { type: m.mime }), m.filename));
    msg = (await http(url, { method: 'POST', body: fd, commit: true, timeout: 10 * 60e3 })).data;
  }
  if (!msg?.id) throw new PlatformError('Discord did not return a message id', { ambiguous: true });
  const guild = account.meta?.guild_id;
  return { externalId: msg.id, url: guild ? `https://discord.com/channels/${guild}/${msg.channel_id}/${msg.id}` : null };
}

export default {
  id: 'discord', publish,
  manualFields: [{ name: 'webhook_url', label: 'Webhook URL (Channel → Edit → Integrations → Webhooks)', secret: true }],
  manualTokenHelp: 'A webhook posts into one channel. Make one per channel you want to post to.',
  async manualConnect({ webhook_url }) {
    if (!valid(webhook_url)) throw new Error('That doesn\'t look like a Discord webhook URL.');
    const w = (await http(webhook_url)).data;
    return [{ platform: 'discord', external_id: w.id, handle: w.name || 'webhook', display_name: `${w.name} (#${w.channel_id})`, credentials: { webhook_url }, meta: { guild_id: w.guild_id, channel_id: w.channel_id, username: w.name } }];
  },
};
