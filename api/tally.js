// Lead generati dal sito, da Tally. Sola lettura.
// Perche' Tally e non GA4: GA4 conta gli eventi (quante volte e' partito richiesta_form),
// Tally conserva il singolo lead con i campi nascosti utm_source / utm_medium / utm_campaign /
// utm_content. E' la stessa tassonomia UTM che gira in Salesforce, quindi i lead del sito e le
// opportunita' si leggono con le stesse etichette. GA4 resta per il traffico (api/ga4.js).
// Serve una sola variabile su Vercel: TALLY_API_KEY.
// ATTENZIONE: le submission contengono nome, email e telefono. Da qui escono SOLO aggregati.
// Nessun dato personale viene restituito, nessuno viene scritto su file.
const KEY = process.env.TALLY_API_KEY;
const BASE = 'https://api.tally.so';

const zeri = () => new Array(12).fill(0);
const norm = (s) => String(s == null ? '' : s).trim();

/* Quali form contano. Interessano solo le richieste di consulenza per i tre prodotti: IREC,
   Cessione del Credito e Incassi Intelligenti. Iscrizioni ai webinar, sondaggi ai clienti e
   moduli da fiera restano fuori: sono contatti, ma non lead di prodotto dal sito, e sommarli
   darebbe un numero piu' bello e sbagliato.
   L'ordine conta: "Iscriviti al Webinar Gratuito sulla Cessione del Credito" nomina un
   prodotto ma e' un'iscrizione, non una richiesta, quindi gli esclusi si controllano per primi.
   Ogni form torna comunque nella risposta, anche escluso, cosi' la regola si puo' contestare
   invece di restare un numero che cala senza che si capisca perche'. */
const ESCLUSI = /iscriviti al webinar|webinar apn|opinione conta|aiutaci a migliorare|disdetta|fiera|sfida i \d+|condomini|professione|segnalazioni/i;
const PRODOTTI = [
  { p: 'Incassi Intelligenti', re: /incassi intelligenti/i },
  { p: 'Cessione del Credito', re: /cessione del credito/i },
  { p: 'IREC',                 re: /consulenza/i }
];
const prodottoDi = (nome) => (ESCLUSI.test(nome) ? null : ((PRODOTTI.find((x) => x.re.test(nome)) || {}).p || null));

/* Da dove arriva il lead. Questa tab misura cosa si guadagna il SITO: un lead da meta_ads non
   l'ha portato il sito, l'ha portato Meta, e sta gia' nelle tab ADV e Campagne. Qui restano
   l'organico, i motori di ricerca (compresi quelli a risposta tipo ChatGPT) e il diretto.
   L'ordine conta: "google_ads" contiene "google", quindi il pagamento si controlla per primo,
   altrimenti meta' della spesa finirebbe a referto come organico.
   ATTENZIONE a cosa puo' dire questa classifica: Tally registra solo gli UTM, quindi un lead
   SENZA utm_source e' "non arrivato da una campagna tracciata" - organico, diretto o referral
   non taggato, e i tre non si distinguono da qui. A scomporre quel blocco ci pensa GA4, che il
   canale ce l'ha. Per questo l'etichetta dice "organico e diretto" e non "organico". */
const CANALI = [
  { c: 'pagamento', re: /meta[_-]?ads|facebook[_-]?ads|fb[_-]?ads|instagram[_-]?ads|google[_-]?ads|googleads|adwords|gads|tiktok[_-]?ads|linkedin[_-]?ads|\bpaid\b|\bcpc\b|\bppc\b/i },
  { c: 'email',     re: /activecampaign|mailchimp|brevo|sendinblue|newsletter|\bdem\b|\bemail\b|\bmail\b/i },
  { c: 'organico',  re: /google|bing|duckduckgo|ecosia|yahoo|brave|chatgpt|openai|searchgpt|perplexity|copilot|gemini|claude|you\.com|organic|\bseo\b/i }
];
const quale = (t) => ((CANALI.find((x) => x.re.test(t)) || {}).c || 'altro');
/* Organico vuol dire "nessuno l'ha mandato qui": quindi NESSUN utm, non solo nessun
   utm_source. Guardare la sola sorgente non basta e si e' visto: i lead del webinar APN
   arrivavano con utm_campaign=apn e la sorgente vuota, e finivano a referto come organici.
   Se c'e' anche un solo UTM, dietro c'e' qualcosa di taggato, e non e' il sito. */
function canaleDi(u) {
  const src = norm(u.utm_source);
  if (src) return quale(src);
  const resto = (norm(u.utm_medium) + ' ' + norm(u.utm_campaign)).trim();
  return resto ? quale(resto) : 'organico';
}
const ETICHETTA = { organico: 'Organico e diretto', pagamento: 'Campagne a pagamento', email: 'Email e CRM', altro: 'Altre sorgenti taggate' };

async function tally(path) {
  const r = await fetch(BASE + path, { headers: { Authorization: 'Bearer ' + KEY, Accept: 'application/json' } });
  const txt = await r.text();
  let j = null; try { j = JSON.parse(txt); } catch (e) { /* risposta non JSON */ }
  if (!r.ok) throw new Error('Tally ' + r.status + ': ' + ((j && (j.message || j.error)) || txt.slice(0, 160)));
  return j || {};
}

/* I campi nascosti arrivano come answer = { utm_source: "meta_ads" }: il nome del campo e' la
   chiave, non la label, perche' per i campi nascosti Tally lascia la label a null.
   Due forme convivono e vanno gestite entrambe: nei form IREC e Cessione ogni utm sta in un
   campo nascosto suo, in quello di Incassi Intelligenti stanno tutti e quattro nello stesso
   campo. Ciclare le chiavi di ogni risposta-oggetto copre i due casi senza distinguerli.
   NOTA sul contenuto, non sul formato: nelle UTM di Meta utm_medium porta il nome della
   campagna/adset e utm_campaign porta il pubblico ("lal 6%"). Sono invertiti rispetto alla
   convenzione, ma in modo coerente. Qui si riporta quello che c'e' senza raddrizzarlo:
   scambiarli di nascosto renderebbe questi numeri diversi da quelli di Meta e di Salesforce. */
function utmDi(sub) {
  const u = {};
  (sub.responses || []).forEach((r) => {
    const a = r && r.answer;
    if (!a || typeof a !== 'object' || Array.isArray(a)) return;
    Object.keys(a).forEach((k) => {
      const kk = k.toLowerCase();
      if (kk.indexOf('utm_') === 0) u[kk] = norm(a[k]).toLowerCase();
    });
  });
  return u;
}

/* Le chiamate si fanno a gruppi: in sequenza sono una ventina di form e la funzione va in
   timeout, tutte insieme Tally risponde 429. */
async function aGruppi(voci, n, fn) {
  const out = [];
  for (let i = 0; i < voci.length; i += n) {
    out.push(...await Promise.all(voci.slice(i, i + n).map(fn)));
  }
  return out;
}

/* Il periodo si chiede all'API invece di scaricare tutto e buttare via: startDate/endDate sono
   parametri suoi. Il filtro per anno resta anche lato nostro, nel ciclo piu' sotto, perche' se
   un giorno l'API ignorasse questi parametri il conteggio non deve cambiare di nascosto. */
async function submissions(formId, da, a) {
  const tutte = [];
  const periodo = `&startDate=${encodeURIComponent(da)}&endDate=${encodeURIComponent(a)}`;
  for (let p = 1; p <= 20; p++) {           // tetto di sicurezza: 20 pagine x 500 = 10.000
    const j = await tally(`/forms/${formId}/submissions?page=${p}&limit=500&filter=completed${periodo}`);
    const s = j.submissions || [];
    tutte.push(...s);
    if (!j.hasMore || !s.length) break;
  }
  return tutte;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!KEY) return res.status(200).json({ error: 'TALLY_API_KEY mancante' });
  const Y = parseInt(req.query && req.query.year, 10) || new Date().getFullYear();

  try {
    const el = await tally('/forms?limit=200');
    const tutti = (el.items || el.forms || []);
    /* Si scaricano solo i form che contano e che hanno risposte: gli altri si elencano e
       basta, senza spendere una chiamata a testa per sapere che non servono. */
    const daLeggere = tutti.filter((f) => (f.numberOfSubmissions || 0) > 0 && prodottoDi(norm(f.name)));

    const da = Y + '-01-01T00:00:00Z', a = Y + '-12-31T23:59:59Z';
    /* A gruppi di 4: Tally concede 100 richieste al minuto, e una decina di moduli in
       sequenza manderebbe la funzione in timeout prima di finire. */
    const letti = await aGruppi(daLeggere, 4, async (f) => {
      try { return { f, subs: await submissions(f.id, da, a) }; }
      catch (e) { return { f, subs: [], errore: String((e && e.message) || e) }; }
    });

    const mesiLead = zeri();
    const perProd = {}, perSorg = {}, perCanale = {};
    const perForm = [];
    let totLead = 0, totTutti = 0, senzaUtm = 0;

    PRODOTTI.forEach((x) => { perProd[x.p] = { p: x.p, n: 0, mesi: zeri() }; });
    Object.keys(ETICHETTA).forEach((c) => { perCanale[c] = { c, et: ETICHETTA[c], n: 0 }; });

    letti.forEach(({ f, subs, errore }) => {
      const nome = norm(f.name) || '(senza nome)';
      const prod = prodottoDi(nome);
      const riga = { id: f.id, nome, prodotto: prod, tot: 0, mesi: zeri(), errore: errore || null };

      subs.forEach((s) => {
        const d = new Date(s.submittedAt || 0);
        if (!isFinite(d.getTime()) || d.getUTCFullYear() !== Y) return;
        const m = d.getUTCMonth();
        const u = utmDi(s);
        const can = canaleDi(u);

        totTutti++; perCanale[can].n++;
        /* Il modulo conta tutte le sue risposte: serve a far quadrare il totale con Tally.
           Tutto il resto - mesi, prodotti, sorgenti - vede solo l'organico. */
        riga.tot++; riga.mesi[m]++;
        if (can !== 'organico') return;

        totLead++; mesiLead[m]++;
        perProd[prod].n++; perProd[prod].mesi[m]++;
        /* Nessun UTM di nessun tipo: dopo la correzione qui sopra e' l'unico modo di finire
           nell'organico senza essere un motore di ricerca. */
        if (!u.utm_source && !u.utm_medium && !u.utm_campaign) senzaUtm++;

        /* Chiave sulla terna, non sulla sola sorgente: "google / organic" e "google / referral"
           sono due strade diverse e sommarle nasconderebbe quale delle due lavora. Dove l'UTM
           non c'e' resta vuoto, e la tab ci mette un trattino. */
        const S = u.utm_source || '', M = u.utm_medium || '', C = u.utm_campaign || '';
        const k = S + '|' + M + '|' + C;
        if (!perSorg[k]) perSorg[k] = { s: S, med: M, camp: C, n: 0, mesi: zeri(), prod: {} };
        perSorg[k].n++; perSorg[k].mesi[m]++;
        perSorg[k].prod[prod] = (perSorg[k].prod[prod] || 0) + 1;
      });

      perForm.push(riga);
    });

    const giu = (a, b) => b.n - a.n;
    res.status(200).json({
      anno: Y, al: new Date().toISOString().slice(0, 10), fonte: 'Tally',
      /* totLead e' il solo organico; totTutti serve a far quadrare il conto con Tally, se no
         sparirebbero dei lead senza che si capisca dove sono finiti. */
      totLead, totTutti, senzaUtm, soloOrganico: true,
      mesi: { lead: mesiLead },
      prodotti: PRODOTTI.map((x) => perProd[x.p]),
      form: perForm.sort((a, b) => b.tot - a.tot),
      sorgenti: Object.values(perSorg).sort(giu),
      canali: Object.values(perCanale).sort(giu),
      /* I form non conteggiati si elencano lo stesso: la regola deve restare controllabile. */
      esclusi: tutti.filter((f) => !prodottoDi(norm(f.name)))
        .map((f) => ({ nome: norm(f.name) || '(senza nome)', n: f.numberOfSubmissions || 0 }))
        .sort((a, b) => b.n - a.n)
    });
  } catch (e) {
    res.status(200).json({ error: String((e && e.message) || e) });
  }
}
