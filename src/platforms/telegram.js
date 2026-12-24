// Telegram channels and groups through a bot you add as an admin. No approval process.
import { http, PlatformError } from '../util.js';
import { readBytes } from '../media.js';

const api = (token, method) => `https://api.telegram.org/bot${token}/${method}`;

async function call(token, method, body, commit = false) {
  const r = await http(api(token, method), body instanceof FormData ? { method: 'POST', body, commit } : { method: 'POST', json: body, commit });
  if (!r.data?.ok) throw new PlatformError(`Telegram ${method}: ${r.data?.description || 'failed'}`);
  return r.data.result;
}

function linkFor(chat, msg) {
  const user = chat.username || msg?.chat?.username;
  if (user) return `https://t.me/${user}/${msg.message_id}`;
  const cid = String(msg?.chat?.id || '').replace(/^-100/, '');
  return cid ? `https://t.me/c/${cid}/${msg.message_id}` : null;
}

async function publish({ account, creds, body, options, media }) {
  const chat_id = account.meta.chat_id;
  const silent = !!options.silent;
  const base = { chat_id, disable_notification: silent };
  let msg;
  if (!media.length) {
    msg = await call(creds.bot_token, 'sendMessage', { ...base, text: body, link_preview_options: { is_disabled: !!options.no_preview } }, true);
  } else if (media.length === 1) {
    const m = media[0];
    const fd = new FormData();
    for (const [k, v] of Object.entries({ ...base, caption: body })) fd.set(k, String(v));
    fd.set(m.kind === 'video' ? 'video' : 'photo', new Blob([readBytes(m)], { type: m.mime }), m.filename);
    if (m.kind === 'video') fd.set('supports_streaming', 'true');
    msg = await call(creds.bot_token, m.kind === 'video' ? 'sendVideo' : 'sendPhoto', fd, true);
  } else {
    const fd = new FormData();
    fd.set('chat_id', String(chat_id));
    fd.set('disable_notification', String(silent));
    const items = media.slice(0, 10).map((m, i) => {
      fd.set(`f${i}`, new Blob([readBytes(m)], { type: m.mime }), m.filename);
      return { type: m.kind === 'video' ? 'video' : 'photo', media: `attach://f${i}`, ...(i === 0 ? { caption: body } : {}) };
    });
    fd.set('media', JSON.stringify(items));
    const msgs = await call(creds.bot_token, 'sendMediaGroup', fd, true);
    msg = msgs[0];
  }
  return { externalId: String(msg.message_id), url: linkFor(account.meta, msg) };
}

export default {
  id: 'telegram', publish,
  stats: ({ account, creds }) => call(creds.bot_token, 'getChatMemberCount', { chat_id: account.meta.chat_id }),
  manualFields: [
    { name: 'bot_token', label: 'Bot token from @BotFather', secret: true },
    { name: 'chat', label: 'Channel or group (@channelname or numeric id). Add the bot as an admin first.' },
  ],
  manualTokenHelp: 'Create a bot with @BotFather, add it to your channel as an admin with permission to post.',
  async manualConnect({ bot_token, chat }) {
    if (!bot_token || !chat) throw new Error('Give the bot token and the channel.');
    const me = await call(bot_token, 'getMe', {});
    const c = await call(bot_token, 'getChat', { chat_id: chat.startsWith('@') || /^-?\d+$/.test(chat) ? chat : `@${chat}` });
    return [{ platform: 'telegram', external_id: String(c.id), handle: c.username || c.title, display_name: c.title || c.username, credentials: { bot_token }, meta: { chat_id: c.id, username: c.username || null, bot: me.username } }];
  },
};
