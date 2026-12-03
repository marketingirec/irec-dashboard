// Vercel Serverless Function — /api/conteggi-sales?mese=2026-11
// Tutto quello che serve per i compensi sales di un mese, da Salesforce e da Shopify,
// in una chiamata sola: venduto FE, pending, prodotti no FE col gettone potenziale,
// Rintraccio offline e online, appuntamenti di Natascia.
//
// Quello che NON fa, di proposito:
//  - non legge il fatturato di Alessio: quel file lo carica la sales manager nella pagina e
//    viene letto nel browser, cosi' i nomi dei clienti non passano da qui e non finiscono
//    nei log di una funzione su un repo pubblico;
//  - non scrive niente, ne' su Salesforce ne' sul foglio COMPENSI. Le decisioni economiche
//    (riconoscere o no una vendita) restano della manager, come dice il documento;
//  - non calcola le percentuali sul venduto: le applica il CEO.
//
// Le regole sono quelle di compensi_sales_claude_code.md, §4 e §5.1.
import crypto from 'crypto';
import { getShopifyRF } from '../lib/shopify.js';

const LOGIN_URL   = process.env.SF_LOGIN_URL || 'https://login.salesforce.com';
const CLIENT_ID   = process.env.SF_CLIENT_ID;
const USERNAME    = process.env.SF_USERNAME;
const PRIVATE_KEY = (process.env.SF_PRIVATE_KEY || '').replace(/\\n/g, '\n');
const API_V = 'v60.0';

/* RecordType per DeveloperName e non per Name: il Name e' l'etichetta e puo' essere
   rinominata dall'amministratore senza che nessuno se ne accorga, il DeveloperName no.
   Sono gli stessi due record type che usa la dashboard. */
const RT_IREC = 'IREC';
const RT_RF   = 'Rintraccio_Facile';

/* I prodotti no FE e il gettone POTENZIALE (il maturato dipende dalle pratiche affidate,
   che stanno in un altro foglio: vedi sotto). Spot 10, Elite/Relax/Pro 30.
   Il "Pro 30 o 40" e' un punto aperto del documento: qui sta 30, che e' l'ultimo pagato
   (settembre), e la pagina lo dice invece di far finta che sia deciso. */
const GETTONE = [
  { re: /\bspot\b/i,  tipo: 'Spot',  valore: 10, pratiche: 1 },
  { re: /\belite\b/i, tipo: 'Elite', valore: 30, pratiche: 2 },
  { re: /\brelax\b/i, tipo: 'Relax', valore: 30, pratiche: 2 },
  { re: /\bpro\b/i,   tipo: 'Pro',   valore: 30, pratiche: 2 }
];
const NO_FE = /no\s*fe\b/i;
const gettoneDi = (prodotti) => {
  const testo = (prodotti || []).map(p => p.nome).join(' | ');
  if (!NO_FE.test(testo)) return null;
  for (const g of GETTONE) if (g.re.test(testo)) return { tipo: g.tipo, valore: g.valore, pratiche: g.pratiche };
  return { tipo: 'no FE', valore: null, pratiche: null };
};

/* Opportunity di test: il documento dice di ignorarle. Si riconoscono dal nome, non dal
   prodotto, perche' il prodotto e' quello vero (IRE - INCASSI TEST vende Incassi Premium).
   Non vengono tolte in silenzio: tornano con scarta=true e la pagina le mostra barrate,
   cosi' se un giorno una vendita vera si chiama "test" te ne accorgi. */
const E_TEST = (nome) => /\btest\b/i.test(String(nome || ''));

const ultimoGiorno = (a, m) => new Date(Date.UTC(a, m, 0)).getUTCDate();

const qVendite = (rt, dal, al) => `SELECT Id,Name,Account.Name,Owner.Name,StageName,Amount,CloseDate,` +
  `(SELECT Product2.Name,Product2.Family,TotalPrice FROM OpportunityLineItems) ` +
  `FROM Opportunity WHERE RecordType.DeveloperName='${rt}' ` +
  `AND StageName IN ('Chiuso - Vinto','Chiuso - Pending') AND CloseDate>=${dal} AND CloseDate<=${al} ` +
  `ORDER BY Owner.Name,CloseDate`;

/* Natascia: appuntamenti erogati nel mese. Due numeri e non uno, perche' il caso dubbio del
   documento (perse "NON INTERESSATO" ma con motivo "NON HA RISPOSTO") non e' deciso: a
   novembre erano 49 contandole e 47 escludendole. La pagina mostra tutti e due e dice quante
   sono quelle in bilico, invece di scegliere al posto della manager. */
const qNatascia = (dal, al) => `SELECT StageName,ChiusoPerso_Substage_Answered__c ans,ChiusoPerso_Substage_Reason__c rea,COUNT(Id) c ` +
  `FROM Opportunity WHERE CreatedBy.Name='Natascia Panteca' ` +
  `AND Data_Erogazione__c>=${dal} AND Data_Erogazione__c<=${al} ` +
  `GROUP BY StageName,ChiusoPerso_Substage_Answered__c,ChiusoPerso_Substage_Reason__c`;

const b64url = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function getToken() {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const pay  = b64url(JSON.stringify({ iss: CLIENT_ID, sub: USERNAME, aud: LOGIN_URL, exp: Math.floor(Date.now() / 1000) + 300 }));
  const input = head + '.' + pay;
  const s = crypto.createSign('RSA-SHA256'); s.update(input); s.end();
  const jwt = input + '.' + b64url(s.sign(PRIVATE_KEY));
  const r = await fetch(LOGIN_URL + '/services/oauth2/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt })
  });
  const j = await r.json();
  if (!r.ok) throw new Error('Auth Salesforce fallita: ' + (j.error_description || j.error || r.status));
  return { token: j.access_token, instance: j.instance_url };
}
async function soql(ctx, q) {
  let url = ctx.instance + `/services/data/${API_V}/query?q=` + encodeURIComponent(q);
  let out = [];
  while (url) {
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + ctx.token } });
    const j = await r.json();
    if (!r.ok) throw new Error('SOQL: ' + (Array.isArray(j) ? j.map(e => e.message).join('; ') : JSON.stringify(j)));
    out = out.concat(j.records || []);
    url = j.nextRecordsUrl ? ctx.instance + j.nextRecordsUrl : null;
  }
  return out;
}

const prodottiDi = (r) => (((r.OpportunityLineItems || {}).records) || [])
  .map(x => ({ nome: (x.Product2 && x.Product2.Name) || '', fam: (x.Product2 && x.Product2.Family) || '', tot: x.TotalPrice == null ? null : +x.TotalPrice }));

function righeVendite(recs, linea) {
  return (recs || []).map(r => {
    const prodotti = prodottiDi(r);
    const imp = r.Amount == null ? 0 : +r.Amount;
    const pending = r.StageName === 'Chiuso - Pending';
    const g = gettoneDi(prodotti);
    /* Tre casi distinti, e la differenza conta per chi legge:
       - noFE: pending a importo 0 con prodotto no FE -> si ragiona a gettoni;
       - pendingPag: pending con un importo -> si riconosce SOLO se e' nel fatturato;
       - FE: chiuso vinto con importo -> nel foglio va il valore del contratto. */
    let tipo;
    if (pending && imp === 0 && g) tipo = 'noFE';
    else if (pending) tipo = 'pendingPag';
    else tipo = 'FE';
    return {
      id: r.Id, linea,
      op: (r.Owner && r.Owner.Name) || 'senza owner',
      cliente: (r.Account && r.Account.Name) || '',
      nomeOpp: r.Name || '',
      stage: r.StageName, data: r.CloseDate, importo: imp,
      prodotti, tipo,
      gettone: g, incassi: prodotti.some(p => /incassi intelligenti/i.test(p.fam + ' ' + p.nome)),
      scarta: E_TEST(r.Name)
    };
  });
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (!CLIENT_ID || !USERNAME || !PRIVATE_KEY) {
    res.status(500).json({ error: 'Config mancante: impostare SF_CLIENT_ID, SF_USERNAME, SF_PRIVATE_KEY su Vercel.' });
    return;
  }
  const mese = String(req.query.mese || '');
  const mm = mese.match(/^(\d{4})-(\d{2})$/);
  if (!mm) { res.status(400).json({ error: 'Parametro mese mancante o malformato: serve ?mese=AAAA-MM (es. 2026-11).' }); return; }
  const anno = +mm[1], m = +mm[2];
  if (m < 1 || m > 12) { res.status(400).json({ error: 'Mese fuori intervallo.' }); return; }
  const dal = `${anno}-${mm[2]}-01`;
  const al  = `${anno}-${mm[2]}-${String(ultimoGiorno(anno, m)).padStart(2, '0')}`;

  const avvisi = [];
  try {
    const ctx = await getToken();
    const [vIrec, vRf, nat] = await Promise.all([
      soql(ctx, qVendite(RT_IREC, dal, al)),
      soql(ctx, qVendite(RT_RF, dal, al)),
      soql(ctx, qNatascia(dal, al)).catch(e => { avvisi.push('Appuntamenti di Natascia non letti: ' + (e.message || e)); return null; })
    ]);

    const righe = righeVendite(vIrec, 'IREC').concat(righeVendite(vRf, 'RF'));

    /* Natascia, i due conteggi. "In bilico" sono le perse NON INTERESSATO col motivo
       NON HA RISPOSTO: stanno nel totale largo e non in quello stretto. */
    let natascia = null;
    if (nat) {
      const STAGE_OK = ['Chiuso - Vinto', 'Chiuso - Pending', 'Trattativa'];
      let tot = 0, bilico = 0;
      const dettaglio = nat.map(r => {
        const c = +(r.c || 0);
        const perStage = STAGE_OK.indexOf(r.StageName) >= 0;
        const persaOk  = r.StageName === 'Chiuso - Perso' && r.ans === 'NON INTERESSATO';
        const conta = perStage || persaOk;
        const inBilico = persaOk && r.rea === 'NON HA RISPOSTO';
        if (conta) tot += c;
        if (inBilico) bilico += c;
        return { stage: r.StageName, ans: r.ans || '', rea: r.rea || '', n: c, conta, inBilico };
      });
      natascia = { tot, senzaBilico: tot - bilico, bilico, dettaglio };
    }

    /* Shopify: l'online del mese, gia' attribuito al venditore da lib/shopify.js (codice
       sconto, referral di affiliazione o tag: la stessa regola della dashboard, non una
       copia). Se Shopify non e' configurato o non risponde, il resto della pagina funziona
       lo stesso e l'online resta vuoto con un avviso: meglio di una pagina che non si apre. */
    let online = null;
    try {
      const sh = await getShopifyRF(anno);
      if (!sh) avvisi.push('Shopify non configurato (SHOPIFY_STORE_DOMAIN / SHOPIFY_ADMIN_TOKEN): manca il Rintraccio online.');
      else {
        online = (sh.orders || []).filter(o => o.m === m).map(o => ({
          ordine: o.n, cliente: o.nome, email: o.email, data: o.dpag, netto: o.net,
          stato: o.st, op: o.op || '', codici: o.codici || []
        })).sort((a, b) => String(a.ordine).localeCompare(String(b.ordine)));
        /* La finestra di 60 giorni: all'app manca lo scope read_all_orders, percio' la lista
           ordini vede solo gli ultimi due mesi. Per il mese appena chiuso va bene, per uno
           piu' vecchio no - e un online a zero sembrerebbe "nessuna vendita" invece di
           "non li vedo". Qui si dice, invece di lasciarlo indovinare. */
        const primoDelMese = Date.UTC(anno, m - 1, 1);
        if (primoDelMese < Date.now() - 60 * 864e5) {
          avvisi.push('Attenzione: ' + dal + ' e\' fuori dalla finestra di 60 giorni che Shopify concede a quest\'app (manca lo scope read_all_orders). Il Rintraccio online di questo mese e\' incompleto o vuoto: va contato a mano dall\'admin Shopify.');
        }
      }
    } catch (e) { avvisi.push('Shopify non letto: ' + ((e && e.message) || e)); }

    res.status(200).json({
      mese, dal, al, letto: new Date().toISOString().slice(0, 16).replace('T', ' '),
      righe, natascia, online, avvisi,
      nota: 'Importi Salesforce = valore del contratto, non la fattura. Le percentuali sul venduto non si calcolano qui.'
    });
  } catch (e) {
    res.status(502).json({ error: ((e && e.message) || String(e)), avvisi });
  }
}
