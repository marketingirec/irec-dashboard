// Backend RF (Rintraccio Facile) per Vercel: Salesforce (offline/partner/pending)
// + spesa ADV (Meta+Google account RF). Shopify (online) aggiunto quando disponibile
// il token Admin API (env SHOPIFY_*). Tutto in sola lettura.
import crypto from 'crypto';
import { getAdSpendRF, getAdPrevisioneRF } from '../lib/adspend.js';
import { getShopifyRF } from '../lib/shopify.js';

const LOGIN_URL   = process.env.SF_LOGIN_URL || 'https://login.salesforce.com';
const CLIENT_ID   = process.env.SF_CLIENT_ID;
const USERNAME    = process.env.SF_USERNAME;
const PRIVATE_KEY = (process.env.SF_PRIVATE_KEY || '').replace(/\\n/g, '\n');
// L'anno arriva con la richiesta (?anno=2027) come in /api/dashboard; SF_YEAR resta il default.
const ANNO_DEF = Number(process.env.SF_YEAR || 2026);
const annoDi = (req)=>{ const v=Number((req&&req.query&&req.query.anno)||ANNO_DEF);
  return (Number.isInteger(v)&&v>=2020&&v<=2100)?v:ANNO_DEF; };
const API_V = 'v61.0';
const RF_RTID = '012Mf000000oReaIAE'; // RecordType Rintraccio Facile

const b64url = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function getToken() {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const pay  = b64url(JSON.stringify({ iss: CLIENT_ID, sub: USERNAME, aud: LOGIN_URL, exp: Math.floor(Date.now() / 1000) + 300 }));
  const input = head + '.' + pay;
  const s = crypto.createSign('RSA-SHA256'); s.update(input); s.end();
  const jwt = input + '.' + b64url(s.sign(PRIVATE_KEY));
  const r = await fetch(LOGIN_URL + '/services/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }) });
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
    if (!r.ok) throw new Error('SOQL: ' + (Array.isArray(j) ? j.map((e) => e.message).join('; ') : JSON.stringify(j).slice(0, 300)));
    out = out.concat(j.records || []);
    url = j.nextRecordsUrl ? ctx.instance + j.nextRecordsUrl : null;
  }
  return out;
}
/* Partner/wallet contro offline. Prima bastava l'importo tondo (multiplo di 1000), ma cosi'
   le ricariche wallet da 500 e i partner program da 1500 finivano fra gli offline. Si guarda
   prima il nome dell'opportunity, che e' l'informazione vera, e si tiene il multiplo di 1000
   come rete di sicurezza per i nomi generici. */
const ePartner = (nome, a) => /partner|wallet|ricarica|\bppg\b/i.test(String(nome || '')) || (a > 0 && a % 1000 === 0);
const monthOf = (s) => parseInt(String(s || '').slice(5, 7), 10); // 1..12 da 'YYYY-MM-...'

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (!CLIENT_ID || !USERNAME || !PRIVATE_KEY) { res.status(500).json({ error: 'Config mancante: SF_CLIENT_ID, SF_USERNAME, SF_PRIVATE_KEY su Vercel.' }); return; }
  try {
    const ctx = await getToken();
    const Y = annoDi(req);
    // Chiuso-Vinto riconosciuto alla DATA DI PAGAMENTO (Data_Chiusa_Vinta__c)
    const vinti = await soql(ctx, `SELECT Id, Name, Amount, ContactName__c, ContactEmail__c, Data_Chiusa_Vinta__c FROM Opportunity WHERE RecordTypeId='${RF_RTID}' AND StageName='Chiuso - Vinto' AND Data_Chiusa_Vinta__c>=${Y}-01-01T00:00:00Z AND Data_Chiusa_Vinta__c<=${Y}-12-31T23:59:59Z`);
    // Chiuso-Pending (in attesa) per CloseDate del mese
    const pend = await soql(ctx, `SELECT Name, Amount, ContactName__c, ContactEmail__c, CloseDate FROM Opportunity WHERE RecordTypeId='${RF_RTID}' AND StageName='Chiuso - Pending' AND CALENDAR_YEAR(CloseDate)=${Y}`);

/* Ordini il cui mese contabile non coincide con la data di pagamento in Salesforce: li si
   riporta nel mese in cui la contabilita' li ha registrati. Serve quando un ordine viene
   inserito a sistema in ritardo, a cavallo di fine mese. Niente anagrafica: nel repo non
   finiscono nomi di clienti, solo l'Id dell'opportunity e il mese giusto.
   006Mf00000YnKN0IAN: 396,00 incassati a Settembre, in Salesforce solo dal 1 Ottobre. Senza
   questo, Settembre resterebbe 396,00 sotto il consuntivo confermato (18 ordini offline per
   6.891,14) e Ottobre li conterebbe una seconda volta. */
const MESE_CONTABILE = { '006Mf00000YnKN0IAN': 9 };
/* Rettifiche su singole opportunity, accertate riga per riga con la contabilita' (02/11/2026,
   registro account.move di Ottobre). Qui entra solo cio' che e' stato verificato, con il motivo:
   non e' un posto per far quadrare i totali a mano. Ogni voce va via quando Salesforce viene
   corretta. Solo Holdmar tocca la regola Partner/Offline, con partner:true; per le altre vale ePartner.
   006Mf00000aPzbRIAS - Holdmar: l'opportunity porta 2.000, ma 299 di quei 2.000 sono l'indagine
     che il cliente aveva gia' comprato e pagato sul negozio il giorno prima (ordine #17104,
     incassato il 21/10) e che gli e' stata scalata dal partner. A 2.000 quei 299 si contano due
     volte, una da Shopify e una da qui. Il partner vale 1.701, come le due fatture (1.701 + 299).
     Serve anche partner:true: a 1.701 l'importo non e' piu' un multiplo di 1.000 e il nome non
     dice nulla, percio' ePartner da solo lo manderebbe fra gli Offline. Resta un partner, solo
     contato all'importo giusto: a Ottobre e' uno dei tre che fanno 3.701.
   006Mf00000aidIfIAI - Cammarota: imponibile accertato 77,75, in Salesforce e' rimasto 77,60.
   006Mf00000Zdn1WIAR - rintraccio inverso 3890568201: pagato col credito wallet, percio' non e'
     stata emessa fattura. Giusto: l'incasso era gia' stato contato quando il cliente ha
     ricaricato. Non e' fatturato nuovo, quindi esce dall'Offline e va nelle righe wallet. */
const RETTIFICHE = {
  '006Mf00000aPzbRIAS': { amount: 1701, partner: true },
  '006Mf00000aidIfIAI': { amount: 77.75 },
  '006Mf00000Zdn1WIAR': { wallet: true }
};
    const offline = new Array(12).fill(0), partner = new Array(12).fill(0), ordOffline = new Array(12).fill(0), ordPartner = new Array(12).fill(0);
    const offlineP = new Array(12).fill(0), partnerP = new Array(12).fill(0);
    const walOrd = new Array(12).fill(0), walVal = new Array(12).fill(0);
    const orders = [];
    vinti.forEach((r) => {
      const ret = RETTIFICHE[r.Id] || {};
      const am = ret.amount != null ? ret.amount : (r.Amount == null ? 0 : +r.Amount);
      const m = MESE_CONTABILE[r.Id] || monthOf(r.Data_Chiusa_Vinta__c);
      if (m < 1 || m > 12) return;
      const riga = { m, n: r.Name || '(opportunity RF)', nome: r.ContactName__c || '', email: r.ContactEmail__c || '', dpag: String(r.Data_Chiusa_Vinta__c || '').slice(0, 10), net: am, st: 'Pagato', sr: 'Salesforce' };
      // pagato col credito wallet: fuori dal fatturato, conteggiato a parte col suo valore
      if (ret.wallet) { walOrd[m - 1]++; walVal[m - 1] += am; riga.st = 'Wallet'; orders.push(riga); return; }
      if (ret.partner || ePartner(r.Name, am)) { partner[m - 1] += am; ordPartner[m - 1]++; } else { offline[m - 1] += am; ordOffline[m - 1]++; }
      orders.push(riga);
    });
    pend.forEach((r) => {
      const am = r.Amount == null ? 0 : +r.Amount, m = monthOf(r.CloseDate);
      if (m < 1 || m > 12) return;
      if (ePartner(r.Name, am)) partnerP[m - 1] += am; else offlineP[m - 1] += am;
      orders.push({ m, n: r.Name || '(opportunity RF)', nome: r.ContactName__c || '', email: r.ContactEmail__c || '', dpag: '', net: am, st: 'In attesa', sr: 'Salesforce' });
    });

    // ADV RF (Meta + Google account RF) - non blocca
    let adspend = null; try { adspend = await getAdSpendRF(Y); } catch (_e) { adspend = null; }
    // previsione di fine mese: speso a ieri + budget giornaliero per i giorni che restano
    let prevAdv = null;
    try { prevAdv = await getAdPrevisioneRF(); } catch (e) { prevAdv = { errors: { previsione: String(e && e.message || e) } }; }
    // Shopify RF (online per data pagamento + sorgenti + operatori) - solo se configurato; non blocca
    let shopify = null; try { shopify = await getShopifyRF(Y); } catch (e) { shopify = { error: String(e && e.message || e) }; }

    res.status(200).json({
      year: Y,
      sf: { offline, partner, ordOffline, ordPartner, offlineP, partnerP, walOrd, walVal, orders },
      adspend,
      prevAdv,
      shopify
    });
  } catch (e) {
    res.status(502).json({ error: String(e && e.message || e) });
  }
}
