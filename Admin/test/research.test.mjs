import assert from 'node:assert/strict';
import { test } from 'node:test';
import { researchInput, phoneKey, domainOf } from '../server/research/input.mjs';
import { anchorsFor, matchSource } from '../server/research/anchors.mjs';
import { gradeFacts, quoteFound, excerpt } from '../server/research/facts.mjs';
import { searchPlan } from '../server/research/queries.mjs';
import { isPublicAddress, readPage, safeFetch } from '../server/research/net.mjs';
import { rankModels, gemini } from '../server/research/providers.mjs';
import { factsFromChecks } from '../server/research/checks.mjs';
import { advance, busyWait, newRun, servicesFrom } from '../server/research/pipeline.mjs';
import { researchService } from '../server/research/service.mjs';
import { onePagerHtml, summaryHtml, fileNames } from '../server/research/templates.mjs';
import { findBrowser, renderPdfs } from '../server/research/pdf.mjs';
import { sampleRun } from '../server/research/sample.mjs';
import { standinFetch, standinLookup } from './research-standin.mjs';
import { extractContacts, readNoteByCode, readPrompt } from '../server/research/prompt.mjs';

/**
 * The Details page's research: the form's checks, matching pages to the
 * business, the quote check that catches invented facts, the rules that
 * keep personal matters out, and a whole run against stand-ins for Gemini,
 * Tavily and SerpApi (test/research-standin.mjs). No real service is called.
 */

const input = (extra = {}) => researchInput({ business: 'Sunrise Clinic (test)', city: 'Testpur', phones: '90000 11111', industry: 'hospital', ...extra });

test('the form: phones, emails, website and pincode are cleaned; bad values name their field', () => {
  const value = researchInput({ business: ' Debayan Hospital ', city: 'Kolkata', phones: '+91 94330-81123, 87774 80739, 9433081123', emails: 'Info@Example.com', website: 'www.example.com/about', address: 'Kashipur, Kolkata 700135' });
  assert.deepEqual(value.phones, ['94330 81123', '87774 80739']);
  assert.deepEqual(value.emails, ['info@example.com']);
  assert.equal(value.website, 'https://www.example.com/about');
  assert.equal(value.pincode, '700135');
  assert.equal(domainOf(value.website), 'example.com');
  assert.equal(phoneKey('033 2440 1234'), '3324401234');
  assert.equal(phoneKey('2440 1234'), '24401234');
  assert.throws(() => researchInput({ business: 'X', city: 'Y', phones: 'call me' }), (error) => error.extra?.field === 'phones');
  assert.throws(() => researchInput({ business: 'X', city: 'Y', emails: 'nope' }), (error) => error.extra?.field === 'emails');
  assert.throws(() => researchInput({ business: 'X' }), (error) => error.extra?.field === 'city');
  assert.throws(() => researchInput({ city: 'Y' }), (error) => error.extra?.field === 'business');
});

test('the one box: phones, emails, website, links and pincode are read by code from free text', () => {
  const found = extractContacts(
    'Debayan Hospital, Kashipur, Kolkata 700135. Director Netai Kr. Deb, 94330 81123 / 87774 80739, debayanhospital@gmail.com, facebook.com/debayanhospital, www.debayanhospitals.com. Pvt.Ltd., 60 beds, asking ₹13 crore (2026 - 2027). Landline: 2440 1234. Old office 033 2440 5678',
  );
  assert.deepEqual(found.phones, ['94330 81123', '87774 80739', '2440 1234', '033 2440 5678']);
  assert.deepEqual(found.emails, ['debayanhospital@gmail.com']);
  assert.equal(found.website, 'https://www.debayanhospitals.com/');
  assert.deepEqual(found.links, ['https://facebook.com/debayanhospital']);
  assert.equal(found.pincode, '700135');
  assert.deepEqual(extractContacts('Call 9433081123 9777480739 today').phones, ['94330 81123', '97774 80739'], 'two numbers written one after the other');
  assert.deepEqual(extractContacts('Open 2019 - 2026, 20 beds').phones, [], 'years and counts are not phone numbers');
});

test('the one box: a note becomes the research input, and a note without a business says so', async () => {
  const runs = new Map();
  let saved = { geminiKey: 'gemini-test-key-123', tavilyKey: 'tavily-test-key-123' };
  const service = researchService({
    store: { list: () => [...runs.values()], get: (id) => runs.get(id) ?? null, put: (run) => runs.set(run.id, run), remove: (id) => runs.delete(id), lease: () => true, release: () => {} },
    settings: { get: () => saved, set: (patch) => (saved = { ...saved, ...patch }) },
    mode: 'hosted',
    fetchImpl: standinFetch,
    lookup: standinLookup,
  });
  try {
    const note = 'Sunrise Clinic (test), Testpur. Dr. Test Person, Director. 90000 11111, sunrise@clinic.example';
    const run = await service.create({ prompt: note, depth: 'thorough' }, { id: 'u1', name: 'Tester' });
    assert.equal(run.input.business, 'Sunrise Clinic (test)');
    assert.equal(run.input.city, 'Testpur');
    assert.match(run.input.person, /Test Person/);
    assert.equal(run.input.role, 'Director');
    assert.deepEqual(run.input.phones, ['90000 11111']);
    assert.deepEqual(run.input.emails, ['sunrise@clinic.example']);
    assert.equal(run.input.industry, 'hospital');
    assert.equal(run.input.depth, 'thorough');
    assert.equal(run.input.prompt, note, 'what was typed is kept, to show and to look up again');
    assert.ok(run.input.notes.includes('Dr. Test Person'), 'the whole note goes to the research as notes');
    await assert.rejects(service.create({ prompt: 'they are on 90000 11111' }, null), (error) => error.extra?.field === 'prompt' && /which business/.test(error.message));
    await assert.rejects(service.create({ prompt: '   ' }, null), (error) => error.extra?.field === 'prompt');
  } finally {
    service.close();
  }
});

test('pages are matched to the business by phone, email or website first, the name only after', () => {
  const anchors = anchorsFor(input({ emails: 'sunrise@clinic.example', website: 'clinic.example' }));
  assert.equal(matchSource({ url: 'https://x.example/a', text: 'Call 9000011111 now' }, anchors).identity, 'strong');
  assert.equal(matchSource({ url: 'https://x.example/b', text: 'Write to sunrise@clinic.example' }, anchors).identity, 'strong');
  assert.equal(matchSource({ url: 'https://www.clinic.example/about', text: 'About us' }, anchors).identity, 'strong');
  assert.equal(matchSource({ url: 'https://x.example/c', title: 'Sunrise Clinic Testpur', text: 'A clinic' }, anchors).identity, 'name');
  assert.equal(matchSource({ url: 'https://x.example/d', text: 'Sunrise Clinic, Othertown' }, anchors).identity, 'weak');
  assert.equal(matchSource({ url: 'https://x.example/e', text: 'Nothing to do with it' }, anchors).identity, 'none');
});

test('a quote counts only if it is really on the page', () => {
  const page = 'Sunrise Clinic has 20 beds and 1 operation theatre. It is open 24 hours, all week.';
  assert.ok(quoteFound('20 beds and 1 operation theatre', page));
  assert.ok(quoteFound('“Sunrise  Clinic has 20 beds”', page));
  assert.ok(quoteFound('Sunrise Clinic has 20 beds … open 24 hours', page));
  assert.ok(!quoteFound('Sunrise Clinic has 200 beds', page));
  assert.ok(!quoteFound('open 24 hours … Sunrise Clinic has 20 beds', page), 'joined parts must be in order');
});

test('grading: invented quotes are left out, personal matters are kept out, a sale is never for the client', () => {
  const sources = [
    { id: 'S1', url: 'https://a.example', excerpt: 'Sunrise Clinic has 20 beds. The owner’s wife runs the pharmacy. The building is for sale at ₹4 crore.', match: { identity: 'strong', hits: [] } },
    { id: 'S2', url: 'https://b.example', excerpt: 'Sunrise Clinic has a lab.', match: { identity: 'weak', hits: [] } },
  ];
  const facts = gradeFacts(
    [
      { section: 'business', label: 'Beds', text: 'It has 20 beds.', quote: 'Sunrise Clinic has 20 beds', sourceId: 'S1', identity: 'strong', shareable: true },
      { section: 'business', label: 'Helipad', text: 'It has a helipad.', quote: 'a helipad on the roof', sourceId: 'S1', identity: 'strong', shareable: true },
      { section: 'person', label: 'Family', text: 'The owner’s wife runs the pharmacy.', quote: 'The owner’s wife runs the pharmacy', sourceId: 'S1', identity: 'strong', shareable: false },
      { section: 'business', label: 'Sale', text: 'The building is for sale at ₹4 crore.', quote: 'The building is for sale at ₹4 crore', sourceId: 'S1', identity: 'strong', shareable: true },
      { section: 'business', label: 'Lab', text: 'It has a lab.', quote: 'Sunrise Clinic has a lab', sourceId: 'S2', identity: 'unsure', shareable: true },
    ],
    sources,
  );
  const by = (label) => facts.find((fact) => fact.label === label);
  assert.equal(by('Beds').confidence, 'confirmed');
  assert.equal(by('Beds').include, true);
  assert.equal(by('Helipad').confidence, 'unverified');
  assert.equal(by('Helipad').include, false);
  assert.equal(by('Family').include, false);
  assert.equal(by('Family').flag, 'personal');
  assert.equal(by('Sale').shareable, false);
  assert.equal(by('Lab').confidence, 'doubtful');
  assert.equal(by('Lab').include, false);
});

test('the search plan looks up every phone number and email on its own', () => {
  const plan = searchPlan(input({ phones: '94330 81123, 87774 80739', emails: 'a@b.example', person: 'Test Person' }));
  const queries = plan.map((item) => item.q);
  assert.ok(queries.includes('"94330 81123"') && queries.includes('"9433081123"') && queries.includes('"87774 80739"'));
  assert.ok(queries.includes('"a@b.example"'));
  assert.ok(queries.some((q) => q.includes('Swasthya Sathi')), 'a hospital gets its industry searches');
  assert.ok(plan.length <= 13);
  assert.ok(searchPlan(input({ depth: 'thorough', person: 'Test Person' })).length > plan.length);
});

test('the page reader refuses private addresses and reads what a page says about itself', async () => {
  assert.equal(isPublicAddress('8.8.8.8'), true);
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.20.0.1', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1', '::ffff:127.0.0.1']) assert.equal(isPublicAddress(ip), false, ip);
  await assert.rejects(safeFetch('http://localhost/'), (error) => error.code === 'private');
  await assert.rejects(safeFetch('http://127.0.0.1/'), (error) => error.code === 'private');
  await assert.rejects(safeFetch('http://localhost:4310/'), (error) => error.code === 'invalid', 'other ports are refused too');
  await assert.rejects(safeFetch('http://169.254.169.254/latest/meta-data'), (error) => error.code === 'private');
  await assert.rejects(safeFetch('https://inside.example/', { lookup: async () => [{ address: '10.0.0.5' }] }), (error) => error.code === 'private');
  const page = readPage('<html><head><title>Clinic &amp; Co</title><meta name="viewport" content="width=device-width"><meta name="generator" content="Wix.com Website Builder"></head><body><a href="tel:+919000011111">Call</a> <a href="https://www.facebook.com/clinic">FB</a><p>© 2021 Clinic</p></body></html>', 'https://clinic.example/');
  assert.equal(page.title, 'Clinic & Co');
  assert.equal(page.builder, 'Wix');
  assert.equal(page.viewport, true);
  assert.deepEqual(page.tel, ['+919000011111']);
  assert.equal(page.socials.facebook, 'https://www.facebook.com/clinic');
  assert.deepEqual(page.copyrightYears, [2021]);
});

test('Gemini: the best free flash model is chosen, and a model without free allowance is skipped', async () => {
  assert.deepEqual(rankModels(['models/gemini-2.5-flash', 'models/gemini-3.6-flash', 'models/gemini-3.6-flash-lite', 'models/gemini-3.6-flash-image', 'models/gemini-4-pro', 'models/gemini-3.8-flash-preview']), ['gemini-3.6-flash', 'gemini-3.6-flash-lite', 'gemini-2.5-flash', 'gemini-3.8-flash-preview']);
  // Each Flash is followed by its Lite (another model, with its own capacity); dated copies and “latest” names come last.
  assert.deepEqual(rankModels(['gemini-3.8-flash-001', 'gemini-flash-latest', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.8-flash-lite']), ['gemini-3.8-flash', 'gemini-3.8-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash-001', 'gemini-flash-latest']);
  let calls = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/models?pageSize=1000')) return new Response(JSON.stringify({ models: [{ name: 'models/gemini-3.6-flash', supportedGenerationMethods: ['generateContent'] }, { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }] }));
    calls++;
    if (String(url).includes('gemini-3.6-flash')) return new Response(JSON.stringify({ error: { code: 429, message: 'Quota exceeded … limit: 0, model: gemini-3.6-flash', status: 'RESOURCE_EXHAUSTED' } }), { status: 429 });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] }, finishReason: 'STOP' }] }));
  };
  const result = await gemini({ key: 'test-key-123456', fetchImpl }).generate({ prompt: 'hi', schema: { type: 'object', properties: { ok: { type: 'boolean' } } } });
  assert.equal(result.model, 'gemini-2.5-flash');
  assert.deepEqual(result.data, { ok: true });
  assert.equal(calls, 2);
});

test('code checks become confirmed facts: a lapsed domain, Gmail only, unanswered reviews', () => {
  const facts = factsFromChecks(
    {
      domain: { domain: 'clinic.example', registered: false, url: 'https://rdap.org/domain/clinic.example' },
      email: { freeOnly: true, list: [{ address: 'clinic@gmail.com', domain: 'gmail.com', free: true }] },
      maps: { found: true, listing: { title: 'Clinic', rating: 3.9, reviews: 56, website: '', phone: '+91 90000 11111', address: 'Road', url: 'https://maps.example' }, reviews: { read: 10, replied: 1, negative: 4, fiveStar: 4, fiveStarOneReview: 3 } },
    },
    input(),
  );
  const texts = facts.map((fact) => fact.text).join('\n');
  assert.match(texts, /clinic\.example is no longer registered/);
  assert.match(texts, /no address on the business’s own domain/);
  assert.match(texts, /3\.9★ from 56 reviews; no website linked/);
  assert.match(texts, /1 of the 10 newest Google reviews have a reply/);
  assert.match(texts, /3 of the 4 newest five-star ratings come from accounts with a single review/);
  assert.ok(facts.every((fact) => fact.confidence === 'confirmed' && fact.verified));
  assert.equal(facts.find((fact) => /five-star/.test(fact.text)).shareable, false);
});

test('a whole run with stand-in services: research, review, then both documents', async () => {
  const env = { ...servicesFrom({ geminiKey: 'gemini-test-key', tavilyKey: 'tavily-test-key', serpapiKey: 'serpapi-test-key' }, { fetchImpl: standinFetch }), lookup: standinLookup, resolver: { resolveNs: async () => [], resolveMx: async () => [] } };
  const run = newRun(input({ person: 'Dr. Test Person', role: 'Director' }), { id: 'u1', name: 'Tester' });
  for (let step = 0; step < 60 && run.status === 'running'; step++) {
    run.notBefore = null;
    await advance(run, env);
  }
  assert.equal(run.status, 'review', run.error || run.log.at(-1)?.text);
  assert.equal(run.checks.maps.found, true);
  assert.equal(run.checks.maps.matchedBy, 'phone', 'the listing with the same phone is chosen, not the namesake');
  assert.ok(run.sources.some((source) => source.url.includes('directory.example') && source.match.identity === 'strong'));
  const helipad = run.facts.find((fact) => /helipad/.test(fact.text));
  assert.equal(helipad.confidence, 'unverified');
  assert.equal(helipad.include, false);
  assert.ok(run.facts.some((fact) => /20 beds/.test(fact.text) && fact.confidence === 'confirmed' && fact.include));
  assert.ok(!run.facts.some((fact) => /Othertown/.test(fact.text) && fact.include), 'the namesake in another town is never used');
  assert.ok(run.facts.some((fact) => fact.origin === 'check' && /reply from the business/.test(fact.text)));
  assert.ok(run.sources.every((source) => !('excerpt' in source)), 'page texts are dropped after grading');

  run.status = 'writing';
  run.stage = 'write-summary';
  for (let step = 0; step < 6 && run.status === 'writing'; step++) {
    run.notBefore = null;
    await advance(run, env);
  }
  assert.equal(run.status, 'ready', run.error);
  assert.ok(run.documents.summary.sections.length > 0);
  assert.equal(run.documents.summary.offers[0].price, '₹25,000–40,000', 'prices come from the studio’s offers, not the AI');
  assert.ok(run.documents.onepager.issues.length > 0);
  const summary = summaryHtml({ input: run.input, doc: run.documents.summary, date: run.documents.date });
  assert.match(summary, /Sunrise Clinic \(test\): the lead and the pitch/);
  assert.match(summary, /Content-Security-Policy/);
  assert.doesNotMatch(summary, /<script/i);
  assert.match(onePagerHtml({ input: run.input, doc: run.documents.onepager, date: run.documents.date }), /What patients see when they look you up online/);
});

test('a free limit makes the run wait, not fail; a bad key stops it with a clear message', async () => {
  const limited = async (url) => (String(url).includes('/models?') ? new Response(JSON.stringify({ models: [{ name: 'models/gemini-3.6-flash', supportedGenerationMethods: ['generateContent'] }] })) : new Response(JSON.stringify({ error: { code: 429, message: 'Resource exhausted', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '31s' }] } }), { status: 429 }));
  const run = newRun(input(), null);
  Object.assign(run, { stage: 'extract', sources: [{ id: 'S1', url: 'https://a.example', title: 'A', excerpt: 'Sunrise Clinic has 20 beds.', match: { identity: 'strong', hits: [] } }], batches: [['S1']] });
  await advance(run, { ...servicesFrom({ geminiKey: 'gemini-test-key', tavilyKey: 't' }, { fetchImpl: limited }) });
  assert.equal(run.status, 'waiting');
  assert.ok(Date.parse(run.notBefore) - Date.now() > 25_000);
  const badKey = async () => new Response(JSON.stringify({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.' } }), { status: 400 });
  const other = newRun(input(), null);
  Object.assign(other, { stage: 'extract', sources: run.sources, batches: [['S1']] });
  await advance(other, { ...servicesFrom({ geminiKey: 'gemini-test-key', geminiModel: 'gemini-3.6-flash' }, { fetchImpl: badKey }) });
  assert.equal(other.status, 'failed');
  assert.match(other.error, /doesn’t accept this Gemini API key/);
});

/* Gemini's answers when it can't take a request: overloaded (503, Google shedding free-plan load) and a per-minute limit. */
const geminiList = (...names) => new Response(JSON.stringify({ models: names.map((name) => ({ name: `models/${name}`, supportedGenerationMethods: ['generateContent'] })) }));
const overloaded = () => new Response(JSON.stringify({ error: { code: 503, message: 'The model is overloaded. Please try again later.', status: 'UNAVAILABLE' } }), { status: 503 });
const perMinute = () => new Response(JSON.stringify({ error: { code: 429, message: 'Resource exhausted', status: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '20s' }] } }), { status: 429 });
const answer = (value) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] }, finishReason: 'STOP' }] }));
const modelOf = (url) => /models\/([^:/?]+):generateContent/.exec(String(url))?.[1] ?? '';
const OK_SCHEMA = { type: 'object', properties: { ok: { type: 'boolean' } } };

test('Gemini: an overloaded model (503) or one at its per-minute limit hands the request to the next, and rests a few minutes', async () => {
  const asked = [];
  const fetchImpl = async (url) => {
    if (String(url).includes('/models?')) return geminiList('gemini-7.2-flash', 'gemini-7.0-flash', 'gemini-7.2-flash-lite');
    asked.push(modelOf(url));
    if (modelOf(url) === 'gemini-7.2-flash') return overloaded();
    if (modelOf(url) === 'gemini-7.2-flash-lite') return perMinute();
    return answer({ ok: true });
  };
  const first = await gemini({ key: 'test-key-123456', fetchImpl }).generate({ prompt: 'hi', schema: OK_SCHEMA });
  assert.equal(first.model, 'gemini-7.0-flash');
  assert.deepEqual(first.data, { ok: true });
  assert.deepEqual(asked, ['gemini-7.2-flash', 'gemini-7.2-flash-lite', 'gemini-7.0-flash']);
  assert.deepEqual(first.skipped, [{ model: 'gemini-7.2-flash', why: 'is overloaded (503)' }, { model: 'gemini-7.2-flash-lite', why: 'is at its free per-minute limit' }]);
  asked.length = 0;
  await gemini({ key: 'test-key-123456', fetchImpl }).generate({ prompt: 'hi', schema: OK_SCHEMA });
  assert.deepEqual(asked, ['gemini-7.0-flash'], 'while the others rest, the next request starts with the model that answered');
});

test('Gemini: when every model is overloaded the error names them; a model chosen in Settings is asked first, then the others', async () => {
  const fetchImpl = async (url) => (String(url).includes('/models?') ? geminiList('gemini-6.0-flash', 'gemini-6.0-flash-lite') : overloaded());
  await assert.rejects(gemini({ key: 'test-key-123456', fetchImpl }).generate({ prompt: 'hi' }), (error) => error.code === 'busy' && error.retryAfterMs === 20_000 && error.untried === 0 && /gemini-6\.0-flash is overloaded \(503\) and gemini-6\.0-flash-lite is overloaded \(503\)/.test(error.message));
  const asked = [];
  const chosen = async (url) => {
    if (String(url).includes('/models?')) return geminiList('gemini-6.2-flash', 'gemini-6.2-flash-lite');
    asked.push(modelOf(url));
    return ['gemini-6.5-flash', 'gemini-6.7-flash'].includes(modelOf(url)) ? overloaded() : answer({ ok: true });
  };
  const result = await gemini({ key: 'test-key-123456', model: 'gemini-6.5-flash', fetchImpl: chosen }).generate({ prompt: 'hi', schema: OK_SCHEMA });
  assert.deepEqual(asked, ['gemini-6.5-flash', 'gemini-6.2-flash']);
  assert.equal(result.model, 'gemini-6.2-flash');
  // The key test in Settings says which model answered, and why the chosen one didn't.
  const tested = await gemini({ key: 'test-key-123456', model: 'gemini-6.7-flash', fetchImpl: chosen }).test();
  assert.deepEqual(tested, { model: 'gemini-6.2-flash', skipped: [{ model: 'gemini-6.7-flash', why: 'is overloaded (503)' }] });
});

/* Every way one model can fail a request; each time the next model is asked, and answers. */
const hang = (init) =>
  new Promise((resolve, reject) => {
    // A real request's open connection keeps Node running while it waits; this timer stands in for it.
    const open = setTimeout(() => {}, 60_000);
    init.signal.addEventListener('abort', () => (clearTimeout(open), reject(init.signal.reason)), { once: true });
  });
const geminiError = (status, message, extra = {}) => new Response(JSON.stringify({ error: { code: status, message, ...extra } }), { status });
const said = (text, finishReason = 'STOP') => new Response(JSON.stringify({ candidates: [{ content: { parts: text === null ? [] : [{ text }] }, finishReason }] }));
const FAILURES = {
  'overloaded (503)': () => overloaded(),
  'a fault on Google’s side (500)': () => geminiError(500, 'Internal error encountered.', { status: 'INTERNAL' }),
  'its per-minute limit (429)': () => perMinute(),
  'today’s allowance used up (429)': () => geminiError(429, 'You exceeded your current quota.', { status: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '20' }] }] }),
  'no free allowance (429, limit 0)': () => geminiError(429, 'Quota exceeded for metric: generate_content_free_tier_requests, limit: 0', { status: 'RESOURCE_EXHAUSTED' }),
  'a retired model (404)': () => geminiError(404, 'models/gemini-x is not found for API version v1beta.', { status: 'NOT_FOUND' }),
  'a model not on the free tier (403)': () => geminiError(403, 'This model is not available on the free tier.', { status: 'PERMISSION_DENIED' }),
  'a request one model refuses (400)': () => geminiError(400, 'Invalid JSON payload received. Unknown name "responseSchema".', { status: 'INVALID_ARGUMENT' }),
  'no answer in time': (init) => hang(init),
  'a dropped connection': () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })),
  'a blocked request': () => new Response(JSON.stringify({ promptFeedback: { blockReason: 'OTHER' } })),
  'an answer stopped for safety': () => said('{"ok"', 'SAFETY'),
  'an answer stopped for recitation': () => said('{"ok": tr', 'RECITATION'),
  'an answer cut off at its length limit': () => said(null, 'MAX_TOKENS'),
  'no answer at all': () => new Response(JSON.stringify({ candidates: [] })),
  'an answer that isn’t JSON': () => said('Sure! Here is what I found.'),
  'JSON without a field it was asked for': () => answer({ fine: true }),
};

test('Gemini: whatever stops one model answering, the next model is asked and answers', async () => {
  const schema = { ...OK_SCHEMA, required: ['ok'] };
  let index = 0;
  for (const [how, fail] of Object.entries(FAILURES)) {
    index++;
    const [first, second] = [`gemini-8.${index}-flash`, `gemini-8.${index}-flash-lite`];
    const asked = [];
    const fetchImpl = async (url, init) => {
      if (String(url).includes('/models?')) return geminiList(second, first);
      asked.push(modelOf(url));
      return modelOf(url) === first ? fail(init) : answer({ ok: true });
    };
    const result = await gemini({ key: 'test-key-123456', fetchImpl }).generate({ prompt: 'hi', schema, timeout: 5_000, attempt: 400 });
    assert.equal(result.model, second, how);
    assert.deepEqual(result.data, { ok: true }, how);
    assert.deepEqual(asked, [first, second], how);
    assert.equal(result.skipped[0].model, first, how);
  }
});

test('Gemini: a refused key stops at once (no other model would help), and JSON inside a sentence is still read', async () => {
  const asked = [];
  const refused = async (url) => {
    if (String(url).includes('/models?')) return geminiList('gemini-5.1-flash', 'gemini-5.1-flash-lite');
    asked.push(modelOf(url));
    return geminiError(400, 'API key expired. Please renew the API key.', { status: 'INVALID_ARGUMENT', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }] });
  };
  await assert.rejects(gemini({ key: 'test-key-123456', fetchImpl: refused }).generate({ prompt: 'hi' }), (error) => error.code === 'key' && /Settings → Integrations/.test(error.message));
  assert.deepEqual(asked, ['gemini-5.1-flash']);
  const wrapped = async (url) => (String(url).includes('/models?') ? geminiList('gemini-5.2-flash') : said('Here it is: {"ok": true} Hope that helps.'));
  assert.deepEqual((await gemini({ key: 'test-key-123456', fetchImpl: wrapped }).generate({ prompt: 'hi', schema: OK_SCHEMA })).data, { ok: true });
});

test('Gemini: when Google’s list of models can’t be had, the last list is used, or else Google’s “latest” names', async () => {
  let listUp = true;
  const fetchImpl = async (url) => {
    if (String(url).includes('/models?')) return listUp ? geminiList('gemini-4.6-flash', 'gemini-4.6-flash-lite') : overloaded();
    return answer({ ok: true });
  };
  await gemini({ key: 'test-key-123456', fetchImpl }).generate({ prompt: 'hi', schema: OK_SCHEMA });
  listUp = false;
  assert.equal((await gemini({ key: 'test-key-123456', fetchImpl }).generate({ prompt: 'hi', schema: OK_SCHEMA })).model, 'gemini-4.6-flash');
  const asked = [];
  const neverListed = async (url) => {
    if (String(url).includes('/models?')) return overloaded();
    asked.push(modelOf(url));
    return modelOf(url) === 'gemini-flash-latest' ? overloaded() : answer({ ok: true });
  };
  const result = await gemini({ key: 'test-key-123456', fetchImpl: neverListed }).generate({ prompt: 'hi', schema: OK_SCHEMA });
  assert.deepEqual(asked, ['gemini-flash-latest', 'gemini-flash-lite-latest']);
  assert.equal(result.model, 'gemini-flash-lite-latest');
});

test('a run whose Gemini model can’t answer a step asks another model next, and keeps which one failed', async () => {
  const asked = [];
  const fetchImpl = async (url, init) => {
    if (String(url).includes('/models?')) return geminiList('gemini-4.4-flash', 'gemini-4.4-flash-lite');
    asked.push(modelOf(url));
    return modelOf(url) === 'gemini-4.4-flash' ? hang(init) : answer({ facts: [] });
  };
  const env = { ...servicesFrom({ geminiKey: 'gemini-test-key', tavilyKey: 't' }, { fetchImpl }), aiTimeout: 500 };
  const run = newRun(input(), null);
  const sources = [{ id: 'S1', url: 'https://a.example', title: 'A', excerpt: 'Sunrise Clinic has 20 beds.', match: { identity: 'strong', hits: [] } }];
  Object.assign(run, { stage: 'extract', sources, batches: [['S1']] });
  await advance(run, env);
  assert.equal(run.status, 'running');
  assert.equal(run.batchIndex, 0, 'the pages are neither skipped nor split');
  assert.deepEqual(run.batches, [['S1']]);
  assert.ok(run.avoid['gemini-4.4-flash'] > Date.now(), 'the run keeps which model failed');
  assert.match(run.log.at(-1).text, /Asking another model/);
  run.notBefore = null;
  await advance(run, env);
  assert.equal(run.batchIndex, 1);
  assert.equal(run.stage, 'grade');
  assert.deepEqual(asked, ['gemini-4.4-flash', 'gemini-4.4-flash-lite']);
  // The run's own memory is enough without the server's: a model it saw fail is asked last.
  const order = [];
  const listed = async (url) => {
    if (String(url).includes('/models?')) return geminiList('gemini-4.5-flash', 'gemini-4.5-flash-lite');
    order.push(modelOf(url));
    return answer({ ok: true });
  };
  await gemini({ key: 'test-key-123456', fetchImpl: listed }).generate({ prompt: 'hi', schema: OK_SCHEMA, avoid: { 'gemini-4.5-flash': Date.now() + 60_000 } });
  assert.deepEqual(order, ['gemini-4.5-flash-lite']);
});

test('Google Maps and web searches that keep failing are left out, and the run carries on', async () => {
  const down = async (url, init) => {
    const href = String(url);
    if (href.includes('serpapi.com')) return new Response(JSON.stringify({ error: 'Internal server error.' }), { status: 500 });
    if (href.includes('api.tavily.com')) return new Response(JSON.stringify({ detail: 'Bad gateway' }), { status: 502 });
    return standinFetch(url, init);
  };
  const env = { ...servicesFrom({ geminiKey: 'gemini-test-key', tavilyKey: 'tavily-test-key', serpapiKey: 'serpapi-test-key' }, { fetchImpl: down }), lookup: standinLookup, resolver: { resolveNs: async () => [], resolveMx: async () => [] } };
  const run = newRun(input(), null);
  for (let step = 0; step < 40 && ['maps', 'checks', 'speed', 'search'].includes(run.stage) && run.status !== 'failed'; step++) {
    run.notBefore = null;
    await advance(run, env);
  }
  assert.notEqual(run.status, 'failed', run.error);
  assert.equal(run.stage, 'pick');
  assert.equal(run.checks.maps.skipped, true);
  assert.match(run.checks.maps.error, /SerpApi had a problem \(500\)/);
  assert.ok(run.plan.every((item) => item.done && item.error === 'unavailable'));
});

test('an overloaded Gemini makes the run wait longer each time, carry on when it answers, and stop with everything kept if it never does', async () => {
  assert.deepEqual([1, 2, 3, 4, 9].map((waits) => busyWait(waits, 20_000) / 1000), [20, 40, 80, 120, 120]);
  let up = false;
  const fetchImpl = async (url) => (String(url).includes('/models?') ? geminiList('gemini-5.5-flash') : up ? answer({ facts: [] }) : overloaded());
  const env = servicesFrom({ geminiKey: 'gemini-test-key', tavilyKey: 't' }, { fetchImpl });
  const run = newRun(input(), null);
  const sources = [{ id: 'S1', url: 'https://a.example', title: 'A', excerpt: 'Sunrise Clinic has 20 beds.', match: { identity: 'strong', hits: [] } }];
  Object.assign(run, { stage: 'extract', sources, batches: [['S1'], ['S1']] });
  const waited = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    run.notBefore = null;
    await advance(run, env);
    waited.push(Math.round((Date.parse(run.notBefore) - Date.now()) / 1000));
  }
  assert.equal(run.status, 'waiting');
  assert.ok(waited[0] >= 19 && waited[0] <= 20 && waited[1] >= 39 && waited[2] >= 79, waited.join(', '));
  assert.match(run.waitReason, /overloaded/);
  assert.match(run.waitReason, /Tried 3 times so far/);
  up = true;
  run.notBefore = null;
  await advance(run, env);
  assert.equal(run.status, 'running');
  assert.equal(run.batchIndex, 1);
  assert.equal(run.waits, 0, 'an answer starts the count again');
  up = false;
  for (let attempt = 0; attempt < 30 && run.status !== 'failed'; attempt++) {
    run.notBefore = null;
    await advance(run, env);
  }
  assert.equal(run.status, 'failed');
  assert.match(run.error, /after 25 tries; everything found so far is kept/);
  assert.equal(run.batchIndex, 1, 'the pages already read stay read');
});

test('without Gemini, code reads the business, the place and the person from notes written the usual way', () => {
  assert.deepEqual(readNoteByCode('Debayan Hospital, Kashipur, Kolkata 700135. Director Netai Kr. Deb, 94330 81123 / 87774 80739, debayanhospital@gmail.com'), { business: 'Debayan Hospital', city: 'Kashipur, Kolkata', person: 'Netai Kr. Deb', role: 'Director', address: '', industry: 'hospital' });
  assert.deepEqual(readNoteByCode('The Style Lounge - Family Salon - Unisex Salon - Baranagar - Kolkata'), { business: 'The Style Lounge', city: 'Baranagar, Kolkata', person: '', role: '', address: '', industry: 'salon' });
  assert.deepEqual(readNoteByCode('Rina’s Dental Care\nDr. Rina Das (Owner)\n12/3 B.T. Road, Baranagar, Kolkata 700036\nPh: 98300 12345'), { business: 'Rina’s Dental Care', city: 'Baranagar, Kolkata', person: 'Dr. Rina Das', role: 'Owner', address: '12/3 B.T. Road', industry: 'doctor' });
  assert.equal(readNoteByCode('Park Street Cafe, Park Street, Kolkata. Owner, Amit Roy').person, 'Amit Roy');
  assert.equal(readNoteByCode('they are on 90000 11111').business, '', 'a note that doesn’t start with a business gives none');
});

test('the one box: when the first model can’t read the note the next one does, and the run says which', async () => {
  const ai = { generate: async () => ({ data: { business: 'Sunrise Clinic', city: 'Testpur', person: '', role: '', address: '', industry: 'hospital' }, model: 'gemini-9.8-flash-lite', skipped: [{ model: 'gemini-9.9-flash', why: 'is overloaded (503)' }] }) };
  const fields = await readPrompt('Sunrise Clinic, Testpur', ai);
  assert.equal(fields.readBy, 'gemini');
  assert.equal(fields.business, 'Sunrise Clinic');
  assert.equal(fields.switched, 'gemini-9.9-flash is overloaded (503), so gemini-9.8-flash-lite read the note.');
  // Through the service: the first model's answer can't be used, the next model reads the note, and the run's log says so.
  const runs = new Map();
  let saved = { geminiKey: 'gemini-test-key-123', tavilyKey: 'tavily-test-key-123' };
  const service = researchService({
    store: { list: () => [...runs.values()], get: (id) => runs.get(id) ?? null, put: (run) => runs.set(run.id, run), remove: (id) => runs.delete(id), lease: () => true, release: () => {} },
    settings: { get: () => saved, set: (patch) => (saved = { ...saved, ...patch }) },
    mode: 'hosted',
    fetchImpl: async (url, init) => {
      if (String(url).includes('/models?')) return geminiList('gemini-5.3-flash', 'gemini-5.3-flash-lite');
      if (modelOf(url) === 'gemini-5.3-flash') return said('Sure! Here is what I found about the business.');
      return standinFetch(url, init);
    },
    lookup: standinLookup,
  });
  try {
    const run = await service.create({ prompt: 'Sunrise Clinic, Testpur. Director Dr. Test Person, 90000 11111' }, { id: 'u1', name: 'Tester' });
    assert.equal(run.input.readBy, undefined, 'Gemini read the note, not code');
    const lines = run.log.map((line) => line.text);
    assert.ok(lines.includes('gemini-5.3-flash gave an answer that couldn’t be used, so gemini-5.3-flash-lite read the note.'), lines.join('\n'));
  } finally {
    service.close();
  }
});

test('the one box starts even when Gemini is overloaded: the note is read by code, and the run says so', async () => {
  const runs = new Map();
  let saved = { geminiKey: 'gemini-test-key-123', tavilyKey: 'tavily-test-key-123' };
  const service = researchService({
    store: { list: () => [...runs.values()], get: (id) => runs.get(id) ?? null, put: (run) => runs.set(run.id, run), remove: (id) => runs.delete(id), lease: () => true, release: () => {} },
    settings: { get: () => saved, set: (patch) => (saved = { ...saved, ...patch }) },
    mode: 'hosted',
    fetchImpl: async (url, init) => (/:generateContent/.test(String(url)) ? overloaded() : standinFetch(url, init)),
    lookup: standinLookup,
  });
  try {
    const note = 'The Style Lounge - Family Salon - Unisex Salon, Baranagar, Kolkata, 90000 22222, https://share.google/Xy12AbCdEfGh34567';
    const run = await service.create({ prompt: note }, { id: 'u1', name: 'Tester' });
    assert.equal(run.input.readBy, 'code');
    assert.equal(run.input.business, 'The Style Lounge');
    assert.equal(run.input.city, 'Baranagar, Kolkata');
    assert.equal(run.input.industry, 'salon');
    assert.deepEqual(run.input.phones, ['90000 22222']);
    assert.equal(run.input.website, '', 'a Google “Share” link is not the business’s own website');
    assert.deepEqual(run.input.links, ['https://share.google/Xy12AbCdEfGh34567']);
    assert.ok(run.log.some((line) => /overloaded/.test(line.text) && /read without Gemini/.test(line.text)));
    await assert.rejects(service.create({ prompt: 'they are on 90000 11111' }, null), (error) => error.extra?.field === 'prompt' && /couldn’t answer just now/.test(error.message));
  } finally {
    service.close();
  }
});

test('the service: keys are needed to start, the example needs none, review edits are kept', async () => {
  const runs = new Map();
  let saved = {};
  const service = researchService({
    store: { list: () => [...runs.values()], get: (id) => runs.get(id) ?? null, put: (run) => runs.set(run.id, run), remove: (id) => runs.delete(id), lease: () => true, release: () => {} },
    settings: { get: () => saved, set: (patch) => (saved = { ...saved, ...patch }) },
    mode: 'hosted',
    fetchImpl: standinFetch,
    lookup: standinLookup,
  });
  try {
    await assert.rejects(service.create({ business: 'Sunrise Clinic (test)', city: 'Testpur' }, null), (error) => error.code === 'not_ready');
    const example = await service.sample({ id: 'u1', name: 'Tester' });
    assert.equal(example.status, 'ready');
    assert.ok(example.documents.summary && example.documents.onepager);
    await service.updateSettings({ geminiKey: 'gemini-test-key-123', tavilyKey: 'tavily-test-key-123' }, null);
    const view = await service.settingsView();
    assert.equal(view.gemini.connected, true);
    assert.equal(view.gemini.hint, '••••-123');
    assert.ok(!JSON.stringify(view).includes('gemini-test-key-123'), 'keys are never sent back');
    const edited = await service.updateFacts(example.id, { changes: [{ id: 'F1', include: false }, { id: 'F2', text: 'Corrected wording.' }], add: [{ section: 'needs', text: 'They asked about a new logo.', shareable: true }] }, { name: 'Tester' });
    assert.equal(edited.facts.find((fact) => fact.id === 'F1').include, false);
    assert.equal(edited.facts.find((fact) => fact.id === 'F2').text, 'Corrected wording.');
    assert.ok(edited.facts.some((fact) => fact.origin === 'you' && fact.section === 'needs'));
    await assert.rejects(service.updateSettings({ geminiKey: 'has spaces in it' }, null), (error) => error.extra?.field === 'geminiKey');
  } finally {
    service.close();
  }
});

test('the example prints to two pages and one page', { skip: !findBrowser() && 'no Edge or Chrome on this computer' }, async () => {
  const run = sampleRun(null);
  const [summary, one] = await renderPdfs([
    { pages: 2, html: (scale) => summaryHtml({ input: run.input, doc: run.documents.summary, date: run.documents.date, scale }) },
    { pages: 1, html: (scale) => onePagerHtml({ input: run.input, doc: run.documents.onepager, date: run.documents.date, scale }) },
  ]);
  assert.equal(summary.pages, 2);
  assert.equal(one.pages, 1);
  assert.equal(summary.pdf.subarray(0, 5).toString(), '%PDF-');
  assert.deepEqual(fileNames('Debayan Hospital'), { summary: 'Debayan-Hospital-Two-Page-Summary.pdf', onepager: 'Debayan-Hospital-Online-Health-Check.pdf' });
});

test('long pages are cut to the passages about the business', () => {
  const long = `${'Filler text. '.repeat(2000)}Call 90000 11111 for Sunrise Clinic.${' More filler.'.repeat(2000)}`;
  const cut = excerpt(long, ['9000011111', '90000 11111', 'Sunrise Clinic'], 4000);
  assert.ok(cut.length <= 4000);
  assert.match(cut, /Call 90000 11111 for Sunrise Clinic/);
});
