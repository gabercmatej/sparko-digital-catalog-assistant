# Pogodba za tlorise trgovin (store layout)

Vir resnice v kodi: `src/lib/stores/layout.ts` (shema `storeLayoutSchema`, vmesnik `StoreLayoutProvider`, funkcija `locateCategory`).
Ta dokument opisuje pogodbo za razvijalce in za SPAR kot dobavitelja podatkov. Pri neskladju velja koda.

## 1. Stanje danes

- **Pravih tlorisov SPAR v aplikaciji ni.** Privzeti ponudnik (`noLayoutProvider`) vedno vrne `null`.
- Chat in kartice zato rečejo: »Natančnega prehoda za to trgovino ne poznamo, ker tlorisov trgovin še nimamo.« (`AISLE_UNKNOWN_TEXT`).
- Simbolični zemljevid v `src/lib/demo/storeMap.ts` je **samo ilustracija** za enega izmišljenega primera trgovine. Ni `StoreLayout`, ne sme iti skozi
  ta vmesnik in je za kodo za razvoj izklopljen z zastavico `NEXT_PUBLIC_SPARKO_DEMO_STORE_MAP` (privzeto izklopljeno; označen »Demo«).
- Načelo: **nikoli ne izmišljamo prehodov, oddelkov ali polic.**

## 2. Koordinatni sistem

- Enota: **metri** v lastnem koordinatnem okviru tlorisa (ne geografske koordinate).
- Izhodišče (0, 0): zgornji levi kot tlorisa; os x v desno, os y navzdol.
- `floorPlan.widthM` in `floorPlan.heightM` določata okvir; vse točke (vhodi, blagajne) morajo ležati v `0..widthM` in `0..heightM`.
- Poligon = seznam točk `[x, y]` v metrih, vsaj 3 točke, brez ponavljanja prve točke na koncu.
- Slika tlorisa (SVG/PNG) mora biti narisana v istem razmerju stranic kot `widthM : heightM`; preslikava v piksle je `px = x / widthM * širina`.

## 3. Polja

| Polje | Tip | Pravilo |
|---|---|---|
| `storeId` | niz | Mora obstajati v imeniku trgovin (`src/lib/stores/schema.ts`: male črke, številke, vezaji). |
| `layoutVersion` | niz | Neprazen, največ 40 znakov; spremeni se ob vsaki spremembi tlorisa. |
| `validFrom` | datum | `YYYY-MM-DD`; od kdaj tloris velja. |
| `source` | objekt | `ref` (dokument ali izvoz, min. 3 znaki), `providedBy` (vloga/oddelek pri SPAR). |
| `verifiedAt` | datum | `YYYY-MM-DD`; kdaj je bil tloris preverjen. |
| `floorPlan` | objekt | `assetUrl` (SVG/PNG pod `public/` ali odobren CDN; SPAR mora dovoliti uporabo), `widthM`, `heightM` (pozitivna števila), `floor` (celo število, privzeto 0). |
| `entrances[]` | seznam (vsaj 1) | `id`, `x`, `y`, `stepFree` (true/false/null = neznano). |
| `checkouts[]` | seznam | `id`, `x`, `y`, `kind` (`staffed` / `self` / `mixed`). |
| `departments[]` | seznam (vsaj 1) | `id`, `name` (min. 2 znaka), `polygon`. |
| `aisles[]` | seznam | `id`, `label`, `departmentId`, `polygon`. |
| `categoryAisles[]` | seznam | `categoryId` (kategorija aplikacije ali taksonomije SPAR), `aisleIds` (vsaj 1). |
| `accessibility` | objekt | `stepFree` (true/false/null), `notes` (niz ali null). |

`id` (vhod, blagajna, oddelek, prehod): male črke, številke, `_` in `-`, začne z alfanumeričnim znakom, največ 40 znakov.

## 4. Pravila preverjanja

Shema zavrne zapis, če:

1. kateri koli obvezen podatek manjka ali je napačnega tipa (števila morajo biti končna);
2. poligon ima manj kot 3 točke;
3. prehod kaže na neznan oddelek (`departmentId` ni v `departments`);
4. preslikava kategorije kaže na neznan prehod (`aisleIds` niso v `aisles`);
5. vhod ali blagajna ležita zunaj tlorisa;
6. `storeId` ni v veljavni obliki.

Priporočena dodatna kontrola pri uvozu (ni v shemi): `storeId` obstaja v imeniku; `assetUrl` obstaja; pravice za sliko so potrjene; poligoni so znotraj
tlorisa in se ne sekajo samih s seboj. Nič se ne popravlja samodejno; neveljaven zapis se zavrne z natančnim sporočilom.

## 5. Različice

- `layoutVersion` je opis različice tlorisa (npr. datum ali zaporedna številka). Spremeni se ob vsaki spremembi razporeditve.
- Odgovor `locateCategory` vedno vrne `layoutVersion`, tako da je vsak odgovor o prehodu sledljiv do različice.
- Ob prenovi trgovine SPAR dostavi novo različico z novim `validFrom` in `verifiedAt`; starejše različice hranimo za sledljivost.
- Sprememba same sheme (nova obvezna polja) pomeni novo veliko različico pogodbe; dodatna neobvezna polja so združljiva nazaj.
- Zastarel tloris (daleč za `verifiedAt`) naj se prikaže z opozorilom ali ne prikaže; to nastavi izdajatelj politike pri uvedbi.

## 6. Primer (mesto-držalci)

Vrednosti niso resnične. `assetUrl` in števila so samo ponazoritev oblike.

```json
{
  "storeId": "<store_id iz imenika>",
  "layoutVersion": "<oznaka različice>",
  "validFrom": "<YYYY-MM-DD>",
  "source": { "ref": "<ime dokumenta ali izvoza SPAR>", "providedBy": "<vloga pri SPAR>" },
  "verifiedAt": "<YYYY-MM-DD>",
  "floorPlan": { "assetUrl": "<pot do SVG/PNG>", "widthM": "<širina v m>", "heightM": "<višina v m>", "floor": 0 },
  "entrances": [ { "id": "<id-vhoda>", "x": "<m>", "y": "<m>", "stepFree": null } ],
  "checkouts": [ { "id": "<id-blagajne>", "x": "<m>", "y": "<m>", "kind": "<staffed|self|mixed>" } ],
  "departments": [ { "id": "<id-oddelka>", "name": "<ime oddelka>", "polygon": [["<x>", "<y>"], ["<x>", "<y>"], ["<x>", "<y>"]] } ],
  "aisles": [ { "id": "<id-prehoda>", "label": "<oznaka prehoda>", "departmentId": "<id-oddelka>", "polygon": [["<x>", "<y>"], ["<x>", "<y>"], ["<x>", "<y>"]] } ],
  "categoryAisles": [ { "categoryId": "<id kategorije>", "aisleIds": ["<id-prehoda>"] } ],
  "accessibility": { "stepFree": null, "notes": null }
}
```

V pravi datoteki so `"<…>"` nadomeščeni s števili (npr. `x`, `y`, `widthM`) in pravimi nizi.

## 7. Arhitektura adapterja

```
SPAR dostava (datoteka / API)  ->  uvoz + preverjanje (storeLayoutSchema)  ->  StoreLayoutProvider  ->  locateCategory  ->  chat / UI
```

- `StoreLayoutProvider` je vmesnik z eno metodo: `getLayout(storeId): Promise<StoreLayout | null>`.
- `noLayoutProvider` je privzeta izvedba: vedno `null` (tlorisov ni).
- Prihodnji ponudnik (JSON datoteke v repozitoriju, skladišče datotek, SPAR API) implementira isti vmesnik; ostala koda se ne spremeni.
- `locateCategory(layout, categoryId)` je čista funkcija in vrne `ProductLocation`:
  - `kind: "aisle"` z `storeId`, `layoutVersion` in seznamom prehodov (`id`, `label`, `departmentName`), ali
  - `kind: "unknown"` z razlogom `no_layout` (tlorisa ni) ali `category_unmapped` (kategorija nima prehoda) in besedilom za uporabnika.
- Chat sme navesti prehod samo, če je rezultat `kind: "aisle"`. V vseh drugih primerih mora uporabiti besedilo `unknown` (natančni prehod ni znan).
- Napake ponudnika (omrežje, neveljavna datoteka) se obravnavajo kot `null`, ne kot napačen prehod.

## 8. Načrt prikaza (ni še izveden)

1. **Sredstvo**: SVG tloris (prednostno; skalabilen, dostopen), podatki v JSON po tej pogodbi. SVG ne vsebuje skritih skriptov; nalaga se kot slika ali z očiščenim vstavkom.
2. **Poligoni**: oddelki in prehodi se izrišejo iz `polygon` nad ozadjem tlorisa; označeni prehod se poudari barvo in obrobo (ne le barvo).
3. **Dostopnost**: vsak zemljevid ima besedilno alternativo (npr. »Mleko: oddelek Mlečni izdelki, prehod 12; vhod je na južni strani«), dostopno bralnikom zaslona;
   zemljevid je dopolnilo, ne edina oblika odgovora; upošteva se `accessibility` (brez ovir).
4. **Brez izmišljanja**: če tlorisa ali preslikave kategorije ni, se ne prikaže noben zemljevid ali prehod; prikaže se samo `AISLE_UNKNOWN_TEXT` ali besedilo za `category_unmapped`.
5. **Oznake**: prikaz navaja trgovino, različico tlorisa in datum preverjanja (`verifiedAt`).
6. **Zastavica**: nova funkcija je za razvoj privzeto izklopljena do prve dobave resničnih tlorisov in potrditve pravic za slike.
7. **Demo zemljevid** `src/lib/demo/storeMap.ts` ostane ločen; ne uporablja vmesnika `StoreLayoutProvider` in ga ne zamenjujemo z resnimi podatki.

## 9. Kaj potrebuje SPAR za dostavo

Glej `SPAR-DATA-REQUIREMENTS.md`, vir 18. Za začetek zadoščajo 1–3 pilotne trgovine, tloris v SVG/PNG z merilom ali znano širino in višino v metrih,
seznam oddelkov in prehodov ter preslikava kategorij, z izrecnim dovoljenjem za prikaz.
