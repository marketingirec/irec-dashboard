# IREC — Dashboard Budget vs Real · procedura di refresh

Questo repo contiene la dashboard (`index.html`). Un agente Claude Code schedulato
la aggiorna **due volte al giorno (08:00 e 16:00 ora italiana)** ri-estraendo i dati
**Real** da Salesforce e ripubblicando l'Artifact.

- **Artifact URL (ripubblicare qui, stesso link):** https://claude.ai/code/artifact/adfeffab-4d37-4620-b787-b4882fc66344
- **Org Salesforce:** `marketing@irec.it` — RecordType `IREC`, sola lettura.
- **Anno corrente:** 2026 (aggiornare la costante `YEAR` sotto a inizio anno).

## Cosa si aggiorna da Salesforce (Real) e cosa NO

Si rigenerano SOLO le variabili "Real" dentro `index.html`:
`REAL.general[*].data` (8 array mensili), `FATTURATO`, `CONTRATTI`,
`DTOT`, `DMQL`, `DWON`, `DFAT` (giornalieri), `SNAPSHOT`, `CUR_MONTH`.

NON toccare (sono dal forecast, statici): `FORECAST_GEN`, `SPESA_BUD`,
`VENDUTO_BUD`, `PCT_BUD`.

## Procedura per l'agente

1. Determina `YEAR=2026`, il mese corrente `CUR_MONTH` (1-12) e la data odierna `TODAY` (YYYY-MM-DD).
2. Esegui via connettore Salesforce le query qui sotto (tutte con `RecordType.DeveloperName='IREC'`).
3. Costruisci gli array mensili (indice 0 = gennaio … 11 = dicembre; `null` per i mesi futuri, `0` se il mese è iniziato ma senza record).
4. Costruisci gli array giornalieri consecutivi da `DAY0="YEAR-01-01"` fino a `TODAY` (lunghezza `DAYN`); 0 per i giorni senza record. **Verifica**: la somma per mese degli array giornalieri deve combaciare con gli array mensili (rete di sicurezza).
5. Sostituisci in `index.html` i blocchi dati (le assegnazioni `var ...`/`REAL = {...}`) e le costanti `SNAPSHOT="TODAY"`, `CUR_MONTH`, `DAY0`, `DAYN`.
6. Ripubblica l'Artifact all'URL sopra (strumento Artifact, parametro `url`).

## Query SOQL

> I lead si contano tutti, anche quelli senza `utm_source`. Il filtro `utm_source__c!=null`
> c'era fino a Novembre 2026 e teneva fuori chi non arriva da un link tracciato: invisibile
> sui canali paid, dove l'utm c'e' sempre, ma sul NO PAID cancellava quasi tutti i lead
> lasciando intatti gli MQL, tanto che la % MQL usciva sopra il 100%.

> **Incassi Intelligenti e' fuori da IREC.** Dal 18 Novembre 2026 la base IREC (`LB` e `OB`)
> porta in coda un'esclusione: chi ha la dicitura "incassi intelligenti" in `LeadSource` o in
> uno degli utm non entra nel funnel IREC, perche' ha una sezione sua (`?view=incassi`).
> L'esclusione e' scritta campo per campo, non come `NOT` sull'intera parentesi: in SOQL un
> `NOT ... LIKE` **non restituisce i record che hanno quel campo vuoto**, e un `NOT` globale
> farebbe sparire tutti i lead a cui manca anche un solo utm. Le query qui sotto mostrano la
> base **senza** questa coda, per leggibilita': aggiungila come la scrive `api/dashboard.js`.

### Mensili — voci funnel (GROUP BY CALENDAR_MONTH)

```sql
-- REAL.general[0] Totali entrati
SELECT CALENDAR_MONTH(Data_Compilazione_Questionario__c) m, COUNT(Id) t
FROM Lead WHERE RecordType.DeveloperName='IREC'
AND CALENDAR_YEAR(Data_Compilazione_Questionario__c)=YEAR
GROUP BY CALENDAR_MONTH(Data_Compilazione_Questionario__c);

-- REAL.general[1] In target da Policy
SELECT CALENDAR_MONTH(Data_Compilazione_Questionario__c) m, COUNT(Id) t
FROM Lead WHERE RecordType.DeveloperName='IREC'
AND CALENDAR_YEAR(Data_Compilazione_Questionario__c)=YEAR
AND (Scartato_Substage__c NOT IN ('NON IN TARGET PER MANCANZA DOCUMENTAZIONE','NON IN TARGET PER TRADING ONLINE','NON IN TARGET - VITTIMA DI TRUFFA','NON IN TARGET CERCA CESSIONE DEL CREDITO','NON IN TARGET CERCA ASSICURAZIONE DEL CREDITO','NON IN TARGET CERCA RECUPERO CREDITI FISCALI','NON HA CREDITI DA RECUPERARE/ VUOLE SOLO INFO','HA GIÀ RISOLTO / LO HANNO PAGATO','NON GENERA INSOLUTI') OR Scartato_Substage__c=null)
AND (Scartato_Substage_Answered__c!='NON IN TARGET - MARKETING' OR Scartato_Substage_Answered__c=null)
GROUP BY CALENDAR_MONTH(Data_Compilazione_Questionario__c);

-- REAL.general[2] In target criteri sec. TMK
SELECT CALENDAR_MONTH(Data_Compilazione_Questionario__c) m, COUNT(Id) t
FROM Lead WHERE RecordType.DeveloperName='IREC' AND Data_Compilazione_Questionario__c!=null
AND CALENDAR_YEAR(Data_Compilazione_Questionario__c)=YEAR
AND (Scartato_Substage_Answered__c!='NON IN TARGET - MARKETING' OR Scartato_Substage_Answered__c=null)
AND (Scartato_Substage__c NOT IN ('VUOLE COLLABORARE CON NOI','NON IN TARGET PER MANCANZA DOCUMENTAZIONE','NON IN TARGET PER AZIONE LEGALE IN CORSO','NON IN TARGET PER TRADING ONLINE','NON IN TARGET - VITTIMA DI TRUFFA','NON IN TARGET CERCA CESSIONE DEL CREDITO','NON IN TARGET CERCA ASSICURAZIONE DEL CREDITO','NON IN TARGET CERCA RECUPERO CREDITI FISCALI','NON IN TARGET PER FALLIMENTO/LIQUIDAZIONE/CONCORDATO','NON IN TARGET CERCA FINANZIAMENTO PERSONALE','NON IN TARGET CERCA FINANZIAMENTO AZIENDA','NON HA CREDITI DA RECUPERARE/ VUOLE SOLO INFO','NON GENERA INSOLUTI','HA GIÀ RISOLTO / LO HANNO PAGATO') OR Scartato_Substage__c=null)
GROUP BY CALENDAR_MONTH(Data_Compilazione_Questionario__c);

-- REAL.general[3] Contattabili TMK  (come [2] + esclude irrintracciabili)
SELECT CALENDAR_MONTH(Data_Compilazione_Questionario__c) m, COUNT(Id) t
FROM Lead WHERE RecordType.DeveloperName='IREC' AND Data_Compilazione_Questionario__c!=null
AND CALENDAR_YEAR(Data_Compilazione_Questionario__c)=YEAR
AND (Scartato_Substage_Answered__c!='NON IN TARGET - MARKETING' OR Scartato_Substage_Answered__c=null)
AND (Scartato_Substage_Answered__c NOT IN ('DATI NON CORRETTI','NON HA MAI RISPOSTO') OR Scartato_Substage_Answered__c=null)
AND (Scartato_Substage__c NOT IN ('VUOLE COLLABORARE CON NOI','NON IN TARGET PER MANCANZA DOCUMENTAZIONE','NON IN TARGET PER AZIONE LEGALE IN CORSO','NON IN TARGET PER TRADING ONLINE','NON IN TARGET - VITTIMA DI TRUFFA','NON IN TARGET CERCA CESSIONE DEL CREDITO','NON IN TARGET CERCA ASSICURAZIONE DEL CREDITO','NON IN TARGET CERCA RECUPERO CREDITI FISCALI','NON IN TARGET PER FALLIMENTO/LIQUIDAZIONE/CONCORDATO','NON IN TARGET CERCA FINANZIAMENTO PERSONALE','NON IN TARGET CERCA FINANZIAMENTO AZIENDA','NON HA CREDITI DA RECUPERARE/ VUOLE SOLO INFO','NON GENERA INSOLUTI','HA GIÀ RISOLTO / LO HANNO PAGATO') OR Scartato_Substage__c=null)
GROUP BY CALENDAR_MONTH(Data_Compilazione_Questionario__c);

-- REAL.general[4] MQL
SELECT CALENDAR_MONTH(CloseDate) m, COUNT(Id) t FROM Opportunity
WHERE RecordType.DeveloperName='IREC' AND CALENDAR_YEAR(CloseDate)=YEAR
GROUP BY CALENDAR_MONTH(CloseDate);

-- REAL.general[5] SQL — appuntamenti
SELECT CALENDAR_MONTH(CloseDate) m, COUNT(Id) t FROM Opportunity
WHERE RecordType.DeveloperName='IREC' AND CALENDAR_YEAR(CloseDate)=YEAR
AND (Amount>0 OR (StageName='Chiuso - Perso' AND Amount=null))
GROUP BY CALENDAR_MONTH(CloseDate);

-- REAL.general[6] Trattative
SELECT CALENDAR_MONTH(CloseDate) m, COUNT(Id) t FROM Opportunity
WHERE RecordType.DeveloperName='IREC' AND CALENDAR_YEAR(CloseDate)=YEAR AND Amount>0
GROUP BY CALENDAR_MONTH(CloseDate);

-- REAL.general[7] Chiusi vinti (+pending) = CONTRATTI ; FATTURATO = SUM(Amount)
SELECT CALENDAR_MONTH(CloseDate) m, COUNT(Id) c, SUM(Amount) a FROM Opportunity
WHERE RecordType.DeveloperName='IREC' AND CALENDAR_YEAR(CloseDate)=YEAR
AND StageName IN ('Chiuso - Vinto','Chiuso - Pending')
GROUP BY CALENDAR_MONTH(CloseDate);
```

### Giornalieri — per il filtro periodo (GROUP BY giorno)

```sql
-- DTOT (Totali entrati per giorno)
SELECT DAY_ONLY(Data_Compilazione_Questionario__c) d, COUNT(Id) t
FROM Lead WHERE RecordType.DeveloperName='IREC'
AND CALENDAR_YEAR(Data_Compilazione_Questionario__c)=YEAR
GROUP BY DAY_ONLY(Data_Compilazione_Questionario__c) ORDER BY DAY_ONLY(Data_Compilazione_Questionario__c);

-- DMQL (MQL per giorno)
SELECT CloseDate d, COUNT(Id) t FROM Opportunity
WHERE RecordType.DeveloperName='IREC' AND CALENDAR_YEAR(CloseDate)=YEAR
GROUP BY CloseDate ORDER BY CloseDate;

-- DWON (chiusi vinti per giorno) + DFAT (fatturato per giorno)
SELECT CloseDate d, COUNT(Id) c, SUM(Amount) a FROM Opportunity
WHERE RecordType.DeveloperName='IREC' AND CALENDAR_YEAR(CloseDate)=YEAR
AND StageName IN ('Chiuso - Vinto','Chiuso - Pending')
GROUP BY CloseDate ORDER BY CloseDate;
```

## Note / limiti noti
- Il connettore restituisce max 2000 record per query: usare SEMPRE query aggregate (GROUP BY), mai select raw.
- Funnel **Reopen** e esclusione reopen dal General: non implementati (la transizione sta solo in `LeadHistory`, non filtrabile). In attesa di un campo Lead dedicato (`Riaperto__c`/`Data_Riapertura__c`). Vedi commento nella dashboard.
- Se una query va in timeout, riprovare una volta.
- **Un'opportunity puo' vendere Incassi Intelligenti senza venire da una campagna di Incassi** (accertato il 2-3/12/2026). Il filtro per provenienza (utm + LeadSource) non le intercetta: si vedono solo dalle **righe prodotto**. Nel 2026 sono **nove**, tutte sotto RecordType IREC:
  - `006Mf00000V1h16IAB` 11/05, **Chiuso - Vinto**, 1.788 EUR, LeadSource *Cliente esistente*
  - `006Mf00000bGz3pIAC` 25/11, **Chiuso - Pending**, 1.788 EUR, LeadSource *Allcore* (utm `metodo_allcore`)
  - sei **Trattativa** di novembre da Sito, Passaparola, Google AdWords, Email e senza LeadSource
  - `006Mf00000bEiv9IAC` *IRE - INCASSI TEST*, 588 EUR, Trattativa 30/11: **un record di prova** che gonfiava le Trattative
  - **Otto su nove** erano dentro IREC. La nona, `006Mf00000bVtayIAC` (Trattativa 20/11, 1.608 EUR), ha `utm_campaign='activecampaign_incassi_intelligenti'`: il filtro per provenienza gia' la vedeva, perche' `II_PAT` include la grafia col **trattino basso**. Chi conta queste righe deve tenerne conto: le nove del prodotto e le "nuove" non sono lo stesso insieme.
  - **La regola, due facce.** `II_PROD_SUB` e' il semi-join sulle righe prodotto (`Product2.Family='IREC / Incassi Intelligenti'`, che raccoglie Entry, Value e Premium e nient'altro: meglio del nome, con cui un prodotto battezzato male sfuggirebbe). In IREC entra come `NON_II_PROD` (`Id NOT IN ...`, in AND su `OB`), in Incassi come `iiWOpp(ids)`. Vale **solo sulle Opportunity**: i Lead non hanno righe prodotto.
  - **Perche' in Incassi non c'e' il semi-join ma un elenco di Id**: Salesforce rifiuta `Id IN (SELECT ...)` dentro un `OR` (*Semi join sub-selects are only allowed at the top level WHERE expressions*), e li' serve un OR con il filtro per provenienza. Gli Id si leggono percio' una volta per richiesta (`iiProdIds()`, tetto 500) e si scrivono nella clausola; se quella lettura fallisce la vista prosegue sulla sola provenienza invece di cadere.
  - **Effetto su IREC**: Chiuso vinto maggio **13 -> 12** (-1.788 EUR), novembre **55 -> 54** (-1.788 EUR); Trattative maggio **-1**, novembre **-7** (-12.216 EUR, non -8: la ActiveCampaign era gia' fuori).
  - **Effetto su Incassi**: Chiuso vinto **0 -> 1 a maggio e 1 a novembre**; Trattative novembre prende tutte e nove. Nello spaccato per famiglia finiscono in **Altri canali** (nessuna ha pdf/landing/modulo nel nome, nessuna viene da ActiveCampaign), dove si vedono. **La % sui lead delle voci Opportunity e' ora su un denominatore che non le comprende**: i loro contatti non vengono da campagne di Incassi e non stanno nei Lead totali. Scritto nelle due tassonomie.
- **La Dashboard di Incassi ha le tab** (dal 2/12/2026), come IREC e RF: **Funnel**, **Pivot Budget vs Real**, **Campagne**, **Da dove arrivano**. Una tabella per tab. Stesso meccanismo di RF — classi `.inctabs`/`.incpanel`, `incShowTab()`, pannelli `incpanel-<tab>` — e **non** quello di IREC, che e' agganciato a `.tabs button`/`data-tab` e scriverebbe `currentTab` di IREC. Le tabelle le disegna **sempre tutte** `renderIncassi()` a ogni caricamento: sono quattro tabelle piccole sugli stessi dati gia' in memoria, disegnarle a richiesta non farebbe risparmiare nulla e la tab si aprirebbe vuota per un istante. L'indirizzo segue la tab (`#incassi/funnel`, `#incassi/pivot`, `#incassi/campagne`, `#incassi/fonti`): e' lo stesso schema di `#irec/<tab>` e `#rf/<tab>`, e un link vecchio a `#incassi` atterra sul Funnel.
- **Incassi Intelligenti, spaccato per famiglia di campagna** (tab **Campagne** della Dashboard di Incassi): lo stesso funnel col **Real spaccato per famiglia**, con i chip dei mesi come il Pivot IREC, e sotto l'elenco delle campagne vere. Stessa chiamata `?view=incassi` (campi `campagne` e `campElenco`), quindi **nessuna richiesta in piu'**; **budget condiviso** con la tabella sopra (`INC_BUD`, stesso localStorage, stesso spazio di chiavi), modificabile solo con **un mese solo** selezionato. Era una vista a parte (menu Incassi > Campagne) fino al 1/12/2026, poi due card in fondo alla Dashboard, dal 2/12/2026 una **tab**. L'indirizzo `#incassi/campagne` e' rimasto buono per tutti e tre i giri.
  - **Le famiglie sono quattro** (dal 3/12/2026; prima erano tre): **Campagne lead gen**, **Campagne awareness**, **ActiveCampaign**, **Altri canali**. Le due di pubblicita' si riconoscono dal nome della campagna: *awareness* regala l'**ebook** e nel nome porta il **PDF** (`TOFU - Conversioni - Demand Gen - PDF Incassi Intelligenti - ABO - Interessi - 2026 11`); *lead gen* porta su una landing e chiede i dati subito (`TOFU - Incassi Intelligenti - Conversioni / Landing - ABO - 2026 11`), e valgono anche `lead ads`, `lead form`, `modulo`.
  - **Il nome non sta sempre nello stesso campo**: sull'awareness e' in `utm_campaign__c` (con `utm_medium__c='interessi business'`), sulla lead gen in `utm_medium__c` (con `utm_campaign__c='lal 6%'`) — il tracciamento li ha invertiti. La regola guarda percio' tutti e cinque i campi insieme (`LeadSource` + i quattro utm), come il filtro di prodotto: cosi' regge anche se l'inversione viene corretta.
  - **ActiveCampaign ha una colonna sua** (`II_EMAIL`, dal 3/12/2026): il contatto che arriva dal link di una mail (`utm_source=activecampaign`, `utm_medium=link`) non e' una campagna pubblicitaria e contarlo come lead gen sarebbe falso, ma non e' nemmeno un avanzo — e' un canale, e con una colonna sua si legge invece di sparire nel cassetto del resto. Ci sta anche l'**unica Opportunity dell'anno** di questo tipo, per cui MQL/SQL/Trattative hanno 0 e 0 nelle due colonne di pubblicita' e 1 qui.
  - **ActiveCampaign si controlla per prima**, prima di awareness e lead gen: la mail si riconosce dalla **sorgente**, che e' il canale, mentre le altre due si riconoscono dal **nome** della campagna. Una mail che porta l'ebook ha `PDF` nel testo ma resta una mail. Poi l'ebook, poi la lead gen.
  - **Il filtro e' strettamente ActiveCampaign** (`/active\s*[-_]?\s*campaign/i`: attaccato, con lo spazio, col trattino, con l'underscore), **non** `email`/`newsletter`/`dem` in generale: la colonna porta quel nome e deve contenere quello, altrimenti un canale mail diverso finirebbe sotto un'etichetta falsa. Un canale mail nuovo atterra in Altri canali, dove si vede.
  - **La colonna Altri canali non e' un avanzo**: ci finisce quello che non e' nessuna delle tre. Oggi e' **vuota**. Se cresce, c'e' una campagna o un canale con un nome che le regole non riconoscono: va letto e la regola allargata.
  - Verificato il 1/12/2026 sui record veri: Novembre 30 lead = 12 lead gen + 17 awareness + 1 altro; i 17 awareness sono **tutti ancora Nuovo** (nessuno li ha lavorati), i 3 Attivo - Working sono tutti lead gen.
  - Riverificato il **3/12/2026** con le quattro famiglie, sulle cinque righe vere del 2026 (39 lead): **13 lead gen + 25 awareness + 1 ActiveCampaign + 0 Altri canali**. L'unico che si e' spostato e' quello di ActiveCampaign, che prima stava in Altro: nessun altro lead cambia colonna e il Real resta 39.
  - **Sotto il pivot c'e' l'elenco delle campagne vere** (card *Quali campagne ci sono dentro*, dal campo `campElenco`): nome, famiglia e lead dei mesi selezionati. E' la prova della classificazione: sui soli totali non si vede se una campagna e' finita nella famiglia sbagliata, qui si legge il nome e si controlla. Il nome e' il piu' lungo dei quattro campi, perche' il tracciamento li inverte (vedi sopra); il raggruppamento **esclude `utm_content__c`**, che porta la creativita' (`Single Image 2`, `Video 2 - Elisa`), altrimenti la stessa campagna comparirebbe spezzata in piu' righe. Passa col mouse sul nome per vedere i quattro campi.
  - **La vista non apre sul mese in corso** ma sull'**ultimo mese chiuso che ha dei lead** (`incCampMeseUtile`, una volta sola al primo disegno con i dati; dopo comandano i chip). Motivo: l'1/12/2026 Dicembre aveva due lead in tutto, entrambi awareness, e la vista si apriva su una colonna di zeri in cui **la differenza fra le famiglie non si vedeva** — che e' esattamente il problema segnalato. Se nessun mese chiuso ha lead si ripiega sul mese in corso.
- **Incassi: controllo di coerenza del 3/12/2026** (chiesto perche' "Da dove arrivano" diceva 39 e le altre tab un numero diverso). **I numeri erano giusti, la tabella era scritta male.** Letto da Salesforce quel giorno: i lead di Incassi del 2026 sono **39 = 30 a Novembre + 9 a Dicembre**, tutti `LeadSource='Meta ADS'`, tutti RecordType **IREC** (e quindi tutti esclusi dal funnel IREC da `NON_II`, come deve essere). *Da dove arrivano* dava il **solo totale d'anno**, senza scriverlo da nessuna parte: era l'unica cifra d'anno in una dashboard fatta tutta di mesi, percio' 39 contro i 30 della colonna di Novembre sembrava un errore. **Ora la tabella ha i dodici mesi piu' la colonna Tot**, e la riga Totale e' per costruzione la riga Lead totali del funnel: lo stesso `WHERE`, raggruppato una volta per sorgente e una per mese. Se un giorno non coincidono, c'e' un problema vero.
  - **Resta una differenza che non e' un errore e va saputa**: le voci **Opportunity** (MQL, SQL, Trattative, Chiuso vinto) **non sono un sottoinsieme** di quei 39 lead. Sono 9 opportunity, riconosciute per **prodotto** oltre che per provenienza, e i loro contatti vengono da altro (cliente esistente, Allcore, passaparola, Google AdWords). Per questo **Maggio ha 0 lead ma 1 MQL e 1 Chiuso vinto**, e la "% sui lead" delle voci Opportunity e' su un denominatore che non le comprende. E' scritto nelle due tassonomie.
- **Incassi: riga "Budget ADV investito"** (dal 3/12/2026, in **testa** al funnel): la spesa Meta delle **sole campagne di Incassi**, non dell'account. `getAdSpendIncassi()` in `lib/adspend.js` chiede gli insights a `level=campaign` con `campaign_name` e tiene solo le campagne che hanno "incassi intelligenti" nel nome (`/incassi[\s_-]*intelligenti/i`, le stesse quattro grafie del filtro sui lead). Le campagne di Incassi stanno **nello stesso account Meta di IREC**, quindi la spesa d'account sarebbe quella di IREC, non di Incassi.
  - **Niente Google Ads**: Incassi oggi non ha campagne Google. Una riga a zero farebbe credere che ci siano campagne ferme, che e' peggio di nessuna riga. Se un giorno ne avra', si aggiunge li'.
  - **In testa e non in fondo**: la spesa e' quello che entra nel funnel, i lead sono quello che ne esce. Messa sotto si leggerebbe come un risultato. Conseguenza da ricordare toccando il codice: **`voci[0]` non e' piu' Lead totali**, e il denominatore delle % si cerca **per nome** (`rLead`, `primo`) — dividere per degli euro darebbe numeri senza senso senza che nessuno se ne accorga. Stessa cosa in `incCampMeseUtile()`.
  - **Se la lettura fallisce la riga sparisce** e il motivo finisce nella riga di stato in testa alla pagina (`advErr`): una riga vuota si leggerebbe "non abbiamo speso".
  - Nella tab **Campagne** e' spaccata per famiglia classificando il **nome della campagna** con `iiTipoCamp`, la stessa regola dei lead: la tassonomia resta in un posto solo invece di essere copiata in `adspend.js`.
- **Incassi: riga "Venduto - valore dei chiusi vinti"** (dal 3/12/2026, in fondo al funnel e nella tab Campagne): `SUM(Amount)` sulle stesse opportunity della riga Chiuso vinto (`Chiuso - Vinto` + `Chiuso - Pending`), ancorata alla **CloseDate**. Viaggia **nella stessa query** del conteggio (`iiGrp`/`iiGrpCamp` chiedono `COUNT(Id) t,SUM(Amount) a` sulle voci `won`), quindi non costa una chiamata in piu'.
  - **Sulle voci aperte non c'e'**, ed e' una scelta: sommare gli importi di MQL/SQL/Trattative darebbe un venduto che non e' ancora stato venduto.
  - **Niente "% sui lead" sulle righe in euro** (`r.eur`): 3.576 euro non sono una quota di 39 lead, e un numero li' sembrerebbe una conversione.
  - Verificato il 3/12/2026 sui record veri: **Maggio 1.788 EUR, Novembre 1.788 EUR, totale 3.576 EUR**. Entrambi finiscono in **Altri canali** nello spaccato per famiglia, ed e' corretto: uno viene da *Cliente esistente*, l'altro da *Allcore*. **Le campagne pubblicitarie di Incassi non hanno ancora venduto niente** — i 39 lead sono tutti ancora dentro il funnel.
- **`eur()` non metteva il punto delle migliaia sotto 10.000** (corretto il 3/12/2026): `it-IT` di suo raggruppa solo da 10.000 in su, percio' nella stessa colonna 4210,55 usciva senza separatore e 12.036,00 ce l'aveva. Aggiunto `useGrouping:"always"` a `eur()` e `eur2()`. Tocca **tutta la dashboard**, non solo Incassi. Stesso inciampo gia' visto su `/conteggi-sales`.
- **Codici sconto RF** (`/api/codici`, tab RF > Dettaglio > Dettaglio codici sconto): uso dei codici nell'anno, per mese, per tipo e per codice. Legge da **ShopifyQL** (`shopifyqlQuery` sull'Admin GraphQL), non dalla lista ordini, quindi **non** ha il limite dei 60 giorni qui sotto: ShopifyQL vede tutto lo storico del negozio. Serve pero' il permesso di lettura dei report: se manca, l'endpoint risponde `200 {error}` e la tab tiene i valori cotti dicendolo in testa. Esclusi dai conteggi: ordini senza codice, `Sconto Credito Wallet`/`Credito Wallet` (credito prepagato: sta nella tab wallet, contarlo qui raddoppierebbe l'incasso), `BLOY...` (fedelta'), `RFCLUB-...` (abbonamento) e i codici che sull'anno fanno zero (prove interne `DV101`, `DV105TEST`, `TOT100`, `T11`, `TESTJOBTITLE100`, e annullati). Il tipo e' dedotto: *nome + numero* = venditore (stessa lista di `lib/shopify.js`), `cosmos20`/`startup15` = convenzioni, `CARRELLO5`/`PRIMO5`/`PROFILO10` = automazioni sito, `SCONTO10` = altri, tutto il resto = campagna, cosi' un codice nuovo si classifica da se'. Valori cotti e regole verificati il 27/11/2026 contro il foglio *KPI Full Funnel - Esperimenti > Codici Sconto RF* e contro ShopifyQL: anno 114.773,86 EUR su 543 utilizzi, 40 codici. **Attenzione alla % incidenza**: il denominatore e' il fatturato di *tutti* gli ordini del negozio, ricariche wallet comprese, per questo Gennaio segna 12% invece che ~50% come gli altri mesi.
- **Shopify consegna a quest'app solo gli ultimi 60 giorni di ordini**: manca lo scope `read_all_orders`. Accertato il 26/11/2026: nel negozio ci sono 199 ordini pagati col credito wallet dal 16/02, l'API ne vedeva 45, e il piu' vecchio era del 30/09. Tocca tutto quello che nasce da `orders`, non solo il wallet: in `/api/rf` il venduto Shopify dei mesi da gennaio ad agosto torna zero e **settembre vale 4.798 € su 23 ordini invece di ~25.200 € su 155**, perche' della finestra prende solo gli ultimi quattro giorni del mese.
  - La **dashboard e' gia' protetta**: `index.html` (`_cov`, riga ~4565) riscrive col live solo i mesi che cominciano dentro la finestra, e tiene i valori cotti sugli altri.
  - Il **booklet ora pure** (dal 26/11/2026): `serieRF` tiene nulle le tre serie che nascono dagli ordini Shopify (`online`, `gest`, `ordOnline`) sui mesi che cominciano fuori dalla finestra, `scriviLive` salta i nulli e quelle celle restano come sono. I totali misti (`fatOnOff`, `fatTot`, `ordTot`, `vendutoOperatori`) seguono la parte Shopify: se manca, non si scrive il solo offline. Le serie Salesforce e ADV passano intere, settembre compreso. L'etichetta della sezione RF dice da quando il live copre davvero. Prima di questa guardia la riga RF `> Online` di settembre mostrava **4.798,45 € e un -84,7% che non esiste**.
  - **Settembre RF resta vuoto**, non torna a un valore ufficiale: nel booklet `act[8]` delle righe RF e' `null`, il consuntivo di quel mese non c'e'. Vuoto e' il dato che abbiamo; i ~25.227 € / 155 ordini si leggono solo da ShopifyQL, che non alimenta `/api/rf`.
  - `r.fisso` **resta dov'e'**: le righe RF hanno `fisso:[9]`, cioe' ottobre, che e' dentro la finestra e verrebbe riscritto dal live. Quei valori sono accertati a mano e vanno protetti finche' ottobre non esce dalla finestra (dal 1° dicembre ci pensa la guardia).
  - Non e' aggirabile da codice: ShopifyQL legge tutto lo storico (per questo le ricariche e il fatturato per mese tornano) ma non porta lo sconto wallet ne' l'attribuzione per operatore, che serve per `gestito`/`spontaneo`. Lo scope si aggiunge dall'admin Shopify > Impostazioni > App e canali di vendita > app custom > configurazione API Admin; fatto quello, qui non si tocca niente e i numeri si riempiono da soli.

## Conteggi sales (`/conteggi-sales`, dal 3/12/2026)

Pagina per la sales manager: carica **un solo file** (il fatturato del mese di Alessio) e la
pagina mette insieme Salesforce e Shopify **nella forma del foglio COMPENSI 2026**. Segue
`compensi_sales_claude_code.md`.

- **`/api/conteggi-sales?mese=AAAA-MM`** legge da Salesforce le Chiuso - Vinto / Chiuso - Pending
  dei RecordType `IREC` e `Rintraccio_Facile` con le righe prodotto, e gli appuntamenti di
  Natascia; da Shopify prende gli ordini del mese **gia' attribuiti al venditore** riusando
  `venditore()` di `lib/shopify.js` (codice sconto, referral GoAffPro, tag), per non avere due
  copie della stessa regola. A `lib/shopify.js` e' stato aggiunto `op`/`opKey`/`codici` su ogni
  ordine: additivo, chi lo usava prima non cambia.
- **Il fatturato non passa dal server**: si legge nel browser con SheetJS. Contiene nomi di
  clienti e questo repo e' pubblico.
- **Forma dell'uscita**: un blocco per operatore con le colonne vere del foglio (`ragioni
  sociali fe` / `no fe` / `prodotti no fe` / `gettone` / `prt affidate` / `EURO`, Raffaella con
  `Credit box / SPOT / NO FE`, Massimo con `pacchetti` e col doppio blocco Rintraccio
  OFFLINE+ONLINE, gli altri con `indagini`), e dentro le celle **le stesse frasi** che la
  manager scrive a mano: `CLIENTE (Prodotto)`, `... - NON FATTURATO, NON RICONOSCIUTO A
  NOVEMBRE`, `Avv.to Filippo Manca (fatturato a Domus Area Soc. Coop., VND/2026/07786)`,
  `DAVIDE CASELLI (#17301, link GoAffPro, codice BLACK22)`. Ogni blocco ha **Copia per il
  foglio**: va negli appunti in TSV e incollato si spalma sulle colonne.
  Le lettere di colonna mostrate sono quelle di **novembre 2026** e servono da promemoria: il
  foglio cambia quasi ogni mese, l'intestazione vera va guardata prima di incollare.
- **Cosa la pagina non fa, di proposito**: non scrive sul foglio COMPENSI (struttura che cambia
  e formule da non toccare), non calcola le percentuali sul venduto (le mette il CEO), non
  decide se riconoscere una vendita (la marca e la lascia alla manager).
- **Gettone**: il potenziale e' automatico (Spot 10, Elite/Relax/Pro 30), il **maturato no**.
  Dipende dalle pratiche affidate, e il foglio del Credit Advisor ha solo un si'/no piu' un
  numero *dichiarato* in welcome call (vedi la nota in `altri-reparti/bo/js/bo-mesi.js`): la
  casella si compila a mano e finisce nel CSV. Il "Pro 30 o 40" resta un punto aperto: qui 30.
- **Abbinamento col fatturato**: nome normalizzato (via accenti, punteggiatura e forme
  societarie) + importo, poi solo nome, poi solo importo; ogni fattura si usa una volta sola e
  quelle rimaste finiscono in *Fatture non attribuite* (a novembre e' il caso di Allcore
  S.p.A.). Niente fuzzy spinto: un falso abbinamento qui vuol dire riconoscere soldi a chi non
  li ha fatti.
- **Due trappole trovate provando** (3/12/2026): SheetJS legge `593,30` di un **CSV** come
  **59.330** (prende la virgola per separatore delle migliaia) e `1.250,00` come **1,25** —
  percio' i .csv si leggono con `raw:true` e i numeri li interpreta `numero()`. E `it-IT`
  raggruppa le migliaia solo da 10.000 in su (`1250,00`), mentre il foglio scrive sempre
  `1.250,00`: serve `useGrouping:"always"`.
- **Natascia**: la pagina mostra **tutti e due** i conteggi, con e senza le perse
  "NON INTERESSATO / NON HA RISPOSTO" (novembre: 49 e 47, gli stessi numeri del documento), e
  non sceglie.
- **Rintraccio online e finestra 60 giorni**: per il mese appena chiuso va bene; per un mese
  piu' vecchio Shopify non consegna gli ordini e la pagina lo **dice**, invece di mostrare zero.
- In fondo alla pagina c'e' il **collegamento al foglio COMPENSI 2026**
  (`1ntcK7mIdzdVSw8uuYGwTZZGVWaCWsrNmIGXu3snvE2g`, scheda `gid=568313146`). E' un link `/edit`:
  chiede comunque l'accesso Google, non e' una pubblicazione sul web come i CSV di
  `DISDETTE_CSV_URL` e `BO_PRATICHE_CSV_URL`, che infatti stanno nelle variabili d'ambiente e
  non nel repo. Se un giorno quel foglio venisse pubblicato in CSV, il link andrebbe spostato
  in una variabile d'ambiente come gli altri.
- Provata il 3/12/2026 su mock coi record veri di novembre (76 righe, 23 FE + 50 no FE + 3
  pending): il TOT OFFLINE di Massimo torna **4.832,25**, identico al foglio.
