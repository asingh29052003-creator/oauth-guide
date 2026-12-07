// Run with: npm test   (no API key or network needed: model calls are mocked)
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { spawn } = require('node:child_process');
const path = require('path');

const A3 = ['internal', 'public', 'b2b'];
const URL_OK = 'https://developers.example.com/oauth';
function fixture(over = {}) {
  const g = {
    name: 'Example', slug: 'example',
    audiences: Object.fromEntries(A3.map(a => [a, { who: 'w', difficulty: 'moderate', difficulty_confidence: 'low', approval_needed: 'varies', difficulty_reason: 'r', review_triggers: [], evidence_refs: ['E1'], typical_wait: { value: 'Typically 10 days', source_type: 'official', evidence_refs: ['E1'], community_reported_figures: [] } }])),
    composio: { auth_mode: 'managed', note: 'n', evidence_refs: ['E1'] },
    setup_steps: [1, 2, 3, 4].map(i => ({ title: 's' + i, detail: 'd', actor: i === 1 ? 'developer_must_do' : 'agent_can_do', actor_reason: i === 1 ? 'login' : '', applies_to: ['public'], evidence_refs: ['E1'] })),
    requirements: [1, 2, 3].map(i => ({ phase: 'setup', item: 'i' + i, detail: 'd', applies_to: ['public'], evidence_refs: ['E1'] })),
    scopes: [], pre_approval_limits: [], review_pack: { submission_fields: [{ field: 'f', detail: 'd' }], reviewer_looks_for: [] },
    rejection_reasons: [], waiting_plan: [], escalation: [], conflicts: [], not_documented: [{ topic: 't' }, { topic: 'u' }], uncertain_notes: [],
    evidence: [{ id: 'E1', claim: 'c', source_url: URL_OK, source_type: 'official', fetched_fully: true }],
    ...over,
  };
  return g;
}
const stats = { searches: 2 };
let lib;
test.before(() => { process.env.MAX_PER_IP_HOUR = '2'; lib = require('../server.js'); });

test('schema: valid guide passes, thin guide fails', () => {
  assert.deepStrictEqual(lib.checkGuide(fixture()), []);
  assert.ok(lib.checkGuide(fixture({ setup_steps: [] })).some(e => /fewer than 3 setup steps/.test(e)));
});
test('invalid evidence reference is removed, and the claim is then reported as unsupported', () => {
  const g = lib.finalize(fixture({ setup_steps: fixture().setup_steps.map(s => ({ ...s, evidence_refs: ['E99'] })) }), 'Example', new Set([URL_OK]), new Set(), stats);
  const errs = lib.strictCheck(g);
  assert.ok(errs.some(e => /setup_steps/.test(e)), errs.join('|'));
});
test('evidence URL that was never retrieved is dropped', () => {
  const g = lib.finalize(fixture(), 'Example', new Set(), new Set(), stats);
  assert.strictEqual(g.evidence.length, 0);
  assert.ok(lib.strictCheck(g).some(e => /no retrievable sources/.test(e)));
});
test('hostname match alone is not proof a page was read', () => {
  const g = lib.finalize(fixture(), 'Example', new Set(['https://developers.example.com/other-page']), new Set(), stats);
  assert.strictEqual(g.evidence.length, 0);
});
test('source seen only in search results is kept but never marked fully read', () => {
  const g = lib.finalize(fixture(), 'Example', new Set(), new Set([URL_OK]), stats);
  assert.strictEqual(g.evidence.length, 1);
  assert.strictEqual(g.evidence[0].fetched_fully, false);
  assert.strictEqual(g.evidence[0].seen_in_search_only, true);
});
test('official wait without an official page that was read becomes Unknown', () => {
  const g = lib.finalize(fixture(), 'Example', new Set(), new Set([URL_OK]), stats);
  for (const a of A3) { assert.strictEqual(g.audiences[a].typical_wait.source_type, 'unknown'); assert.match(g.audiences[a].typical_wait.value, /^Unknown/); }
});
test('official wait backed by an opened official page is kept', () => {
  const g = lib.finalize(fixture(), 'Example', new Set([URL_OK]), new Set(), stats);
  assert.strictEqual(g.audiences.public.typical_wait.source_type, 'official');
});
test('evidence is never marked tested, and the attempts list does not claim a created app', () => {
  const g = lib.finalize(fixture({ evidence: [{ id: 'E1', claim: 'c', source_url: URL_OK, source_type: 'official', fetched_fully: true, tested: true }] }), 'Example', new Set([URL_OK]), new Set(), stats);
  assert.ok(g.evidence.every(e => e.tested === false));
  assert.ok(g.attempts.some(a => a.status === 'requires_human'));
  assert.ok(!g.attempts.some(a => /created|approved/i.test(a.happened)));
});
test('composio status needs a retrieved composio page', () => {
  const g = lib.finalize(fixture(), 'Example', new Set([URL_OK]), new Set(), stats);
  assert.strictEqual(g.composio.auth_mode, 'unknown');
});
test('unsupported timeline claims a source but cites none: rejected with the field named', () => {
  const g = fixture(); g.audiences.public.typical_wait.evidence_refs = [];
  const f = lib.finalize(g, 'Example', new Set([URL_OK]), new Set(), stats);
  f.audiences.public.typical_wait = { value: 'About 5 days', source_type: 'community_reported', evidence_refs: [] };
  assert.ok(lib.strictCheck(f).some(e => /audiences\.public\.typical_wait/.test(e)));
});

// ---- API tests with a mock Gemini server ----
function mockGemini(handler) {
  return new Promise(res => { const s = http.createServer(handler); s.listen(0, () => res(s)); });
}
function geminiReply(guide) {
  return JSON.stringify({ steps: [
    { type: 'google_search_call', arguments: { queries: ['example oauth'] } },
    { type: 'url_context_result', url: URL_OK, status: 'success' },
    { type: 'model_output', content: [{ type: 'text', text: '```json\n' + JSON.stringify(guide) + '\n```' }] }] });
}
async function post(port, app) {
  const r = await fetch(`http://localhost:${port}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ app }) });
  return (await r.text()).trim().split('\n').map(l => JSON.parse(l));
}
function startServer(env, port) {
  return new Promise((resolve, reject) => {
    const cp = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, ANTHROPIC_API_KEY: '', GEMINI_API_KEY: '', PORT: String(port), ...env } });
    cp.stdout.on('data', d => { if (/listening/.test(String(d))) resolve(cp); });
    cp.on('error', reject);
  });
}

test('health reports live research disabled without a key; generation returns a readable error', async () => {
  const cp = await startServer({}, 18101);
  try {
    const h = await (await fetch('http://localhost:18101/api/health')).json();
    assert.strictEqual(h.live, false);
    const out = await post(18101, 'Example');
    assert.strictEqual(out.at(-1).type, 'error');
    assert.match(out.at(-1).msg, /no GEMINI_API_KEY/);
    assert.ok(!out.some(m => m.type === 'guide'), 'no fake guide');
  } finally { cp.kill(); }
});
test('generation with a mocked Gemini returns a validated, evidence-backed guide', async () => {
  const mock = await mockGemini((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(geminiReply(fixture())); }); });
  const cp = await startServer({ GEMINI_API_KEY: 'x', GEMINI_BASE: `http://localhost:${mock.address().port}`, MAX_PER_IP_HOUR: '2' }, 18102);
  try {
    const h = await (await fetch('http://localhost:18102/api/health')).json(); assert.strictEqual(h.live, true);
    const out = await post(18102, 'Example');
    const guide = out.find(m => m.type === 'guide').guide;
    assert.ok(guide.evidence.length === 1 && guide.evidence[0].fetched_fully === true);
    assert.ok(out.some(m => m.kind === 'search'));
    // rate limit: 2 per hour per address; the first call above used one, same app is cached so use new names
    await post(18102, 'Example Two');
    const third = await post(18102, 'Example Three');
    assert.match(third.at(-1).msg, /Too many/);
  } finally { cp.kill(); mock.close(); }
});
test('model API failure is reported as an error, never as a working guide', async () => {
  const mock = await mockGemini((req, res) => { req.resume(); req.on('end', () => { res.writeHead(500); res.end('boom'); }); });
  const cp = await startServer({ GEMINI_API_KEY: 'x', GEMINI_BASE: `http://localhost:${mock.address().port}` }, 18103);
  try {
    const out = await post(18103, 'Example');
    assert.strictEqual(out.at(-1).type, 'error'); assert.ok(!out.some(m => m.type === 'guide'));
  } finally { cp.kill(); mock.close(); }
});
test('a guide whose sources were all invented is rejected', async () => {
  const bad = fixture({ evidence: [{ id: 'E1', claim: 'c', source_url: 'https://invented.example.org/x', source_type: 'official', fetched_fully: true }] });
  const mock = await mockGemini((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(geminiReply(bad)); }); });
  const cp = await startServer({ GEMINI_API_KEY: 'x', GEMINI_BASE: `http://localhost:${mock.address().port}` }, 18104);
  try {
    const out = await post(18104, 'Example');
    assert.ok(!out.some(m => m.type === 'guide')); assert.strictEqual(out.at(-1).type, 'error');
  } finally { cp.kill(); mock.close(); }
});
