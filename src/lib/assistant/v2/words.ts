/**
 * The message-word helpers shared by the legacy state (`./state`, which re-exports them) and the S7 core pipeline's
 * degraded mode: fold, small talk and the product words of a message. Split out of state.ts so the core path does
 * not load the legacy follow-up interpreter (C8 regex budget); the code is moved verbatim, behaviour is unchanged.
 */
import type { SessionState } from "./contracts";

type Diet = NonNullable<SessionState["constraints"]["diet"]>[number];

/** Greetings / thanks / meta questions (tested on folded text): nothing to look up. */
export const SMALL_TALK = /^\s*(zivi?j+o+|zdravo+|hej+|hell?o+|hi+|ojla+|dober\s+(dan|vecer|jutro)|lep\s+pozdrav|hvala\w*|najlepsa\s+hvala|super|ok(ej)?|v\s+redu|adijo|nasvidenje|lp|kaj\s+(vse\s+)?znas|kdo\s+si|kaj\s+si|kako\s+si)\b[\s!?.,:;)(-]*(\w+[\s!?.,:;)(-]*){0,3}$/;

/** True when the message is a greeting, thanks or a question about the assistant itself. */
export function isSmallTalk(text: string): boolean {
  return SMALL_TALK.test(fold(text).trim());
}

/** Lowercase + strip Slovenian diacritics (users often type "pokazi se druge"). */
export function fold(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
}

export const CHEAPER = /\b(ceneje|cenejs\w*|cenejsi\w*|pocenej\w*|bolj\s+poceni|manj\s+drag\w*)\b/;
export const SAME = /\b(enak\w*|isto|podobn\w*|tak\w*\s+kot)\b/;

/** Euro amounts in words ("dveh" = 2, "petih" = 5), folded; the inflected forms a budget phrase takes. */
export const EURO_WORDS: Record<string, number> = {
  en: 1, ena: 1, eno: 1, enega: 1, enem: 1,
  dva: 2, dve: 2, dveh: 2, dvema: 2,
  tri: 3, trije: 3, treh: 3, tremi: 3,
  stiri: 4, stirih: 4, stirje: 4,
  pet: 5, petih: 5, sest: 6, sestih: 6, sedem: 7, sedmih: 7, osem: 8, osmih: 8, devet: 9, devetih: 9,
  deset: 10, desetih: 10, petnajst: 15, petnajstih: 15, dvajset: 20, dvajsetih: 20, trideset: 30, tridesetih: 30,
  petdeset: 50, petdesetih: 50, sto: 100, stotih: 100,
};
export const EURO_WORD_RE = Object.keys(EURO_WORDS).sort((a, b) => b.length - a.length).join("|");
// Unit: €, eur*, evr*, and the slang "jurj" ("do 2 jurja" = 2 €). Leads: a limit ("do", "pod", "največ"), what the user
// has ("imam (samo) 5 evrov", "z 5 evri") and a whole-euro "za" ("kosilo za 5 jurjev"); "za 1,19 €" names a price.
export const EURO_UNIT = String.raw`\s*(?:€|eur\w*|evr\w*|jur(?:j\w*)?\b)`;
export const BUDGET = new RegExp(
  String.raw`(?:(?:\bdo\b|\bne\s+vec\s+kot\b|\bmanj\s+kot\b|\bkvecjemu\b|\bnajvec\b|\bmax\w*\b|\bproracun\w*\b|\bbudget\b|\bpod\b|\bimam\b(?:\s+(?:samo|le|se|kvecjemu))?|\b[zs]\b)\s*(?:je\s+|od\s+)?(\d{1,4}(?:[.,]\d{1,2})?|(?:${EURO_WORD_RE})\b)|\bza\s+(\d{1,3}|(?:${EURO_WORD_RE})\b)(?![.,]\d)|\b(\d{1,4}(?:[.,]\d{1,2})?)(?=${EURO_UNIT}\s+ali\s+manj\b))${EURO_UNIT}`,
);

/**
 * Review S8 M2: the leads added in S8 ("ne več kot", "manj kot", "kvečjemu", "N € ali manj") are read as a budget only
 * when nothing marks them as something else. A budget persists and caps tool results, so when in doubt there is none:
 * - a negated lead is a minimum ("ne manj kot 5 €", "nič manj kot 5 €", "ne sme biti manj kot 5 €");
 * - a per-unit limit is not the total ("manj kot 1 € na kos", "ne več kot 2 eur na osebo", "… /kg", "na kg manj kot 10 €");
 * - a past price is a question about history ("prej je stalo manj kot 3 €?", "… stalo manj kot 1 € prejšnji teden"),
 *   read in the clause that carries the amount; so is a present price question ("ali stane manj kot 3 €?").
 * The older leads ("do", "pod", "največ", …) keep their pre-S8 reading. Inputs are folded text (see fold()).
 */
const S8_BUDGET_LEAD = /^(?:ne\s+vec\s+kot|manj\s+kot|kvecjemu)\b/;
// Delta review M2: also "ne sme biti", "ne bo", "nočem", "ni" before "manj kot".
const NEGATED_BEFORE =
  /(?:^|[^a-z0-9])(?:ne|nic|nikakor|nikoli|ni|nocem\w*|ne\s+zelim\w*)(?:\s+(?:sme\w*|smel\w*|bo|bodo|bi|biti?|stati|stane\w*))*\s*$/;
// A unit that a count or a measure can precede ("za en kos", "na 1 kg"), and one that it cannot ("po osebi"; "za eno
// osebo" names a meal for one, whose limit is the total).
const PIECE_UNIT = String.raw`(?:kos(?:a|e|ov|u)?|kom|komad\w*|izdel\w*|artik\w*|enot\w*|pakiranj\w*|paket\w*|zavit\w*|zavoj\w*|steklenic\w*|plastenk\w*|flas\w*|konzerv\w*|skatl\w*|skatel\w*|vreck\w*|lonc\w*|plocevin\w*|kozar\w*|tablic\w*|rezin\w*|jajc\w*|porcij\w*|kg|kil(?:o|a|u|ogram\w*)|l|lit\w*|dl|ml|g|dag)`;
const PERSON_UNIT = String.raw`(?:oseb\w*|glav\w*|clovek\w*)`;
const PER_UNIT = String.raw`(?:(?:na|za|per|po)\s+(?:(?:(?:en|eno|enega|enem|1)\s*)?${PIECE_UNIT}|\d+\s*(?:g|dag|kg|ml|dl|l)|${PERSON_UNIT}|dan|teden|mesec))`;
// "manj kot 1 € na kos", "(na kos)", "… €/kg", the bare "manj kot 1 € kos".
const PER_UNIT_AFTER = new RegExp(String.raw`^\s*(?:ali\s+manj\s*)?(?:\/\s*[a-z0-9]|\(?\s*${PER_UNIT}\b|(?:kos(?:a|e|ov|u)?|kom|komad\w*)\b)`);
// The unit before the amount: "na kos manj kot 1 €", "cena na kg manj kot 10 €".
const PER_UNIT_BEFORE = new RegExp(String.raw`(?:^|[^a-z0-9])${PER_UNIT}\s*[,:]?\s*$`);
// A past price, read in the clause that carries the amount only: "prej sem rekel manj kot 10 €" and "to je bilo
// predrago, manj kot 5 €" are budgets.
const PAST_PRICE_VERB = /\b(?:stal[aoie]?|kostal\w*|je\s+bil[aoi]?|so\s+bil[aoi]?|bil[aoi]?\s+(?:je|so))\b/;

// Re-review M3 R-1: the S8 leads are a budget only when the clause is plausibly the shopper's own spending limit; when
// in doubt there is none (production 76a3d43 read none of these leads). On top of the rules above, rejected are:
// - any question: the sentence carrying the amount ends with "?" or the clause opens with "ali" / "koliko"
//   ("mleko manj kot 2 €?", "a pride to manj kot 5 €?", "ali stane manj kot 3 €?", "prej je stalo manj kot 3 €?");
// - a measure or pack unit right next to the amount: the price of a unit, not the total ("manj kot 5 € kila",
//   "meso manj kot 10 eur kg", "manj kot 2 € liter", "liter manj kot 1 €");
const UNIT_NEXT_AFTER = new RegExp(String.raw`^\s*(?:ali\s+manj\s*)?\(?\s*${PIECE_UNIT}\b`);
const MEASURE_UNIT = String.raw`(?:kos(?:a|e|ov|u)?|kom|komad\w*|kg|kil(?:o|a|u|ogram\w*)|l|lit(?:er|ra|ru|rov|ri|rih)|dl|ml|g|dag)`;
const UNIT_NEXT_BEFORE = new RegExp(String.raw`(?:^|[^a-z0-9])${MEASURE_UNIT}\s*[,:]?\s*$`);
// - money that is not the price of the goods, or a money flow other than buying, anywhere in the message: saving,
//   paying, spending, earning, getting money back, delivery and other fees, a voucher, a price elsewhere
//   ("privarčujem manj kot 2 €", "plačal sem manj kot 2 €", "porabim manj kot 20 €", "dobim manj kot 2 € nazaj",
//   "dostava manj kot 5 €", "poštnina kvečjemu 3 €", "bon manj kot 30 €", "drugje manj kot 2 €");
const NOT_GOODS_MONEY =
  /\b(?:plac\w*|porab\w*|zaprav\w*|privarc\w*|prispar\w*|sparam\w*|sparal\w*|zasluz\w*|dobi(?:m|s|mo|te|jo|l\w*)?|vrn\w*|vrac\w*|nazaj|zaracun\w*|odstej\w*|strosk\w*|strosek|dostav\w*|postnin\w*|bon(?:a|u|om|i|ov|e)?|vavcer\w*|kavcij\w*|napitnin\w*|provizij\w*|clanarin\w*|drugje|drugod|konkurenc\w*)\b/;
// - another verb in the clause than a request or a limit (the shopper is not the subject, or does something else with
//   the money): a 1st-person or 3rd-person-plural present form ("prišparam", "porabim", "stanejo"), a past participle
//   next to its auxiliary ("sem plačala", "je prišel"), an amount verb ("to pride manj kot 5 €", "znese manj kot
//   5 €"; read like a copula, so "kosilo, ki pride manj kot 10 €" stays). Kept: "rabim", "iščem", "želim", "imam",
//   "kupim", "prosim", "sem rekel", "bi kupil", … The few nouns with a verb ending ("džem", "balzam") are kept too.
const VERB_FORM = /^[a-z]{2,}(?:am|em|im|amo|emo|imo|ajo|ejo|ijo)$/;
const REQUEST_VERB =
  /^(?:imam\w*|mam|rabim\w*|iscem\w*|zelim\w*|hocem\w*|potrebujem\w*|kupim\w*|kupujem\w*|vzamem\w*|dodam\w*|s?kuham\w*|pripravim\w*|naredim\w*|specem\w*|prosim|dzem|balzam)$/;
const PARTICIPLE = /^[a-z]{2,}[aeiou]l[aoie]?$/;
const AUX = /^(?:sem|si|je|smo|ste|so|sta|bi|bom|bos|bo|bomo|boste|bodo)$/;
const REQUEST_PARTICIPLE = /^(?:rekl\w*|rekel|napisal\w*|mislil\w*|zelel\w*|hotel\w*|iskal\w*|rabil\w*|potreboval\w*|imel\w*|kupil\w*|narocil\w*)$/;
function otherVerb(clause: string): boolean {
  const t = clause.split(/[^a-z0-9]+/).filter(Boolean);
  return t.some((w, i) => {
    if (VERB_FORM.test(w)) return !REQUEST_VERB.test(w) && !/^[sz]$/.test(t[i - 1] ?? "");
    return PARTICIPLE.test(w) && !REQUEST_PARTICIPLE.test(w) && (AUX.test(t[i - 1] ?? "") || AUX.test(t[i + 1] ?? ""));
  });
}

// Review M3 A-H2: "manj kot N €" is also the ordinary way to state a difference, a saving, a discount or a coupon
// threshold, or to ask whether something is below N €; such a sentence is no shopping limit. Rejected:
// - a difference / saving / discount / reduction / coupon / spending-period word anywhere in the message
//   ("razlika je manj kot 1 €", "koliko prihranim, če kupim za manj kot 20 €", "kupon velja za nakup manj kot 30 €",
//   "manj kot 50 € mesečno");
const NOT_A_LIMIT_MESSAGE =
  /\b(?:razlik\w*|prihran\w*|popust\w*|znizan\w*|znizal\w*|znizanj\w*|kupon\w*|pri\s+nakupu|mesecn\w*|tedensk\w*|dnevn\w*|letn[oaie]|(?:na|vsak|vsaki|vsako)\s+(?:dan|teden|mesec|leto))\b/;
// - "cheaper / dearer by" in the clause that carries the amount ("kateri sir je cenejši za manj kot 1 €");
const CHEAPER_DEARER_CLAUSE = /\b(?:ceneje|cenejs\w*|drazje|drazj\w*)\b/;
// - a statement or yes/no question about a price: a copula or price verb in that clause before the amount ("popust je
//   manj kot 1 €", "ali je mleko manj kot 1 €?", "je to manj kot 5 €?", "to je 2 € ali manj ceneje"). Not after a
//   relative "ki" / "kar" or a wish "naj" ("kosilo, ki stane manj kot 10 €", "naj bo manj kot 10 €"), and not when the
//   clause names the budget itself ("proračun je manj kot 20 €").
const COPULA =
  /(?:^|[^a-z0-9])(?:([a-z]+)\s+)?(?:je|so|sta|bo|bodo|ni|niso|stane\w*|kosta\w*|pride\w*|znes\w*|znas\w*|velja\w*|ostane\w*|izpade\w*)(?=[^a-z0-9]|$)/g;
const COPULA_OK_AFTER = /^(?:ki|kar|naj)$/;
const BUDGET_NAMED = /\b(?:proracun\w*|budget\w*|limit\w*|omejitev\w*|na\s+voljo)\b/;
function notALimit(message: string, clause: string, clauseBefore: string, clauseAfter: string): boolean {
  if (NOT_A_LIMIT_MESSAGE.test(message) || CHEAPER_DEARER_CLAUSE.test(clause)) return true;
  if (BUDGET_NAMED.test(clauseBefore)) return false;
  for (const part of [clauseBefore, clauseAfter]) {
    for (const m of part.matchAll(COPULA)) if (!m[1] || !COPULA_OK_AFTER.test(m[1])) return true;
  }
  return false;
}

/**
 * True when a BUDGET match with an S8 lead is not a budget (see above); always false for the older leads. Re-review M3
 * N-1: only a match that itself starts with an S8 lead, or is the bare "N € ali manj" form (the match starts with the
 * amount), is guarded; an older lead followed by "ali manj" ("za 10 € ali manj", "do 10 € ali manj", "imam 10 € ali
 * manj") reads exactly as on production 76a3d43.
 */
export function s8BudgetLeadRejected(before: string, match: string, after: string): boolean {
  const lead = match.trimStart();
  const bareAliManj = /^\d/.test(lead) && /^\s*ali\s+manj\b/.test(after);
  if (!S8_BUDGET_LEAD.test(lead) && !bareAliManj) return false;
  if (/^manj\s+kot\b/.test(lead) && NEGATED_BEFORE.test(before)) return true;
  if (PER_UNIT_AFTER.test(after) || PER_UNIT_BEFORE.test(before)) return true;
  // The clause around the amount: from the last , ; . ! ? before it up to the next one after it.
  const clauseBefore = before.slice(Math.max(before.lastIndexOf(","), before.lastIndexOf(";"), before.lastIndexOf("."), before.lastIndexOf("!"), before.lastIndexOf("?")) + 1);
  const end = after.search(/[,;.!?]/);
  const clauseAfter = end < 0 ? after : after.slice(0, end);
  // A question: the sentence ends with "?", or the clause opens with "ali" / "koliko".
  const question = /^[^.!]*\?/.test(after) || /^\s*(?:ali|al|koliko)\b/.test(clauseBefore);
  const clause = `${clauseBefore} ${match} ${clauseAfter}`;
  const message = `${before} ${match} ${after}`;
  if (notALimit(message, clause, clauseBefore, clauseAfter)) return true;
  if (PAST_PRICE_VERB.test(clause)) return true;
  if (UNIT_NEXT_AFTER.test(after) || UNIT_NEXT_BEFORE.test(clauseBefore)) return true;
  if (NOT_GOODS_MONEY.test(message)) return true;
  if (otherVerb(clauseBefore) || otherVerb(clauseAfter)) return true;
  if (question) return true;
  // The other clauses of the sentence that carries the amount.
  const sentenceBefore = before.slice(Math.max(before.lastIndexOf("."), before.lastIndexOf("!"), before.lastIndexOf("?")) + 1);
  const sentenceEnd = after.search(/[.!?]/);
  const others = [
    ...sentenceBefore.slice(0, sentenceBefore.length - clauseBefore.length).split(/[,;]/),
    ...(end < 0 ? [] : (sentenceEnd < 0 ? after : after.slice(0, sentenceEnd)).slice(end + 1).split(/[,;]/)),
  ];
  return !shoppersOwnRequest(clauseBefore, clauseAfter.replace(/^\s*ali\s+manj\b/, ""), others);
}

// Re-review M3 N-2: on top of the rejections above, an S8 lead is a budget only on POSITIVE evidence that the clause is
// the shopper's own request; a denylist of other subjects, verbs and money nouns keeps leaking ("včeraj sem kupil sir za
// manj kot 3 €", "sosed ima manj kot 5 €", "pokojnina manj kot 700 €"). Evidence, read in the clause that carries the
// amount (the amount itself and an "ali manj" after it left out):
// - a 1st-person request or cooking verb ("rabim", "iščem", "imam", "kupujem", "skuham", "prosim", …), an imperative
//   ("pokaži", "poišči", "predlagaj", "sestavi", …), a wish ("naj bo", "rad bi", "bi kupil"), "sem rekel / napisal", or
//   the budget named ("proračun", "limit");
// - or an elliptical request: every word is a goods or meal word, a filler ("za", "in", "vse skupaj", "mi"), a number or
//   a person word ("mleko manj kot 10 €", "kosilo za 2 osebi manj kot 10 €", "nakup za vse skupaj manj kot 20 €"), or
//   the clause is a relative "ki / kar stane" after such a clause. Then every other clause of the sentence must be
//   evidence, elliptical too, or a price complaint ("to je bilo predrago, manj kot 5 €"): "kosilo za 4 osebe, manj kot
//   20 €" and "manj kot 10 €" alone are budgets, "super, manj kot 5 €" and "v Hoferju je mleko poceni, sir manj kot 5 €"
//   are not.
// Unknown product words give no budget (production 76a3d43 set none): when in doubt, no deterministic result (D20).
const REQUEST_WORD =
  /^(?:imam|imamo|mam|rabim\w*|iscem\w*|zelim\w*|hocem\w*|potrebujem\w*|kupim\w*|kupujem\w*|vzamem\w*|s?kuham\w*|pripravim\w*|naredim\w*|specem\w*|prosim|(?:pokazi|poisci|isci|najdi|predlagaj|priporoci|svetuj|daj|sestavi|izberi|dodaj|naredi|pripravi|ponudi)(?:te)?|proracun\w*|budget\w*|limit\w*|omejitev\w*)$/;
const WISH_PARTICIPLE = /^(?:kupil\w*|imel\w*|rabil\w*|zelel\w*|hotel\w*|iskal\w*|potreboval\w*|narocil\w*|rad|rada|radi)$/;
const SAID_PARTICIPLE = /^(?:rekl\w*|rekel|napisal\w*|mislil\w*|omenil\w*)$/;
const GOODS_WORD = new RegExp(
  "^(?:" +
    [
      // meals and the purchase itself
      "kosil", "vecerj", "zajtrk", "malic", "obrok", "recept", "jed", "jedi", "hran", "pijac", "sestavin", "nakup",
      "kosaric", "izdelk", "artikl", "namirnic",
      // common groceries
      "mlek", "mlecn", "sir", "skut", "jogurt", "kefir", "smetan", "masl", "jajc", "jajck", "kruh", "peciv", "testenin",
      "riz", "mok", "sladkor", "olj", "kav", "caj", "sok", "vod", "piv", "vin", "mes", "piscan", "perutnin", "govedin",
      "svinjin", "salam", "sunk", "klobas", "hrenovk", "rib", "tun", "sadj", "sadn", "jabolk", "banan", "pomaranc",
      "zelenjav", "krompir", "paradiznik", "solat", "cebul", "sladolad", "cokolad", "sladkarij", "sladk", "piskot",
      "cips", "grickalk", "namaz", "omak", "zacimb", "kosmic", "musli", "cistil", "plenic",
    ].join("|") +
    ")(?:[a-z]{0,4})$",
);
const BUDGET_FILLER =
  /^(?:\d+|za|in|pa|ter|vse|vsega|vsi|skupaj|prosim|mi|nam|zame|z|s|iz|brez|tudi|samo|le|nekaj|raje|rajsi|oseb\w*|en|ena|eno|enega|dva|dve|dveh|tri|treh|stiri|stirih|pet|petih|sest|sedem|osem|devet|deset)$/;
const PRICE_COMPLAINT = /\b(?:predrag\w*|predraz\w*|prevec)\b/;
const tokens = (s: string) => s.split(/[^a-z0-9]+/).filter(Boolean);
function requestEvidence(clause: string): boolean {
  const t = tokens(clause);
  if (/\bnaj\s+(?:bo|bodo|bosta|bi)\b/.test(clause)) return true;
  return t.some((w, i) =>
    REQUEST_WORD.test(w) ||
    (WISH_PARTICIPLE.test(w) && (t[i - 1] === "bi" || t[i + 1] === "bi")) ||
    (SAID_PARTICIPLE.test(w) && AUX.test(t[i - 1] ?? "") && t[i - 1] !== "bi"),
  );
}
const elliptical = (clause: string) => tokens(clause).every((w) => GOODS_WORD.test(w) || BUDGET_FILLER.test(w));
function shoppersOwnRequest(clauseBefore: string, clauseAfter: string, others: string[]): boolean {
  const clause = `${clauseBefore} ${clauseAfter}`;
  if (requestEvidence(clause)) return true;
  // "kosilo, ki stane manj kot 10 €": the relative describes the goods of the clause before it.
  const relative = /^\s*(?:ki|kar)\s+(?:stane\w*|kosta\w*|pride|bo|bodo|je)\s*$/.test(clauseBefore);
  if (!relative && !elliptical(clause)) return false;
  if (relative && !elliptical(clauseAfter)) return false;
  return others.every((o) => elliptical(o) || requestEvidence(o) || PRICE_COMPLAINT.test(o));
}

/** The first BUDGET match in folded text that is a budget (S8 leads guarded by s8BudgetLeadRejected), or null. */
export function matchBudget(f: string): RegExpMatchArray | null {
  for (const m of f.matchAll(new RegExp(BUDGET.source, "g"))) {
    const at = m.index ?? 0;
    if (!s8BudgetLeadRejected(f.slice(0, at), m[0], f.slice(at + m[0].length))) return m;
  }
  return null;
}

export const DIETS: [RegExp, Diet][] = [
  [/\bbre[sz]\s+laktoz\w*|\blaktoz\w*\s+free|\bbre[sz]laktoz/, "lactose_free"],
  [/\bbre[sz]\s+gluten\w*|\bbre[sz]gluten/, "gluten_free"],
  [/\bvegan\w*/, "vegan"],
  [/\bvegetarijan\w*|\bbrez\s+mes\w*/, "vegetarian"],
  [/\bbio\b|\beko\b|\bekolos\w*|\bbiolos\w*/, "organic"],
];

/** "(potem pa) navadno" that names no product ("… navadno." / "navadno, do 2 €"): not a product word for contentWords. */
export const PLAIN_BARE = /(?:^|\b(?:potem\s+pa|pa\s+kar|kar|raje|vseeno|lahko\s+tudi|tudi|samo|pa)\s+)navadn\w*(?=\s*(?:[.,;!?]|$))/g;

/** "brez X" where X is not a diet word or a card/condition word → exclusion term. */
export const EXCLUDE = /\b(?:brez|ne\s+maram|nocem|ne\s+zelim|izkljuci)\s+([a-z]{3,})/g;

/** Words that carry no product meaning (verbs of the chat, pronouns, ordinals, constraint vocabulary). */
export const FILLER = new Set(
  (
    "shrani shranis zapomni dodaj dodajte odstrani izbrisi zbrisi odpri pokazi prikazi daj najdi poisci isci iscem rad rada bi zelim hocem " +
    "mi me ga jo ju jih ta to tisti tista tisto tistega tisto tega ono onega tole tale ki kar ker kaj kateri katera katero je so bo naj se sem si " +
    "prosim hvala ok okej no pa in ali ampak raje vendar tudi samo le se vec manj bolj zelo kak kaksen kaksno nekaj neko " +
    "v na za do od pod nad z s iz k h po pri med brez cez " +
    "prvi prva prvo prvega drugi druga drugo drugega tretji tretja tretje tretjega cetrti peti sesti zadnji zadnja zadnje zadnjega stevilka st " +
    "moj moja moje mojo katalog katalogu seznam seznamu shranjene shranjenih letak letaku izdelek izdelka izdelke " +
    "eur evro evra evri evrov euro eura cena ceni ceneje cenejse cenejsi poceni budget proracun najvec max maksimalno " +
    "enako enak enaka isto podobno podobnega druge drugih ostale ostalih naslednje naslednjo stran zadetke moznosti vecje manjse pakiranje " +
    "stane stanejo koliko stal stala stalo stali skupaj skupno skupni znese znesek placam taksen taksna taksno taksni taksne taksnih takih " +
    "teh tej bom bos bomo dodaj dodam kupi kupim vzemi vzamem rabim potrebujem ena eno dva dve tri stiri pet sest sedem osem devet deset " +
    "kos kosa kosov komad komada kom moznost izbira izbiro alternativa alternativo alternative kaksna kaksne kaksnega kaksni kaksnih " +
    "zdaj sedaj zdej cem pocem kej imate imas imajo imamo " +
    // R7-5e: colloquial »(i)mate / maš / mam / rabim / kolko« and »al / oz.« are chat words, never product words.
    "mate mas mam mamo maste rabis rabimo rabite kolko al oz " +
    // "Which" (incl. colloquial kero/ktero) and "pays off most / best value": a ranking of what is shown, not a product.
    "katere katerega kero kera keri kere kerega ktero ktera kteri ktere kterega najbolj najbol splaca splaci splacajo izplaca " +
    "najugodnejse najugodnejsi najugodnejsa najugodnejso najcenejse najcenejsi najcenejsa najcenejso " +
    // Letting a diet go ("v redu, potem pa navadno", "ni treba, da je brez", "lahko tudi z laktozo").
    // ("navadno" itself is stripped by contentWords only when it names no product: "navadni jogurt" is a product.)
    "redu potem nato treba nujno potrebno pomembno laktozo laktoza glutenom " +
    // Colloquial chat words ("dej ga shranit", "Super, to bom kupil.", "pa kak drug?"): no product named.
    "dej dejte dajte vrzi spravi super odlicno fajn kupil kupila kupili vzel vzela drug drugacen drugacna drugacno drugacnega " +
    // List framing ("Delam seznam. Pokaži ..."): the product is what follows.
    "delam delamo pripravljam"
  ).split(/\s+/),
);

/** Product words of a message once constraints, referents and chat verbs are taken out ("vino do 5 €" → ["vino"]). */
export function contentWords(text: string): string[] {
  let f = fold(text).replace(BUDGET, " ").replace(new RegExp(CHEAPER.source, "g"), " ").replace(new RegExp(SAME.source, "g"), " ");
  for (const [re] of DIETS) f = f.replace(new RegExp(re.source, "g"), " ");
  f = f.replace(new RegExp(EXCLUDE.source, "g"), " ").replace(PLAIN_BARE, " ");
  return f
    .split(/[^a-z]+/)
    .filter((w) => w.length >= 3 && !FILLER.has(w));
}
