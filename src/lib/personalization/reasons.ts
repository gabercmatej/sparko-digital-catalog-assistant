/**
 * Reason codes and their Slovenian texts. Every text states a verifiable fact about the catalog or about an
 * action the user took in the app; none claims a purchase, stock, or anything about the person. Texts are
 * second person singular and gender-neutral (no past-tense participles).
 */
import { categoryLabel } from "@/lib/recommendations";

export type ReasonCode =
  | "explicit_request"
  | "explicit_preference"
  | "frequent_search_category"
  | "saved_category"
  | "recent_interest"
  | "preferred_brand"
  | "related_saved"
  | "discount"
  | "cheaper_alternative"
  | "saved_now_discounted"
  | "back_in_catalog"
  | "preferred_brand_new"
  | "new_in_catalog"
  | "editorial"
  | "exploration";

/** Accusative forms for "pogosto iščeš …". Missing slugs fall back to "izdelke iz kategorije …". */
const ACCUSATIVE: Record<string, string> = {
  kava: "kavo",
  caj: "čaj",
  sadje: "sadje",
  zelenjava: "zelenjavo",
  sir: "sir",
  ribe: "ribe",
  meso: "meso",
  perutnina: "perutnino",
  "mesni-izdelki": "mesne izdelke",
  "mlecni-izdelki": "mlečne izdelke",
  jogurti: "jogurte",
  kruh: "kruh",
  pekovsko: "pekovsko pecivo",
  pecivo: "pecivo",
  testenine: "testenine",
  omake: "omake",
  namazi: "namaze",
  pijace: "pijače",
  sokovi: "sokove",
  voda: "vodo",
  vino: "vino",
  pivo: "pivo",
  "alkoholne-pijace": "alkoholne pijače",
  sladkarije: "sladkarije",
  slascice: "slaščice",
  grickalke: "grickalke",
  prigrizki: "prigrizke",
  zacimbe: "začimbe",
  zita: "žita",
  "osnovna-zivila": "osnovna živila",
  zamrznjeno: "zamrznjene izdelke",
  cistila: "čistila",
  higiena: "izdelke za higieno",
  nega: "izdelke za nego",
  kuhinja: "izdelke za kuhinjo",
  dom: "izdelke za dom",
  vrt: "izdelke za vrt",
  gospodinjstvo: "izdelke za gospodinjstvo",
  "hisni-ljubljencki": "izdelke za hišne ljubljenčke",
};

export const categoryAccusative = (slug: string) => ACCUSATIVE[slug] ?? `izdelke iz kategorije ${categoryLabel(slug)}`;

export type ReasonArgs = { category?: string; brand?: string; percent?: number; catalogTitle?: string; text?: string };

export function reasonText(code: ReasonCode, a: ReasonArgs = {}): string {
  switch (code) {
    case "explicit_request":
      return "Ustreza tvojemu iskanju.";
    case "explicit_preference":
      if (a.text) return `Po tvoji nastavitvi: ${a.text}.`;
      return a.brand ? `Po tvoji nastavitvi: znamka ${a.brand}.` : `Po tvoji nastavitvi: ${categoryLabel(a.category ?? "")}.`;
    case "frequent_search_category":
      return `Predlagano, ker pogosto iščeš ${categoryAccusative(a.category ?? "")}.`;
    case "saved_category":
      return `Ker imaš v Mojem katalogu izdelke iz kategorije ${categoryLabel(a.category ?? "")}.`;
    case "recent_interest":
      return `Glede na tvoje nedavno zanimanje: ${categoryLabel(a.category ?? "")}.`;
    case "preferred_brand":
      return `Ker pogosto shranjuješ izdelke znamke ${a.brand}.`;
    case "related_saved":
      return a.text ?? "Povezano z izdelki v Mojem katalogu.";
    case "discount":
      return `V akciji: −${a.percent} %.`;
    case "cheaper_alternative":
      return "Cenejša možnost v isti kategoriji.";
    case "saved_now_discounted":
      return a.percent ? `Izdelek iz Mojega kataloga je zdaj v akciji (−${a.percent} %).` : "Izdelek iz Mojega kataloga je zdaj v akciji.";
    case "back_in_catalog":
      return `Spet v katalogu ${a.catalogTitle}.`;
    case "preferred_brand_new":
      return `Novo v katalogu ${a.catalogTitle}: znamka ${a.brand}.`;
    case "new_in_catalog":
      return `Novo v katalogu ${a.catalogTitle}.`;
    case "editorial":
      return "Izbor iz aktualnih katalogov.";
    case "exploration":
      return "Tudi iz aktualnih katalogov.";
  }
}
