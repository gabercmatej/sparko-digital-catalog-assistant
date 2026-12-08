# SPARko – kaj potrebujemo od družbe SPAR Slovenija

Povzetek na eni strani za naročnika. Podrobnosti so v `SPAR-DATA-REQUIREMENTS.md`.

## Kje smo danes

SPARko danes deluje na katalogih, ki jih prenesemo in obdelamo ročno. Seznama trgovin nimamo (spletna stran SPAR za samodejne zahteve ni dosegljiva),
zato aplikacija pozna eno preverjeno trgovino (DESPAR Koper). Pri podatkih, ki jih nimamo, aplikacija pove, da jih ne pozna, in ničesar ne ugiba.
Nikjer ne predpostavljamo, da ima SPAR pripravljen API.

## Kaj potrebujemo zdaj (najpomembnejše)

- **Seznam trgovin** (naslov, format, po možnosti koordinate): da lahko uporabnik izbere trgovino in vidi najbližje.
- **Delovni čas in posebni urniki** (prazniki, izredna zaprtja): da aplikacija ne trdi »odprto«, če tega ne ve.
- **Seznam objav katalogov** (naslov, datum začetka in konca): da novi katalogi pridejo v aplikacijo pravočasno.
- **Izvirni PDF-ji katalogov** ob objavi: brez ročnega prenašanja in z najboljšo kakovostjo strani.
- **Kje katera akcija velja** (vsi, samo INTERSPAR, samo DESPAR Koper, samo spletna trgovina): da »velja v moji trgovini« drži.
- **Cene in akcije v tabeli** (po izdelkih): manj napak kot pri branju iz PDF-ja, hitrejša objava.

## Lepo imeti kasneje

- Šifre izdelkov in črtne kode (EAN), uradna imena in kategorije.
- Fotografije izdelkov z dovoljenjem za uporabo.
- Alergeni, sestavine, hranilne vrednosti.
- Povezave na izdelke v spletni trgovini; pogoji SPAR plus.
- Odobreni dizajn in pravila uporabe blagovne znamke.
- Pozneje, če bo smiselno: asortiman po trgovinah, tlorisi trgovin, recepti.

## Česa izrecno NE potrebujemo

- **Nobenih osebnih podatkov strank**: ne seznamov članov SPAR plus, ne številk kartic, ne nakupnih zgodovin, ne naslovov e-pošte.
- Dostopa do računov strank ali nakupovalnih košaric (aplikacija ne prodaja in ne sprejema plačil).
- Podatkov o zalogi v realnem času (aplikacija pove, da zaloge ne pozna).

## Najpreprostejša sprejemljiva dostava

- **Excel ali CSV po e-pošti** (ali v souporabljeni mapi) za seznam trgovin, urnike, veljavnost in cene; **PDF-ji kataloga** na isti način ob vsaki objavi.
- Predloge za seznam trgovin so pripravljene in jih lahko pošljemo (`src/data/stores/templates/`).
- API ali samodejni vir ni pogoj; je lahko kasnejša izboljšava.

## Kaj prosimo SPAR

1. Imenovanje kontaktne osebe ali vloge za podatke (marketing, trgovine, e-trgovina).
2. Pisno potrditev, da smemo prikazovati strani katalogov, cene in podatke o trgovinah v aplikaciji.
3. Prvo dostavo po zgornjem seznamu (zadošča Excel/CSV).
