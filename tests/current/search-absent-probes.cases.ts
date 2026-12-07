// R2 dev probe set (search for absent queries), Lead 3. Developer-written; NOT the blind / holdout set.
// Each absent probe carries `exists`: a regex over the folded product NAME that says "this product IS the thing
// asked for" (for multi-word probes: carries every asked word together). The test asserts it matches no chat-facing
// product, so every absent probe is verified absent on the dataset of 2026-12-07; a catalog that adds the item turns
// the probe red instead of silently scoring a correct hit as a false positive.
// Classes: a = bare prefix of a catalog word, not an inflection (mak → makaroni); b = the word is only a modifier,
// flavour, ingredient, toy or pet-food word in the catalog (cimet → sirup jabolko & cimet); c = multi-word query whose
// words exist only on different rows; d = short / typo-prone tokens that would fuzzy-match junk; plain = colloquial
// grocery words with no catalog row; variant = inflected / no-diacritics / typo spellings of absent items.
// Present probes are colloquial / phonetic / typo spellings of items the catalogs DO carry (they must keep a
// confident relevant row in the top 5).

export type AbsentClass = "a" | "b" | "c" | "d" | "plain" | "variant";

export type AbsentProbe = { query: string; cls: AbsentClass; exists: RegExp };
export type PresentProbe = { query: string; relevant: RegExp };

export const DEV_AS_OF = "2026-12-07";

export const devFold = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[čć]/g, "c")
    .replace(/š/g, "s")
    .replace(/ž/g, "z")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");

const a = (query: string, exists: RegExp): AbsentProbe => ({ query, cls: "a", exists });
const b = (query: string, exists: RegExp): AbsentProbe => ({ query, cls: "b", exists });
const c = (query: string, exists: RegExp): AbsentProbe => ({ query, cls: "c", exists });
const d = (query: string, exists: RegExp): AbsentProbe => ({ query, cls: "d", exists });
const plain = (query: string, exists: RegExp): AbsentProbe => ({ query, cls: "plain", exists });
const variant = (query: string, exists: RegExp): AbsentProbe => ({ query, cls: "variant", exists });

export const ABSENT_PROBES: AbsentProbe[] = [
  // (a) bare prefix of a longer catalog word (makaroni, rumeni, lanski, sledi, hrenovke, bobi, pesto …)
  a("mak", /\bmak(a|u|om)?\b|\bmakov/),
  a("rum", /\brum(a|u|om)?\b/),
  a("lan", /\blan(u|a|om)?\b|\blanen/),
  a("sled", /\bsled(a|u|om|i)?\b/),
  a("proso", /\bpros(o|a|en|ena)\b/),
  a("oves", /\boves\b|\bovs(a|en|ena|eni|eno)\b/),
  a("gos", /\bgos(i|ja|ji|ka|jo)?\b/),
  a("hren", /\bhren(a|u)?\b/),
  a("bob", /\bbob(a|u|ov)?\b/),
  a("pesa", /^(bio )?(rdec[a-z]* |kuhan[a-z]* )?pes(a|e)\b/),
  // (b) the word is only a flavour / ingredient / modifier / toy / pet-food word in the catalogs
  b("cimet", /^(bio )?(mlet[a-z]* )?cimet/),
  b("lešniki", /^(bio )?(cel[a-z]* |mlet[a-z]* |prazen[a-z]* )?lesniki?\b/),
  b("višnje", /^(bio )?visnj(e|a)\b/),
  b("sezam", /^(bio )?(oluscen[a-z]* )?sezam\b/),
  b("sončnična semena", /soncnic[a-z]* semen/),
  b("jagnjetina", /^(sveza )?jagnjet|jagnjec[a-z]* (meso|stegno|kare)/),
  b("mango", /^(bio )?mango\b(?! ?[-&])/),
  b("karamela", /^karamel(a|e|ni bonboni)\b/),
  b("korenček", /^(bio )?korenc/),
  b("miška", /^(sladkorn[a-z]* )?misk/),
  b("medved", /^(gumi |zelatin[a-z]* )?medved/),
  b("kava brez kofeina", /brez kofein|dekofein/),
  b("hrana za ptice", /ptic/),
  b("hrana za ribice", /hran[a-z]* za (ribic|akvarij)|akvarij/),
  b("kokos", /^(bio )?kokos(\b|ov oreh)/),
  b("kokosovo olje", /kokosov[a-z]* olj/),
  b("bazilika", /^(bio )?(suh[a-z]* )?bazilik/),
  b("origano", /^(bio )?origan/),
  b("kurkuma", /^(bio )?(mlet[a-z]* )?kurkum/),
  b("lešnikov namaz brez sladkorja", /lesnik[a-z]* namaz[a-z ]*brez sladkor/),
  b("pasja igrača", /pasj[a-z]* igrac|igrac[a-z]* za pse/),
  // (c) multi-word: each word exists, never on one row
  c("kozje mleko", /kozj[a-z]* mlek/),
  c("mandljevo mleko", /mandljev[a-z]* (mlek|napit)/),
  c("ovseno mleko", /ovs[a-z]* (mlek|napit)/),
  c("rjavi sladkor", /rjav[a-z]* sladkor|trsn[a-z]* sladkor/),
  c("rjavi riž", /rjav[a-z]* riz|polnozrnat[a-z]* riz/),
  c("polnozrnate testenine", /polnozrnat[a-z]* (testenin|spaget|penne|sveder|makaron|peresnik)/),
  c("temna čokolada z mandlji", /(temn|grenk)[a-z]* cokolad[a-z ]*mandlj/),
  c("kozji jogurt", /kozj[a-z]* jogurt/),
  c("veganski sir", /vegansk[a-z]* sir/),
  c("bio kozji sir", /bio[a-z ]*kozj[a-z]* sir/),
  c("muškatni orešček", /muskatn/),
  c("sladoled brez laktoze", /sladoled[a-z ]*brez laktoz/),
  c("brezglutenska pica", /(brezglutensk|brez glutena)[a-z ]*pic/),
  // (d) short / typo-prone tokens (no junk fuzzy matches)
  d("grah", /\bgrah/),
  d("lint", /\blint\b/),
  d("brinje", /brinj/),
  d("kumina", /kumin/),
  d("ribez", /ribez/),
  d("koper", /\bkoper\b|\bkopr/),
  d("tikev", /\btikv|\btikev/),
  d("dren", /\bdren\b|drenov/),
  // plain: colloquial grocery words with no catalog row
  plain("rakija", /\brakij/),
  plain("šnops", /\bsnops/),
  plain("cuker", /\bcuker/),
  plain("fižol", /\bfizol/),
  plain("burek", /\burek/),
  plain("žganci", /\bzganc/),
  plain("kumara", /\bkumar/),
  plain("buča", /\bbuc(a|e|o|ni|na)\b/),
  plain("čemaž", /\bcemaz/),
  plain("drobnjak", /\bdrobnjak/),
  plain("peteršilj", /\bpetersilj/),
  plain("timijan", /\btimijan/),
  plain("rožmarin", /\brozmarin/),
  plain("žajbelj", /\bzajbelj/),
  plain("lovor", /\blovor/),
  plain("mlinci", /\bmlinc/),
  plain("laneno seme", /\blanen/),
  plain("wc papir", /papir/),
  // variant: inflected / no-diacritics / typo spellings of absent items
  variant("makom", /\bmak(a|u|om)?\b|\bmakov/),
  variant("ovsa", /\boves\b|\bovs(a|en|ena|eni|eno)\b/),
  variant("lesniki", /^(bio )?(cel[a-z]* |mlet[a-z]* |prazen[a-z]* )?lesniki?\b/),
  variant("visnje", /^(bio )?visnj(e|a)\b/),
  variant("cimetom", /^(bio )?(mlet[a-z]* )?cimet/),
  variant("sezama", /^(bio )?(oluscen[a-z]* )?sezam\b/),
  variant("jagnjetine", /^(sveza )?jagnjet|jagnjec[a-z]* (meso|stegno|kare)/),
  variant("kokosa", /^(bio )?kokos(\b|ov oreh)/),
  variant("zajbelj", /\bzajbelj/),
  variant("rozmarin", /\brozmarin/),
  variant("fizol", /\bfizol/),
  variant("snops", /\bsnops/),
  variant("cemaz", /\bcemaz/),
  variant("bučo", /\bbuc(a|e|o|ni|na)\b/),
  variant("rakijo", /\brakij/),
  variant("kumare", /\bkumar/),
  variant("drobnjaka", /\bdrobnjak/),
];

export const PRESENT_PROBES: PresentProbe[] = [
  { query: "ovčji sir", relevant: /ovcj[a-z]* sir|\bsir\b.*ovcj/ },
  { query: "paradajz", relevant: /paradiznik|paradajz/ },
  { query: "čevapčiči", relevant: /cevapcic/ },
  { query: "cevapcici", relevant: /cevapcic/ },
  { query: "kokice", relevant: /pokovk|kokic/ },
  { query: "sladoled", relevant: /sladoled/ },
  { query: "čips", relevant: /\bcips/ },
  { query: "kaki", relevant: /\bkaki\b/ },
  { query: "jgurt", relevant: /jogurt/ },
  { query: "mlkeo", relevant: /mlek/ },
  { query: "temno pivo", relevant: /temn[a-z]* pivo/ },
  { query: "kečap", relevant: /ketchup|kecap/ },
  { query: "tuš gel", relevant: /gel za tus|tus gel|gel za prhanje/ },
  { query: "plišasti medved", relevant: /plisast[a-z]* medved/ },
  { query: "kozji sir", relevant: /kozj[a-z]* sir/ },
  { query: "sampon", relevant: /\bsampon/ },
  { query: "cokolada", relevant: /cokolad/ },
  { query: "pomarance", relevant: /pomaranc/ },
  { query: "mineralka", relevant: /mineraln[a-z]* voda|voda[a-z ]*mineraln/ },
  { query: "kruh brez glutena", relevant: /kruh brez glutena/ },
  { query: "taft", relevant: /\btaft\b/ },
  { query: "olive taggiasche", relevant: /olive taggiasche/ },
  { query: "otroška zobna pasta", relevant: /otrosk[a-z]* zobn[a-z]* past/ },
  { query: "olivno olje", relevant: /oljcn[a-z]* olj|olivn[a-z]* olj/ },
  { query: "piščančje prsi", relevant: /piscanc[a-z]* (prsi|file)/ },
];
