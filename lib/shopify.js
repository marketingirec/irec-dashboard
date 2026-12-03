// Shopify RF (Rintraccio Facile) per Vercel: online per DATA DI PAGAMENTO
// (ordini via Admin GraphQL, transazione SALE/CAPTURE SUCCESS) + pending + gestito
// (codici sconto venditore) + dettaglio ordini. Sola lettura.
// Si attiva solo se SHOPIFY_STORE_DOMAIN + SHOPIFY_ADMIN_TOKEN sono configurati.
const SHOP_DOMAIN = process.env.SHOPIFY_STORE_DOMAIN;   // es. vm0w4v-ji.myshopify.com
const SHOP_TOKEN  = process.env.SHOPIFY_ADMIN_TOKEN;    // shpat_...
const API_V       = process.env.SHOPIFY_API_VERSION || '2026-07';

const monthOf = (iso) => parseInt(String(iso || '').slice(5, 7), 10); // 1..12
const round2  = (v) => Math.round(v * 100) / 100;
const RF_SELLERS = ['massimo', 'massimiliano', 'lorenzo', 'elisa', 'federica', 'dorella', 'rosario', 'rosita', 'jacopo', 'raffaella'];
const RF_OP_NAMES = { massimo: 'Massimo Zaccaria', massimiliano: 'Massimiliano Casoni', lorenzo: 'Lorenzo P', elisa: 'Elisa Passeri', federica: 'Federica Sbrega', dorella: 'Dorella Chiarella', rosario: 'Rosario Cipriano', rosita: 'Rosita Stagliano', jacopo: 'Jacopo Mazzilli', raffaella: 'Raffaella' };
// Il credito wallet e' applicato come SCONTO sul prezzo, non come metodo di pagamento: net_sales
// e' gia' al netto del credito scalato e il cliente paga per intero l'importo residuo con carta
// (es. #16948: 59,00 meno 11,51 di credito = 47,49 imponibile, incassati in un'unica transazione).
// Non c'e' quindi niente da escludere: quando il credito copre l'intero ordine l'imponibile e' 0,
// non esiste alcuna transazione, e lo scarta gia' il filtro net <= 0. Quegli ordini restano fuori
// dal fatturato ma vengono contati a parte (walOrd/walVal), col valore che avevano prima dello sconto.
/* Rettifiche su singoli ordini, accertate con la contabilita'. Qui entra solo cio' che e' stato
   verificato riga per riga, con l'importo giusto e il motivo: non e' un posto per aggiustare i
   totali a mano. Ogni voce va via quando l'ordine viene corretto nel negozio.
   #17074 (02/11/2026): il cliente aveva dimenticato il codice sconto 10%, gliel'hanno
   riconosciuto via mail e la fattura e' 299,00 imponibile (364,78 ivati). Sull'ordine lo storno
   non e' mai stato registrato, percio' Shopify resta a 328,90 e l'online di Ottobre risultava
   29,90 piu' alto del fatturato. */
const RETTIFICA_NET = { '#17074': 299.00 };

function sellerKey(code) {
  const m = String(code || '').toLowerCase().match(/^([a-z]+)/);
  if (!m) return null;
  let hit = null; RF_SELLERS.forEach((s) => { if (!hit && m[1].indexOf(s) === 0) hit = s; }); return hit;
}
/* Un ordine e' "gestito" da un venditore in tre modi, non solo col codice sconto:
   - un codice sconto che comincia col suo nome (Massimo10, Lorenzop10...);
   - il referral di affiliazione, che arriva come attributo dell'ordine
     ("Affiliate's referral code" = MassimoZaccaria, oppure __ref);
   - il tag che l'affiliazione aggiunge all'ordine (MassimoZaccaria, FEDERICASBREGA...).
   Guardare solo i codici sconto lasciava fuori gli ordini arrivati dal link del venditore:
   a Settembre 2026 erano cinque, per 1.426,00 su un gestito di 7.402,54. */
function venditore(codes, tags, attrs) {
  let key = null;
  (codes || []).forEach((c) => { const k = sellerKey(c); if (k) key = k; });
  if (key) return key;
  const a = {}; (attrs || []).forEach((x) => { if (x && x.key) a[x.key] = x.value; });
  key = sellerKey(a["Affiliate's referral code"] || a.__ref || '');
  if (key) return key;
  (tags || []).forEach((t) => { if (!key) key = sellerKey(t); });
  return key;
}
async function gql(query, variables) {
  const r = await fetch(`https://${SHOP_DOMAIN}/admin/api/${API_V}/graphql.json`, {
    method: 'POST', headers: { 'X-Shopify-Access-Token': SHOP_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables: variables || {} })
  });
  const j = await r.json();
  if (!r.ok || j.errors) throw new Error('Shopify GraphQL: ' + JSON.stringify(j.errors || j).slice(0, 200));
  return j.data;
}
export async function getShopifyRF(year) {
  if (!SHOP_DOMAIN || !SHOP_TOKEN) return null;
  const online = new Array(12).fill(0), pending = new Array(12).fill(0), gest = new Array(12).fill(0), ordOnline = new Array(12).fill(0);
  const walOrd = new Array(12).fill(0), walVal = new Array(12).fill(0);
  const opByMonth = {}; // { m: { key: {ord, amt} } }
  const orders = [];
  const q = `query($after:String){orders(first:50,after:$after,query:"created_at:>=${year}-01-01 created_at:<=${year}-12-31",sortKey:CREATED_AT){edges{node{name createdAt cancelledAt currentSubtotalPriceSet{shopMoney{amount}} currentTotalDiscountsSet{shopMoney{amount}} customer{displayName email} discountCodes tags customAttributes{key value} transactions{processedAt kind status}}}pageInfo{hasNextPage endCursor}}}`;
  let after = null, guard = 0;
  do {
    const d = await gql(q, after ? { after } : {});
    const o = d.orders; if (!o) break;
    (o.edges || []).forEach((e) => {
      const n = e.node; if (!n) return;
      const netShopify = parseFloat((n.currentSubtotalPriceSet && n.currentSubtotalPriceSet.shopMoney && n.currentSubtotalPriceSet.shopMoney.amount) || 0) || 0;
      const net = RETTIFICA_NET[n.name] != null ? RETTIFICA_NET[n.name] : netShopify;
      const codes = n.discountCodes || [];
      const cust = n.customer || {};
      /* Ordini pagati per intero col credito wallet. Il credito e' uno sconto (codice
         "Sconto Credito Wallet - <id>"): quando copre tutto l'imponibile va a 0, l'ordine non ha
         nessuna transazione e il filtro net<=0 piu' sotto lo scarta dal fatturato. E' giusto che
         resti fuori - l'incasso e' gia' stato contato come ricarica fra i Partner - ma cosi'
         sparisce del tutto, e sono ordini veri, lavorati. Qui si contano a parte col valore che
         avevano PRIMA dello sconto. Il mese e' quello dell'ordine, l'unico che esista: non c'e'
         una data di pagamento. Gli annullati non contano. */
      if (net <= 0 && !n.cancelledAt && codes.some((c) => /credito wallet/i.test(String(c || '')))) {
        const lordo = parseFloat((n.currentTotalDiscountsSet && n.currentTotalDiscountsSet.shopMoney && n.currentTotalDiscountsSet.shopMoney.amount) || 0) || 0;
        const mw = monthOf(n.createdAt);
        if (lordo > 0 && mw >= 1 && mw <= 12) { walOrd[mw - 1]++; walVal[mw - 1] += lordo; }
      }
      let pay = null;
      (n.transactions || []).forEach((t) => { if ((t.kind === 'SALE' || t.kind === 'CAPTURE') && t.status === 'SUCCESS') { if (!pay || String(t.processedAt) > String(pay)) pay = t.processedAt; } });
      if (pay) {
        const m = monthOf(pay); if (m < 1 || m > 12) return; if (net <= 0) return;
        online[m - 1] += net; ordOnline[m - 1]++;
        let key = venditore(codes, n.tags, n.customAttributes);
        /* op e codici viaggiano con l'ordine: /api/conteggi-sales ne ha bisogno per attribuire
           l'online al venditore senza riscrivere qui la stessa regola di riconoscimento. */
        orders.push({ m, n: n.name || '', nome: cust.displayName || '', email: cust.email || '', dpag: String(pay).slice(0, 10), net, st: 'Pagato', sr: 'Shopify',
                      op: key ? (RF_OP_NAMES[key] || key) : '', opKey: key || '', codici: codes.slice() });
        if (key) { gest[m - 1] += net; if (!opByMonth[m]) opByMonth[m] = {}; if (!opByMonth[m][key]) opByMonth[m][key] = { ord: 0, amt: 0 }; opByMonth[m][key].ord++; opByMonth[m][key].amt += net; }
      } else {
        const m = monthOf(n.createdAt); if (m < 1 || m > 12) return; if (net <= 0) return;
        pending[m - 1] += net;
        const keyP = venditore(codes, n.tags, n.customAttributes);
        orders.push({ m, n: n.name || '', nome: cust.displayName || '', email: cust.email || '', dpag: '', net, st: 'In attesa', sr: 'Shopify',
                      op: keyP ? (RF_OP_NAMES[keyP] || keyP) : '', opKey: keyP || '', codici: codes.slice() });
      }
    });
    after = (o.pageInfo && o.pageInfo.hasNextPage) ? o.pageInfo.endCursor : null; guard++;
  } while (after && guard < 80);
  const operatori = {};
  Object.keys(opByMonth).forEach((m) => { operatori[m] = Object.keys(opByMonth[m]).map((k) => ({ op: RF_OP_NAMES[k] || k, ord: opByMonth[m][k].ord, amt: round2(opByMonth[m][k].amt) })); });
  return { online: online.map(round2), pending: pending.map(round2), gest: gest.map(round2), ordOnline, walOrd, walVal: walVal.map(round2), operatori, orders };
}
