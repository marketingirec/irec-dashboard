# Monitoraggio sito web (irec.it) — credenziali da mettere su Vercel

La tab **General → Monitoraggio sito web** legge due fonti diverse, con due mestieri diversi.
Sono indipendenti: se ne manca una, l'altra si vede lo stesso, e la tab scrive quale manca
invece di mostrare zeri (uno zero in una serie mensile si legge come un calo, non come
"non configurato").

| Fonte | Cosa porta | Variabile su Vercel |
|---|---|---|
| **Tally** | i **lead**: richieste di consulenza con `utm_source` / `utm_medium` / `utm_campaign` | `TALLY_API_KEY` |
| **GA4** | il **traffico**: sessioni, utenti, pagine, canali | `GA4_REFRESH_TOKEN` |

Perché due e non una: GA4 sa **quante volte** è partito l'evento `richiesta_form`, non **chi**
l'ha mandato né da quale campagna. Tally conserva il singolo lead con i suoi UTM, che sono la
stessa tassonomia che gira in Salesforce — così i lead dal sito e le opportunità si leggono con
le stesse etichette.

---

## 1. Tally — `TALLY_API_KEY` (5 minuti)

1. Su **tally.so** → icona profilo in basso a sinistra → **Settings** → **API keys**.
2. **Create new API key**, dalle il nome `dashboard-irec`, permessi in **sola lettura** se
   l'opzione c'è.
3. Copia la chiave (comincia per `tly-`). Si vede **una volta sola**.
4. Su Vercel → progetto → **Settings → Environment Variables** → `TALLY_API_KEY` = quella
   chiave, su tutti e tre gli ambienti. Poi **Redeploy**.

### Quali moduli entrano nel conteggio
Solo le **richieste di consulenza** dei tre prodotti. Al 03/12/2026, sui 23 moduli esistenti:

- **IREC** → "Richiesta di consulenza" (tutte le varianti: Generica, SM, Cross Sell, Webinar,
  da Articolo)
- **Cessione del Credito** → "Richiesta di consulenza per la Cessione del Credito",
  "Cessione del Credito - Lead Generation"
- **Incassi Intelligenti** → "Richiedi la prova", "Entra nella Lista d'attesa", "Prova ora"

Restano **fuori** (elencati lo stesso nella tab, in grigio, così la regola si può contestare):
iscrizioni ai webinar, sondaggi ai clienti, "Qual è la tua professione?", segnalazioni Delivery,
il quiz della fiera. Sono contatti, ma non richieste di consulenza, e sommarli darebbe un numero
più bello e sbagliato.

> Attenzione all'ordine della regola: *"Iscriviti al Webinar Gratuito sulla Cessione del
> Credito"* nomina un prodotto ma è un'iscrizione, non una richiesta. Gli esclusi si
> controllano per primi, apposta.

La regola sta in `api/tally.js`, in cima, scritta in chiaro. Se cambia un nome di modulo, si
cambia lì.

### Nota sui dati personali
Le submission di Tally contengono **nome, email e telefono**. `api/tally.js` restituisce
**solo aggregati**: nessun dato personale esce dall'endpoint e nessuno viene scritto su file.
Questo repository è **pubblico**: non va committato nulla che contenga risposte ai moduli.

---

## 2. GA4 — `GA4_SA_JSON` (15 minuti)

La property è già cablata nel codice: **irec.it – GA4**, `262329689` (account `216069018`).
Serve solo dare alla dashboard un modo di leggerla.

> **Perché un service account e non l'OAuth Playground.** Il primo giro di questo documento
> diceva di riusare il client OAuth di Google Ads. Non è percorribile: con l'account
> `i.baldassi@irec.it` esiste **un solo progetto Google Cloud** ("My First Project") e **non
> contiene nessun client OAuth** — quelli di Google Ads sono stati creati altrove, o da un altro
> account. Il service account si crea nel progetto che hai, non ha schermata di consenso da
> configurare e **non scade**. (Un refresh token su una schermata di consenso in *Testing* scade
> invece dopo sette giorni: è l'opposto di quello che diceva la nota del setup di Google Ads.)

1. **Abilita l'API.** console.cloud.google.com → progetto **My First Project** →
   *API e servizi → Libreria* → cerca **Google Analytics Data API** → **Abilita**.
2. **Crea il service account.** *IAM e amministrazione → Account di servizio → Crea account di
   servizio*. Nome: `dashboard-ga4`. **Non serve assegnargli nessun ruolo** sul progetto: i
   permessi glieli dà GA4 al passo 3. Crea.
3. **Scarica la chiave.** Apri l'account appena creato → scheda **Chiavi** → *Aggiungi chiave →
   Crea nuova chiave → **JSON*** → si scarica un file. Dentro c'è un'email tipo
   `dashboard-ga4@my-first-project-....iam.gserviceaccount.com`: copiala.
4. **Dai accesso alla property.** analytics.google.com → property **irec.it – GA4** →
   *Amministrazione → Gestione dell'accesso alla proprietà* → **+** → incolla quell'email →
   ruolo **Visualizzatore** → togli la spunta "Invia notifica via email" → Aggiungi.
5. **Vercel.** `GA4_SA_JSON` = il **contenuto intero** del file json (apri il file, seleziona
   tutto, copia). Save → **Redeploy**.

Il file json è una credenziale: non va committato, non va mandato in chat, non va lasciato in
Download. Dopo averlo incollato su Vercel, cancellalo.

### Variabili facoltative
| Variabile | A cosa serve |
|---|---|
| `GA4_PROPERTY_ID` | per puntare a un'altra property (default `262329689`) |
| `GA4_EVENTI_LEAD` | elenco separato da virgole. Default: `richiesta_form,clic_mail,clic_tel` |
| `GA4_EVENTI_MICRO` | default: `quiz_start,recuperometro_loaded,file_download` |
| `GA4_REFRESH_TOKEN` + `GA4_CLIENT_ID` + `GA4_CLIENT_SECRET` | alternativa al service account, se un giorno si ha un client OAuth pronto |

### Perché gli eventi sono scritti a mano e non indovinati
Gli eventi chiave della property sono `clic_mail`, `clic_tel`, `richiesta_form` (più `purchase`,
che non riceve dati: sul sito non si compra). Un riconoscimento automatico sul nome ne avrebbe
presi **uno su tre** — `clic_mail` e `clic_tel` non assomigliano a "lead". Per questo l'elenco
è esplicito, e sovrascrivibile da Vercel se cambia il tracciamento.

`quiz_start`, `recuperometro_loaded` e `file_download` sono **strumenti del sito**, non contatti:
stanno su una riga separata. Sommati ai contatti darebbero un numero gonfio, e quel numero poi
qualcuno lo usa per decidere.

### Strade già provate e scartate
- **Connettore Supermetrics.** Si autentica, elenca property e campi, ma **ogni query sui dati
  viene rifiutata**: il trial del team è scaduto il 21/08/2026. E comunque un connettore vive
  nella conversazione, non su Vercel: la dashboard non lo raggiungerebbe.
- **OAuth Playground con il client di Google Ads.** Il client non è nel progetto Cloud
  raggiungibile da questo account (vedi sopra).

## Una cosa da sistemare a monte (non è un problema della dashboard)

Nelle UTM di Meta i due campi sono **invertiti** rispetto alla convenzione, in modo coerente:

- `utm_medium` contiene il **nome della campagna / adset**
  (es. `TOFU - Incassi Intelligenti - Conversioni / Landing - ABO - 2026 11`)
- `utm_campaign` contiene il **pubblico** (es. `lal 6%`)

La dashboard **riporta quello che c'è senza raddrizzarlo**: scambiarli di nascosto renderebbe
questi numeri diversi da quelli di Meta e di Salesforce, e nessuno capirebbe perché. Se si
vuole sistemare, si corregge il template UTM su Meta — e da quel momento i dati vecchi e quelli
nuovi non saranno confrontabili, quindi vale la pena deciderlo a inizio mese.
