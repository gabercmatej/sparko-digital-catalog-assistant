# SPARko – zahteve glede podatkov in virov družbe SPAR Slovenija

Stanje dokumenta: 2026-12-08 (različica 1). Namenjeno: projektni ekipi SPARko in kontaktni osebi pri družbi SPAR Slovenija.
Kratek povzetek za naročnika (brez tehničnih podrobnosti): `SPAR-POVZETEK.md`.

## 1. Uvod

### 1.1 Namen

SPARko je spletni pomočnik za kataloge SPAR Slovenija: uporabniku pomaga najti izdelke in akcije v tiskanih katalogih, jih primerjati,
shraniti na seznam in odgovarja na vprašanja o ponudbi. Ta dokument natančno opredeljuje, **katere podatke in vire potrebujemo od družbe SPAR**,
da lahko aplikacijo iz različice, ki temelji na ročno obdelanih katalogih, razvijemo v zanesljivo storitev. Za vsak vir so navedeni namen, polja,
format, sprejemljive alternative, pogostost posodabljanja, pričakovani lastnik pri SPAR (vloga, ne oseba), zahteve glede kakovosti, pravice,
zasebnost ter posledice, če vira ni.

### 1.2 Kaj imamo danes

- **Katalogi**: PDF-je katalogov (SPAR, INTERSPAR, spletna trgovina, DESPAR Koper in posebne izdaje) trenutno prenašamo **ročno** in jih pretvorimo
  v strani (slike) ter strukturirane izdelke in ponudbe (cena, veljavnost, pogoji). Vsaka ponudba ima zapisano preverjanje (datum, metoda).
- **Trgovine**: v aplikaciji je natanko **1 preverjen zapis** (DESPAR Koper, Ankaranska cesta 2; vir: uradni katalog DESPAR 19/26). Zapis nima koordinat,
  poštne številke ne delovnega časa. Imenika trgovin nimamo: spletna stran spar.si/trgovine je na eno vljudno zahtevo 2026-12-08 vrnila HTTP 403
  (varnostni izziv Cloudflare), zato podatkov nismo mogli pridobiti in zaščite nismo poskušali zaobiti.
- **SPAR plus**: v aplikaciji je zgolj nastavitev, ki jo uporabnik sam izbere, da se prikažejo cene s kartico. Integracije z zvestobo ni.
- **Ni**: podatkov o zalogi, tlorisov trgovin, povezave z nakupovalno košarico, podatkov o strankah.
- **Navigacija**: povezave na brezplačni Google Maps / Apple Maps brez izhodišča; plačljivega zemljevidnega API-ja ne uporabljamo.

### 1.3 Načelo »brez izmišljenih podatkov«

Aplikacija nikoli ne prikaže vrednosti, ki je nima iz preverljivega vira. Neznana vrednost je v podatkih `null` (»ni preverjeno«), nikoli »ni« ali »0«.
Primeri že vgrajenih pravil: brez preverjenega delovnega časa aplikacija ne trdi, da je trgovina odprta; brez popolnega seznama praznikov in izrednih
zaprtij za določen dan stanje ostane »neznano«; ponudba, omejena na INTERSPAR ali DESPAR Koper, je označena, a ni skrita; »velja v trgovini« nikoli ne
pomeni »je na zalogi«. Vsak zapis nosi vir in datum preverjanja. Podatkov, ki jih SPAR ne potrdi, ne dopolnjujemo iz spomina, neuradnih virov ali domnev.

### 1.4 Predpostavke

- **Ne predpostavljamo**, da se je SPAR zavezal k kakršnemu koli API-ju. Vsak vir lahko prispe tudi kot Excel/CSV po e-pošti ali v souporabljeni mapi;
  API je opcijska nadgradnja (razdelek 6).
- Osebnih podatkov strank ne potrebujemo in jih ne zahtevamo (razdelek 5).
- Vse zahteve so predlogi za pogovor; format, pogostost in pravice se dogovorijo skupaj s SPAR.

### 1.5 Slovar

| Pojem | Pomen |
|---|---|
| Format trgovine | SPAR, INTERSPAR, SPAR City, SPAR Partner, DESPAR (kot v `src/lib/stores/types.ts`). |
| Kanal | Prodajna pot: fizična trgovina ali spletna trgovina SPAR. |
| Veljavnost ponudbe | Obdobje in množica trgovin/kanalov, v katerih ponudba velja. Ni zaloga. |
| Zaloga | Dejanska količina na polici/skladišču. Tega vira nimamo. |
| EAN/GTIN | Črtna koda izdelka (EAN-13/GTIN-13, tudi GTIN-8/14). |
| Packshot | Studijska fotografija izdelka na belem ozadju. |
| SPAR plus | Program zvestobe SPAR; v aplikaciji le uporabnikova nastavitev za prikaz cen. |
| Posebni urnik | Datumsko vezan odmik od rednega urnika (praznik, izredno zaprtje, krajši dan). |
| Začasni urnik | Nadomestni urnik za obdobje (npr. prenova). |
| DPA | Pogodba o obdelavi osebnih podatkov (GDPR, člen 28). |
| DPIA | Ocena učinka na varstvo podatkov (GDPR, člen 35). |
| Feed | Strojno berljiv seznam objav (JSON/CSV/RSS) z URL-ji in datumi. |

### 1.6 Povzetek prioritet

| Prioriteta | Viri |
|---|---|
| **P0** (osnova zanesljivega delovanja) | 1 Imenik trgovin; 2 Delovni čas in posebni urniki; 3 Vir objav katalogov; 4 Izvirni PDF-ji; 5 Veljavnost po trgovinah/kanalih; 6 Cene in akcije (strukturirano) |
| **P1** (bistveno izboljša kakovost) | 7 Matični podatki izdelkov; 8 EAN/GTIN in stabilni ID-ji; 9 Slike in pravice; 10 Taksonomija kategorij; 11 Sestavine/alergeni/hranilne vrednosti; 12 Pogoji SPAR plus; 13 URL-ji spletne trgovine; 14 Odobreni dizajni in blagovna znamka; 15 Odobritev personalizacije/analitike; 16 Integracijska dokumentacija in testna okolja |
| **P2** (dodana vrednost, kasneje) | 17 Asortiman in zaloga po trgovinah; 18 Tlorisi trgovin; 19 Recepti |
| **Trenutno ni potrebno** | 20 Identiteta SPAR plus/kuponi/zvestoba; 21 Integracija nakupa (košarica) |

Utemeljitev: P0 so viri, brez katerih aplikacija ne more brez ročnega dela ali ugibanja odgovoriti na osnovna vprašanja »kje je trgovina«, »ali je odprta«,
»kaj velja ta teden in kje« in »koliko stane«. P1 viri povečajo natančnost in zmanjšajo ročno delo, a aplikacija brez njih deluje (z omejitvami).
P2 viri zahtevajo večje spremembe pri SPAR (zaloga, tlorisi) in niso potrebni za osnovno vrednost. Zadnja skupina zahteva obdelavo osebnih podatkov
ali transakcij in je izven obsega, dokler ni ločene pravne podlage.

### 1.7 Kaj aplikacija dela danes brez teh podatkov

| Funkcija | Danes (brez SPAR virov) | Omejitev |
|---|---|---|
| Iskanje in primerjava izdelkov v katalogih | Deluje na ročno obdelanih katalogih, z virom in datumom preverjanja | Zamik objave (ročni prenos); ročno preverjanje |
| Prikaz kataloga (strani, PDF) | Deluje | PDF-je prenesemo ročno |
| Cene, SPAR plus cene, akcije »3 za 2« | Deluje, kakor je natisnjeno | Brez neodvisne potrditve; brez zgodovine cen |
| Veljavnost ponudbe po formatu | Deluje iz tiskanih opomb (INTERSPAR, DESPAR Koper, spletna) | Samo opombe iz kataloga; brez seznama trgovin |
| Izbira trgovine | 1 preverjena trgovina (DESPAR Koper); ostale ročno | Brez razvrščanja po razdalji, brez imenika |
| Delovni čas in »odprto zdaj« | Stanje »neznano« | Brez praznikov in izrednih zaprtij ne trdimo nič |
| Navigacija | Zunanje povezave Google/Apple Maps | Brez vgrajenega zemljevida |
| Zaloga (»ali je na zalogi«) | Ni; aplikacija pove, da zaloge ne pozna | – |
| Prehod/oddelek v trgovini | Chat pove, da natančni prehod ni znan | Simbolični demo zemljevid je privzeto izklopljen |
| Alergeni, hranilne vrednosti | Samo če so natisnjeni; sicer ni odgovora | Brez zanesljivega filtra za alergije |
| Napoved prihodnjih akcij | Samo označen demo (privzeto izklopljen) | Ni resničnega vira |
| Nakup/košarica, račun SPAR plus | Ni | Sprejemljivo (razdelek 5) |

---

## 2. P0 – nujno

### 2.1 Imenik trgovin (vir 1)

| Postavka | Vsebina |
|---|---|
| Zakaj | Izbor trgovine, razvrščanje po razdalji, veljavnost ponudb po trgovinah, navigacija. Danes imamo 1 trgovino. |
| Natančna polja | Kot stolpci `src/data/stores/templates/stores-template.csv`: `store_id`, `external_id` (interna številka SPAR), `name`, `format`, `street`, `postal_code`, `city`, `lat`, `lng` (WGS84), `hours_mon`..`hours_sun`, `special_verified_through`, `services`, `official_url`, `source_kind`, `source_ref`, `source_note`, `verified_at`, `active`. Zaprta trgovina ostane z `active=ne` (ID-ja ne uporabimo znova). |
| Želeni format | CSV (UTF-8, podpičje ali vejica) po predlogi ali JSON z istimi polji; shema `src/lib/stores/schema.ts` zavrne neveljavne vrstice z navedbo vrstice in polja. |
| Sprejemljive alternative | Excel (.xlsx) z istimi stolpci; izvoz iz interne baze; javni podatki, ki jih uporablja iskalnik na spar.si, če jih SPAR izrecno dovoli za uporabo; PDF seznam kot najslabša možnost (ročni prepis). |
| Pogostost | Polni izvoz ob začetku; nato ob vsaki spremembi (odprtje, zaprtje, preselitev, sprememba formata), najmanj mesečno. |
| Lastnik pri SPAR | Oddelek za mrežo trgovin / nepremičnine ali upravljavec spletnega iskalnika trgovin. |
| Zahteve kakovosti | Uraden naslov in 4-mestna poštna številka; koordinate WGS84 (za trgovino dovolj ~10 m), znotraj Slovenije; `lat` in `lng` skupaj ali nobenega; en stabilen `external_id` na trgovino; format iz zaprtega seznama; vsak zapis ima vir in datum preverjanja; brez podvojenih trgovin. |
| Dovoljenja/pravice | Pisno dovoljenje za javni prikaz naslovov, koordinat in storitev v aplikaciji ter za hrambo in pretvorbo v lastno obliko. |
| Zasebnost | Ni osebnih podatkov strank. Če seznam vsebuje imena, e-pošto ali telefon vodij, jih odstranite pred pošiljanjem. |
| Blokirano brez tega | Razvrščanje po razdalji, »najbližja trgovina«, zanesljiva veljavnost po trgovini, popoln seznam za izbiro. Aplikacija se ne sme predstavljati kot popoln imenik. |
| Deluje brez tega | Ročna izbira omejenega seznama; katalogi in iskanje izdelkov; zunanja navigacija po naslovu. |

Če SPAR koordinat nima, zadošča uraden naslov; koordinat ne dodajamo iz neuradnih virov. Podatki iz OpenStreetMap niso sprejemljiv vir
(glej `MAP-PROVIDERS.md`, razdelek 9).

### 2.2 Delovni čas in posebni urniki (vir 2)

| Postavka | Vsebina |
|---|---|
| Zakaj | Pošten odgovor na »ali je odprto«, »do kdaj je odprto«, »ali je odprto na praznik«. |
| Natančna polja | Redni urnik po dnevih (`hours_mon`..`hours_sun`, več razponov v dnevu, »zaprto«); posebni dnevi po `special-hours-template.csv` (`store_id`, `date` YYYY-MM-DD, `hours` ali »zaprto«, `note`); začasni urniki (od, do, tedenski urnik, opomba; v JSON `hours.temporary`); `special_verified_through` = zadnji datum, do katerega je seznam posebnih dni **popoln**. |
| Želeni format | CSV po predlogah (redni urnik v imeniku, posebni dnevi v ločeni datoteki) ali JSON (`hours` kot v `StoreHours`). Časi lokalni (Europe/Ljubljana), 24-urna oblika. |
| Sprejemljive alternative | Excel; koledar zaprtij po trgovinah; za praznike ena tabela »datum × format« s privzetim urnikom in izjemami po trgovinah. |
| Pogostost | Redni urnik ob spremembi; posebni dnevi in prazniki **vsaj 30 dni vnaprej** za naslednjih 90 dni; izredna zaprtja takoj. |
| Lastnik pri SPAR | Operativa trgovin / regionalni vodje; prazniške urnike običajno pripravi komerciala ali marketing. |
| Zahteve kakovosti | Veljavni razponi (zaprtje po odprtju, brez prehoda čez polnoč); izrecno razlikovanje »zaprto« in »ni znano«; `special_verified_through` mora biti resnična izjava, da je seznam do tega datuma popoln; praznični dnevi imajo izrecen vnos za vsako trgovino (odpiranje ob praznikih je zakonsko omejeno in po trgovinah različno). |
| Dovoljenja/pravice | Dovoljenje za javni prikaz v aplikaciji. |
| Zasebnost | Ni osebnih podatkov. |
| Blokirano brez tega | Trditev »odprto zdaj« in »zapre ob …« za katero koli trgovino; aplikacija vrne »ni znano«, zlasti ob praznikih. |
| Deluje brez tega | Aplikacija prikaže uradno povezavo na stran trgovine (če jo imamo) in navede, da delovnega časa ne pozna. |

### 2.3 Vir objav katalogov – feed (vir 3)

| Postavka | Vsebina |
|---|---|
| Zakaj | Samodejno zaznavanje novih katalogov (danes ročni prenos), pravočasna objava in umik zastarelih, pravilna veljavnost. |
| Natančna polja | `catalogId` (stabilen), format (spar, interspar, spar-online, despar), `title`, `issueLabel` (npr. 44/26), `publishedAt`, `validFrom`, `validTo`, `validityNote` (izjeme po straneh), `availability` (omejitev po trgovinah/kanalih), `pdfUrl`, `pdfSha256`, `pageCount`, `status` (published/withdrawn/superseded), `supersedes`, `updatedAt`. |
| Želeni format | JSON (ali RSS/Atom) na stabilnem HTTPS naslovu; primer v razdelku 8.3. |
| Sprejemljive alternative | Redna e-pošta z navedenimi polji in PDF-jem v prilogi; souporabljena mapa (npr. SharePoint) z imenovanjem `YYMMDD-N-Katalog_…pdf` in tabelo; CSV s seznamom. Današnja imena PDF-jev (npr. `261028-1-Katalog_4426.pdf`) so uporabna kot začasen ključ. |
| Pogostost | Ob vsaki objavi (običajno tedensko, več izdaj hkrati); popravki in umiki takoj. |
| Lastnik pri SPAR | Marketing / uredništvo katalogov. |
| Zahteve kakovosti | Datumi ISO; `validFrom` ≤ `validTo`; en `catalogId` nikoli ne označuje dveh različnih datotek; ob popravku nova različica z `supersedes`; URL-ji dosegljivi brez varnostnega izziva za robote ali z odobrenim dostopom. |
| Dovoljenja/pravice | Pisno dovoljenje za samodejno prenašanje, hrambo in prikaz strani kataloga uporabnikom ter pretvorbo v strukturirane podatke. |
| Zasebnost | Ni osebnih podatkov. |
| Blokirano brez tega | Pravočasnost in zanesljivost; vsak nov katalog zahteva ročno delo. |
| Deluje brez tega | Ročni prenos PDF-jev (kot danes). |

### 2.4 Izvirni PDF-ji katalogov (vir 4)

| Postavka | Vsebina |
|---|---|
| Zakaj | Edini vir za strani, slike in preverjanje cen; spar.si je za samodejne zahteve nedosegljiv (403), zato ročni prenos ni trajnostna rešitev. |
| Natančna polja | Datoteka PDF v izvirni kakovosti (ne stisnjena za splet), ime po vzorcu, povezava na `catalogId` iz feeda. Po možnosti z besedilno plastjo (vektorsko besedilo). |
| Želeni format | PDF, izvirna izdaja iz tiska; vse izdaje (SPAR, INTERSPAR, spletna, DESPAR, posebne). |
| Sprejemljive alternative | PDF s spar.si ob odobrenem dostopu našega odjemalca; dostava po e-pošti/souporabljeni mapi; slikovni izvoz strani (najmanj 150 dpi) kot rezerva. |
| Pogostost | Ob objavi, po možnosti **do konca dneva pred veljavnostjo**, da je katalog ob začetku že v aplikaciji. |
| Lastnik pri SPAR | Marketing / tisk; po potrebi agencija za oblikovanje katalogov. |
| Zahteve kakovosti | Popolna datoteka (vse strani), brez gesla; po objavi nespremenjena brez nove različice; ime ustreza feedu. |
| Dovoljenja/pravice | Pravice za javni prikaz strani v aplikaciji in obdelavo (izvlek izdelkov); določeno trajanje arhiva zgodovinskih katalogov. |
| Zasebnost | Ni osebnih podatkov. |
| Blokirano brez tega | Samodejna ažurnost; brez PDF-ja novega kataloga ga aplikacija ne more prikazati ali iskati po njem. |
| Deluje brez tega | Ročni prenos (kot danes), brez zagotovila glede časa. |

### 2.5 Veljavnost po trgovinah in kanalih (vir 5)

| Postavka | Vsebina |
|---|---|
| Zakaj | Danes veljavnost razberemo le iz natisnjenih opomb (»samo v INTERSPAR«, »samo DESPAR Koper«, »v spletni trgovini«). Za pošteno »velja v moji trgovini« potrebujemo izrecno povezavo katalog/ponudba × trgovina/format/kanal. |
| Natančna polja | Za vsak katalog in po želji vsako ponudbo: `scope` (national, format_list, store_list, online_only), `formats`, `storeIds` ali `externalIds` (ali pravilo »vse razen«), `channels` (store, online), `note` (natisnjena opomba), `validFrom`/`validTo`, če se razlikuje od kataloga. |
| Želeni format | JSON ali CSV (katalog × trgovina, ali katalog × format + izjeme); primer v razdelku 8.4. |
| Sprejemljive alternative | Tabela »katalog; veljavni formati; izjeme (trgovine)«; potrditev v prostem besedilu na ravni kataloga; za MEGA SPAR in podobne izdaje seznam tipov trgovin. |
| Pogostost | Ob vsaki objavi kataloga (skupaj s feedom). |
| Lastnik pri SPAR | Marketing/komerciala (kdo določa, kje akcija velja). |
| Zahteve kakovosti | ID-ji trgovin se ujemajo z imenikom (vir 1); vsaka oznaka »samo v …« ima seznam; pomeni veljavnost, ne zaloge. |
| Dovoljenja/pravice | Kot za katalog. |
| Zasebnost | Ni osebnih podatkov. |
| Blokirano brez tega | Natančno »velja v tej trgovini« za primere zunaj današnjih pravil iz natisnjenih opomb; aplikacija ostane pri oznaki »ni na voljo v vseh trgovinah«. |
| Deluje brez tega | Razvrstitev iz natisnjenih opomb; nacionalne ponudbe niso skrite, omejene so označene. |

### 2.6 Cene in akcije, strukturirano (vir 6)

| Postavka | Vsebina |
|---|---|
| Zakaj | Danes cene izluščimo iz PDF-jev in ročno preverimo. Strukturiran vir odpravi napake razpoznave in omogoča hitrejšo objavo. |
| Natančna polja | Za vsako ponudbo: `offerId`, `catalogId`, ID izdelka (EAN ali SPAR šifra), `priceCents` (celo število v centih), `priceUnit` (pack, kg, 100g, kos), `priceKind` (catalog_price, loyalty_price, coupon_price), `regularPriceCents`, `discountPercent` (kot natisnjeno), `unitPrice` (cena na kg/l, samo če jo določi SPAR), `lowestPrice30dCents` (najnižja cena v zadnjih 30 dneh, samo če jo sporoči SPAR; **ne računamo je sami**), `promotions[]` (multi_buy »3 za 2«, nth_item_discount, gift, loyalty_points), `conditions` (spPlusRequired, couponRequired, note), `validity` (from, to), `availability` (omejitev), stran in po želji položaj na strani. |
| Želeni format | JSON po primeru v razdelku 8.5 ali CSV z istimi stolpci (ena vrstica = ena ponudba). |
| Sprejemljive alternative | Excel iz sistema za pripravo kataloga; izvoz iz oblikovalskega orodja (npr. XML) z ID-ji izdelkov; PDF ostane vir resnice za prikaz. |
| Pogostost | Ob vsaki objavi kataloga; popravki cen takoj z oznako razlike. |
| Lastnik pri SPAR | Komerciala / cenovna politika; marketing (priprava kataloga). |
| Zahteve kakovosti | Zneski v centih, DDV vključen; enolična povezava na izdelek; skladnost s tiskanim katalogom (ob neskladju velja katalog in razliko javimo); vsaka akcija ima veljavnost; ob popravku ohranjena različica. |
| Dovoljenja/pravice | Dovoljenje za javni prikaz cen; razjasnitev, ali je dovoljen prikaz cen po trgovinah, če se razlikujejo. |
| Zasebnost | Ni osebnih podatkov. |
| Blokirano brez tega | Nič ne ustavi, omejena sta hitrost in zanesljivost: napake razpoznave in ročno preverjanje zakasnita objavo. |
| Deluje brez tega | Cene iz PDF-jev, ročno preverjene (kot danes); cene se ne izpeljujejo in ne ocenjujejo. |

---

## 3. P1 – pomembno

### 3.1 Matični podatki izdelkov (vir 7)

| Postavka | Vsebina |
|---|---|
| Zakaj | Natančna imena, znamke, količine in kategorije; manj dvoumnosti pri iskanju; združevanje istega izdelka čez kataloge. |
| Natančna polja | Šifra izdelka (SPAR), EAN, ime, znamka, linija (npr. S-BUDGET), opis, velikost embalaže (količina, enota), kategorija (vir 10), status (aktiven/ukinjen), `updatedAt`. |
| Želeni format | CSV ali JSON, ena vrstica = en izdelek. |
| Alternative | Izvoz iz izdelčnega sistema (PIM/ERP); XLSX; seznam, omejen na izdelke v aktualnih katalogih. |
| Pogostost | Tedensko, ob objavi kataloga. |
| Lastnik pri SPAR | Upravljanje izdelkov / kategorijski vodje / PIM. |
| Zahteve kakovosti | Stabilni ID-ji, ki se ne uporabijo znova; imena brez oglaševalskih okraskov; enote strojno berljive. |
| Dovoljenja/pravice | Dovoljenje za uporabo in prikaz imen in opisov (znamke tretjih imajo lastne pravice). |
| Zasebnost | Ni osebnih podatkov. |
| Blokirano brez tega | Zanesljivo združevanje izdelkov čez kataloge in čas; pravilna primerjava cen. |
| Deluje brez tega | Ime, znamka in velikost se izpeljejo iz kataloga (z ročnim pregledom). |

### 3.2 EAN/GTIN in stabilni ID-ji (vir 8)

| Postavka | Vsebina |
|---|---|
| Zakaj | Zanesljiv ključ za povezavo izdelka med katalogi, slikami, hranilnimi podatki in spletno trgovino. |
| Natančna polja | EAN/GTIN za vsak izdelek (po potrebi več za isti izdelek), interna šifra SPAR, preslikava med njima. |
| Želeni format | Dodatni stolpec v virih 6 in 7 ali tabela `productId; ean; sparCode`. |
| Alternative | Če EAN ni na voljo: samo interna šifra SPAR, če je stabilna in dokumentirana. |
| Pogostost | Skupaj z viroma 6 in 7. |
| Lastnik pri SPAR | PIM / logistika. |
| Zahteve kakovosti | Veljavna kontrolna števka; en ID = en izdelek v času. |
| Dovoljenja/pravice | Kot vir 7. |
| Zasebnost | Ni osebnih podatkov. |
| Blokirano brez tega | Točna povezava s slikami, hranilnimi podatki in URL-ji spletne trgovine. |
| Deluje brez tega | Lastni ID-ji iz kataloga; občasne napačne ali podvojene povezave, ki jih čistimo ročno. |

### 3.3 Slike izdelkov (packshoti) in pravice uporabe (vir 9)

| Postavka | Vsebina |
|---|---|
| Zakaj | Danes slike izrežemo iz strani kataloga (slabša kakovost, ozadje, napisi). Packshoti dajo čist videz. |
| Natančna polja | Slika po EAN, več pogledov (če obstajajo), dimenzije, `licence`, `validUntil`, `credit`. |
| Želeni format | PNG/WebP/JPEG z belim ali prosojnim ozadjem, najmanj 800 px na daljši stranici; ime datoteke = EAN. |
| Alternative | Dostop do medijskega skladišča (DAM) s povezavami; slike od dobaviteljev prek GS1 Slovenija (če jih SPAR pooblasti); rezerva: izrezi iz kataloga (današnje stanje). |
| Pogostost | Ob novih izdelkih; ob spremembi embalaže. |
| Lastnik pri SPAR | Marketing / e-trgovina / PIM. |
| Zahteve kakovosti | Pravi izdelek (ujemanje z EAN); brez vodnih žigov; aktualna embalaža. |
| Dovoljenja/pravice | **Izrecno pisno dovoljenje**: javni prikaz, predpomnjenje, spreminjanje velikosti, rok veljavnosti. Slik, ki jih ni dovolil SPAR ali lastnik znamke, ne uporabljamo. |
| Zasebnost | Ni osebnih podatkov. |
| Blokirano brez tega | Vizualna kakovost kartic; pravni status obstoječih izrezov iz kataloga naj SPAR potrdi. |
| Deluje brez tega | Izrezi iz strani kataloga s sledljivostjo izvora. |

### 3.4 Taksonomija kategorij (vir 10)

| Postavka | Vsebina |
|---|---|
| Zakaj | Skladnost kategorij z uradno strukturo SPAR (iskanje, filtri, kasneje lokacije v trgovini). |
| Natančna polja | `categoryId`, ime (sl), `parentId`, raven, vrstni red; po želji sinonimi. |
| Želeni format | CSV/JSON drevo. |
| Alternative | Meni spletne trgovine kot seznam; kategorije oddelkov v trgovini. |
| Pogostost | Ob spremembi, najmanj polletno. |
| Lastnik pri SPAR | Kategorijski management / e-trgovina. |
| Zahteve kakovosti | Stabilni ID-ji; vsak izdelek ima natanko eno primarno kategorijo. |
| Dovoljenja/pravice | Dovoljenje za uporabo imen kategorij. |
| Zasebnost | Ni osebnih podatkov. |
| Blokirano brez tega | Povezava kategorij s tlorisi (vir 18); skladnost s strukturo SPAR. |
| Deluje brez tega | Lastni slugi kategorij (npr. »mlecni-izdelki«). |

### 3.5 Sestavine, alergeni, hranilne vrednosti (vir 11)

| Postavka | Vsebina |
|---|---|
| Zakaj | Odgovori za uporabnike z alergijami ali dietami. Pri alergijah je napačen odgovor tvegan, zato brez vira aplikacija ne odgovarja. |
| Natančna polja | EAN, sestavine (besedilo), alergeni po uredbi (vsebuje / lahko vsebuje / ne vsebuje), hranilne vrednosti na 100 g/ml (energija, maščobe, nasičene, ogljikovi hidrati, sladkorji, beljakovine, sol, vlaknine), oznake (npr. brez glutena) s sklicem na certifikat, država porekla, `sourceDate`. |
| Želeni format | JSON/CSV po EAN ali standardna izmenjava (npr. GS1). |
| Alternative | Podatki iz baze dobaviteljev/GS1; povezave na strani spletne trgovine, kjer so podatki že objavljeni (z dovoljenjem). |
| Pogostost | Ob spremembi receptur; vsaj četrtletno za aktivne izdelke. |
| Lastnik pri SPAR | Kakovost / PIM. |
| Zahteve kakovosti | Podatek ima datum in vir; »ni podatka« se loči od »ne vsebuje«. |
| Dovoljenja/pravice | Dovoljenje za javni prikaz; navedba, da aplikacija ne nadomešča embalaže. |
| Zasebnost | Ni osebnih podatkov (kasnejša personalizacija po alergijah bi bila zdravstveni podatek, glej vir 15). |
| Blokirano brez tega | Odgovori o alergenih in hranilnih vrednostih; aplikacija pove, da podatka nima. |
| Deluje brez tega | Samo natisnjeni podatki iz kataloga, z opozorilom o omejitvi. |

### 3.6 Pogoji SPAR plus (vir 12)

| Postavka | Vsebina |
|---|---|
| Zakaj | Pravilen prikaz cen s kartico: kdo je upravičen, katere ugodnosti, kupon proti kartici, točke. Danes je to uporabnikova nastavitev in natisnjene oznake. |
| Natančna polja | Uradno poimenovanje, URL splošnih pogojev, pravila (kartica, kupon, aplikacija), vrste ugodnosti, veljavnost, izjeme, pravila točk (če jih prikazujemo). |
| Želeni format | Dokument (PDF/URL) in kratek strukturiran povzetek (JSON/tabela). |
| Alternative | Samo povezava na uradne pogoje na spar.si. |
| Pogostost | Ob spremembi pogojev. |
| Lastnik pri SPAR | Marketing zvestobe / pravna služba. |
| Zahteve kakovosti | Ena uradna različica z datumom veljavnosti. |
| Dovoljenja/pravice | Dovoljenje za povzemanje pogojev; sicer samo povezava. |
| Zasebnost | Samo besedila pogojev, **ne** podatki članov. |
| Blokirano brez tega | Podrobne razlage SPAR plus; aplikacija prikaže natisnjene oznake in povezavo. |
| Deluje brez tega | Uporabnikova nastavitev da/ne; cene kot natisnjene. |

### 3.7 URL-ji spletne trgovine (vir 13)

| Postavka | Vsebina |
|---|---|
| Zakaj | Povezave »Poglej v spletni trgovini« in uradne povezave na trgovino/izdelek. Nakupa ne izvajamo (razdelek 5.2). |
| Natančna polja | URL izdelka po EAN, URL kategorije, URL strani trgovine (`official_url`), pravila za oznake spremljanja (UTM) in dovoljenje za deep link. |
| Želeni format | Tabela `ean; url` ali predloga URL-ja. |
| Alternative | Iskalni URL spletne trgovine s parametrom, če izdelčnih URL-jev ni. |
| Pogostost | Seznam tedensko; pravila ob spremembi strukture spletne trgovine. |
| Lastnik pri SPAR | E-trgovina. |
| Zahteve kakovosti | Stabilni URL-ji (brez sej); HTTPS. |
| Dovoljenja/pravice | Dovoljenje za povezovanje in morebitne oznake spremljanja. |
| Zasebnost | Povezava ne vsebuje osebnih podatkov; uporabnik odide na stran SPAR. |
| Blokirano brez tega | Neposredna povezava na izdelek; trgovino lahko povežemo le na vstopno stran. |
| Deluje brez tega | Povezava na spletno trgovino na splošno. |

### 3.8 Odobreni dizajni in blagovna znamka (vir 14)

| Postavka | Vsebina |
|---|---|
| Zakaj | Skladnost videza aplikacije z blagovno znamko SPAR in pravna jasnost glede logotipov. |
| Natančna polja | Smernice blagovne znamke (logotipi SPAR/INTERSPAR/DESPAR, barve, pisave, zaščitni prostor), odobrene Figma datoteke, pravila za uporabo imena »SPARko« in označbo uradne ali neuradne aplikacije. |
| Želeni format | Brand book (PDF), Figma (dostop za ogled), logotipi SVG. |
| Alternative | Pisno potrdilo, da se sme uporabiti trenutni videz; ob omejitvah nevtralna oznaka brez logotipov. |
| Pogostost | Ob prenovi blagovne znamke. |
| Lastnik pri SPAR | Marketing / upravljanje blagovne znamke. |
| Zahteve kakovosti | Označena aktualna različica; potrdilo, da so barve in logotipi odobreni za tretjo stran. |
| Dovoljenja/pravice | Licenca za uporabo logotipov in imena; jasno, ali je SPARko uradni projekt SPAR. |
| Zasebnost | – |
| Blokirano brez tega | Uporaba logotipov in uradni videz; trditve o povezanosti s SPAR ostanejo previdne. |
| Deluje brez tega | Nevtralen videz brez zaščitenih elementov; napisi, ki ne trdijo uradnega statusa. |

### 3.9 Odobritev personalizacije in analitike (vir 15)

| Postavka | Vsebina |
|---|---|
| Zakaj | Pogodbeni in pravni okvir za vsako obdelavo uporabniških podatkov (priljubljene trgovine, shranjeni izdelki, odzivi na akcije, meritve uporabe). |
| Natančna polja | Dokument: namen, kategorije podatkov, pravna podlaga, upravljavec/obdelovalec, rok hrambe, lokacija obdelave, podobdelovalci; po potrebi DPA in DPIA. |
| Želeni format | Podpisan dogovor in zapis dejavnosti obdelave. |
| Alternative | Samo anonimna agregirana analitika brez identifikatorjev, privzeto izklopljena. |
| Pogostost | Enkrat; ponovno ob spremembi namena. |
| Lastnik pri SPAR | Pravna služba / pooblaščenec za varstvo podatkov (DPO). |
| Zahteve kakovosti | Jasna razmejitev vlog; soglasje, kjer je potrebno. |
| Dovoljenja/pravice | Pisno dovoljenje za vsak namen. |
| Zasebnost | Osrednja tema: brez dogovora je vse izklopljeno. |
| Blokirano brez tega | Osebno priporočanje, spremljanje odzivov, uporabniški profili. |
| Deluje brez tega | Vse trenutne funkcije; shranjeni izdelki in nastavitve ostanejo v napravi uporabnika. |

### 3.10 Integracijska dokumentacija in testna okolja (vir 16)

| Postavka | Vsebina |
|---|---|
| Zakaj | Če SPAR ponudi API, potrebujemo specifikacijo in varno testiranje; če ne, še vedno potrebujemo opisan datotečni format. |
| Natančna polja | Specifikacija (OpenAPI/JSON Schema/opis stolpcev), avtentikacija, omejitve klicev, ločeno testno in produkcijsko okolje, testni podatki, kontakt za napake, SLA, obvestila o spremembah. |
| Želeni format | OpenAPI/PDF/wiki; za datotečni prenos: imena datotek, kodiranje, struktura, način dostave (SFTP/e-pošta/souporabljena mapa). |
| Alternative | Enourna delavnica in vzorčne datoteke. |
| Pogostost | Enkrat in ob spremembah. |
| Lastnik pri SPAR | IT / integracije. |
| Zahteve kakovosti | Dokumentirane napake, verzioniranje, obvestilo o spremembi vnaprej. |
| Dovoljenja/pravice | Dovoljenje za uporabo dokumentacije; poverilnice samo prek zavarovanega kanala (nikoli v kodi). |
| Zasebnost | Testni podatki brez osebnih podatkov. |
| Blokirano brez tega | Samodejni vir (razdelek 6); ostanejo ročne dostave. |
| Deluje brez tega | Ročni prenos datotek, kot danes. |

---

## 4. P2 – kasneje

### 4.1 Asortiman in zaloga po trgovinah (vir 17)

| Postavka | Vsebina |
|---|---|
| Zakaj | Odgovor na »ali je v moji trgovini«. Danes zaloge **ni**; aplikacija ne trdi, da je izdelek na polici. |
| Natančna polja | Po trgovini: `storeId`, EAN, status asortimana (v asortimanu/ni), po želji raven zaloge (na zalogi / malo / ni), čas zadnje osvežitve. Natančnih količin ne potrebujemo. |
| Želeni format | JSON/CSV ali API z omejitvijo klicev. |
| Alternative | Samo asortiman po formatu trgovine (ne po posamezni trgovini); dnevni izvoz. |
| Pogostost | Asortiman tedensko; zaloga nekajkrat na dan, sicer je ne prikazujemo. |
| Lastnik pri SPAR | Logistika / ERP / e-trgovina. |
| Zahteve kakovosti | Podatek ima čas in vir; zastarel podatek (npr. starejši od 24 ur) se ne prikaže; neznano ni isto kot »ni na zalogi«. |
| Dovoljenja/pravice | Pisno dovoljenje; poslovno občutljiv podatek, zato jasna pravila uporabe. |
| Zasebnost | Ni osebnih podatkov. |
| Blokirano brez tega | Vsaka trditev o razpoložljivosti. |
| Deluje brez tega | Aplikacija pove, da razpoložljivosti ne pozna, in pokaže veljavnost ponudbe. |

### 4.2 Tlorisi trgovin (vir 18)

| Postavka | Vsebina |
|---|---|
| Zakaj | Navodilo »izdelek je v prehodu 7« in notranja navigacija. Podrobnosti pogodbe: `STORE-LAYOUT-CONTRACT.md`. |
| Natančna polja | Po trgovini: tloris (SVG/PNG) z merilom, vhodi, blagajne, oddelki in prehodi (poligoni), preslikava kategorij v prehode, dostopnost, različica in datum. |
| Želeni format | JSON po `storeLayoutSchema` in SVG (glej `STORE-LAYOUT-CONTRACT.md`). |
| Alternative | Skice prehodov s seznamom kategorij; samo pilotne trgovine (npr. 1–3 INTERSPAR). |
| Pogostost | Ob prenovi trgovine; polletni pregled. |
| Lastnik pri SPAR | Razvoj trgovin / prostorsko načrtovanje / kategorijski management. |
| Zahteve kakovosti | Skladnost z dejanskim stanjem; različica z datumom; ker se razporeditev polic pogosto spreminja, SPAR navede stopnjo zanesljivosti. |
| Dovoljenja/pravice | Dovoljenje za prikaz načrtov (običajno interni dokument). |
| Zasebnost | Ni osebnih podatkov. |
| Blokirano brez tega | Navodila po prehodih. |
| Deluje brez tega | Chat pove, da natančni prehod ni znan. Prehodov ne izmišljamo. |

### 4.3 Recepti (vir 19)

| Postavka | Vsebina |
|---|---|
| Zakaj | Predlogi obrokov iz akcijskih izdelkov. Danes imamo omejen lasten nabor. |
| Natančna polja | Naslov, sestavine (z izdelkom/EAN, količine), koraki, čas, porcije, slike, alergeni, hranilne vrednosti, vir/avtor. |
| Želeni format | JSON ali CSV; alternativno RSS/URL-ji receptov SPAR. |
| Alternative | Samo povezave na recepte na spar.si. |
| Pogostost | Mesečno ali sezonsko. |
| Lastnik pri SPAR | Uredništvo / marketing. |
| Zahteve kakovosti | Količine strojno berljive; izdelki povezani s katalogom. |
| Dovoljenja/pravice | Dovoljenje za prikaz besedil in slik receptov. |
| Zasebnost | Ni osebnih podatkov. |
| Blokirano brez tega | Obsežen nabor receptov SPAR. |
| Deluje brez tega | Majhen lasten nabor z navedenim virom. |

---

## 5. Trenutno ni potrebno

### 5.1 Identiteta SPAR plus, kuponi, zvestoba (vir 20)

Ne zahtevamo prijave z računom SPAR plus, številk kartic, nakupne zgodovine, točk, osebnih kuponov ali kakršnih koli podatkov o strankah.
Razlogi: gre za osebne podatke (GDPR), ki zahtevajo pravno podlago, DPA, DPIA in varno tehnično povezavo; dodana vrednost za osnovno izkušnjo je majhna.
Če SPAR to kasneje želi, so pogoji: ločen pisni dogovor, DPIA, minimizacija (npr. samo status »ima kartico«), prijava prek SPAR (OAuth/SSO),
brez hrambe številke kartice v SPARko. Do takrat velja uporabnikova lastna nastavitev da/ne.

### 5.2 Integracija nakupa, košarica (vir 21)

Aplikacija ne dodaja izdelkov v košarico spletne trgovine, ne sprejema plačil in ne ustvarja naročil. Razlogi: transakcijska odgovornost, pravila
potrošniškega varstva in plačil, odvisnost od API-jev SPAR, ki jih ne predpostavljamo. Zadostuje povezava na spletno trgovino (vir 13).
Če bo potrebno kasneje: poseben projekt z oceno tveganj in dokumentirano integracijo (vir 16).

---

## 6. Dostava podatkov: najpreprostejša sprejemljiva pot

1. **Začetna dostava**: Excel/CSV po e-pošti ali v souporabljeni mapi (imenik trgovin, urniki, veljavnost, cene).
2. **PDF-ji katalogov**: souporabljena mapa ali e-pošta ob vsaki objavi.
3. **Nadgradnja**: stabilni HTTPS URL-ji z JSON/CSV; nato po potrebi API z avtentikacijo (vir 16). API ni predpostavljen.
4. Vsaka datoteka vsebuje datum izvoza, različico in vlogo, ki je podatke potrdila. Napake vračamo z navedbo vrstice in polja; nič ne popravljamo samodejno.
5. Za prvi cikel zadostuje: imenik trgovin (CSV), delovni čas in posebni dnevi (CSV), tabela objav, PDF-ji, tabela veljavnosti in cene (CSV).

## 7. Zahteve kakovosti, skupno

- Vsaka vrstica ima enolično, stabilno identiteto; ID-ji se ne uporabijo znova.
- Neznane vrednosti ostanejo prazne (nikoli »0« ali »-«).
- Datumi ISO (YYYY-MM-DD), časi 24-urni lokalni (Europe/Ljubljana), denar dosledno (cente kot cela števila v JSON).
- Kodiranje UTF-8 s šumniki.
- Spremembe so sledljive (različica, datum, vloga, ki je podatek potrdila).

## 8. Primeri predlog (vrednosti so mesto-držalci)

Vsi primeri vsebujejo samo mesto-držalce v kotnih oklepajih. Ne predstavljajo resničnih trgovin, koordinat ali urnikov.

### 8.1 Imenik trgovin (`stores-template.csv`)

Glava (natančno kot v `src/data/stores/templates/stores-template.csv`):

```csv
store_id;external_id;name;format;street;postal_code;city;lat;lng;hours_mon;hours_tue;hours_wed;hours_thu;hours_fri;hours_sat;hours_sun;special_verified_through;services;official_url;source_kind;source_ref;source_note;verified_at;active
```

Ena vrstica:

```csv
<store_id: male črke, številke, vezaji>;<interna številka SPAR>;<uradno ime trgovine>;<SPAR|INTERSPAR|SPAR_CITY|SPAR_PARTNER|DESPAR>;<ulica in hišna številka>;<4 števke>;<kraj>;<lat WGS84>;<lng WGS84>;<HH:MM-HH:MM>;<HH:MM-HH:MM>;<HH:MM-HH:MM>;<HH:MM-HH:MM>;<HH:MM-HH:MM>;<HH:MM-HH:MM ali zaprto>;<HH:MM-HH:MM ali zaprto>;<YYYY-MM-DD>;<parking|bakery|…>;<https://… stran trgovine>;<spar-dataset|spar-website|spar-catalog-pdf|spar-confirmed>;<ime datoteke ali URL vira>;<kaj vir potrjuje>;<YYYY-MM-DD>;<da|ne>
```

Pravila: prazno polje = ni znano; več storitev ločenih z `|`; več razponov v dnevu z vejico (`<HH:MM-HH:MM>,<HH:MM-HH:MM>`).
Celoten opis stolpcev: `src/data/stores/templates/stores-template.README.txt`.

### 8.2 Posebni urniki (`special-hours-template.csv`)

```csv
store_id;date;hours;note
<store_id>;<YYYY-MM-DD>;<HH:MM-HH:MM ali zaprto>;<npr. praznik, izredno zaprtje>
```

Za vsako trgovino mora biti pri `special_verified_through` v imeniku naveden zadnji datum, do katerega je ta seznam popoln.

### 8.3 Vir objav katalogov (JSON)

```json
{
  "feedVersion": "1",
  "generatedAt": "<ISO 8601 čas>",
  "catalogs": [
    {
      "catalogId": "<stabilen ID kataloga>",
      "format": "<spar|interspar|spar-online|despar>",
      "title": "<naslov kataloga>",
      "issueLabel": "<številka izdaje>",
      "publishedAt": "<YYYY-MM-DD>",
      "validFrom": "<YYYY-MM-DD>",
      "validTo": "<YYYY-MM-DD>",
      "validityNote": "<natisnjena izjema veljavnosti ali null>",
      "availability": "<natisnjena omejitev po trgovinah ali null>",
      "pdfUrl": "<https://… stabilen URL PDF>",
      "pdfSha256": "<kontrolna vsota>",
      "pageCount": "<število strani>",
      "status": "<published|withdrawn|superseded>",
      "supersedes": "<catalogId ali null>",
      "updatedAt": "<ISO 8601 čas>"
    }
  ]
}
```

### 8.4 Veljavnost po trgovinah in kanalih (JSON)

```json
{
  "catalogId": "<stabilen ID kataloga>",
  "scope": "<national|format_list|store_list|online_only>",
  "formats": ["<SPAR|INTERSPAR|SPAR_CITY|SPAR_PARTNER|DESPAR>"],
  "storeIds": ["<store_id iz imenika>"],
  "excludeStoreIds": ["<store_id>"],
  "channels": ["<store|online>"],
  "note": "<natisnjena opomba o omejitvi>",
  "perOffer": [
    {
      "offerId": "<ID ponudbe>",
      "scope": "<kot zgoraj>",
      "formats": ["<format>"],
      "storeIds": ["<store_id>"],
      "validFrom": "<YYYY-MM-DD ali null>",
      "validTo": "<YYYY-MM-DD ali null>"
    }
  ]
}
```

»Velja v trgovini« pomeni, da je akcija tam veljavna, ne da je izdelek na polici.

### 8.5 Cene in akcije (JSON)

```json
{
  "catalogId": "<stabilen ID kataloga>",
  "offers": [
    {
      "offerId": "<ID ponudbe>",
      "productRef": { "ean": "<EAN/GTIN>", "sparCode": "<interna šifra ali null>" },
      "priceCents": "<celo število, cent>",
      "priceUnit": "<pack|kg|100g|kos>",
      "priceKind": "<catalog_price|loyalty_price|coupon_price>",
      "regularPriceCents": "<celo število ali null>",
      "discountPercent": "<kot natisnjeno ali null>",
      "unitPrice": { "cents": "<celo število>", "per": "<kg|l>" },
      "lowestPrice30dCents": "<celo število ali null>",
      "promotions": [
        { "kind": "<multi_buy|nth_item_discount|gift|loyalty_points|other>", "text": "<natisnjeno besedilo>", "buy": null, "pay": null, "nth": null, "percent": null }
      ],
      "conditions": { "spPlusRequired": "<true|false>", "couponRequired": "<true|false>", "note": null },
      "validity": { "from": "<YYYY-MM-DD>", "to": "<YYYY-MM-DD>" },
      "availability": { "restricted": "<true|false>", "note": null },
      "page": { "pdfPageNumber": "<številka strani>" }
    }
  ]
}
```

Zneski so cela števila v centih (DDV vključen). Polji `lowestPrice30dCents` in `unitPrice` izpolni SPAR; sami ju ne izračunavamo.

## 9. Odprta vprašanja za SPAR

1. Ali SPAR dovoli javno prikazovanje strani katalogov in slik izdelkov (pravice) ter pod katerimi pogoji?
2. Kdo je kontakt za tehnične vire (vloga) in kdo odloča o pravicah?
3. Ali obstaja interni vir ali API, ki ga SPAR lahko odpre (ne predpostavljamo)?
4. Kakšna je ureditev prikaza cen po trgovinah, če se razlikujejo?
5. Pogoji za uporabo imena in logotipov (uradna ali neuradna aplikacija).

## 10. Povezani dokumenti

- `SPAR-POVZETEK.md` – enostranski povzetek za naročnika.
- `STORE-LAYOUT-CONTRACT.md` – pogodba za tlorise trgovin.
- `MAP-PROVIDERS.md` – ocena vgrajenih zemljevidov.
- `src/data/stores/templates/` – predloge za uvoz trgovin.
