# Ocena ponudnikov vgrajenih zemljevidov

Status: ocena, brez izvedbe. Stanje: 2026-12-08. Ta dokument ne vsebuje cen ali natančnih omejitev ponudnikov: ponudniki jih spreminjajo, zato pred odločitvijo
**preverite aktualne pogoje** na uradnih straneh vsakega ponudnika (pogoji uporabe, cenik, pravila atribucije, politika zasebnosti, DPA).

## 1. Povzetek in priporočilo

- **Zdaj: vgrajenega zemljevida ne uvajamo.** Zadostujejo zunanje povezave za navigacijo (Google Maps in Apple Maps brez izhodišča), kot že danes.
- Če bo zemljevid kasneje potreben: prednost ima **samostojno gostovan PMTiles (Protomaps)** (brez tretjih strani v času prikaza) ali ponudnik s podpisano
  **DPA** in jasnimi pogoji. Javnih strežnikov OpenStreetMap za produkcijski promet ne uporabljamo.
- Zemljevid ni razlog za izgubo zasebnosti: privzeto uporabnik ne pošilja IP naslova tretji strani, dokler sam ne odpre zunanje povezave.

## 2. Zakaj sploh razmišljamo o zemljevidu

Možna uporaba: prikaz trgovin v bližini, izbira trgovine na zemljevidu. Danes imamo 1 preverjeno trgovino brez koordinat (glej `SPAR-DATA-REQUIREMENTS.md`),
zato zemljevid nima kaj prikazati. Smiselno je šele po prejemu imenika trgovin s koordinatami (vir 1).

## 3. Trenutna varnostna nastavitev (next.config)

| Nastavitev | Danes | Posledica za zemljevid |
|---|---|---|
| `connect-src` | `'self'` | Zunanji tile strežniki ali API-ji so blokirani. |
| `img-src` | `'self' blob: data:` | Zunanje slike ploščic (tiles) so blokirane. |
| `Permissions-Policy` | `geolocation=()` | Geolokacija je izklopljena za vse (tudi za naš izvor). |
| `frame-src` | ni omejitve, privzeti viri po CSP | Vgrajen iframe (Google Maps Embed) zahteva dovolitev. |

Za **iskalnik trgovin z lokacijo uporabnika** (neodvisno od zemljevida) je potrebna sprememba v `geolocation=(self)`. Tega ne vključimo, dokler ni
dokončan pravni in UX del: dovoljenje se vedno zahteva šele po izrecnem dejanju uporabnika, koordinate ostanejo v napravi in se ne pošiljajo na strežnik
ali tretjim osebam.

## 4. Merila ocene

1. **Pogoji uporabe**: dovoljena uporaba, omejitve, zahteve glede ključa/računa.
2. **Stroški in brezplačna raven**: preverite aktualne pogoje (ne navajamo številk).
3. **Atribucija**: obvezna oznaka in povezava.
4. **Zasebnost**: IP uporabnika pri tretji osebi, piškotki, GDPR (DPA, prenos izven EU).
5. **Promet**: pričakovana količina zahtev ploščic; vpliv na stroške.
6. **CSP**: potrebne spremembe `connect-src`, `img-src`, `frame-src`, `worker-src`, `style-src`.
7. **Brez povezave/robustnost**: delovanje ob izpadu ponudnika, predpomnjenje, odvisnost od tretje osebe.

## 5. Primerjava

| Možnost | Pogoji | Cena / brezplačna raven | Atribucija | Zasebnost | CSP | Robustnost |
|---|---|---|---|---|---|---|
| **Google Maps Embed API (iframe)** | Zahteva API ključ in sprejem pogojev Google Maps Platform. | Preverite aktualne pogoje (osnovna vdelava običajno brez plačila, vendar pogoji se spreminjajo). | Del Googlovega vmesnika. | IP in piškotki uporabnika gredo Googlu ob nalaganju; potreben pravni pregled (DPA, sporazum o prenosu), običajno potrebno soglasje. | `frame-src https://www.google.com` (preverite točno domeno). | Odvisno od Googla; ni mogoče predpomniti. |
| **Google Maps JavaScript API** | Zahteva račun za obračun, ključ z omejitvijo domen. | Mesečna brezplačna kvota in plačilo po uporabi; preverite aktualne pogoje. | Obvezna (logotip, uradna oznaka). | Kot zgoraj, več piškotkov in klicev. | `connect-src`, `img-src`, `script-src`, `style-src` za Google domene (več sprememb). | Odvisno od Googla. Stroškovno tveganje ob prometu. |
| **Apple MapKit JS** | Zahteva Apple Developer račun in žeton (JWT). | Preverite aktualne pogoje (običajno brezplačna dnevna kvota za član programa). | Obvezna oznaka Apple. | IP uporabnika pri Applu; Apple navaja zasebnost kot prednost, a je še vedno tretja stran. | `script-src`, `connect-src`, `img-src` za Apple domene. | Odvisno od Appla; vzdrževanje žetonov. |
| **OpenStreetMap (javni tile strežnik)** | Politika uporabe ploščic (Tile Usage Policy): ni za pogosto/komercialno uporabo, zahteva identifikacijo aplikacije, predpomnjenje, brez prisilnega množičnega nalaganja. | Brezplačno, **brez zagotovila**, lahko prekinjeno/blokirano. | **ODbL**: obvezna navedba »© OpenStreetMap contributors« z povezavo. | IP uporabnika pri OSM strežniku (strežniki OSMF). | `img-src https://*.tile.openstreetmap.org` (preverite). | Brez SLA; ni primerno za produkcijo. |
| **MapTiler / Stadia Maps / Mapbox (brezplačne ravni)** | Račun in ključ; pogoji vsakega ponudnika; nekateri omejijo komercialno ali neprofitno rabo. | Brezplačna raven z omejitvijo zahtev ali uporabnikov; preverite aktualne pogoje. | Obvezna (ponudnik + OSM). | IP pri ponudniku; podpis DPA možen pri plačljivi ravni. | `connect-src`, `img-src`, `worker-src blob:`, včasih `style-src` (vektorski prikaz z WebGL). | SLA le v plačljivi ravni; odvisnost od ključa. |
| **Samostojno gostovan PMTiles (Protomaps), MapLibre GL** | Odprta koda; podatki OSM (ODbL); sami gostimo en datoteka `.pmtiles`. | Strošek gostovanja datoteke in prenosa podatkov (statično, predpomnjeno prek CDN); brez licenčnine. | Obvezna (OSM in morebitni projekt). | **Najboljša**: IP uporabnika ostane pri nas, brez tretjih piškotkov. | `connect-src 'self'` (če je PMTiles na istem izvoru ali odobreni CDN), `worker-src blob:`, `img-src` za sprite. | Brez zunanje odvisnosti; potrebno vzdrževanje (posodabljanje izvlečka). |

## 6. Zasebnost in GDPR

- Vsak zemljevid, ki se naloži od tretje osebe, ji razkrije **IP naslov uporabnika**, običajno tudi nastavitve brskalnika in piškotke. Za to je potrebna pravna
  podlaga in pregled DPA; v nekaterih primerih tudi soglasje in prikaz pred nalaganjem (»klik za nalaganje zemljevida«).
- **Geolokacija uporabnika** je ločena tema: zahteva se samo po izrecnem dejanju, brez shranjevanja na strežniku, brez deljenja z ponudnikom zemljevida.
- Zunanje povezave za navigacijo (Google/Apple Maps v novem zavihku, brez izhodišča) ne pošiljajo nobenih podatkov, dokler uporabnik ne klikne povezave;
  zato so danes najbolj zasebna in najcenejša rešitev.
- Vsak nov ponudnik se doda v seznam obdelovalcev in v politiko zasebnosti pred vključitvijo.

## 7. Promet in stroški

- Interaktiven zemljevid proizvede veliko zahtev ploščic ali kreditov na sejo. Pri javnih strežnikih OSM je to pogosto neprimerno; pri plačljivih
  ponudnikih je stroškovno tveganje ob vrhovih prometa (npr. ob objavi kataloga).
- Samostojno gostovan PMTiles uporablja HTTP range requests in statično gostovanje; stroški so predvidljivi, vendar je treba ocene preveriti pri izbranem gostitelju.
- Statična slika trgovine ali zgolj povezava ne ustvari prometa ploščic.

## 8. Robustnost in brez povezave

- Zunanji ponudnik pomeni dodatno točko odpovedi: ob izpadu prikaz zemljevida odpove; aplikacija mora ostati uporabna (seznam trgovin, naslov, povezava).
- Predpomnjenje ploščic (service worker) je omejeno s pogoji večine ponudnikov; PMTiles to omogoča.
- Vsak vgrajen zemljevid mora imeti besedilno alternativo (naslov, povezava) in biti dostopen s tipkovnico.

## 9. Podatki trgovin iz OpenStreetMap

- OSM vsebuje točke (POI) trgovin SPAR, ki jih vnašajo prostovoljci. To so **množično zbrani podatki** in **niso preverjen imenik SPAR**:
  lahko so zastareli, nepopolni ali napačni (naslov, ime, odprtost, koordinate).
- Licenca **ODbL** zahteva navedbo in »share-alike« za izpeljane zbirke, kar bi vplivalo na našo zbirko podatkov o trgovinah.
- **Zato jih ne uvažamo.** Imenik trgovin mora izhajati od SPAR (vir 1 v `SPAR-DATA-REQUIREMENTS.md`) z virom in datumom preverjanja.

## 10. Odločitev in nadaljnji koraki

1. Zdaj: brez vgrajenega zemljevida; ohranimo zunanje povezave za navigacijo (Google/Apple Maps brez izhodišča).
2. Ko dobimo imenik trgovin s koordinatami in se pojavi realna potreba: izvedemo kratko študijo (prototip) s samostojno gostovanim PMTiles in MapLibre.
3. Pred katero koli izvedbo: pravni pregled, posodobitev politike zasebnosti, sprememba CSP po minimalnem načelu in `Permissions-Policy: geolocation=(self)`
   samo če se vključi iskalnik po lokaciji.
4. Ponovno preverimo aktualne pogoje izbranega ponudnika (cene, atribucija, DPA) ob dejanski odločitvi.
