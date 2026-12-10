import { INDUSTRY_KEYS, phoneDisplay, phoneKey, pincodeOf } from './input.mjs';
import { ProviderError } from './providers.mjs';

/**
 * The Details page's one box: everything you know about a business, typed
 * any way you like (“Debayan Hospital, Kashipur, Kolkata 700135. Director
 * Netai Kr. Deb, 94330 81123 / 87774 80739, debayanhospital@gmail.com”).
 * Code picks out what must be exact (phone numbers, email addresses, web
 * addresses, the pincode); Gemini reads the rest (the business, the person
 * and their role, the place, the kind of business). The result is the same
 * input the research has always used. When Gemini can't be asked just then
 * (overloaded, at a free limit, too slow), code reads the names and the place
 * too, so the research still starts; the run says so.
 */

const TLDS = ['com', 'in', 'co.in', 'org', 'org.in', 'net', 'net.in', 'info', 'biz', 'io', 'co', 'ai', 'app', 'dev', 'me', 'tech', 'online', 'site', 'website', 'store', 'shop', 'health', 'clinic', 'hospital', 'care', 'edu', 'ac.in', 'edu.in', 'gov.in', 'nic.in', 'res.in', 'firm.in', 'gen.in', 'ind.in', 'uk', 'co.uk', 'org.uk', 'us', 'xyz', 'live', 'life', 'studio', 'design', 'agency', 'club', 'today', 'world', 'global', 'asia', 'page', 'link', 'ngo', 'example']
  .sort((a, b) => b.length - a.length)
  .map((tld) => tld.replace(/\./g, '\\.'))
  .join('|');
const URLS = new RegExp(`\\bhttps?:\\/\\/[^\\s,;<>"'()]+|\\b(?:www\\.)?[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:${TLDS})\\b(?:\\/[^\\s,;<>"'()]*)?`, 'gi');
const EMAILS = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
/** Pages about a business rather than its own website: these go in as links to read. share.google and g.co are Google's “Share” links (to a Maps listing, say). */
const ELSEWHERE = /(^|\.)(facebook\.com|fb\.com|instagram\.com|linkedin\.com|x\.com|twitter\.com|threads\.net|youtube\.com|youtu\.be|wa\.me|whatsapp\.com|justdial\.com|practo\.com|zomato\.com|swiggy\.com|indiamart\.com|sulekha\.com|tripadvisor\.[a-z.]+|booking\.com|google\.[a-z.]+|goo\.gl|g\.page|share\.google|g\.co)$/i;
const PHONE_WORDS = /(ph|phone|tel|telephone|call|landline|mob|mobile|contact|whatsapp)\W{0,6}$/i;

/** Phone numbers, emails, web addresses and the pincode, read by code from what was typed. */
export function extractContacts(text) {
  let rest = String(text ?? '');
  const emails = [...new Set((rest.match(EMAILS) ?? []).map((item) => item.toLowerCase()))];
  rest = rest.replace(EMAILS, ' ');
  const urls = [];
  for (const match of rest.match(URLS) ?? []) {
    const clean = match.replace(/[.)\]]+$/, '');
    try {
      const url = new URL(/^https?:\/\//i.test(clean) ? clean : `https://${clean}`);
      if (url.hostname.includes('.') && !urls.includes(url.href)) urls.push(url.href);
    } catch {
      /* not an address after all */
    }
  }
  rest = rest.replace(URLS, ' ');
  const pincode = pincodeOf(rest);

  const phones = [];
  for (const match of rest.matchAll(/\+?\d[\d\s().-]{6,28}\d/g)) {
    const digits = match[0].replace(/\D/g, '');
    // Two numbers written one after the other ("94330 81123 87774 80739") are read as two.
    const parts = digits.length >= 20 && digits.length % 10 === 0 ? digits.match(/\d{10}/g) : [match[0]];
    for (const part of parts) {
      const partDigits = part.replace(/\D/g, '');
      if (partDigits.length < 10) {
        // A short number counts only as a landline next to a word that says so, and never as a span of years.
        if (/^(19|20)\d\d(19|20)\d\d$/.test(partDigits) || !PHONE_WORDS.test(rest.slice(Math.max(0, match.index - 14), match.index))) continue;
      }
      const key = phoneKey(part);
      if (key && !phones.some((known) => phoneKey(known) === key)) phones.push(phoneDisplay(part));
    }
  }

  const website = urls.find((url) => !ELSEWHERE.test(new URL(url).hostname)) ?? '';
  return { phones, emails, website, links: urls.filter((url) => url !== website), pincode };
}

export const PROMPT_SCHEMA = {
  type: 'object',
  properties: {
    business: { type: 'string', description: 'The business or organisation to look up (a hospital, shop, company…), exactly as written, without its town.' },
    city: { type: 'string', description: 'The town, city or area it is in, with the district if given, e.g. “Kashipur, Kolkata”. Empty if not given.' },
    person: { type: 'string', description: 'The person to talk to, if one is named, exactly as written.' },
    role: { type: 'string', description: 'That person’s role or title, if given.' },
    address: { type: 'string', description: 'The street address if one is given; empty when only the town is.' },
    industry: { type: 'string', enum: INDUSTRY_KEYS, description: 'The kind of business; “other” when unclear.' },
  },
  required: ['business', 'city', 'person', 'role', 'address', 'industry'],
};

export const PROMPT_SYSTEM = `You read a short note someone typed about a business they want to look up, and copy out who and where it is.
Copy names exactly as written, with the same spelling. Never guess or add anything the note doesn't say: leave a field empty when it isn't there.
The business is the organisation (a hospital, shop, company, school…), not the person. The city is the town, city or area, not the street.`;

/** Gemini's problems that only mean “not just now”: the note is then read by code. A bad key or no usable model is for Settings, and is passed on. */
const READ_BY_CODE = new Set(['busy', 'limit', 'quota', 'timeout', 'network', 'bad_response', 'too_long', 'blocked', 'bad_request']);

/**
 * The note as the research's input fields: contacts by code, names and place
 * by Gemini (`ai`, a client from providers.mjs), or by code when Gemini can't
 * answer just then (`readBy: 'code'`, with Gemini's `problem`). The whole note
 * is kept as the research's notes, so nothing typed is lost.
 */
export async function readPrompt(text, ai) {
  const contacts = extractContacts(text);
  let read;
  let readBy = 'gemini';
  let problem = '';
  let switched = '';
  try {
    // Each model gets 12 seconds of the 30, so a slow one leaves time to ask another while the person waits.
    const result = await ai.generate({ system: PROMPT_SYSTEM, prompt: `The note:\n"""\n${text}\n"""`, schema: PROMPT_SCHEMA, maxTokens: 8_192, timeout: 30_000, attempt: 12_000 });
    read = result.data ?? {};
    if (result.skipped?.length) switched = `${result.skipped.map((item) => `${item.model} ${item.why}`).join('; ')}, so ${result.model} read the note.`;
  } catch (error) {
    if (!(error instanceof ProviderError) || !READ_BY_CODE.has(error.code)) throw error;
    read = readNoteByCode(text);
    readBy = 'code';
    problem = error.message;
  }
  const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
  return {
    business: clean(read.business),
    city: clean(read.city),
    person: clean(read.person),
    role: clean(read.role),
    address: clean(read.address),
    industry: INDUSTRY_KEYS.includes(read.industry) ? read.industry : 'other',
    phones: contacts.phones,
    emails: contacts.emails,
    website: contacts.website,
    links: contacts.links,
    pincode: contacts.pincode,
    notes: String(text).trim().slice(0, 1500),
    readBy,
    ...(problem && { problem }),
    ...(switched && { switched }),
  };
}

/* ------------------------------------------------------------------ Without Gemini */

const ROLES = 'managing director|executive director|medical director|director|co-?founder|founder|proprietor|owner|partner|chairman|chairperson|ceo|coo|cfo|md|general manager|manager|principal|head|president|secretary|administrator|superintendent|trustee|in-?charge';
const ROLE_ALONE = new RegExp(`^(?:the\\s+)?(${ROLES})$`, 'i');
const ROLE_AND_NAME = new RegExp(`^(${ROLES})\\s*[:–-]?\\s+(?!of\\b|at\\b|and\\b)(.+)$`, 'i');
const NAME_AND_ROLE = new RegExp(`^(.+?)\\s*\\((${ROLES})\\)$`, 'i');
const HONORIFIC = /^(dr|mr|mrs|ms|miss|shri|sri|smt|prof|adv)\.?\s+\S/i;
const STREET = /\b(road|rd|street|st|lane|sarani|avenue|marg|floor|building|bldg|tower|complex|near|opp|opposite|behind|beside|sector|block|plot|flat|house|apartment|apt|bazar|bazaar|market|crossing|station|chowk|colony)\b/i;
/** “Phone:”, “Email:”… left behind once the number or address after it is taken out. */
const CONTACT_LABEL = /^(ph|phone|tel|telephone|mob|mobile|cell|contact|call|whatsapp|wa|email|e-mail|mail|website|web|site|url|links?|maps?|google maps)$/i;
const FIELD_LABEL = /^(name|business|business name|company|firm|shop|address|addr|area|location|locality|place|city|town|district)\s*:\s*/i;
const PLACE_LABEL = /^(area|location|locality|place|city|town|district)$/i;
const NOT_A_PLACE = /^(india|bharat|west bengal|wb|maharashtra|karnataka|tamil nadu|kerala|telangana|andhra pradesh|uttar pradesh|madhya pradesh|bihar|odisha|orissa|assam|jharkhand|chhattisgarh|gujarat|rajasthan|punjab|haryana|uttarakhand|himachal pradesh|goa|sikkim|tripura|meghalaya)$/i;
const NOT_A_NAME = /^(it|its|they|their|he|she|we|i|you|this|that|these|those|please|look|find|search|check|research)\b/i;
/** The kind of business from words in the note; the first that fits. */
const KINDS = [
  ['hospital', /hospital|nursing home|clinic|medical cent(?:re|er)|health ?care|maternity/],
  ['doctor', /\bdr\b|doctor|dentist|dental|diagnostic|patholog|physio/],
  ['restaurant', /restaurant|caf[eé]|dhaba|bakery|cater|biryani|kitchen|\bsweets?\b|\bfood/],
  ['hotel', /hotel|homestay|home stay|resort|guest ?house|\blodge\b/],
  ['school', /school|college|academy|coaching|institute|tuition|university|kindergarten/],
  ['salon', /salon|\bspa\b|parlou?r|beauty|\bgym\b|fitness|unisex|barber|makeover/],
  ['realestate', /\bbuilders?\b|real ?estate|realty|\bdevelopers?\b|\bconstructions?\b|propert(?:y|ies)/],
  ['manufacturer', /factory|manufactur|industries|\btraders?\b|\bexports?\b|wholesale/],
  ['retail', /\bshop\b|\bstores?\b|showroom|boutique|emporium|jewell?er|garments?|electronics|furniture|pharmacy|chemist/],
  ['professional', /\bca\b|chartered accountant|lawyer|advocate|\blegal\b|consultan|architect|associates/],
  ['ngo', /\bngo\b|\btrust\b|foundation|temple|mandir|church|mosque|charit|welfare|\bsociety\b/],
];
const kindOf = (value) => KINDS.find(([, test]) => test.test(String(value).toLowerCase()))?.[0] ?? '';
const words = (value) => value.split(/\s+/).length;

/**
 * The note read by code alone, for when Gemini can't be asked: right for
 * notes written the usual way, the name first, then the place (“Debayan
 * Hospital, Kashipur, Kolkata” or “The Style Lounge - Unisex Salon -
 * Baranagar - Kolkata”), a person as “Director Netai Kr. Deb” or “Dr. Rina
 * Das, Owner”. Gives the same fields as Gemini's reading; the business is
 * left empty when the note doesn't start with one.
 */
export function readNoteByCode(text) {
  let rest = String(text ?? '');
  for (const pattern of [EMAILS, URLS, /\+?\d[\d\s().-]{6,28}\d/g, /\b[1-9]\d{5}\b/g]) rest = rest.replace(pattern, ' , ');
  // A full stop after an abbreviation or an initial (Dr. Kr. Pvt. B.T. Road) doesn't end the sentence.
  const DOT = '․';
  rest = rest.replace(/\b(dr|mr|mrs|ms|smt|shri|sri|prof|adv|kr|st|rd|no|nos|pvt|ltd|co|inc|jr|sr|opp|nr|bldg|apt|dept|govt|ave)\./gi, `$1${DOT}`).replace(/\b([A-Z])\./g, `$1${DOT}`);
  const parts = rest
    .split(/\s*(?:[\n,;|•·]|\s[–—/-]\s|\.(?=\s|$))\s*/)
    .map((part) => part.replaceAll(DOT, '.').replace(/^[\s"'“”‘’:–—-]+|[\s"'“”‘’:–—-]+$/g, '').replace(/^\((.*)\)$/, '$1').replace(/\s+/g, ' ').trim())
    .filter((part) => /\p{L}/u.test(part) && !CONTACT_LABEL.test(part));

  const items = parts.map((part, index) => {
    const label = FIELD_LABEL.exec(part);
    const value = label ? part.slice(label[0].length).trim() : part;
    if (label) {
      if (/^addr/i.test(label[1])) return { type: 'address', text: value };
      if (PLACE_LABEL.test(label[1])) return { type: 'place', text: value };
      return { type: 'business', text: value };
    }
    let match;
    if ((match = ROLE_ALONE.exec(value))) return { type: 'role', role: match[1] };
    if ((match = ROLE_AND_NAME.exec(value))) return { type: 'person', person: match[2], role: match[1] };
    if ((match = NAME_AND_ROLE.exec(value))) return { type: 'person', person: match[1], role: match[2] };
    if (HONORIFIC.test(value)) return { type: 'person', person: value, role: '' };
    // The first part names the business even with a number or a “street” in it (Hotel 99, Park Street Salon); later ones are an address, or details left to the notes.
    if (index > 0 && STREET.test(value)) return { type: 'address', text: value };
    if (index > 0 && /\d/.test(value)) return { type: 'detail', text: value };
    return { type: kindOf(value) ? 'kind' : 'text', text: value };
  });

  // A role on its own belongs to the name beside it: “Dr. Rina Das, Owner”, “Owner, Dr. Rina Das”, or a plain two-to-four-word name (“…, Rina Das, Owner”, “Owner, Amit Roy”), never the business in front.
  const plainName = (other) => other?.type === 'text' && words(other.text) >= 2 && words(other.text) <= 4;
  items.forEach((item, index) => {
    if (item.type !== 'role') return;
    const before = items[index - 1];
    const after = items[index + 1];
    const named = [before, after].find((other) => other?.type === 'person' && !other.role);
    const plain = index > 1 && plainName(before) ? before : plainName(after) ? after : null;
    if (named) named.role = item.role;
    else if (plain) Object.assign(plain, { type: 'person', person: plain.text, role: item.role });
  });

  const business = items.find((item) => item.type === 'business') ?? items.find((item) => item.type === 'text' || item.type === 'kind');
  const usable = business && words(business.text) <= 8 && !NOT_A_NAME.test(business.text);
  const places = items.filter((item) => item !== business && (item.type === 'place' || item.type === 'text') && words(item.text) <= 4 && !NOT_A_PLACE.test(item.text));
  const person = items.find((item) => item.type === 'person');
  return {
    business: usable ? business.text : '',
    city: places.slice(0, 3).map((item) => item.text).join(', '),
    person: person?.person ?? '',
    role: person?.role ?? '',
    address: items.find((item) => item.type === 'address')?.text ?? '',
    industry: kindOf(parts.join(', ')) || 'other',
  };
}
