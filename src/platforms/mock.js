// Test driver (enabled with PRIMETIME_MOCK=1). Behaviour is steered by the post text:
// "FAIL_RETRY" → retryable error, "FAIL_HARD" → permanent error, "FAIL_AMBIGUOUS" → may-have-posted error.
import { PlatformError } from '../util.js';

export const published = [];

export default {
  id: 'mock',
  manualFields: [{ name: 'name', label: 'Name' }],
  async manualConnect({ name = 'tester' }) {
    return [{ platform: 'mock', external_id: `mock-${name}`, handle: name, display_name: name, credentials: { token: 'mock' } }];
  },
  async publish({ body, media, target }) {
    if (body.includes('FAIL_RETRY')) throw new PlatformError('mock 503', { status: 503, retryable: true });
    if (body.includes('FAIL_HARD')) throw new PlatformError('mock rejected', { status: 400 });
    if (body.includes('FAIL_AMBIGUOUS')) throw new PlatformError('mock timeout during create', { ambiguous: true });
    const externalId = `mock_${published.length + 1}`;
    published.push({ body, media: media.map((m) => m.id), target: target.id });
    return { externalId, url: `https://example.test/${externalId}` };
  },
  stats: async () => 1200,
  async metrics({ target }) {
    const h = new Date(target.published_at).getUTCHours();
    return { views: 100 + h * 10, likes: 5 + h, comments: 1, shares: 0 };
  },
};
