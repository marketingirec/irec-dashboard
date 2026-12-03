// Monitoraggio sito irec.it: traffico, pagine, sorgenti e lead da Google Analytics 4.
// Fonte: GA4 Data API v1beta (sola lettura), property 262329689.
// Autenticazione: lo stesso tipo di client OAuth che usa gia' Google Ads. Il client id e il
// secret si riusano da GOOGLE_ADS_* (stesso progetto Google Cloud): l'unico valore nuovo da
// mettere su Vercel e' GA4_REFRESH_TOKEN, generato con lo scope analytics.readonly.
// Se manca, l'endpoint risponde 200 con { error } e la scheda lo dice invece di sparire.
import crypto from 'crypto';

const PROP   = (process.env.GA4_PROPERTY_ID || '262329689').replace(/^properties\//, '');
/* Due modi di autenticarsi, in ordine di preferenza.
   1) SERVICE ACCOUNT (GA4_SA_JSON): la chiave json scaricata da Google Cloud, incollata
      intera. E' la via buona: non scade, non ha schermata di consenso da configurare e vive
      nel progetto Cloud di chi la crea. Basta aggiungere l'email del service account come
      Visualizzatore sulla property GA4.
   2) REFRESH TOKEN (GA4_REFRESH_TOKEN) con un client OAuth: resta come alternativa per chi ha
      gia' un client pronto. Richiede pero' una schermata di consenso configurata, e se resta
      in "Testing" il refresh token scade dopo sette giorni. */
const SA_RAW = process.env.GA4_SA_JSON;
const CID    = process.env.GA4_CLIENT_ID     || process.env.GOOGLE_ADS_CLIENT_ID;
const SEC    = process.env.GA4_CLIENT_SECRET || process.env.GOOGLE_ADS_CLIENT_SECRET;
const REF    = process.env.GA4_REFRESH_TOKEN;
const SCOPE  = 'https://www.googleapis.com/auth/analytics.readonly';
/* Quali eventi contano come contatto dal sito. Non e' un'euristica sui nomi: sono i tre eventi
   chiave che irec.it manda davvero, letti dalla property il 03/12/2026. Indovinare dal nome
   qui sbaglierebbe, perche' clic_mail e clic_tel non assomigliano a "lead" e verrebbero persi.
   Restano sovrascrivibili da Vercel, perche' i nomi li decide chi tocca il tracciamento.
   (Il quarto evento chiave, purchase, non riceve dati: sul sito non si compra.) */
const LEAD_DEF  = ['richiesta_form', 'clic_mail', 'clic_tel'];
/* Strumenti del sito: dicono se le pagine lavorano, ma non sono contatti. Tenuti separati
   apposta: sommati ai contatti darebbero un numero gonfio, e quel numero poi qualcuno lo usa. */
const MICRO_DEF = ['quiz_start', 'recuperometro_loaded', 'file_download'];
const lista = (v, d) => { const a = String(v || '').split(',').map((s) => s.trim()).filter(Boolean); return a.length ? a : d; };
const EV_LEAD  = lista(process.env.GA4_EVENTI_LEAD, LEAD_DEF);
const EV_MICRO = lista(process.env.GA4_EVENTI_MICRO, MICRO_DEF);

const r2 = (v) => Math.round((v + Number.EPSILON) * 100) / 100;
const num = (v) => { const x = parseFloat(v); return isFinite(x) ? x : 0; };
const zeri = () => new Array(12).fill(0);

const b64url = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/* Stessa firma JWT che il progetto usa gia' per Salesforce, solo con il pubblico di Google.
   La private_key del json arriva con i ritorni a capo come "\n" letterali quando passa da una
   variabile d'ambiente: vanno rimessi, altrimenti crypto non riconosce la chiave. */
async function tokenSA() {
  let sa;
  try { sa = JSON.parse(SA_RAW); }
  catch (e) { throw new Error('GA4_SA_JSON non e\' un json valido'); }
  if (!sa.client_email || !sa.private_key) throw new Error('GA4_SA_JSON senza client_email o private_key');
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const pay  = b64url(JSON.stringify({ iss: sa.client_email, scope: SCOPE,
    aud: 'https://oauth2.googleapis.com/token', exp: now + 3600, iat: now }));
  const input = head + '.' + pay;
  const s = crypto.createSign('RSA-SHA256'); s.update(input); s.end();
  const jwt = input + '.' + b64url(s.sign(String(sa.private_key).replace(/\\n/g, '\n')));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt })
  });
  const j = await r.json();
  if (!r.ok) throw new Error('Google (service account): ' + (j.error_description || j.error || r.status));
  return j.access_token;
}

async function tokenRefresh() {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CID, client_secret: SEC, refresh_token: REF, grant_type: 'refresh_token' })
  });
  const j = await r.json();
  if (!r.ok) throw new Error('Google OAuth: ' + (j.error_description || j.error || r.status));
  return j.access_token;
}

const token = () => (SA_RAW ? tokenSA() : tokenRefresh());

async function report(tk, body) {
  const r = await fetch(`https://analyticsdata.googleapis.com/v1beta/properties/${PROP}:runReport`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + tk, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const j = await r.json();
  if (!r.ok) throw new Error('GA4: ' + ((j.error && j.error.message) || r.status));
  return j;
}

/* Le righe di GA4 sono liste parallele di dimensioni e metriche: questo le rende oggetti
   {dim:[...], met:[...]} una volta sola, invece di indicizzare a mano in ogni ciclo. */
function righe(j) {
  return (j.rows || []).map((r) => ({
    dim: (r.dimensionValues || []).map((d) => String(d.value == null ? '' : d.value)),
    met: (r.metricValues || []).map((m) => num(m.value))
  }));
}

/* "202611" -> 10. GA4 restituisce yearMonth come AAAAMM. */
const meseDi = (s, Y) => (String(s).slice(0, 4) === String(Y) ? parseInt(String(s).slice(4, 6), 10) - 1 : -1);

const eLead  = (n) => EV_LEAD.indexOf(n) >= 0;
const eMicro = (n) => EV_MICRO.indexOf(n) >= 0;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!SA_RAW && !(CID && SEC && REF)) {
    return res.status(200).json({ error: 'GA4_SA_JSON mancante: serve la chiave json di un service account con accesso in lettura alla property' });
  }

  const Y = parseInt(req.query && req.query.year, 10) || new Date().getFullYear();
  const oggi = new Date().toISOString().slice(0, 10);
  const inizio = Y + '-01-01';
  const fine = (Y === new Date().getFullYear()) ? oggi : (Y + '-12-31');
  const periodo = [{ startDate: inizio, endDate: fine }];
  const D = (n) => ({ name: n }), M = (n) => ({ name: n });

  try {
    const tk = await token();
    const [mens, can, sorg, pag, ev, evCan, evSrc] = await Promise.all([
      // andamento mensile
      report(tk, { dateRanges: periodo, dimensions: [D('yearMonth')],
        metrics: ['sessions', 'totalUsers', 'newUsers', 'screenPageViews', 'engagedSessions', 'averageSessionDuration'].map(M),
        orderBys: [{ dimension: { dimensionName: 'yearMonth' } }], limit: 24 }),
      // canali: il raggruppamento di default, che e' la lettura "da dove arriva il traffico"
      report(tk, { dateRanges: periodo, dimensions: [D('sessionDefaultChannelGroup')],
        metrics: ['sessions', 'totalUsers', 'engagedSessions'].map(M),
        orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: 30 }),
      // sorgente/mezzo in dettaglio
      report(tk, { dateRanges: periodo, dimensions: [D('sessionSourceMedium')],
        metrics: ['sessions', 'totalUsers'].map(M),
        orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: 25 }),
      // pagine piu' viste
      report(tk, { dateRanges: periodo, dimensions: [D('pagePath')],
        metrics: ['screenPageViews', 'totalUsers', 'userEngagementDuration'].map(M),
        orderBys: [{ metric: { metricName: 'screenPageViews' }, desc: true }], limit: 25 }),
      // tutti gli eventi: serve la lista vera per capire quali sono lead
      report(tk, { dateRanges: periodo, dimensions: [D('eventName')], metrics: ['eventCount'].map(M),
        orderBys: [{ metric: { metricName: 'eventCount' }, desc: true }], limit: 60 }),
      // eventi per canale e per mese: da qui escono i contatti per canale
      report(tk, { dateRanges: periodo, dimensions: [D('eventName'), D('sessionDefaultChannelGroup'), D('yearMonth')],
        metrics: ['eventCount'].map(M), limit: 5000 }),
      /* Eventi per sorgente/mezzo. Serve perche' Tally non sa distinguere organico, diretto e
         referral: vede solo che l'UTM non c'e'. Qui invece si legge chatgpt.com / referral,
         google / organic, (direct) / (none), ed e' l'unico modo di sapere se i motori a
         risposta portano gente davvero o se e' un'impressione. */
      report(tk, { dateRanges: periodo, dimensions: [D('eventName'), D('sessionSourceMedium')],
        metrics: ['eventCount'].map(M),
        orderBys: [{ metric: { metricName: 'eventCount' }, desc: true }], limit: 300 })
    ]);

    const mesi = { sessioni: zeri(), utenti: zeri(), nuovi: zeri(), pagine: zeri(), engaged: zeri(), durata: zeri(), lead: zeri(), micro: zeri() };
    righe(mens).forEach((r) => {
      const m = meseDi(r.dim[0], Y); if (m < 0) return;
      mesi.sessioni[m] = r.met[0]; mesi.utenti[m] = r.met[1]; mesi.nuovi[m] = r.met[2];
      mesi.pagine[m] = r.met[3]; mesi.engaged[m] = r.met[4]; mesi.durata[m] = r2(r.met[5]);
    });

    const eventi = righe(ev).map((r) => ({ e: r.dim[0], n: r.met[0], lead: eLead(r.dim[0]), micro: eMicro(r.dim[0]) }));

    /* I contatti si sommano SOLO dagli eventi dichiarati contatto. Sommare tutti gli eventi
       darebbe un numero grande e senza significato: page_view e scroll non sono contatti. */
    const perCan = {}, perEv = {};
    righe(evCan).forEach((r) => {
      const nome = r.dim[0], c = r.dim[1] || '(non impostato)', m = meseDi(r.dim[2], Y), n = r.met[0];
      if (eMicro(nome)) { if (m >= 0) mesi.micro[m] += n; return; }
      if (!eLead(nome)) return;
      if (!perCan[c]) perCan[c] = { c, n: 0, mesi: zeri() };
      if (!perEv[nome]) perEv[nome] = { e: nome, n: 0, mesi: zeri() };
      perCan[c].n += n; perEv[nome].n += n;
      if (m >= 0) { perCan[c].mesi[m] += n; perEv[nome].mesi[m] += n; mesi.lead[m] += n; }
    });
    const leadCanali = Object.values(perCan).sort((a, b) => b.n - a.n);
    /* Elencati nell'ordine dichiarato, non per volume: un evento che smette di arrivare deve
       restare visibile a zero, perche' il tracciamento rotto e' una notizia. */
    const leadEventi = EV_LEAD.map((e) => perEv[e] || { e, n: 0, mesi: zeri() });

    const perSrc = {};
    righe(evSrc).forEach((r) => {
      if (!eLead(r.dim[0])) return;
      const s = r.dim[1] || '(non impostato)';
      perSrc[s] = (perSrc[s] || 0) + r.met[0];
    });
    const leadSorgenti = Object.keys(perSrc).map((s) => ({ s, n: perSrc[s] })).sort((a, b) => b.n - a.n);

    res.status(200).json({
      anno: Y, al: oggi, property: PROP, fonte: 'GA4 Data API',
      sito: 'irec.it',
      eventiLead: EV_LEAD.length ? EV_LEAD : null,   // null = riconoscimento automatico
      mesi,
      canali: righe(can).map((r) => ({ c: r.dim[0] || '(non impostato)', sessioni: r.met[0], utenti: r.met[1], engaged: r.met[2] })),
      sorgenti: righe(sorg).map((r) => ({ s: r.dim[0] || '(non impostato)', sessioni: r.met[0], utenti: r.met[1] })),
      pagine: righe(pag).map((r) => ({ p: r.dim[0] || '/', viste: r.met[0], utenti: r.met[1], secUtente: r.met[1] ? r2(r.met[2] / r.met[1]) : null })),
      eventi, leadCanali, leadSorgenti,
      leadTot: leadCanali.reduce((s, c) => s + c.n, 0)
    });
  } catch (e) {
    res.status(200).json({ error: String((e && e.message) || e) });
  }
}
