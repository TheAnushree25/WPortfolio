import crypto from 'node:crypto';

/**
 * The three free services the research uses, each a thin client over fetch:
 * Gemini (Google AI Studio's free tier) reads the sources and writes the
 * documents, Tavily searches the web, SerpApi reads Google Maps. Each says
 * what went wrong in words the Details page can show, and marks the answers
 * that mean “wait and try again”: an overloaded service or a per-minute limit
 * (retryAfterMs), or a daily or monthly allowance that has run out
 * (untilReset). Gemini offers several free models, each with its own capacity
 * and allowance: whatever stops one of them answering, the next is asked.
 */

export class ProviderError extends Error {
  constructor(provider, code, message, { retryAfterMs = 0, untilReset = false, status = 0 } = {}) {
    super(message);
    this.provider = provider;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.untilReset = untilReset;
    this.status = status;
  }
}

async function request(provider, fetchImpl, url, init, timeout) {
  let response;
  try {
    response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeout) });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ProviderError(provider, 'timeout', `${provider} took longer than ${Math.round(timeout / 1000)} seconds to answer.`);
    throw new ProviderError(provider, 'network', `${provider} couldn’t be reached (${error?.cause?.code ?? error?.message ?? 'network error'}).`);
  }
  const raw = await response.text();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = null;
  }
  return { response, data, raw };
}

/* ------------------------------------------------------------------ Gemini */

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
/** The most models one request asks; a run then asks again in a moment, starting with the ones not asked yet. */
const MODELS_PER_REQUEST = 6;
/** Answers no other model would change: the key, or the account behind it, is refused. */
const STOP_AT_ONCE = new Set(['key', 'account']);
/** Google's own names for its newest Flash and Flash-Lite, asked when its list of models can't be had. */
const FALLBACK_MODELS = ['gemini-flash-latest', 'gemini-flash-lite-latest'];
const BUSY_WHY = ' Google turns away free-plan requests first when demand is high; it usually passes within minutes.';

/** When Gemini's free daily allowance comes back: midnight Pacific time. */
export function nextPacificMidnight(now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(now).map((part) => [part.type, part.value]));
  const into = ((Number(parts.hour) * 60 + Number(parts.minute)) * 60 + Number(parts.second)) * 1000;
  return new Date(now.getTime() + 86_400_000 - into + 120_000);
}

/**
 * Models that just failed a request, so the next request on this server
 * starts with another one. Each is asked last until it has rested: a minute
 * or three when it was overloaded, slow, out of reach or at its per-minute
 * limit, five minutes when its answer couldn't be used, until midnight
 * Pacific when today's free allowance is used up, six hours when it isn't
 * open to this key. Kept in memory only; a run keeps its own copy too
 * (`avoid`), because on a serverless host its next step may run on another
 * server.
 */
const resting = new Map();

function restUntil(problem, now = Date.now()) {
  if (problem.code === 'quota') return nextPacificMidnight(new Date(now)).getTime();
  if (problem.code === 'model') return now + 6 * 3_600_000;
  if (problem.code === 'limit') return now + Math.max(problem.retryAfterMs || 0, 60_000);
  if (problem.code === 'network') return now + 60_000;
  if (problem.code === 'busy' || problem.code === 'timeout') return now + 3 * 60_000;
  return now + 5 * 60_000;
}

/** How long until a model may be asked first again (0: now), by this server's memory or the run's (`avoid`: model → time). */
const restLeft = (name, avoid, now) => Math.max(0, (resting.get(name) ?? 0) - now, (Number(avoid?.[name]) || 0) - now);

/** The models in the order to ask them: the usual order, the resting ones last (the soonest back first). */
function askOrder(list, avoid, now = Date.now()) {
  return [...list].sort((a, b) => restLeft(a, avoid, now) - restLeft(b, avoid, now));
}

/** How one model failed a request, in a few words. */
const awayWords = (problem) =>
  ({
    busy: problem.status === 503 ? 'is overloaded (503)' : `had a problem on Google’s side (${problem.status})`,
    limit: 'is at its free per-minute limit',
    quota: 'has used up today’s free allowance',
    model: problem.status === 404 ? 'isn’t available' : 'has no free allowance on this key',
    timeout: 'took too long to answer',
    network: 'couldn’t be reached',
    blocked: 'declined it for safety reasons',
    too_long: 'found it too long for one answer',
    bad_response: 'gave an answer that couldn’t be used',
    bad_request: `refused the request (${problem.status})`,
  })[problem.code] ?? problem.message;

/**
 * One error for a request no model asked could answer, named for the nearest
 * way back: overloaded or at a per-minute limit (ask again soon), slow or out
 * of reach (try again), today's allowance (tomorrow), answers that couldn't be
 * used, then no model open to this key at all.
 */
function turnedAway(problems) {
  if (!problems.length) return new ProviderError('Gemini', 'model', 'No Gemini “flash” model is open to this key.');
  if (problems.length === 1) return problems[0];
  const each = problems.map((problem) => `${problem.model} ${awayWords(problem)}`);
  const said = `${each.slice(0, -1).join(', ')} and ${each.at(-1)}`;
  const coded = (...codes) => problems.filter((problem) => codes.includes(problem.code));
  const soon = coded('busy', 'limit');
  if (soon.length) {
    const busy = soon.some((problem) => problem.code === 'busy');
    return new ProviderError('Gemini', busy ? 'busy' : 'limit', `Gemini couldn’t answer just now: ${said}.${busy ? BUSY_WHY : ''}`, { status: soon[0].status, retryAfterMs: Math.min(...soon.map((problem) => problem.retryAfterMs || 20_000)) });
  }
  const slow = coded('timeout', 'network');
  if (slow.length) return new ProviderError('Gemini', slow[0].code, `Gemini couldn’t answer just now: ${said}.`);
  if (coded('quota').length) return new ProviderError('Gemini', 'quota', `Gemini’s free daily allowance is used up (${said}). It resets at midnight Pacific time (about 1:30 pm India time).`, { status: 429, untilReset: true });
  const unusable = coded('blocked', 'too_long', 'bad_response', 'bad_request');
  if (unusable.length) return new ProviderError('Gemini', unusable.every((problem) => problem.code === unusable[0].code) ? unusable[0].code : 'bad_response', `No Gemini model gave a usable answer: ${said}.`, { status: unusable[0].status });
  return new ProviderError('Gemini', 'model', `No Gemini model would answer: ${said}.`, { status: problems.at(-1).status });
}

/** JSON-Schema-like (lowercase types) to the Schema object Gemini's responseSchema takes. */
export function toGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  if (schema.type) out.type = String(schema.type).toUpperCase();
  if (schema.description) out.description = schema.description;
  if (schema.enum) out.enum = schema.enum;
  if (schema.nullable) out.nullable = true;
  if (schema.items) out.items = toGeminiSchema(schema.items);
  if (schema.maxItems !== undefined) out.maxItems = String(schema.maxItems);
  if (schema.minItems !== undefined) out.minItems = String(schema.minItems);
  if (schema.properties) {
    out.properties = Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, toGeminiSchema(value)]));
    out.propertyOrdering = Object.keys(schema.properties);
    if (schema.required) out.required = schema.required;
  }
  return out;
}

/**
 * Ranks Gemini models for this work: general “flash” models, never image,
 * audio or live ones. Newest first, each Flash followed by its Flash-Lite:
 * the Lite model has its own capacity and allowance, so when a Flash model is
 * overloaded the next one asked is really another model. Previews, dated
 * snapshots and Google's “latest” names (copies of models listed already)
 * come last.
 */
export function rankModels(names) {
  const usable = names
    .map((name) => name.replace(/^models\//, ''))
    .filter((name) => /^gemini-/.test(name) && /flash/.test(name) && !/(image|tts|audio|live|transcribe|embedding|vision|robotics|computer|native|exp-\d|thinking)/.test(name));
  const version = (name) => Number(/gemini-(\d+(?:\.\d+)?)/.exec(name)?.[1] ?? 0);
  const tier = (name) => (/-latest$/.test(name) ? 3 : /-\d{3}$|-\d{2}-\d{2,4}$/.test(name) ? 2 : /preview/.test(name) ? 1 : 0);
  const lite = (name) => (name.includes('lite') ? 1 : 0);
  return [...new Set(usable)].sort((a, b) => tier(a) - tier(b) || version(b) - version(a) || lite(a) - lite(b) || a.localeCompare(b));
}

/** Gemini's answer to a failed request as a ProviderError, marked with the model that gave it. */
function geminiProblem(status, data, raw, model = '') {
  const problem = describeProblem(status, data, raw, model || 'the model');
  problem.model = model;
  return problem;
}

function describeProblem(status, data, raw, model) {
  const error = data?.error ?? {};
  const message = String(error.message ?? raw ?? '').slice(0, 400);
  const details = Array.isArray(error.details) ? error.details : [];
  const everything = `${error.status ?? ''} ${message} ${JSON.stringify(details)}`;
  const retry = details.find((item) => String(item['@type'] ?? '').includes('RetryInfo'))?.retryDelay;
  const retryMs = retry ? Math.ceil(parseFloat(retry) * 1000) : 0;
  const violations = details.flatMap((item) => item.violations ?? []);
  if (status >= 400 && status < 500 && /api key (not valid|expired|invalid)|API_KEY_INVALID|API_KEY_EXPIRED/i.test(everything)) return new ProviderError('Gemini', 'key', 'Google doesn’t accept this Gemini API key. Check it in Settings → Integrations.', { status });
  if (status === 400 && /FAILED_PRECONDITION|location is not supported|enable billing/i.test(everything)) return new ProviderError('Gemini', 'account', `Google won’t serve this Gemini key from here: ${message}`, { status });
  if (status === 401 || status === 403) {
    if (/not available|not supported|free tier/i.test(message)) return new ProviderError('Gemini', 'model', `This Gemini model isn’t open to this key: ${message}`, { status });
    return new ProviderError('Gemini', 'key', `Google refused the Gemini key (${status}): ${message}`, { status });
  }
  if (status === 404) return new ProviderError('Gemini', 'model', `That Gemini model isn’t available: ${message}`, { status });
  if (status === 429) {
    const zero = /limit:\s*0\b/.test(message) || violations.some((item) => String(item.quotaValue) === '0');
    if (zero) return new ProviderError('Gemini', 'model', 'This Gemini model has no free allowance on this key.', { status });
    const daily = violations.some((item) => /PerDay/i.test(String(item.quotaId ?? ''))) || /per day|daily/i.test(message);
    if (daily) return new ProviderError('Gemini', 'quota', 'Gemini’s free daily allowance is used up. It resets at midnight Pacific time (about 1:30 pm India time).', { status, untilReset: true });
    return new ProviderError('Gemini', 'limit', `Gemini’s free per-minute limit was reached (${model}).`, { status, retryAfterMs: Math.max(retryMs, 15_000) });
  }
  // 503 is Google shedding load (“The model is overloaded”); other 5xx answers are passing faults on its side. Both pass.
  if (status === 503) return new ProviderError('Gemini', 'busy', `Gemini is overloaded right now (${model} answered 503).${BUSY_WHY}`, { status, retryAfterMs: 20_000 });
  if (status >= 500) return new ProviderError('Gemini', 'busy', `Gemini had a problem on Google’s side (${model} answered ${status}).`, { status, retryAfterMs: 20_000 });
  if (status === 413 || (status === 400 && /token count|exceeds the maximum|too long|too large/i.test(message))) return new ProviderError('Gemini', 'too_long', `The request was too long for ${model}.`, { status });
  return new ProviderError('Gemini', 'bad_request', `Gemini refused the request (${status}): ${message}`, { status });
}

/** Finish reasons that mean Google stopped the answer for safety. */
const SAFETY_STOP = /SAFETY|PROHIBITED|BLOCKLIST|SPII/;

/** JSON from a model's text: as given, without a code fence, or the outermost object or list when a sentence wraps it. `undefined` when there's none. */
function parseJson(text) {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.search(/[[{]/);
    const end = Math.max(cleaned.lastIndexOf('}'), cleaned.lastIndexOf(']'));
    if (start < 0 || end <= start) return undefined;
    try {
      return JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      return undefined;
    }
  }
}

/** Whether JSON has the shape a request asked for: the same kind of value, with every required field. */
function fitsSchema(value, schema) {
  const type = String(schema?.type ?? '').toLowerCase();
  if (type === 'array') return Array.isArray(value);
  if (type !== 'object') return true;
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && (schema.required ?? []).every((key) => key in value);
}

/** A model's answer as { text, data, model, usage }, or a ProviderError saying why it can't be used. */
function readAnswer(data, schema, model) {
  const unusable = (code, message) => Object.assign(new ProviderError('Gemini', code, message), { model });
  if (data?.promptFeedback?.blockReason) throw unusable('blocked', `Gemini declined to read this (${data.promptFeedback.blockReason}).`);
  const candidate = data?.candidates?.[0];
  const finish = String(candidate?.finishReason ?? '');
  const text = (candidate?.content?.parts ?? []).filter((part) => typeof part.text === 'string' && !part.thought).map((part) => part.text).join('');
  if (SAFETY_STOP.test(finish)) throw unusable('blocked', `Gemini stopped for safety reasons (${finish}).`);
  if (finish === 'MAX_TOKENS') throw unusable('too_long', 'Gemini’s answer ran past its length limit.');
  if (finish && finish !== 'STOP' && finish !== 'FINISH_REASON_UNSPECIFIED') throw unusable('bad_response', `Gemini stopped before finishing its answer (${finish}).`);
  if (!text.trim()) throw unusable('bad_response', 'Gemini gave an empty answer.');
  const usage = { input: data?.usageMetadata?.promptTokenCount ?? 0, output: (data?.usageMetadata?.candidatesTokenCount ?? 0) + (data?.usageMetadata?.thoughtsTokenCount ?? 0) };
  if (!schema) return { text, data: null, model, usage };
  const value = parseJson(text);
  if (value === undefined) throw unusable('bad_response', 'Gemini’s answer wasn’t valid JSON.');
  if (!fitsSchema(value, schema)) throw unusable('bad_response', 'Gemini’s answer left out parts it was asked for.');
  return { text, data: value, model, usage };
}

/** Google's list of models for each key, kept so requests go on when the list can't be had. Per fetch function, so tests stay apart. */
const lists = new WeakMap();

export function gemini({ key, model = '', prefer = '', fetchImpl = globalThis.fetch, base = GEMINI_BASE } = {}) {
  if (!key) throw new ProviderError('Gemini', 'key', 'Add a Gemini API key in Settings → Integrations (free from Google AI Studio).');
  const headers = { 'x-goog-api-key': key, 'content-type': 'application/json' };
  const listKey = `${base} ${crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
  // A model chosen in Settings is asked first, then the best free ones in rankModels' order.
  let candidates = null;

  async function listModels() {
    const { response, data, raw } = await request('Gemini', fetchImpl, `${base}/models?pageSize=1000`, { headers }, 20_000);
    if (!response.ok) throw geminiProblem(response.status, data, raw);
    return (data?.models ?? []).filter((item) => (item.supportedGenerationMethods ?? []).includes('generateContent')).map((item) => item.name);
  }

  /**
   * The models to ask, in order. When Google's list can't be had just then:
   * the last list this server saw for the key, or else the model last used
   * (`prefer`) and Google's “latest” names.
   */
  async function models() {
    if (candidates) return candidates;
    let ranked;
    try {
      ranked = rankModels(await listModels());
      if (!lists.has(fetchImpl)) lists.set(fetchImpl, new Map());
      lists.get(fetchImpl).set(listKey, ranked);
    } catch (error) {
      if (!(error instanceof ProviderError) || STOP_AT_ONCE.has(error.code)) throw error;
      ranked = lists.get(fetchImpl)?.get(listKey) ?? [prefer, ...FALLBACK_MODELS].filter(Boolean);
    }
    candidates = [...new Set([model, ...ranked].filter(Boolean))];
    if (!candidates.length) throw new ProviderError('Gemini', 'model', 'No Gemini “flash” model is open to this key.');
    return candidates;
  }

  /** Asks one model, within `ms`; resolves to its answer or throws why it couldn't be had or used. */
  async function ask(name, body, schema, ms) {
    const { response, data, raw } = await request('Gemini', fetchImpl, `${base}/models/${encodeURIComponent(name)}:generateContent`, { method: 'POST', headers, body }, ms);
    if (!response.ok) throw geminiProblem(response.status, data, raw, name);
    return readAnswer(data, schema, name);
  }

  /**
   * One request. `schema` asks for JSON in that shape; `parts` may carry an
   * image. Resolves to { data, text, model, usage, skipped }: `skipped` names
   * the models that couldn't answer first. Whatever stops a model answering
   * (overloaded, a limit, no allowance, too slow, out of reach, blocked, an
   * empty, cut-off or broken answer, a refused request), the next model is
   * asked, up to six, while there's time left for a whole answer within
   * `timeout`; each model gets `attempt` of it at most. Only a refused key
   * stops at once. `avoid` (model → time, from the run) lists models that
   * failed lately; they're asked last. When no model answers, the error says
   * why, with `rests` (each failed model → until when to ask it last) and
   * `untried` (models not asked yet that might answer now).
   */
  async function generate({ system = '', prompt = '', parts = null, schema = null, temperature = 0.2, maxTokens = 32_768, timeout = 45_000, attempt = timeout, avoid = null } = {}) {
    const body = JSON.stringify({
      ...(system && { systemInstruction: { parts: [{ text: system }] } }),
      contents: [{ role: 'user', parts: parts ?? [{ text: prompt }] }],
      generationConfig: { temperature, maxOutputTokens: maxTokens, ...(schema && { responseMimeType: 'application/json', responseSchema: toGeminiSchema(schema) }) },
    });
    const list = await models();
    const started = Date.now();
    const order = askOrder(list, avoid, started);
    const failed = [];
    for (const name of order) {
      if (failed.length >= MODELS_PER_REQUEST) break;
      const left = timeout - (Date.now() - started);
      // A model that failed fast leaves time for the next. After a slow failure there may not be time for a whole answer: the caller asks again in a moment, starting with a model not asked yet.
      if (failed.length && left < Math.min(attempt, timeout * 0.6)) break;
      try {
        const answer = await ask(name, body, schema, Math.min(left, attempt));
        resting.delete(name);
        return { ...answer, skipped: failed.map((problem) => ({ model: problem.model, why: awayWords(problem) })) };
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        error.model ||= name;
        if (STOP_AT_ONCE.has(error.code)) throw error;
        resting.set(name, restUntil(error));
        if (error.code === 'model' || error.code === 'quota') candidates = candidates.filter((item) => item !== name);
        failed.push(error);
      }
    }
    const asked = new Set(failed.map((problem) => problem.model));
    const error = turnedAway(failed);
    error.rests = Object.fromEntries(failed.map((problem) => [problem.model, restUntil(problem, started)]));
    error.untried = order.filter((name) => !asked.has(name) && !restLeft(name, avoid, started)).length;
    throw error;
  }

  /** A short request to check the key; says which model answered, and which couldn't first. */
  async function test() {
    const result = await generate({ prompt: 'Reply with the JSON {"ok": true}.', schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }, maxTokens: 4_096, timeout: 30_000, attempt: 12_000 });
    return { model: result.model, ...(result.skipped.length && { skipped: result.skipped }) };
  }

  return { generate, test, models, listModels };
}

/* ------------------------------------------------------------------ Tavily */

export function tavily({ key, fetchImpl = globalThis.fetch, base = 'https://api.tavily.com' } = {}) {
  if (!key) throw new ProviderError('Tavily', 'key', 'Add a Tavily API key in Settings → Integrations (free at tavily.com).');
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };

  const problem = (status, data, raw) => {
    const message = String(data?.detail?.error ?? data?.detail ?? data?.error ?? raw ?? '').slice(0, 300);
    if (status === 401 || status === 403) return new ProviderError('Tavily', 'key', 'Tavily doesn’t accept this API key. Check it in Settings → Integrations.', { status });
    if (status === 432 || status === 433) return new ProviderError('Tavily', 'quota', 'Tavily’s free searches for this month are used up. They renew on the 1st.', { status, untilReset: true });
    if (status === 429) return new ProviderError('Tavily', 'limit', 'Tavily asked to slow down.', { status, retryAfterMs: 20_000 });
    if (status >= 500) return new ProviderError('Tavily', 'busy', `Tavily had a problem (${status}).`, { status, retryAfterMs: 20_000 });
    return new ProviderError('Tavily', 'bad_request', `Tavily refused the search (${status}): ${message}`, { status });
  };

  /** One web search: up to `maxResults` pages, each with Tavily's cleaned copy of its text when `raw`. One credit. */
  async function search(query, { maxResults = 8, raw = true, timeout = 25_000 } = {}) {
    const { response, data, raw: body } = await request('Tavily', fetchImpl, `${base}/search`, { method: 'POST', headers, body: JSON.stringify({ query, search_depth: 'basic', max_results: maxResults, include_raw_content: raw, include_answer: false, include_images: false }) }, timeout);
    if (!response.ok) throw problem(response.status, data, body);
    return (data?.results ?? []).map((item) => ({ url: String(item.url ?? ''), title: String(item.title ?? ''), snippet: String(item.content ?? ''), raw: String(item.raw_content ?? ''), score: Number(item.score) || 0 })).filter((item) => /^https?:\/\//.test(item.url));
  }

  async function test() {
    const results = await search('Kolkata', { maxResults: 1, raw: false, timeout: 20_000 });
    return { results: results.length };
  }

  return { search, test };
}

/* ------------------------------------------------------------------ SerpApi (Google Maps) */

export function serpapi({ key, fetchImpl = globalThis.fetch, base = 'https://serpapi.com' } = {}) {
  if (!key) throw new ProviderError('SerpApi', 'key', 'Add a SerpApi key in Settings → Integrations (free at serpapi.com).');

  const call = async (params, timeout = 30_000) => {
    const query = new URLSearchParams({ ...params, api_key: key });
    const { response, data } = await request('SerpApi', fetchImpl, `${base}/search.json?${query}`, {}, timeout);
    const message = String(data?.error ?? '').slice(0, 300);
    if (response.status === 401 || /invalid api key/i.test(message)) throw new ProviderError('SerpApi', 'key', 'SerpApi doesn’t accept this key. Check it in Settings → Integrations.', { status: response.status });
    if (/run out of searches|plan.*limit|exceeded/i.test(message)) throw new ProviderError('SerpApi', 'quota', 'SerpApi’s free searches for this month are used up.', { status: response.status, untilReset: true });
    if (response.status === 429) throw new ProviderError('SerpApi', 'limit', 'SerpApi asked to slow down.', { status: 429, retryAfterMs: 30_000 });
    if (response.status >= 500) throw new ProviderError('SerpApi', 'busy', `SerpApi had a problem (${response.status}).`, { status: response.status, retryAfterMs: 20_000 });
    if (!response.ok && !/hasn't returned any results|no results/i.test(message)) throw new ProviderError('SerpApi', 'bad_request', `SerpApi refused the search (${response.status}): ${message}`, { status: response.status });
    return data ?? {};
  };

  const place = (item = {}) => ({
    title: String(item.title ?? ''),
    dataId: String(item.data_id ?? ''),
    placeId: String(item.place_id ?? ''),
    rating: Number(item.rating) || null,
    reviews: Number(item.reviews) || 0,
    address: String(item.address ?? ''),
    phone: String(item.phone ?? ''),
    website: String(item.website ?? ''),
    type: String(item.type ?? (Array.isArray(item.types) ? item.types[0] : '') ?? ''),
    hours: String(item.open_state ?? item.hours ?? ''),
    description: String(item.description ?? ''),
    url: item.place_id ? `https://www.google.com/maps/place/?q=place_id:${item.place_id}` : '',
  });

  /** Google Maps listings for a query (one search). */
  async function maps(query) {
    const data = await call({ engine: 'google_maps', type: 'search', q: query, hl: 'en' });
    if (data.place_results) return [place(data.place_results)];
    return (data.local_results ?? []).slice(0, 8).map(place);
  }

  /** The newest reviews of a listing, with the owner's replies (one search). */
  async function reviews(dataId) {
    const data = await call({ engine: 'google_maps_reviews', data_id: dataId, hl: 'en', sort_by: 'newestFirst' });
    return {
      place: { title: String(data.place_info?.title ?? ''), rating: Number(data.place_info?.rating) || null, reviews: Number(data.place_info?.reviews) || 0 },
      reviews: (data.reviews ?? []).map((item) => ({
        rating: Number(item.rating) || 0,
        date: String(item.iso_date ?? item.date ?? ''),
        when: String(item.date ?? ''),
        text: String(item.snippet ?? item.extracted_snippet?.original ?? ''),
        authorReviews: Number(item.user?.reviews) || 0,
        reply: item.response ? { date: String(item.response.iso_date ?? item.response.date ?? ''), text: String(item.response.snippet ?? '') } : null,
      })),
    };
  }

  /** The account's remaining searches; free, uses none. */
  async function test() {
    const query = new URLSearchParams({ api_key: key });
    const { response, data } = await request('SerpApi', fetchImpl, `${base}/account.json?${query}`, {}, 20_000);
    if (!response.ok || data?.error) throw new ProviderError('SerpApi', 'key', 'SerpApi doesn’t accept this key. Check it in Settings → Integrations.', { status: response.status });
    return { left: data.total_searches_left ?? data.plan_searches_left ?? null, plan: data.plan_name ?? '' };
  }

  return { maps, reviews, test };
}
