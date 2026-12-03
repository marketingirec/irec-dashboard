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

## 2. GA4 — `GA4_REFRESH_TOKEN` (15 minuti)

La property è già configurata nel codice: **irec.it – GA4**, `262329689`
(account `216069018`). Anche il client OAuth c'è già: `api/ga4.js` riusa
`GOOGLE_ADS_CLIENT_ID` e `GOOGLE_ADS_CLIENT_SECRET`, che sono dello stesso progetto Google
Cloud. **L'unico valore nuovo da procurare è il refresh token.**

1. **Abilita l'API.** console.cloud.google.com → stesso progetto usato per Google Ads →
   **API e servizi → Libreria** → cerca **Google Analytics Data API** → **Abilita**.
2. **Genera il refresh token.** developers.google.com/oauthplayground
   - ⚙️ in alto a destra → spunta **Use your own OAuth credentials** → incolla **Client ID** e
     **Client Secret** (gli stessi di Google Ads).
   - In *Input your own scopes* (Step 1) incolla:
     `https://www.googleapis.com/auth/analytics.readonly`
   - **Authorize APIs** → accedi con l'account Google che vede la property GA4.
   - **Step 2 → Exchange authorization code for tokens** → copia il **Refresh token**.
3. Su Vercel: `GA4_REFRESH_TOKEN` = quel valore. Poi **Redeploy**.

> Come per Google Ads: perché il refresh token non scada, la schermata consenso può restare in
> *Testing* con te come test user.

### Variabili facoltative
| Variabile | A cosa serve |
|---|---|
| `GA4_PROPERTY_ID` | per puntare a un'altra property (default `262329689`) |
| `GA4_CLIENT_ID` / `GA4_CLIENT_SECRET` | solo se si vuole un client OAuth separato da Google Ads |
| `GA4_EVENTI_LEAD` | elenco separato da virgole. Default: `richiesta_form,clic_mail,clic_tel` |
| `GA4_EVENTI_MICRO` | default: `quiz_start,recuperometro_loaded,file_download` |

### Perché gli eventi sono scritti a mano e non indovinati
Gli eventi chiave della property sono `clic_mail`, `clic_tel`, `richiesta_form` (più `purchase`,
che non riceve dati: sul sito non si compra). Un riconoscimento automatico sul nome ne avrebbe
presi **uno su tre** — `clic_mail` e `clic_tel` non assomigliano a "lead". Per questo l'elenco
è esplicito, e sovrascrivibile da Vercel se cambia il tracciamento.

`quiz_start`, `recuperometro_loaded` e `file_download` sono **strumenti del sito**, non contatti:
stanno su una riga separata. Sommati ai contatti darebbero un numero gonfio, e quel numero poi
qualcuno lo usa per decidere.

---

## Una cosa da sistemare a monte (non è un problema della dashboard)

Nelle UTM di Meta i due campi sono **invertiti** rispetto alla convenzione, in modo coerente:

- `utm_medium` contiene il **nome della campagna / adset**
  (es. `TOFU - Incassi Intelligenti - Conversioni / Landing - ABO - 2026 11`)
- `utm_campaign` contiene il **pubblico** (es. `lal 6%`)

La dashboard **riporta quello che c'è senza raddrizzarlo**: scambiarli di nascosto renderebbe
questi numeri diversi da quelli di Meta e di Salesforce, e nessuno capirebbe perché. Se si
vuole sistemare, si corregge il template UTM su Meta — e da quel momento i dati vecchi e quelli
nuovi non saranno confrontabili, quindi vale la pena deciderlo a inizio mese.
