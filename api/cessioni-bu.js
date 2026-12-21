// Vercel Serverless Function — /api/cessioni-bu
// A chi si imputa ogni cessione (IREC, RF o Entrambe): una scelta manuale, condivisa fra tutti.
// Sta in un JSON su Vercel Blob, nello stesso store privato delle modifiche del booklet.
//   GET  -> { bu: { chiave: "IREC"|"RF"|"Entrambe" } }
//   POST { k, bu } -> cambia UNA riga (bu vuota = toglie la scelta) e restituisce la mappa
// Al contrario di booklet-mods qui non si riscrive tutta la mappa dal browser: chi ha la pagina
// aperta da un'ora cancellerebbe le scelte fatte dagli altri nel frattempo. Si manda la singola
// riga, la fonde il server, e la scrittura passa solo se il file non e' cambiato nel mentre
// (ifMatch); altrimenti si rilegge e si riprova.
// La chiave contiene il nome del cliente: per questo sta nel blob privato e mai nel repo.
// L'accesso e' gia' filtrato dalla Password Protection del deployment: qui non c'e' altra authz.
import { put, get, head, BlobNotFoundError, BlobPreconditionFailedError } from '@vercel/blob';

const PATH = 'cessioni/business-unit.json';
const TOKEN = process.env.BLOB_READ_WRITE_TOKEN;
const VALORI = ['IREC', 'RF', 'Entrambe'];
const TENTATIVI = 6;

/* L'etag si prende PRIMA del contenuto: se qualcuno scrive fra le due letture, l'etag e' gia'
   vecchio e la scrittura viene rifiutata. Nell'ordine inverso passerebbe, cancellandola. */
async function leggi() {
  let etag = null;
  try { etag = (await head(PATH, { token: TOKEN })).etag; }
  catch (e) { if (e instanceof BlobNotFoundError) return { bu: {}, etag: null }; throw e; }
  const g = await get(PATH, { token: TOKEN, access: 'private', useCache: false });
  if (!g || g.statusCode !== 200 || !g.stream) throw new Error('lettura non riuscita');
  // un JSON rotto deve dare errore: trattarlo come vuoto farebbe riscrivere tutto da zero
  const bu = JSON.parse(await new Response(g.stream).text());
  if (!bu || typeof bu !== 'object' || Array.isArray(bu)) throw new Error('archivio in formato inatteso');
  return { bu, etag };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!TOKEN) { res.status(500).json({ error: 'BLOB_READ_WRITE_TOKEN mancante' }); return; }
  try {
    if (req.method === 'GET') {
      res.status(200).json({ bu: (await leggi()).bu });
      return;
    }
    if (req.method === 'POST') {
      let body = req.body;
      if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = null; } }
      const k = body && body.k, v = body && body.bu;
      if (typeof k !== 'string' || !k.trim() || k.length > 400 || k === '__proto__') {
        res.status(400).json({ error: 'riga non valida' }); return;
      }
      if (v !== '' && !VALORI.includes(v)) { res.status(400).json({ error: 'business unit non valida' }); return; }
      for (let i = 0; i < TENTATIVI; i++) {
        const { bu, etag } = await leggi();
        // soloSeVuota: serve al passaggio delle vecchie scelte locali, che non devono
        // sovrascrivere quelle gia' condivise
        if (body.soloSeVuota && Object.hasOwn(bu, k)) { res.status(200).json({ bu }); return; }
        if (v) bu[k] = v; else delete bu[k];
        try {
          await put(PATH, JSON.stringify(bu), {
            access: 'private', token: TOKEN, contentType: 'application/json',
            addRandomSuffix: false, cacheControlMaxAge: 0,
            ...(etag ? { allowOverwrite: true, ifMatch: etag } : { allowOverwrite: false })
          });
          res.status(200).json({ bu });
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
