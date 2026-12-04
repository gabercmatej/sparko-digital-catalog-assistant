/**
 * Browser conversations for the Chat V2 release harness (evals/browser). Every conversation is multi-turn and runs on
 * every project (mobile-390, desktop-1440), so 18 scripts = 36 browser conversations per full run.
 *
 * entry = how the conversation reaches the chat, and where the page lifecycle event happens:
 * - load:    a fresh full load of "/" and the FIRST message sent as soon as the composer is usable (probe race).
 * - refresh: turn(s) up to `breakAfter`, then page.reload(), and the next message sent right after the reload.
 * - direct:  turn(s) up to `breakAfter`, then a hard navigation away (/letak) and back to "/" by URL, then continue.
 * - home:    the first message is submitted from the Home composer (/domov), the rest are typed in the chat.
 *
 * `expect` is an optional, lenient content hint per turn (case-insensitive regex source). A miss is recorded as an
 * annotation, never a failure: answer quality is measured by the text evals; this harness measures the V2 path.
 */
export type Entry = "load" | "refresh" | "direct" | "home";
export type BrowserTurn = { user: string; expect?: string };
export type BrowserConversation = { id: string; entry: Entry; breakAfter?: number; turns: BrowserTurn[] };

export const CONVERSATIONS: BrowserConversation[] = [
  // ---- first message right after load
  { id: "c01", entry: "load", turns: [{ user: "Koliko stane mleko?", expect: "mlek" }, { user: "In jogurt?", expect: "jogurt" }, { user: "Kateri od teh je cenejši?" }] },
  { id: "c02", entry: "load", turns: [{ user: "Kaj je v akciji?" }, { user: "Pokaži samo sadje in zelenjavo" }] },
  { id: "c03", entry: "load", turns: [{ user: "Rabim nekaj za zajtrk za 4 osebe" }, { user: "Brez glutena, prosim", expect: "glut" }] },
  { id: "c04", entry: "load", turns: [{ user: "Imate kavo v akciji?", expect: "kav" }, { user: "Katera je najcenejša?" }] },
  { id: "c05", entry: "load", turns: [{ user: "zaseka" }, { user: "Na kateri strani kataloga je?" }] },
  // ---- refresh between turns
  { id: "c06", entry: "refresh", turns: [{ user: "Koliko stane maslo?", expect: "masl" }, { user: "Pa margarina?" }, { user: "Kaj od tega je bolj ugodno?" }] },
  { id: "c07", entry: "refresh", turns: [{ user: "Predlagaj kosilo za družino s 4 člani do 20 €" }, { user: "Zamenjaj meso z ribo", expect: "rib" }] },
  { id: "c08", entry: "refresh", turns: [{ user: "Je pivo v akciji?", expect: "piv" }, { user: "Kolikšen je popust?" }] },
  { id: "c09", entry: "refresh", breakAfter: 1, turns: [{ user: "Kaj priporočaš za piknik?" }, { user: "Dodaj še nekaj za pit" }, { user: "Koliko bi bilo vse skupaj?" }] },
  // ---- hard navigation away and directly back to the chat URL
  { id: "c10", entry: "direct", turns: [{ user: "Iščem čokolado", expect: "čokolad" }, { user: "Katera ima največji popust?" }] },
  { id: "c11", entry: "direct", turns: [{ user: "Do kdaj velja katalog?" }, { user: "Kdaj pride nov katalog?" }] },
  { id: "c12", entry: "direct", turns: [{ user: "Imate plenice?" }, { user: "Kakšne velikosti so?" }] },
  { id: "c13", entry: "direct", breakAfter: 1, turns: [{ user: "Recept za palačinke" }, { user: "Kaj od sestavin je v akciji?" }, { user: "Koliko stanejo jajca?", expect: "jajc" }] },
  // ---- Home composer submit, then follow-ups in the chat
  { id: "c14", entry: "home", turns: [{ user: "Koliko stane mleko?", expect: "mlek" }, { user: "In kruh?", expect: "kruh" }] },
  { id: "c15", entry: "home", turns: [{ user: "Kaj je v akciji od mesa?" }, { user: "Kaj pa piščanec?", expect: "piščan|piscan" }] },
  { id: "c16", entry: "home", turns: [{ user: "Kaj naj kupim za vikend?" }, { user: "Nekaj sladkega" }, { user: "Kaj od tega je pod 3 €?" }] },
  { id: "c17", entry: "home", turns: [{ user: "Imate mleko brez laktoze?", expect: "laktoz" }, { user: "In sir brez laktoze?" }] },
  { id: "c18", entry: "home", turns: [{ user: "Kaj je v katalogu INTERSPAR?" }, { user: "Kaj je v njem za otroke?" }] },
];
