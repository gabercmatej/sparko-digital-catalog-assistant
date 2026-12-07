// Live search probe set (S7 P5, R3 acceptance) over the production dataset (src/data) on the release day 2026-12-07.
// Relevance is a name predicate over the live catalog products (any chat-facing catalog: current or retained expired).
// "blind" probes are shopper wording written without copying catalog strings: colloquial words, typos, inflections,
// foreign words. Absent probes name things no indexed catalog carries: any returned row is a false positive.
import type { Product } from "@/lib/types";

export type ProbeKind = "present" | "absent" | "size";

export type Probe = {
  id: string;
  query: string;
  kind: ProbeKind;
  blind: boolean;
  /** The product IS the thing asked for (present / size). Unused for absent probes. */
  relevant: (p: Product) => boolean;
  /** Size probes: the pack the query names (matched against Product.packSize, folded). */
  pack?: RegExp;
};

export const AS_OF = "2026-12-07";

export const fold = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[čć]/g, "c")
    .replace(/š/g, "s")
    .replace(/ž/g, "z")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");

const nameIs = (re: RegExp) => (p: Product) => re.test(fold(p.name));
const not = (re: RegExp) => (p: Product) => !re.test(fold(p.name));
const all = (...fs: Array<(p: Product) => boolean>) => (p: Product) => fs.every((f) => f(p));
const none = () => false;

const P = (id: string, query: string, relevant: Probe["relevant"], blind = false): Probe => ({ id, query, kind: "present", blind, relevant });
const B = (id: string, query: string, relevant: Probe["relevant"]): Probe => P(id, query, relevant, true);
const A = (id: string, query: string, blind = false): Probe => ({ id, query, kind: "absent", blind, relevant: none });
const S = (id: string, query: string, relevant: Probe["relevant"], pack: RegExp, blind = false): Probe => ({ id, query, kind: "size", blind, relevant, pack });

const isMilk = nameIs(/^(trajno (pomursko )?|alpsko |sveze )?mleko\b/);
const isYoghurt = all(nameIs(/jogurt|skyr/), not(/aparat/));
const isMince = nameIs(/mleto .*meso/);
const isProsciutto = all(nameIs(/prsut/), not(/kuhan/));
const isKarstHam = nameIs(/kraski prsut/);
const isRedWine = nameIs(/rdece vino|\bteran|refosk|merlot|t.ga za jug/);
const isWhiteWine = nameIs(/belo vino|sivi pinot|chardonnay|rebula|muskat|jeruzalemcan|traminec/);
const isSparkling = nameIs(/penin|penece vino|prosecco|sampanjec/);
const isWine = nameIs(/\bvino\b/);
const isCatFood = nameIs(/(hrana|briketi|priboljsek|poslastica) za (macke|pse ali macke)|felix|gourmet gold|purina/);
const isDishwasher = nameIs(/strojno pomivanje/);
const isLaundry = nameIs(/za pranje perila|ariel|persil|perwoll/);
const isCoffee = all(nameIs(/\bkava\b|nescafe|barcaff/), not(/aparat|cokolad/));
const isAirFryer = nameIs(/zracni cvrtnik/);
const isTomato = nameIs(/paradiznik/);
const isMineralWater = all(nameIs(/mineraln/), nameIs(/\bvoda\b/));
const isLemon = all(nameIs(/limon/), not(/marmelad/));
const isFruit = nameIs(/^(bio )?(limone|klementine|pomarance|banane|kivi|zeleni kivi|granatno jabolko|slovenski kaki|slovenska jabolka|slovenske hruske|belo grozdje)/);
const isVeg = nameIs(/cvetac|bucke|rukola|motovilec|^por$|zelje|kisla repa|solata kristalka|sampinjon|ingver|slovenski krompir/);
const isChocolate = all(nameIs(/cokolad|milka|lindor|toffifee|kit kat/), not(/namaz|napitek|vroca/));
const isCheese = nameIs(/\bsir\b|mozzarella|burrata|parmezan|grana padano|brie|camembert|pecorino|raclette|feta/);
const isBeer = all(nameIs(/pivo/), not(/brezalkohol|0,0/));
const isChicken = nameIs(/piscan/);
const isBread = nameIs(/\bkruh\b/);
const isShampoo = nameIs(/sampon/);
const isToothpaste = nameIs(/zobna pasta/);
const isPerfume = nameIs(/toaletna voda|parfumska voda/);
const isSalami = nameIs(/salama/);
const isSausage = nameIs(/klobas|krvavic|pecenic|frankfurter/);
const isFish = nameIs(/losos|brancin|postrv|okun|som file|oslic|tun file|skusa|klapavic|kozic|hobotnic/);
const isOil = all(nameIs(/\bolje\b/), not(/tunina|lak|v olju/));
const isPasta = nameIs(/testenin|spageti|rezanci|lazanj/);
const isSweetsBox = nameIs(/bonboniera|praline/);

export const PROBES: Probe[] = [
  // ---------------------------------------------------------------- dairy
  P("milk", "mleko", isMilk),
  B("milk-gen", "mleka", isMilk),
  P("milk-lactose", "mleko brez laktoze", nameIs(/mleko brez laktoze/)),
  P("yoghurt", "jogurt", isYoghurt),
  B("yoghurt-typo", "jogrut", isYoghurt),
  P("yoghurt-plain", "navadni jogurt", nameIs(/navadni jogurt/)),
  P("yoghurt-fruit", "sadni jogurt", nameIs(/sadni jogurt/)),
  P("skyr", "skyr", nameIs(/skyr/)),
  P("kefir", "kefir", nameIs(/kefir/)),
  P("skuta", "skuta", nameIs(/skuta/)),
  P("butter", "maslo", all(nameIs(/\bmaslo\b/), not(/stucka/))),
  B("butter-gen", "masla", all(nameIs(/\bmaslo\b/), not(/stucka/))),
  P("cream", "sladka smetana", nameIs(/sladka smetana/)),
  P("cheese", "sir", isCheese),
  B("cheese-gen", "sira", isCheese),
  P("mozzarella", "mozzarella", nameIs(/mozzarella/)),
  B("mozzarella-typo", "mocarela", nameIs(/mozzarella/)),
  P("parmesan", "parmezan", all(nameIs(/parmezan|grana padano/), not(/narezek/))),
  P("burrata", "burrata", nameIs(/burrata/)),
  P("feta", "feta sir", nameIs(/feta/)),
  P("pudding", "puding", nameIs(/puding/)),
  P("margarine", "margarina", nameIs(/margarina/)),
  P("eggs", "jajca", nameIs(/^jajca/)),
  B("eggs-gen", "jajc", nameIs(/^jajca/)),
  // ---------------------------------------------------------------- meat / deli
  P("mince", "mleto meso", isMince),
  B("mince-gen", "mletega mesa", isMince),
  P("pork-leg", "svinjsko stegno", nameIs(/svinjsko stegno/)),
  P("beef-leg", "goveje stegno", nameIs(/goveje stegno/)),
  P("chicken-breast", "piščančje prsi", nameIs(/piscancje prsi/)),
  B("chicken-breast-nodiac", "piscancje prsi", nameIs(/piscancje prsi/)),
  P("chicken", "piščanec", isChicken),
  P("cevapcici", "čevapčiči", nameIs(/cevapcic/)),
  B("cevapi", "čevapi", nameIs(/cevapcic/)),
  P("pljeskavica", "pleskavice", nameIs(/pleskavic/)),
  P("krvavice", "krvavice", nameIs(/krvavic/)),
  P("pecenice", "pečenice", nameIs(/pecenic/)),
  P("sausages", "klobase", isSausage),
  P("prosciutto", "pršut", isProsciutto),
  B("prosciutto-gen", "pršuta", isProsciutto),
  P("karst-ham", "kraški pršut", isKarstHam),
  P("cooked-ham", "kuhan pršut", nameIs(/kuhan prsut/)),
  P("salami", "salama", isSalami),
  P("mortadela", "mortadela", nameIs(/mortadel/)),
  P("panceta", "panceta", nameIs(/panceta/)),
  P("bacon", "slanina", nameIs(/slanin/)),
  P("frankfurter", "hrenovke frankfurter", nameIs(/frankfurter/)),
  P("veal", "telečji zrezki", nameIs(/telecji zrezk/)),
  P("steak", "steak", nameIs(/steak/)),
  P("pate", "pašteta", nameIs(/pasteta/)),
  P("lard", "ocvirkova mast", nameIs(/ocvirkova mast/)),
  // ---------------------------------------------------------------- fish
  P("salmon", "losos", nameIs(/losos/)),
  P("smoked-salmon", "dimljeni losos", nameIs(/dimljen.*losos|losos.*dimljen/)),
  P("seabass", "brancin", nameIs(/brancin/)),
  P("trout", "postrv", nameIs(/postrv/)),
  P("tuna", "tuna", nameIs(/\btun\b|tunin/)),
  P("shrimps", "kozice", nameIs(/kozic/)),
  P("mussels", "klapavice", nameIs(/klapavic/)),
  P("octopus", "hobotnica", nameIs(/hobotnic/)),
  P("hake", "oslič", nameIs(/oslic/)),
  P("fish", "riba", isFish),
  B("fish-file", "ribji file", isFish),
  // ---------------------------------------------------------------- pantry
  P("oil", "olje", isOil),
  P("sunflower-oil", "sončnično olje", nameIs(/soncnicno olje/)),
  P("pumpkin-oil", "bučno olje", nameIs(/bucno olje/)),
  P("rice", "riž", all(nameIs(/^riz\b/))),
  P("risotto-rice", "riž za rižoto", nameIs(/riz arborio|riz originario/)),
  P("pasta", "testenine", isPasta),
  P("spaghetti", "špageti", nameIs(/spageti/)),
  P("lasagne", "lazanja", nameIs(/lazanj/)),
  P("pizza", "pizza", nameIs(/pizza|pinsa/)),
  B("pizza-sl", "pica", nameIs(/pizza|pinsa/)),
  P("flour", "moka", nameIs(/\bmoka\b/)),
  P("sugar", "sladkor", nameIs(/sladkor/)),
  P("polenta", "polenta", nameIs(/polenta/)),
  P("ramen", "ramen rezanci", nameIs(/\bramen\b/)),
  P("soy-sauce", "sojina omaka", nameIs(/sojina omaka/)),
  P("mayo", "majoneza", nameIs(/majonez/)),
  P("mustard", "gorčica", nameIs(/gorcic/)),
  P("ketchup", "ketchup", all(nameIs(/ketchup/), not(/prigrizek/))),
  B("ketchup-sl", "kečap", all(nameIs(/ketchup/), not(/prigrizek/))),
  P("ajvar", "ajvar", nameIs(/ajvar/)),
  P("vinegar", "balzamični kis", nameIs(/balzamicni kis/)),
  P("jam", "marmelada", nameIs(/marmelad/)),
  P("tomato-sauce", "paradižnikova omaka", nameIs(/paradiznikova omaka|passata/)),
  P("tomato", "paradižnik", isTomato),
  B("tomato-colloquial", "paradajz", isTomato),
  P("gluten-free-bread", "kruh brez glutena", nameIs(/kruh brez glutena/)),
  P("bread", "kruh", isBread),
  B("bread-gen", "kruha", isBread),
  P("croissant", "rogljič", nameIs(/roglji/)),
  P("cookies", "piškoti", nameIs(/piskot|keksi/)),
  P("potica", "potica", nameIs(/potica/)),
  P("panettone", "panettone", nameIs(/panettone/)),
  P("gingerbread", "medenjaki", nameIs(/medenjak/)),
  P("canned-tuna", "tunina v olju", nameIs(/tunina/)),
  P("instant-soup", "instant juha", nameIs(/instant juha|jusna kocka/)),
  // ---------------------------------------------------------------- produce
  P("fruit", "sadje", isFruit),
  P("vegetables", "zelenjava", isVeg),
  P("lemons", "limone", isLemon),
  B("lemon-sg", "limona", isLemon),
  P("bananas", "banane", all(nameIs(/banan/), not(/cokoladn|coko|torta/))),
  P("kiwi", "kivi", nameIs(/kivi/)),
  P("clementines", "klementine", nameIs(/klementin/)),
  P("oranges", "pomaranče", nameIs(/pomaranc/)),
  P("apples", "jabolka", nameIs(/slovenska jabolka/)),
  P("pears", "hruške", nameIs(/hruske/)),
  P("grapes", "grozdje", nameIs(/grozdje/)),
  P("persimmon", "kaki", nameIs(/kaki/)),
  P("pomegranate", "granatno jabolko", nameIs(/granatno jabolko/)),
  P("cauliflower", "cvetača", nameIs(/cvetac/)),
  P("zucchini", "bučke", nameIs(/bucke/)),
  P("rocket", "rukola", nameIs(/rukola/)),
  P("lambs-lettuce", "motovilec", nameIs(/motovilec/)),
  P("leek", "por", nameIs(/^por$/)),
  P("sauerkraut", "kislo zelje", nameIs(/kislo zelje/)),
  P("mushrooms", "šampinjoni", nameIs(/sampinjon/)),
  B("mushrooms-gen", "gobe", nameIs(/sampinjon|gob/)),
  P("ginger", "ingver", nameIs(/ingver/)),
  P("potatoes", "krompir", all(nameIs(/krompir/), not(/cips|prigrizek/))),
  P("salad", "solata", nameIs(/solata/)),
  // ---------------------------------------------------------------- sweets / snacks
  P("chocolate", "čokolada", isChocolate),
  B("chocolate-nodiac", "cokolada", isChocolate),
  P("milka", "milka", nameIs(/milka/)),
  P("nutella", "nutella", nameIs(/nutella/)),
  B("nutella-typo", "nutela", nameIs(/nutella/)),
  P("pralines", "bonboniera", isSweetsBox),
  P("haribo", "haribo bonboni", nameIs(/haribo/)),
  P("wafers", "napolitanke", nameIs(/napolitank/)),
  P("chips", "čips", nameIs(/cips/)),
  P("popcorn", "pokovka", nameIs(/pokovka/)),
  B("popcorn-sl", "kokice", nameIs(/pokovka/)),
  P("crackers", "krekerji", nameIs(/kreker/)),
  P("pretzel-sticks", "slane palčke", nameIs(/slane palcke/)),
  P("advent", "adventni koledar", nameIs(/adventni koledar/)),
  P("santa", "čokoladni miklavž", nameIs(/miklavz|bozicek/)),
  // ---------------------------------------------------------------- drinks
  P("coffee", "kava", isCoffee),
  B("coffee-sr", "kafa", isCoffee),
  P("coffee-beans", "kava v zrnu", nameIs(/kava v zrn/)),
  P("ground-coffee", "mleta kava", nameIs(/mleta.*kava|kava.*mleta/)),
  B("barcaffe-typo", "barcafe", nameIs(/barcaff/)),
  P("nescafe", "nescafe", nameIs(/nescafe/)),
  P("cola", "coca cola", nameIs(/coca cola/)),
  P("ice-tea", "ledeni čaj", nameIs(/ledeni caj/)),
  P("mineral-water", "mineralna voda", isMineralWater),
  B("water", "voda za pitje", isMineralWater),
  P("juice", "sok", nameIs(/\bsok\b|smoothie|napitek fruc/)),
  P("energy", "energijski napitek", nameIs(/energijski napitek/)),
  B("energy-colloquial", "energijska pijača", nameIs(/energijski napitek/)),
  P("hot-chocolate", "vroča čokolada", nameIs(/vroca cokolada/)),
  P("beer", "pivo", isBeer),
  B("beer-gen", "piva", isBeer),
  P("alcohol-free-beer", "brezalkoholno pivo", nameIs(/brezalkoholno pivo/)),
  P("dark-beer", "temno pivo", nameIs(/temno pivo/)),
  P("radler", "radler", nameIs(/radler/)),
  P("wine", "vino", isWine),
  P("red-wine", "rdeče vino", isRedWine),
  B("red-wine-gen", "rdečega vina", isRedWine),
  P("white-wine", "belo vino", isWhiteWine),
  P("sparkling", "peneče vino", isSparkling),
  B("sparkling-penina", "penina", isSparkling),
  P("champagne", "šampanjec", nameIs(/sampanjec/)),
  P("prosecco", "prosecco", nameIs(/prosecco/)),
  P("teran", "teran", nameIs(/\bteran/)),
  P("vermouth", "vermut", nameIs(/vermut/)),
  B("spirits", "žgane pijače", nameIs(/alkoholna pijaca/)),
  // ---------------------------------------------------------------- household / drugstore
  P("laundry", "pralni prašek", isLaundry),
  B("laundry-colloquial", "nekaj za pranje perila", isLaundry),
  P("persil", "persil", nameIs(/persil/)),
  P("softener", "mehčalec", nameIs(/mehcalec/)),
  P("dishwasher", "tablete za pomivalni stroj", isDishwasher),
  B("dishwasher-colloquial", "tablete za pomivalko", isDishwasher),
  P("dish-soap", "detergent za posodo", nameIs(/rocno pomivanje posode/)),
  P("glass-cleaner", "čistilo za steklo", nameIs(/cistilo za steklo/)),
  P("shampoo", "šampon", isShampoo),
  B("shampoo-nodiac", "sampon za lase", isShampoo),
  P("toothpaste", "zobna pasta", isToothpaste),
  B("toothpaste-colloquial", "pasta za zobe", isToothpaste),
  P("shower-gel", "gel za prhanje", nameIs(/gel za prhanje/)),
  P("deodorant", "deodorant", nameIs(/deodorant|\bdeo\b/)),
  P("pads", "higienski vložki", nameIs(/vlozki/)),
  P("razor", "brivnik", nameIs(/brivnik/)),
  P("perfume", "parfum", isPerfume),
  P("eau-de-toilette", "toaletna voda", nameIs(/toaletna voda/)),
  P("diapers", "plenice", nameIs(/plenice/)),
  P("mouthwash", "ustna voda", nameIs(/ustna voda/)),
  // ---------------------------------------------------------------- pets
  P("cat-food", "hrana za mačke", isCatFood),
  B("cat-food-colloquial", "hrana za muco", isCatFood),
  P("cat-treats", "priboljški za mačke", nameIs(/(priboljsek|poslastica) za macke/)),
  // ---------------------------------------------------------------- appliances / toys
  P("air-fryer", "zračni cvrtnik", isAirFryer),
  B("air-fryer-en", "air fryer", isAirFryer),
  P("toaster", "opekač kruha", nameIs(/opekac kruha/)),
  B("toaster-en", "toaster", nameIs(/opekac kruha/)),
  P("coffee-machine", "kavni aparat", nameIs(/kavni aparat/)),
  P("toothbrush", "električna zobna ščetka", nameIs(/zobna scetka/)),
  P("lego", "lego", nameIs(/lego/)),
  B("lego-car", "lego avto", all(nameIs(/lego/), nameIs(/jaguar|ford|kolo/))),
  P("ipl", "odstranjevalec dlačic", nameIs(/odstranjevalec dlacic/)),

  // ---------------------------------------------------------------- absent (nothing in the indexed catalogs)
  A("toilet-paper", "toaletni papir"),
  A("turkey-steak", "puranji zrezek"),
  A("honey", "med"),
  A("honey-acc", "cvetlični med", true),
  A("avocado", "avokado"),
  A("radenska", "radenska"),
  A("batteries", "baterije AA"),
  A("pineapple", "ananas"),
  A("broccoli", "brokoli"),
  A("spinach", "špinača"),
  A("carrots", "korenje"),
  B("onion", "čebula", nameIs(/cebul/)),
  A("tofu", "tofu"),
  A("hummus", "humus"),
  A("whisky", "viski"),
  A("vodka", "vodka"),
  A("cigarettes", "cigarete"),
  A("cola-zero", "coca cola zero"),
  A("washing-machine", "pralni stroj", true),
  B("dog-food", "hrana za pse", nameIs(/za pse/)),
  A("turkey", "puran", true),
  A("lightbulb", "žarnica", true),
  A("kitchen-roll", "papirnate brisače", true),
  A("tissues", "papirnati robčki", true),

  // ---------------------------------------------------------------- size (the named pack ranks first when it exists)
  S("size-mince-1kg", "mleto meso 1 kg", isMince, /\b1 kg\b/),
  S("size-nutella-1kg", "nutella 1 kg", nameIs(/nutella/), /\b1 kg\b/),
  S("size-cola-15", "coca cola 1,5 l", nameIs(/coca cola/), /1,5 l/),
  S("size-wine-1l", "vino 1 l", isWine, /^1 l$/),
  S("size-coffee-300", "kava mleta 300 g", nameIs(/kava.*mleta|mleta.*kava/), /\b300 g\b/),
  S("size-coffee-100", "mleta kava 100 g", nameIs(/kava.*mleta|mleta.*kava/), /\b100 g\b/),
  S("size-yoghurt-1kg", "jogurt 1 kg", isYoghurt, /\b1 kg\b/),
  S("size-kefir-750", "kefir 750 g", nameIs(/kefir/), /\b750 g\b/),
  S("size-ham-100", "pršut 100 g", isProsciutto, /\b100 g\b/),
  S("size-karst-100", "kraški pršut 100 g", isKarstHam, /\b100 g\b/, true),
  S("size-karst-250", "kraški pršut 250 g", isKarstHam, /\b250 g\b/),
  S("size-milk-1l", "mleko 1 l", isMilk, /\b1 l\b/),
  S("size-lemons-500", "limone 500 g", isLemon, /\b500 g\b/),
  S("size-potatoes-25", "krompir 2,5 kg", all(nameIs(/krompir/), not(/cips|prigrizek|prazen/)), /2,5 kg/),
  S("size-ice-tea-15", "ledeni čaj 1,5 l", nameIs(/ledeni caj/), /1,5 l/),
  S("size-water-15", "mineralna voda 1,5 l", isMineralWater, /1,5 l/),
  S("size-butter-250", "maslo 250 g", all(nameIs(/\bmaslo\b/), not(/stucka/)), /\b250 g\b/),
  S("size-rice-1kg", "riž 1 kg", nameIs(/^riz\b/), /\b1 kg\b/),
  S("size-jam-350", "marmelada 350 g", nameIs(/marmelad/), /\b350 g\b/),
  S("size-pate-50", "jetrna pašteta 50 g", nameIs(/jetrna pasteta/), /\b50 g\b/),
];
