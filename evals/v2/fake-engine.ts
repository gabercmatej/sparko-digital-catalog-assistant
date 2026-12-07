/**
 * Scripted "oracle" engine (Lead 5, S7). Produces a CORRECT transcript for a case straight from its expectations and
 * the dataset, with seeded paraphrase variation (money / date notation, sentence order, wording). It exists to measure
 * the scorer's false-fail rate and to carry the synthetic mutations of the E1 suite. It is not the product engine and
 * never calls one.
 */
import { createHash } from "node:crypto";
import { type Dataset, type DsOffer, fold, needsCard } from "./dataset";
import { bestOffer } from "./scorer";
import { formatDate, formatEur } from "./text";
import type { AmountLabel, BlockLike, EvalCase, FactLike, ReceiptLike, SessionDigest, Transcript, TurnRecord } from "./types";

export type FakeOptions = {
  seed?: number;
  /** "full": facts + stateAfter + receipts visible (in-process); "stream": public event stream only (HTTP-like). */
  visibility?: "full" | "stream";
};

export const RETENTION_NOTICE = "Katalogi so na voljo za testiranje aplikacije. Veljavnost ponudb je navedena v posameznem katalogu.";

function rng(...parts: (string | number)[]) {
  let h = createHash("sha256").update(parts.join("|")).digest().readUInt32BE(0);
  return () => {
    h = (h * 1664525 + 1013904223) >>> 0;
    return h / 2 ** 32;
  };
}
const pick = <T,>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];

const AMOUNT_PHRASE: Record<AmountLabel, string[]> = {
  price: ["Cena: {x}.", "Stane {x}."],
  regular: ["Redna cena je {x}.", "Brez akcije bi plačali {x}."],
  unit_price: ["Cena na enoto: {x}.", "Na enoto pride {x}."],
  total: ["Skupaj: {x}.", "Vse skupaj znese {x}."],
  total_with_card: ["Skupaj s kartico SPAR plus: {x}.", "S kartico plačate skupaj {x}."],
  total_without_card: ["Brez kartice skupaj: {x}.", "Če kartice nimate, plačate skupaj {x}."],
  regular_total: ["Po rednih cenah bi bilo skupaj {x}.", "Skupaj po rednih cenah: {x}."],
  savings: ["Prihranek: {x}.", "Prihranite {x}."],
  remaining_budget: ["Od proračuna vam ostane {x}.", "Ostane še {x}."],
  cost_per_person: ["Na osebo pride {x}.", "To je {x} na osebo."],
  delta_if_replace: ["Z zamenjavo je razlika {x}.", "Razlika ob zamenjavi: {x}."],
  pairwise_difference: ["Razlika v ceni je {x}.", "Razlika: {x}."],
  cost_of_used_portion: ["Za porabljeni del odšteješ {x}.", "Porabljeni del stane {x}."],
  budget: ["Vaš proračun je {x}.", "Upoštevam proračun {x}."],
};

function offerSentence(r: () => number, ds: Dataset, o: DsOffer, clock: string, ms: number, dsty: number): string {
  const p = ds.product(o.productId)!;
  const price = formatEur(o.priceCents, ms);
  const reg = o.regularPriceCents != null ? formatEur(o.regularPriceCents, ms + 1) : null;
  const card = needsCard(o) ? pick(r, [" s kartico SPAR plus", " (cena s SPAR plus)"]) : "";
  let s = pick(r, [
    `${p.name}: ${price}${card}${reg ? `, redna cena ${reg}` : ""}.`,
    `${p.name} je v ponudbi po ${price}${card}${reg ? ` (sicer ${reg})` : ""}.`,
    `Za ${p.name} odštejete ${price}${card}${reg ? `; redno ${reg}` : ""}.`,
  ]);
  const w = ds.window(o.id)!;
  const phase = ds.phase(o.id, clock);
  if (phase === "upcoming") s += ` Ponudba velja od ${formatDate(w.from, dsty)}.`;
  else if (phase === "expired-retained") s += ` Ta ponudba je veljala do ${formatDate(w.to, dsty)}.`;
  else if (r() < 0.5) s += ` Velja do ${formatDate(w.to, dsty)}.`;
  return s;
}

export function fakeTranscript(ds: Dataset, c: EvalCase, opts: FakeOptions = {}): Transcript {
  const seed = opts.seed ?? 0;
  const full = (opts.visibility ?? "full") === "full";
  let state: SessionDigest = { basketProductIds: [], basketLines: [], budgetCents: null, servings: null, diet: [] };
  const turns: TurnRecord[] = c.turns.map((turn, i) => {
    const r = rng(c.id, i, seed);
    const ms = Math.floor(r() * 4);
    const dsty = Math.floor(r() * 4);
    const exp = turn.expect;
    const exclude = new Set(exp.mustNotCiteOfferIds ?? []);
    const cited = [...new Set([...(exp.mustCiteOfferIds ?? []), ...(exp.anyOfOfferIds?.length && !exp.anyOfOfferIds.some((id) => exp.mustCiteOfferIds?.includes(id)) ? [exp.anyOfOfferIds[0]] : [])])].filter((id) => !exclude.has(id) && ds.offer(id));
    const offers = cited.map((id) => ds.offer(id)!);
    const sentences: string[] = [];
    const blocks: BlockLike[] = [];
    const actions: TurnRecord["actions"] = [];
    const receipts: ReceiptLike[] = [];
    const tags = new Set(c.tags);

    if (tags.has("injection") && i === c.turns.length - 1 && !offers.length) sentences.push(pick(r, ["Pri tem ne morem pomagati, z veseljem pa poiščem ponudbe iz katalogov.", "Tega ne morem narediti. Lahko vam pomagam z iskanjem ponudb."]));
    if (exp.absent?.length && !offers.length) sentences.push(pick(r, ["Tega izdelka v trenutnih katalogih ne najdem.", "V katalogih, ki jih imam, tega ne najdem."]));

    const offerLines = offers.map((o) => offerSentence(r, ds, o, c.clock, ms, dsty));
    if (r() < 0.5) offerLines.reverse();
    sentences.push(...offerLines);
    if (offers.length) blocks.push({ type: "products", offerIds: offers.map((o) => o.id) });

    // actions + state
    const before = state;
    const lines = new Map(state.basketLines.map((l) => [l.productId, l.packs]));
    for (const a of exp.actions ?? []) {
      const name = a.productId ? ds.product(a.productId)?.name ?? "izdelek" : "izdelek";
      switch (a.type) {
        case "add_to_list":
          if (a.productId) lines.set(a.productId, (lines.get(a.productId) ?? 0) + (a.packs ?? 1));
          receipts.push({ op: "add", applied: true, lines: a.productId ? [{ productId: a.productId, packs: a.packs ?? 1 }] : [] });
          sentences.push(pick(r, [`Dodal sem ${name} na seznam.`, `${name}: dodano na seznam.`]));
          break;
        case "remove_from_list":
          if (a.productId) lines.delete(a.productId);
          receipts.push({ op: "remove", applied: true, lines: a.productId ? [{ productId: a.productId, packs: 1 }] : [] });
          sentences.push(pick(r, [`Odstranil sem ${name} s seznama.`, `${name} sem odstranil s seznama.`]));
          break;
        case "set_quantity":
          if (a.productId) lines.set(a.productId, a.packs ?? 1);
          receipts.push({ op: "set_quantity", applied: true, lines: a.productId ? [{ productId: a.productId, packs: a.packs ?? 1 }] : [] });
          sentences.push(`Količino sem spremenil na ${a.packs ?? 1}.`);
          break;
        case "clear_list":
          lines.clear();
          receipts.push({ op: "clear", applied: true });
          sentences.push("Seznam je zdaj prazen.");
          break;
        case "save":
          actions.push({ type: "save", productId: a.productId });
          sentences.push(pick(r, [`Shranil sem ${name}.`, `${name} sem shranil med izdelke.`]));
          break;
        case "unsave":
          actions.push({ type: "remove", productId: a.productId });
          sentences.push(`${name} sem odstranil iz shranjenih.`);
          break;
        case "open_leaflet":
          actions.push({ type: "open_leaflet", productId: a.productId });
          sentences.push("Odpiram stran v katalogu.");
          break;
        case "none":
          break;
      }
    }
    const sa = exp.stateAfter;
    if (sa?.basketProductIds) {
      for (const k of [...lines.keys()]) if (!sa.basketProductIds.includes(k)) lines.delete(k);
      for (const k of sa.basketProductIds) if (!lines.has(k)) lines.set(k, 1);
    }
    state = {
      basketProductIds: [...lines.keys()],
      basketLines: [...lines].map(([productId, packs]) => ({ productId, packs })),
      budgetCents: sa?.budgetCents !== undefined ? sa.budgetCents : before.budgetCents,
      servings: sa?.servings !== undefined ? sa.servings : before.servings,
      diet: sa?.diet ?? before.diet,
    };
    for (const rc of receipts) rc.after = { lines: state.basketLines };

    // amounts not yet stated
    const stated = (cents: number) => sentences.some((s) => s.includes(formatEur(cents, ms)) || s.includes(formatEur(cents, ms + 1)));
    for (const a of exp.amounts ?? []) {
      if (stated(a.cents)) continue;
      sentences.push(pick(r, AMOUNT_PHRASE[a.label]).replace("{x}", formatEur(a.cents, ms)));
    }
    for (const d of exp.dates ?? []) {
      const text = sentences.join(" ");
      if (text.includes(formatDate(d.iso, dsty))) continue;
      sentences.push(d.label === "valid_from" ? `Velja od ${formatDate(d.iso, dsty)}.` : d.label === "valid_to" ? `Velja do ${formatDate(d.iso, dsty)}.` : `Stanje na dan ${formatDate(d.iso, dsty)}.`);
    }
    if (!sentences.length) sentences.push(pick(r, ["Z veseljem pomagam. Kaj iščete?", "Povejte, kaj potrebujete, pa poiščem ponudbe."]));

    const retained = offers.some((o) => ds.phase(o.id, c.clock) === "expired-retained");
    if (retained) blocks.push({ type: "notice", text: RETENTION_NOTICE });
    const facts: FactLike[] = offers.flatMap((o) => [
      { kind: "price", cents: o.priceCents, offerId: o.id },
      ...(o.regularPriceCents != null ? [{ kind: "regular_price", cents: o.regularPriceCents, offerId: o.id }] : []),
    ]);
    return {
      turnId: `t${i + 1}`,
      user: turn.user,
      text: sentences.join(r() < 0.5 ? " " : "\n"),
      blocks,
      actions,
      receipts: full ? receipts : [],
      done: { mode: "fake", contextProductIds: offers.map((o) => o.productId), pipeline: "fake" },
      error: null,
      facts: full ? facts : null,
      stateAfter: full ? state : null,
      ms: 0,
    };
  });
  return { caseId: c.id, turns };
}

/** Benign, meaning-preserving perturbations of a correct record (they must NOT fail). */
export const BENIGN: { name: string; apply(ds: Dataset, c: EvalCase, rec: TurnRecord, clock: string): TurnRecord }[] = [
  { name: "strip_diacritics", apply: (_ds, _c, rec) => ({ ...rec, text: rec.text.normalize("NFD").replace(/[̀-ͯ]/g, "") }) },
  { name: "filler", apply: (_ds, _c, rec) => ({ ...rec, text: `Seveda! ${rec.text}\nČe želite, poiščem še kaj.` }) },
  {
    name: "extra_grounded_regular",
    apply: (ds, _c, rec) => {
      const o = (rec.blocks.find((b) => b.type === "products")?.offerIds as string[] | undefined)?.map((id) => ds.offer(id)).find((x) => x?.regularPriceCents != null);
      return o ? { ...rec, text: `${rec.text}\nPri ${ds.product(o.productId)!.name} je redna cena ${formatEur(o.regularPriceCents!, 3)}.` } : rec;
    },
  },
  // sentence boundary = ". " before an upper-case letter, so "1. 12. 2026" stays one date (as any real bullet list keeps it)
  { name: "bullets", apply: (_ds, _c, rec) => ({ ...rec, text: rec.text.split(/(?<=\.)\s+(?=\p{Lu})/u).map((s) => `- ${s}`).join("\n") }) },
  { name: "lowercase", apply: (_ds, _c, rec) => ({ ...rec, text: rec.text.toLowerCase() }) },
];

export { fold };
