// OAuth Guide: live research server. No dependencies. Node 20+.
// Serves the app and POST /api/generate, which runs a research agent
// (Claude + web_search + web_fetch) and streams progress as NDJSON.
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 8080;
const KEY = (process.env.ANTHROPIC_API_KEY || '').trim();
const GKEY = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
const GMODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const GBASE = process.env.GEMINI_BASE || 'https://generativelanguage.googleapis.com';
const BASE = process.env.ANTHROPIC_BASE || 'https://api.anthropic.com';
const MODEL = process.env.MODEL || 'claude-sonnet-5-5';
const MAX_PER_IP_HOUR = Number(process.env.MAX_PER_IP_HOUR || 6);
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 3);
const CACHE_MS = 6 * 3600 * 1000;

const cache = new Map();      // normalized app -> {at, guide}
const hits = new Map();       // ip -> [timestamps]
let running = 0;

const A3 = ['internal', 'public', 'b2b'];
const ENUM = { diff: ['easy', 'moderate', 'hard'], appr: ['no', 'yes', 'varies'], act: ['agent_can_do', 'developer_must_do'], ph: ['setup', 'pre_review', 'review', 'post_approval', 'ongoing'] };

function prompt(app) {
  return `You are a research agent. A developer building an AI agent wants to connect their users' accounts for "${app}" via OAuth. Investigate and produce a guide for setting up and getting approved for an OAuth app with this provider.

HOW TO WORK
1. Search the web to find the provider's OFFICIAL developer documentation: creating an app, OAuth flow, scopes, app review/verification/approval, publishing, rate limits, and any stated review time.
2. OPEN and READ the key pages (read the URLs directly) (OAuth setup, scopes, review/verification requirements). Search snippets alone are not enough for important claims.
3. Look for what developers actually report about review time and rejections (forums, community posts). Keep those separate from official facts.
4. Test nothing. Never claim anything was tested.

RULES (these are enforced by a checker; breaking them makes your guide get rejected)
- Every factual claim should carry evidence_refs: ids of entries in your "evidence" list. Only list evidence for URLs you actually searched or fetched.
- Official facts and community-reported facts are never mixed. A review wait is "official" only if an official page states it. Community figures go in typical_wait.community_reported_figures, each with its own evidence_refs. If no source states a wait, typical_wait.value must start with "Unknown".
- Do not guess. If you could not find something, say so in not_documented. If sources disagree, put it in conflicts.
- If the provider has no OAuth app concept or a different mechanism (API keys, etc.), say so in the first not_documented entry and in each audience's difficulty_reason.
- Be concise: each string under 220 characters.

5. Search for how Composio handles this app: look for the toolkit page on docs.composio.dev or composio.dev. Say whether Composio supplies the OAuth app ("managed") or the developer must bring their own, ONLY if a Composio page you opened says so; otherwise "unknown".

When done, reply with ONLY one JSON object in a \`\`\`json fence, with this shape:
{
 "name": "official product name",
 "slug": "lowercase-hyphen",
 "composio": {"auth_mode":"managed|bring_your_own|unknown","note":"one sentence","evidence_refs":["E8"]},
 "effort": { "internal": F, "public": F, "b2b": F },   // F = {"active_setup":"a range like 1 to 3 hours, developer working time only","basis":"how you counted it","confidence":"low|medium"}; never invent a review wait here
 "audiences": { "internal": A, "public": A, "b2b": A },
   // A = {"who": "...", "difficulty":"easy|moderate|hard", "difficulty_confidence":"low|medium|high", "approval_needed":"no|yes|varies", "difficulty_reason":"...", "review_triggers":["..."], "evidence_refs":["E1"],
   //      "typical_wait": {"value":"...", "source_type":"official|community_reported|unknown", "evidence_refs":["E2"], "community_reported_figures":[{"figure":"...","evidence_refs":["E5"]}]}}
 "setup_steps": [ {"order":1,"title":"","detail":"","actor":"agent_can_do|developer_must_do","actor_reason":"required if developer_must_do: why a person must do it","applies_to":["internal","public","b2b"],"evidence_refs":["E1"]} ],   // 5 to 9 steps
 "requirements": [ {"phase":"setup|pre_review|review|post_approval|ongoing","item":"","detail":"","applies_to":["public"],"effective_date":"only if a source states one","evidence_refs":["E3"]} ],   // 5 to 10
 "scopes": [ {"name":"exact string from docs","meaning":"","sensitivity":"low|medium|high","agent_use_case":"","needs_review":"yes|no|unknown","review_note":"","evidence_refs":["E4"]} ],   // up to 10 commonly used
 "pre_approval_limits": [ {"limit":"","applies_to":["public"],"evidence_refs":[]} ],
 "review_pack": { "submission_fields":[{"field":"","detail":"","evidence_refs":[]}], "reviewer_looks_for":[{"point":"","evidence_refs":[]}] },
 "rejection_reasons": [ {"reason":"","source_type":"official|community_reported","fix":"","evidence_refs":[]} ],
 "waiting_plan": [ {"action":"","applies_to":["public"],"evidence_refs":[]} ],
 "escalation": [ {"channel":"","url":"https://... only if you saw it","use_for":"","evidence_refs":[]} ],
 "conflicts": [ {"topic":"","description":"","evidence_refs":[]} ],
 "not_documented": [ {"topic":""} ],   // at least 2 honest gaps
 "uncertain_notes": ["..."],
 "evidence": [ {"id":"E1","claim":"what this source supports","source_url":"https://...","source_type":"official|community_reported|unknown","fetched_fully":true|false} ]
}`;
}

function checkGuide(g) {
  const e = []; const need = (c, m) => { if (!c) e.push(m); };
  need(g && typeof g === 'object', 'not an object'); if (e.length) return e;
  need(g.name, 'name missing');
  for (const a of A3) {
    const x = g.audiences && g.audiences[a];
    if (!x) { e.push('audience ' + a + ' missing'); continue; }
    need(ENUM.diff.includes(x.difficulty), a + ': difficulty invalid');
    need(ENUM.appr.includes(x.approval_needed), a + ': approval_needed invalid');
    need(x.difficulty_reason, a + ': reason missing');
    need(x.typical_wait && x.typical_wait.value, a + ': wait missing');
  }
  need(Array.isArray(g.setup_steps) && g.setup_steps.length >= 3, 'fewer than 3 setup steps');
  (g.setup_steps || []).forEach((s, i) => {
    need(ENUM.act.includes(s.actor), 'step ' + (i + 1) + ': actor invalid');
    need(s.title && s.detail, 'step ' + (i + 1) + ': empty');
    if (s.actor === 'developer_must_do') need(s.actor_reason, 'step ' + (i + 1) + ': developer step needs a reason');
  });
  need(Array.isArray(g.requirements) && g.requirements.length >= 3, 'fewer than 3 requirements');
  (g.requirements || []).forEach((r, i) => need(ENUM.ph.includes(r.phase) && r.item && r.detail, 'requirement ' + (i + 1) + ': invalid'));
  need(Array.isArray(g.scopes), 'scopes missing');
  need(g.review_pack && Array.isArray(g.review_pack.submission_fields), 'review_pack missing');
  need(Array.isArray(g.rejection_reasons), 'rejection_reasons missing');
  return e;
}

const norm = u => String(u || '').replace(/#.*$/, '').replace(/\/+$/, '');
function walkRefs(o, fn) {
  if (Array.isArray(o)) o.forEach(v => walkRefs(v, fn));
  else if (o && typeof o === 'object') {
    for (const k of Object.keys(o)) {
      if (k === 'evidence_refs' && Array.isArray(o[k])) o[k] = fn(o[k]);
      else walkRefs(o[k], fn);
    }
  }
}

// Turns the model's JSON into a guide whose evidence is only what was really retrieved.
// A URL counts only if its exact address was fetched or appeared in search results.
// A matching hostname is never enough.
function finalize(raw, app, fetched0, searched0, stats) {
  const fetched = new Set([...fetched0].map(norm)), searched = new Set([...searched0].map(norm));
  const today = new Date().toISOString().slice(0, 10);
  const g = raw; const map = {}; const ev = []; g._dropped = [];
  for (const e of (g.evidence || [])) {
    const url = String(e.source_url || '');
    const n = norm(url);
    const opened = fetched.has(n), listed = searched.has(n);
    if (!(process.env.TEST_ALLOW_LOCAL === '1' ? /^https?:\/\//.test(url) : /^https:\/\//.test(url)) || (!opened && !listed)) { g._dropped.push(e.id + ' (' + url.slice(0, 60) + ')'); continue; }
    const id = 'E' + (ev.length + 1); map[e.id] = id;
    ev.push({
      id, claim: String(e.claim || ''), source_url: url,
      source_type: ['official', 'community_reported'].includes(e.source_type) ? e.source_type : 'unknown',
      retrieved_on: today,
      // "fully read" only if the backend itself saw a successful fetch of this exact page
      fetched_fully: opened && e.fetched_fully !== false,
      seen_in_search_only: !opened, tested: false,
    });
  }
  g.evidence = ev;
  walkRefs(g, refs => [...new Set(refs.map(r => map[r]).filter(Boolean))]);
  for (const a of A3) {
    const x = g.audiences && g.audiences[a]; if (!x) continue;
    const tw = x.typical_wait = x.typical_wait || { value: 'Unknown', source_type: 'unknown' };
    tw.community_reported_figures = (tw.community_reported_figures || []).filter(f => f.figure && (f.evidence_refs || []).length);
    const okRefs = (tw.evidence_refs || []).map(r => ev.find(e => e.id === r)).filter(Boolean);
    if (tw.source_type === 'official' && !okRefs.some(e => e.source_type === 'official' && e.fetched_fully)) { tw.source_type = 'unknown'; tw.value = 'Unknown: no official page that was read states this. (' + String(tw.value).slice(0, 120) + ')'; }
    if (tw.source_type === 'community_reported' && !okRefs.length) { tw.source_type = 'unknown'; tw.value = 'Unknown: ' + String(tw.value).slice(0, 140); }
    if (!['official', 'community_reported', 'unknown'].includes(tw.source_type)) tw.source_type = 'unknown';
    if (tw.source_type === 'unknown' && !/^unknown/i.test(tw.value)) tw.value = 'Unknown: ' + tw.value;
    x.review_triggers = x.review_triggers || []; x.evidence_refs = x.evidence_refs || [];
  }
  g.rejection_reasons = (g.rejection_reasons || []).map(r => ({ ...r, source_type: ['official', 'community_reported'].includes(r.source_type) ? r.source_type : 'unverified' }));
  // Composio status only if a retrieved composio page backs it
  const c = raw.composio || {}; const cEv = (c.evidence_refs || []).map(r => ev.find(e => e.id === r)).filter(Boolean).filter(e => /composio\./i.test(e.source_url));
  g.composio = (['managed', 'bring_your_own'].includes(c.auth_mode) && cEv.length)
    ? { auth_mode: c.auth_mode, note: String(c.note || '').slice(0, 220), evidence_refs: cEv.map(e => e.id), custom_app_needed_when: [] }
    : { auth_mode: 'unknown', note: 'Not established: no Composio page was read for this app. Look it up in Composio’s toolkit list.', custom_app_needed_when: [] };
  // effort: working-time ranges only, always labelled as an estimate
  g.effort = {};
  for (const a of A3) { const f = (raw.effort || {})[a]; if (f && f.active_setup) g.effort[a] = { active_setup: String(f.active_setup).slice(0, 160), basis: String(f.basis || 'Agent estimate from the steps found; not measured.').slice(0, 200), confidence: f.confidence === 'medium' ? 'medium' : 'low', source: 'agent_estimate' }; }
  g.slug = 'gen-' + String(g.slug || g.name || app).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  g.name = (g.name || app) + ' (generated)';
  g.generated = true; g.last_verified = today;
  const opened = ev.filter(e => e.fetched_fully).length;
  g.research = { mode: 'live', date: today, searches: stats.searches, pages_read: opened, official_pages: ev.filter(e => e.source_type === 'official').length, evidence_kept: ev.length, sources_dropped: g._dropped.length };
  // What was actually done, written by the server from what really happened, never by the model.
  g.attempts = [
    { action: 'Search the web and read the official documentation', status: 'completed', happened: `${stats.searches} searches. ${opened} of ${ev.length} kept sources were opened and read; ${ev.length - opened} were seen only in search results.`, evidence_refs: ev.filter(e => e.fetched_fully).slice(0, 4).map(e => e.id) },
    { action: 'Open the developer portal and create an app', status: 'requires_human', happened: 'Not attempted. The agent has no signed-in account and may not create accounts or apps on your behalf.', blocker: 'Login to the provider’s developer portal.', human_followup: 'Create the app yourself following the setup steps.' },
    { action: 'Submit the app for provider review', status: 'not_attempted', happened: 'Not done. Submitting is irreversible and belongs to the app owner.', human_followup: 'Prepare the review pack, then submit.' },
    { action: 'Test the OAuth flow end to end', status: 'not_attempted', happened: 'Nothing in this guide was tested.', human_followup: 'Run one real connection with a test account.' },
  ];
  g.confidence = {}; g.scope_categories = g.scope_categories || [];
  g.conflicts = g.conflicts || []; g.not_documented = g.not_documented || []; g.uncertain_notes = g.uncertain_notes || [];
  g.setup_steps = (g.setup_steps || []).map((s, i) => ({ ...s, order: i + 1 }));
  g.uncertain_notes.push('Source labels (official / community) are the agent’s judgement from the page, not verified by a person.');
  if (g._dropped.length) g.uncertain_notes.push(g._dropped.length + ' source(s) the agent cited were discarded because they were never retrieved.');
  delete g._dropped;
  return g;
}

// Strict check: schema rules + every claim needs a resolvable source.
function strictCheck(g) {
  const e = checkGuide(g);
  const evIds = new Set((g.evidence || []).map(x => x.id));
  if (!evIds.size) e.push('no retrievable sources: every cited URL was dropped');
  const bad = (name, arr, label) => { const miss = (arr || []).map((x, i) => (x.evidence_refs || []).some(r => evIds.has(r)) ? null : `${name}[${i + 1}] "${String(label(x)).slice(0, 50)}" has no valid evidence reference`).filter(Boolean); return miss; };
  const missSteps = bad('setup_steps', g.setup_steps, x => x.title);
  const missReq = bad('requirements', g.requirements, x => x.item);
  if (missSteps.length > (g.setup_steps || []).length / 2) e.push('over half of setup_steps lack evidence: ' + missSteps.slice(0, 2).join('; '));
  if (missReq.length > (g.requirements || []).length / 2) e.push('over half of requirements lack evidence: ' + missReq.slice(0, 2).join('; '));
  for (const a of A3) { const x = g.audiences && g.audiences[a]; if (x && !(x.evidence_refs || []).some(r => evIds.has(r))) e.push(`audiences.${a}.difficulty_reason has no valid evidence reference`); if (x && x.typical_wait && x.typical_wait.source_type !== 'unknown' && !(x.typical_wait.evidence_refs || []).some(r => evIds.has(r))) e.push(`audiences.${a}.typical_wait claims a source but cites none`); }
  for (const x of g.evidence || []) { if (x.tested) e.push('evidence ' + x.id + ' marked tested but no setup action was performed'); }
  return e;
}
async function runAgent(app, emit) {
  const fetched = new Set(), searched = new Set(); const stats = { searches: 0 };
  const messages = [{ role: 'user', content: prompt(app) }];
  const tools = [
    { type: 'web_search_20250305', name: 'web_search', max_uses: 8 },
    { type: 'web_fetch_20250910', name: 'web_fetch', max_uses: 10, max_content_tokens: 40000 },
  ];
  let finalText = '';
  for (let turn = 0; turn < 8; turn++) {
    const res = await fetch(BASE + '/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'web-fetch-2025-09-10' },
      signal: AbortSignal.timeout(300000),
      body: JSON.stringify({ model: MODEL, max_tokens: 16000, stream: true, tools, messages }),
    });
    if (!res.ok) throw new Error('Anthropic API ' + res.status + ': ' + (await res.text()).slice(0, 300));
    const blocks = []; let stop = null;
    let buf = '';
    const dec = new TextDecoder();
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const ev = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = ev.split('\n').find(l => l.startsWith('data:')); if (!line) continue;
        let d; try { d = JSON.parse(line.slice(5)); } catch { continue; }
        if (d.type === 'error') throw new Error('Anthropic stream error: ' + JSON.stringify(d.error));
        if (d.type === 'content_block_start') {
          const b = d.content_block; blocks[d.index] = b;
          if (b.type === 'text') b.text = b.text || '';
          if (b.type === 'server_tool_use') b._inp = '';
          if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) {
            b.content.forEach(r => r.url && searched.add(r.url));
            emit({ type: 'status', kind: 'found', msg: 'Found ' + b.content.length + ' results' });
          }
          if (b.type === 'web_fetch_tool_result') {
            const c = b.content;
            if (c && c.type === 'web_fetch_result' && c.url) { fetched.add(c.url); searched.add(c.url); emit({ type: 'status', kind: 'read', msg: 'Read: ' + c.url }); }
            else emit({ type: 'status', kind: 'skip', msg: 'Could not open a page (' + ((c && c.error_code) || 'error') + ')' });
          }
        } else if (d.type === 'content_block_delta') {
          const b = blocks[d.index]; if (!b) continue; const dl = d.delta;
          if (dl.type === 'text_delta') b.text += dl.text;
          else if (dl.type === 'input_json_delta') b._inp += dl.partial_json;
          else if (dl.type === 'citations_delta') (b.citations = b.citations || []).push(dl.citation);
        } else if (d.type === 'content_block_stop') {
          const b = blocks[d.index];
          if (b && b.type === 'server_tool_use') {
            try { b.input = JSON.parse(b._inp || '{}'); } catch { b.input = {}; } delete b._inp;
            if (b.name === 'web_search') { stats.searches++; emit({ type: 'status', kind: 'search', msg: 'Searching: ' + (b.input.query || '') }); }
            else emit({ type: 'status', kind: 'fetch', msg: 'Opening: ' + (b.input.url || '') });
          }
        } else if (d.type === 'message_delta') { stop = d.delta && d.delta.stop_reason; }
      }
    }
    const content = blocks.filter(Boolean);
    if (stop === 'pause_turn') { messages.push({ role: 'assistant', content }); emit({ type: 'status', kind: 'think', msg: 'Still researching…' }); continue; }
    if (stop === 'max_tokens') throw new Error('The agent ran out of room before finishing. Try again.');
    finalText = content.filter(b => b.type === 'text').map(b => b.text).join('\n');
    break;
  }
  emit({ type: 'status', kind: 'check', msg: 'Checking the draft against the rules…' });
  const m = finalText.match(/```json\s*([\s\S]*?)```/);
  let raw; try { raw = JSON.parse(m ? m[1] : finalText.slice(finalText.indexOf('{'), finalText.lastIndexOf('}') + 1)); } catch { throw new Error('The agent’s reply was not a usable guide.'); }
  const g = finalize(raw, app, fetched, searched, stats);
  const errs = strictCheck(g);
  if (errs.length) throw new Error('The draft failed our checks: ' + errs.slice(0, 5).join('; '));
  return g;
}


// ---- Gemini provider (free-tier friendly): Google Search + URL context ----
function walk(o, fn, key) {
  if (Array.isArray(o)) o.forEach(v => walk(v, fn, key));
  else if (o && typeof o === 'object') { fn(o); for (const k of Object.keys(o)) walk(o[k], fn, k); }
}
function geminiText(j) {
  if (typeof j.output_text === 'string' && j.output_text) return j.output_text;
  let out = [];
  const steps = j.steps || j.outputs || j.output || [];
  walk(steps, o => { if ((o.type === 'model_output' || o.type === 'text' || o.role === 'model') && typeof o.text === 'string') out.push(o.text); });
  if (!out.length) walk(j, o => { if (typeof o.text === 'string' && o.text.length > 200) out.push(o.text); });
  return out.join('\n');
}
// ---- Gemini path: Gemini proposes official-doc URLs, OUR SERVER fetches them, Gemini writes only from those pages.
function isPublicHttps(u) {
  if (process.env.TEST_ALLOW_LOCAL === '1') return /^https?:\/\//.test(u); // tests only
  try {
    const x = new URL(u); const h = x.hostname.toLowerCase();
    return x.protocol === 'https:' && h.includes('.') && !/^[\d.]+$/.test(h) && !h.includes(':') && !/(^|\.)(localhost|local|internal|lan|home)$/.test(h);
  } catch { return false; }
}
function htmlToText(h) {
  return String(h).replace(/<(script|style|noscript|svg|nav|footer|header)[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section)>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t\f\r]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}
async function fetchPage(u) {
  const r = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(12000), headers: { 'user-agent': 'Mozilla/5.0 (compatible; OAuthGuideBot/1.0)', accept: 'text/html,text/plain,*/*' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  if (!isPublicHttps(r.url)) throw new Error('redirected off public https');
  const ct = r.headers.get('content-type') || '';
  if (!/text\/|json|xml/.test(ct)) throw new Error('not text');
  const raw = (await r.text()).slice(0, 900000);
  const text = /html|xml/.test(ct) ? htmlToText(raw) : raw;
  return { final: r.url, text };
}
async function geminiCall(body) {
  const res = await fetch(GBASE + '/v1beta/interactions', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': GKEY },
    signal: AbortSignal.timeout(200000), body: JSON.stringify({ model: GMODEL, ...body }),
  });
  if (!res.ok) throw new Error('Gemini API ' + res.status + ': ' + (await res.text()).slice(0, 300));
  return res.json();
}
async function runGemini(app, emit) {
  const fetched = new Set(), searched = new Set(); const stats = { searches: 0 };
  const hb = setInterval(() => emit({ type: 'status', kind: 'think', msg: 'Researching…' }), 7000);
  try {
    // 1. Ask Gemini (with Google Search) which pages matter. We do not trust these as evidence yet.
    const j1 = await geminiCall({
      input: `For the app "${app}", find the exact https URLs of the pages most useful for learning how a developer creates an OAuth app with this provider and gets it approved: the official developer docs (creating an app, OAuth flow, scopes, app review/verification/publishing, any stated review time), Composio's docs page for this app if one exists (docs.composio.dev/toolkits/...), and up to 2 developer-community posts about review waits. Use Google Search to find real, current URLs. Reply with ONLY a JSON array of up to 10 URL strings, nothing else.`,
      tools: [{ type: 'google_search' }],
    });
    const qs = new Set();
    walk(j1, o => { if (Array.isArray(o.queries)) o.queries.forEach(x => qs.add(String(x))); });
    stats.searches = qs.size; qs.forEach(x => emit({ type: 'status', kind: 'search', msg: 'Searched: ' + x }));
    const t1 = geminiText(j1);
    const cand = [...new Set((t1.match(/https?:\/\/[^\s"'\\<>)\]]+/g) || []).map(u => u.replace(/[.,;]+$/, '')))].filter(isPublicHttps).slice(0, 10);
    if (!cand.length) throw new Error('The search step returned no usable page addresses for "' + app + '". Try the company website instead of the app name.');
    // 2. OUR server fetches each page. Only pages that really came back count as evidence.
    const pages = [];
    const got = await Promise.allSettled(cand.map(u => fetchPage(u).then(p => ({ u, ...p }))));
    got.forEach((g, i) => {
      if (g.status !== 'fulfilled') { emit({ type: 'status', kind: 'read', msg: 'Could not open: ' + cand[i] }); return; }
      const { u, final, text } = g.value; if (text.length < 400) { emit({ type: 'status', kind: 'read', msg: 'Page had no readable text: ' + u }); return; }
      fetched.add(u); fetched.add(final); searched.add(u); searched.add(final);
      pages.push({ url: final === u ? u : u, text: text.slice(0, 14000), truncated: text.length > 14000 });
      emit({ type: 'status', kind: 'read', msg: 'Read: ' + u });
    });
    if (!pages.length) throw new Error('None of the pages found could be opened, so nothing can be shown. Try again or use another app name.');
    emit({ type: 'status', kind: 'check', msg: 'Writing the guide from ' + pages.length + ' retrieved pages…' });
    // 3. Gemini writes the guide from ONLY those pages (no tools).
    const src = pages.map((p, i) => `[SOURCE ${i + 1}] URL: ${p.url}${p.truncated ? '\n(TRUNCATED: only the first part of this page was provided, so set fetched_fully to false for it)' : ''}\n${p.text}`).join('\n\n----\n\n');
    const j2 = await geminiCall({
      input: prompt(app) + `\n\nIMPORTANT OVERRIDE: You cannot browse or search. Use ONLY the source pages below, which our server already retrieved. Every entry in "evidence" must use the exact URL of one of these sources as source_url and nothing else. If a fact is not stated in these pages, put it in not_documented instead of guessing. Never invent URLs.\n\nSOURCE PAGES:\n\n${src}`,
    });
    const finalText = geminiText(j2);
    const m = finalText.match(/```json\s*([\s\S]*?)```/);
    let raw; try { raw = JSON.parse(m ? m[1] : finalText.slice(finalText.indexOf('{'), finalText.lastIndexOf('}') + 1)); } catch { throw new Error('The agent’s reply was not a usable guide.'); }
    const g = finalize(raw, app, fetched, searched, stats);
    const errs = strictCheck(g);
    if (errs.length) throw new Error('The draft failed our checks: ' + errs.slice(0, 4).join('; '));
    if (!g.evidence.length) throw new Error('The agent returned no sources it actually retrieved, so nothing is shown. Try again.');
    g.research.provider = 'gemini';
    return g;
  } finally { clearInterval(hb); }
}

function ipOf(req) { return (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(); }
function limited(ip) {
  const now = Date.now(); const a = (hits.get(ip) || []).filter(t => now - t < 3600e3);
  if (a.length >= MAX_PER_IP_HOUR) { hits.set(ip, a); return true; } a.push(now); hits.set(ip, a); return false;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, live: !!(KEY || GKEY) })); }
  if (url.pathname === '/api/generate' && req.method === 'POST') {
    let body = ''; for await (const c of req) { body += c; if (body.length > 4000) break; }
    let app = ''; try { app = String(JSON.parse(body).app || '').trim(); } catch {}
    res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    const emit = o => res.write(JSON.stringify(o) + '\n');
    try {
      if (!KEY && !GKEY) throw new Error('This server has no GEMINI_API_KEY or ANTHROPIC_API_KEY set.');
      if (!app || app.length > 80 || /[<>{}\n]/.test(app)) throw new Error('Enter an app name or its website (under 80 characters).');
      const key = app.toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/\/.*$/, '');
      const c = cache.get(key);
      if (c && Date.now() - c.at < CACHE_MS) { emit({ type: 'status', kind: 'cache', msg: 'Reusing a recent research run for this app' }); emit({ type: 'guide', guide: c.guide }); return res.end(); }
      if (limited(ipOf(req))) throw new Error('Too many guides requested from this address. Try again in an hour.');
      if (running >= MAX_CONCURRENT) throw new Error('The agent is busy. Try again in a minute.');
      running++;
      try {
        emit({ type: 'status', kind: 'start', msg: 'Starting research on ' + app });
        const g = GKEY ? await runGemini(app, emit) : await runAgent(app, emit);
        cache.set(key, { at: Date.now(), guide: g });
        emit({ type: 'guide', guide: g });
      } finally { running--; }
    } catch (e) { emit({ type: 'error', msg: String(e.message || e).slice(0, 400) }); }
    return res.end();
  }
  let p = url.pathname === '/' ? '/index.html' : url.pathname;
  const f = path.join(__dirname, 'public', path.normalize(p).replace(/^(\.\.[\/\\])+/, ''));
  if (!f.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }
  fs.readFile(f, (err, data) => { if (err) { res.writeHead(404); return res.end('Not found'); } res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' }); res.end(data); });
});
if (require.main === module) server.listen(PORT, () => console.log('listening on ' + PORT + ((KEY || GKEY) ? (GKEY ? ' [gemini]' : ' [anthropic]') : ' (NO API KEY: live research disabled)')));
module.exports = { checkGuide, strictCheck, finalize, server, norm };
