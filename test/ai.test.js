import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ANTHROPIC_API_KEY = 'sk-test';
const { runSkill, aiConfig, setAiConfig, parseJsonLoose } = await import('../src/ai.js');
const { manualConnect } = await import('../src/connect.js');
const { saveBuffer } = await import('../src/media.js');
const { updateProject, ensureDefaultProject } = await import('../src/accounts.js');

await manualConnect('mock', { name: 'oldport' });
updateProject(ensureDefaultProject().id, { name: 'Old Port', voice: 'Plain, confident, no em dashes.' });

let requests = [];
let reply = () => '';
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  requests.push({ url: String(url), headers: init.headers, body });
  const text = reply(body, requests.length);
  if (String(url).includes('anthropic')) return new Response(JSON.stringify({ content: [{ type: 'text', text }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
};
test.after(() => { globalThis.fetch = realFetch; });

test('captions: grounded prompt, per-platform output, over-limit drafts get shortened', async () => {
  requests = [];
  reply = (b, n) => (n === 1 ? '```json\n{"variants": {"x": "' + 'y'.repeat(320) + '", "mock": "Short and good"}, "notes": "contrarian angle"}\n```' : 'Shortened version for X');
  const r = await runSkill('captions', { brief: 'We rebranded a logistics firm in 21 days', platforms: ['x', 'mock'] });
  assert.equal(r.variants.mock, 'Short and good');
  assert.equal(r.variants.x, 'Shortened version for X', 'second call shortened the 320-char X draft');
  const sys = requests[0].body.system;
  assert.match(sys, /Plain, confident, no em dashes/);
  assert.match(sys, /Old Port/);
  assert.match(sys, /"max_chars":280/);
  assert.equal(requests[0].headers['x-api-key'], 'sk-test');
  assert.equal(requests[0].body.model, aiConfig().model);
});

test('alt text sends the image to the model', async () => {
  requests = [];
  reply = () => 'A brand book open on a desk, the cover reads OLD PORT.';
  const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 1)]);
  const m = await saveBuffer(JPEG, 'book.jpg');
  const r = await runSkill('alt_text', { media_id: m.id });
  assert.match(r.alt, /brand book/);
  const img = requests[0].body.messages[0].content.find((c) => c.type === 'image');
  assert.equal(img.source.media_type, 'image/jpeg');
});

test('OpenAI-compatible provider (e.g. local Ollama) works without a key', async () => {
  setAiConfig({ provider: 'openai', base_url: 'http://localhost:11434/v1', model: 'llama3.1' });
  assert.equal(aiConfig().available, true);
  requests = [];
  reply = () => '{"hooks": [{"text": "We cut a rebrand to 21 days. Here is what we dropped.", "style": "number"}]}';
  const r = await runSkill('hooks', { topic: 'fast rebrands' });
  assert.equal(r.hooks.length, 1);
  assert.equal(requests[0].url, 'http://localhost:11434/v1/chat/completions');
  assert.equal(requests[0].body.messages[0].role, 'system');
  setAiConfig({ provider: 'anthropic', base_url: '', model: '' });
});

test('tolerant JSON parsing and unknown skills', async () => {
  assert.deepEqual(parseJsonLoose('Sure! {"a": 1} hope that helps'), { a: 1 });
  await assert.rejects(runSkill('nope', {}), /Unknown writing skill/);
});
