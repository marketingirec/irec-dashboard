// Coorti di acquisizione RF: per ogni mese in cui un cliente ha comprato la prima volta, quanto
// quella coorte ha speso nei mesi successivi e quanti clienti sono tornati.
// Fonte: ShopifyQL, NON la lista ordini. E' la stessa scelta di /api/codici e per lo stesso
// motivo: la lista ordini di quest'app vede solo gli ultimi 60 giorni (manca lo scope
// read_all_orders), e una coorte senza storia non e' una coorte. ShopifyQL legge tutto lo
// storico del negozio, comprese le coorti nate prima del 2026.
// Se lo scope dei report manca, l'endpoint risponde 200 con { error } e la scheda lo dice.
// Sola lettura.
const SHOP_DOMAIN = process.env.SHOPIFY_STORE_DOMAIN;
const SHOP_TOKEN  = process.env.SHOPIFY_ADMIN_TOKEN;
const API_V       = process.env.SHOPIFY_API_VERSION || '2026-07';

const r2 = (v) => Math.round((v + Number.EPSILON) * 100) / 100;
const num = (v) => { const x = parseFloat(v); return isFinite(x) ? x : 0; };
const vuoto = () => new Array(12).fill(null);

async function shopifyql(query) {
  const r = await fetch(`https://${SHOP_DOMAIN}/admin/api/${API_V}/graphql.json`, {
    method: 'POST',
    headers: { 'X-Shopify-Access-Token': SHOP_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: 'query($q:String!){shopifyqlQuery(query:$q){parseErrors tableData{rows}}}', variables: { q: query } })
  });
  const j = await r.json();
  if (!r.ok || j.errors) throw new Error('Shopify: ' + JSON.stringify(j.errors || j).slice(0, 240));
  const s = j.data && j.data.shopifyqlQuery;
  if (!s) throw new Error('Shopify: risposta senza shopifyqlQuery');
  if (s.parseErrors && s.parseErrors.length) throw new Error('ShopifyQL: ' + s.parseErrors.join('; '));
  return (s.tableData && s.tableData.rows) || [];
}

/* "2026-03-01" -> {a:2026, m:2}. ShopifyQL restituisce il primo giorno del mese. */
function amDi(v) {
  const s = String(v || '');
  const a = parseInt(s.slice(0, 4), 10), m = parseInt(s.slice(5, 7), 10) - 1;
  return (isFinite(a) && m >= 0 && m <= 11) ? { a, m } : null;
}

/* Il triangolo si costruisce per SCARTO dal mese di acquisizione, non per mese assoluto: una
   coorte si legge "quanto mi ha reso dopo uno, due, tre mesi", e cosi' due coorti nate in mesi
   diversi stanno sulla stessa colonna. Lo scarto non puo' essere negativo: un cliente non compra
   prima di esistere, e se ShopifyQL lo dicesse sarebbe un dato da buttare, non da sommare. */
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!SHOP_DOMAIN || !SHOP_TOKEN) return res.status(200).json({ error: 'Shopify non configurato' });
  const Y = parseInt(req.query && req.query.year, 10) || new Date().getFullYear();
  const oggi = new Date().toISOString().slice(0, 10);
  const fine = (Y === new Date().getFullYear()) ? oggi : (Y + '-12-31');
  const periodo = `SINCE ${Y}-01-01 UNTIL ${fine}`;

  try {
    const [triang, nr] = await Promise.all([
      shopifyql(`FROM sales SHOW net_sales, orders, customers GROUP BY customer_cohort_month TIMESERIES month ${periodo}`),
      shopifyql(`FROM sales SHOW net_sales, orders, customers GROUP BY new_or_returning_customer TIMESERIES month ${periodo}`)
    ]);

    // coorti nate nell'anno in esame: una riga per mese di acquisizione
    const co = [];
    for (let m = 0; m < 12; m++) co.push({ m, cli: vuoto(), fat: vuoto(), ord: vuoto() });
    // fatturato del mese che arriva da clienti acquisiti PRIMA dell'anno: e' la parte di
    // incasso che non si spiega con nessuna coorte di quest'anno, e va detta, non nascosta
    const prec = { fat: vuoto(), cli: vuoto(), ord: vuoto() };

    triang.forEach((r) => {
      const mese = amDi(r.month), coh = amDi(r.customer_cohort_month);
      if (!mese || mese.a !== Y) return;
      const net = num(r.net_sales), ord = num(r.orders), cli = num(r.customers);
      if (!coh) return;                       // riga senza coorte: ordini senza cliente associato
      if (coh.a < Y) {
        prec.fat[mese.m] = (prec.fat[mese.m] || 0) + net;
        prec.cli[mese.m] = (prec.cli[mese.m] || 0) + cli;
        prec.ord[mese.m] = (prec.ord[mese.m] || 0) + ord;
        return;
      }
      if (coh.a > Y) return;
      const k = mese.m - coh.m;
      if (k < 0 || k > 11) return;            // scarto negativo: dato incoerente, non si somma
      const c = co[coh.m];
      c.fat[k] = (c.fat[k] || 0) + net;
      c.ord[k] = (c.ord[k] || 0) + ord;
      c.cli[k] = (c.cli[k] || 0) + cli;
    });

    const nuoviFat = vuoto(), ritFat = vuoto(), nuoviCli = vuoto(), ritCli = vuoto(), nuoviOrd = vuoto(), ritOrd = vuoto();
    nr.forEach((r) => {
      const mese = amDi(r.month); if (!mese || mese.a !== Y) return;
      const t = String(r.new_or_returning_customer || '').toLowerCase();
      const net = num(r.net_sales), ord = num(r.orders), cli = num(r.customers);
      const [F, C, O] = (t === 'new') ? [nuoviFat, nuoviCli, nuoviOrd]
                      : (t === 'returning') ? [ritFat, ritCli, ritOrd]
                      : [null, null, null];
      if (!F) return;                          // riga con tipo vuoto: ordini senza cliente
      F[mese.m] = (F[mese.m] || 0) + net; C[mese.m] = (C[mese.m] || 0) + cli; O[mese.m] = (O[mese.m] || 0) + ord;
    });

    const arr = (a) => a.map((v) => (v == null ? null : r2(v)));
    const interi = (a) => a.map((v) => (v == null ? null : Math.round(v)));

    res.status(200).json({
      anno: Y, al: oggi, fonte: 'ShopifyQL',
      /* La dimensione della coorte e' il numero di clienti attivi nel mese in cui sono nati,
         cioe' la colonna 0 del triangolo: per definizione e' il mese del primo acquisto. */
      coorti: co.map((c) => ({ m: c.m, nuovi: c.cli[0] == null ? 0 : Math.round(c.cli[0]),
                               cli: interi(c.cli), ord: interi(c.ord), fat: arr(c.fat) })),
      precedenti: { fat: arr(prec.fat), cli: interi(prec.cli), ord: interi(prec.ord) },
      nuoviRitorno: { nuoviFat: arr(nuoviFat), ritFat: arr(ritFat),
                      nuoviCli: interi(nuoviCli), ritCli: interi(ritCli),
                      nuoviOrd: interi(nuoviOrd), ritOrd: interi(ritOrd) }
    });
  } catch (e) {
    // niente 502: la scheda deve poter dire "live non disponibile" invece di sparire
    res.status(200).json({ error: String((e && e.message) || e) });
  }
}
