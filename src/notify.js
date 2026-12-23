import crypto from 'node:crypto';
import { getSetting, setSetting, event } from './db.js';
import { log } from './util.js';

// Optional webhook for things that need a human: failures, approvals, expiring tokens, a queue running dry,
// and Chrome "assist" posts waiting for a click. Works with Discord, Slack, ntfy.sh or any JSON endpoint.
export async function notify(kind, message, data = {}) {
  event(kind.includes('fail') || kind.includes('attention') ? 'error' : 'info', kind, message, { target_id: data.target_id, account_id: data.account_id });
  const url = process.env.PRIMETIME_WEBHOOK || getSetting('webhook_url');
  const enabled = getSetting('webhook_events', null);
  if (!url || (enabled && !enabled.includes(kind))) return false;
  const text = `primetime: ${message}`;
  let body, headers = { 'content-type': 'application/json' };
  if (/discord(app)?\.com\/api\/webhooks/.test(url)) body = JSON.stringify({ content: text.slice(0, 1900), allowed_mentions: { parse: [] } });
  else if (/hooks\.slack\.com/.test(url)) body = JSON.stringify({ text });
  else if (/ntfy\./.test(url)) { body = text; headers = { 'content-type': 'text/plain', title: 'primetime' }; }
  else {
    // Generic endpoints get an HMAC signature so the receiver can check the alert came from primetime.
    body = JSON.stringify({ event: kind, message, at: new Date().toISOString(), ...data });
    let secret = getSetting('webhook_secret', null);
    if (!secret) { secret = crypto.randomBytes(24).toString('base64url'); setSetting('webhook_secret', secret); }
    headers['x-primetime-signature'] = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
  }
  try {
    const res = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
    if (!res.ok) log('warn', `webhook answered HTTP ${res.status}`);
    return res.ok;
  } catch (e) { log('warn', `webhook failed: ${e.message}`); return false; }
}
