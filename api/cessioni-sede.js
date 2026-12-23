// Vercel Serverless Function — /api/cessioni-sede
// In quale fatturato il soldo di una cessione e' davvero entrato.
//   GET  -> { sede: { chiave: "IREC"|"RF" } }
//   POST { k, sede } -> cambia UNA riga (sede vuota = torna al comportamento normale)
//
// Perche' non basta la business unit. "Di chi e' la cessione" e "dove il soldo e' entrato" sono
// due cose diverse, e per queste righe non coincidono: un wallet e' un prodotto di Rintraccio
// Facile, ma l'opportunity in Salesforce sta su record type IREC, quindi quei soldi sono dentro
// il Venduto di IREC e non dentro il fatturato di RF.
// Con una sola scelta ne usciva sempre una sbagliata: sottraendo da RF si toglievano soldi che
// RF non aveva mai incassato e si lasciava IREC gonfio di soldi non suoi. La sottrazione segue
// questa sede; l'etichetta nella tab Cessione resta la business unit scelta a mano.
//
// Perche' qui e non nel codice. La chiave contiene il nome del cliente e questo repo e'
// pubblico: stesso blob privato e stesso schema una-riga-alla-volta di /api/cessioni-bu.
// L'accesso e' gia' filtrato dalla Password Protection del deployment: qui non c'e' altra authz.
import { put, get, head, BlobNotFoundError, BlobPreconditionFailedError } from '@vercel/blob';

const PATH = 'cessioni/sede.json';
const TOKEN = process.env.BLOB_READ_WRITE_TOKEN;
const VALORI = ['IREC', 'RF'];
const TENTATIVI = 6;

/* L'etag si prende PRIMA del contenuto: se qualcuno scrive fra le due letture, l'etag e' gia'
   vecchio e la scrittura viene rifiutata. Nell'ordine inverso passerebbe, cancellandola. */
async function leggi() {
  let etag = null;
  try { etag = (await head(PATH, { token: TOKEN })).etag; }
  catch (e) { if (e instanceof BlobNotFoundError) return { sede: {}, etag: null }; throw e; }
  const g = await get(PATH, { token: TOKEN, access: 'private', useCache: false });
  if (!g || g.statusCode !== 200 || !g.stream) throw new Error('lettura non riuscita');
  // un JSON rotto deve dare errore: trattarlo come vuoto farebbe riscrivere tutto da zero
  const sede = JSON.parse(await new Response(g.stream).text());
  if (!sede || typeof sede !== 'object' || Array.isArray(sede)) throw new Error('archivio in formato inatteso');
  return { sede, etag };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!TOKEN) { res.status(500).json({ error: 'BLOB_READ_WRITE_TOKEN mancante' }); return; }
  try {
    if (req.method === 'GET') {
      res.status(200).json({ sede: (await leggi()).sede });
      return;
    }
    if (req.method === 'POST') {
      let body = req.body;
      if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = null; } }
      const k = body && body.k, v = body && body.sede;
      if (typeof k !== 'string' || !k.trim() || k.length > 400 || k === '__proto__') {
        res.status(400).json({ error: 'riga non valida' }); return;
      }
      if (v !== '' && !VALORI.includes(v)) { res.status(400).json({ error: 'sede non valida' }); return; }
      for (let i = 0; i < TENTATIVI; i++) {
        const { sede, etag } = await leggi();
        if (v) sede[k] = v; else delete sede[k];
        try {
          await put(PATH, JSON.stringify(sede), {
            access: 'private', token: TOKEN, contentType: 'application/json',
            addRandomSuffix: false, cacheControlMaxAge: 0,
            ...(etag ? { allowOverwrite: true, ifMatch: etag } : { allowOverwrite: false })
          });
          res.status(200).json({ sede });
          return;
        } catch (e) {
          const conflitto = e instanceof BlobPreconditionFailedError
            || (!etag && /already exists/i.test(String(e && e.message)));
          if (!conflitto) throw e;
          await new Promise(r => setTimeout(r, 60 + Math.random() * 200));
        }
      }
      res.status(409).json({ error: 'altri stanno salvando in questo momento, riprova' });
      return;
    }
    res.status(405).json({ error: 'metodo non supportato' });
  } catch (e) {
    res.status(502).json({ error: String((e && e.message) || e) });
  }
}
