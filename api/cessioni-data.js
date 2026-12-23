// Vercel Serverless Function — /api/cessioni-data
// Il mese in cui contare una cessione, quando quello del foglio non e' quello giusto.
//   GET  -> { date: { chiave: "AAAA-MM-GG" } }
//   POST { k, data } -> cambia UNA riga (data vuota = torna al foglio) e restituisce la mappa
//
// Perche' esiste. Il foglio resta la fonte di QUALI vendite sono cessioni, ma la sua data a
// volte e' quella dell'accordo e non quella in cui il soldo e' entrato: in Salesforce la stessa
// trattativa risulta chiusa in un altro mese. Siccome da qui si SOTTRAE dal fatturato, il mese
// sbagliato sfonda un mese gia' pubblicato e ne lascia gonfio un altro. Finche' nel foglio non
// c'e' una colonna "data di chiusura", la correzione si fa qui.
//
// Perche' qui e non nel codice. La chiave contiene il nome del cliente, e questo repo e'
// pubblico: nel codice non ci va, come per /api/cessioni-bu. Stesso blob privato, stesso
// schema di scrittura una riga alla volta con ifMatch, per non cancellare il lavoro di chi ha
// la pagina aperta da un'ora.
//
// L'accesso e' gia' filtrato dalla Password Protection del deployment: qui non c'e' altra authz.
import { put, get, head, BlobNotFoundError, BlobPreconditionFailedError } from '@vercel/blob';

const PATH = 'cessioni/date.json';
const TOKEN = process.env.BLOB_READ_WRITE_TOKEN;
const TENTATIVI = 6;
const ISO = /^\d{4}-\d{2}-\d{2}$/;

/* Una data che non esiste (31/02) passerebbe il controllo con la sola forma: la si rifa'
   leggere a Date e si confronta, cosi' quello che entra nell'archivio e' sempre un giorno
   vero. Un mese inventato sposterebbe i soldi in un mese inventato. */
function dataValida(s) {
  if (!ISO.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/* L'etag si prende PRIMA del contenuto: se qualcuno scrive fra le due letture, l'etag e' gia'
   vecchio e la scrittura viene rifiutata. Nell'ordine inverso passerebbe, cancellandola. */
async function leggi() {
  let etag = null;
  try { etag = (await head(PATH, { token: TOKEN })).etag; }
  catch (e) { if (e instanceof BlobNotFoundError) return { date: {}, etag: null }; throw e; }
  const g = await get(PATH, { token: TOKEN, access: 'private', useCache: false });
  if (!g || g.statusCode !== 200 || !g.stream) throw new Error('lettura non riuscita');
  // un JSON rotto deve dare errore: trattarlo come vuoto farebbe riscrivere tutto da zero
  const date = JSON.parse(await new Response(g.stream).text());
  if (!date || typeof date !== 'object' || Array.isArray(date)) throw new Error('archivio in formato inatteso');
  return { date, etag };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!TOKEN) { res.status(500).json({ error: 'BLOB_READ_WRITE_TOKEN mancante' }); return; }
  try {
    if (req.method === 'GET') {
      res.status(200).json({ date: (await leggi()).date });
      return;
    }
    if (req.method === 'POST') {
      let body = req.body;
      if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = null; } }
      const k = body && body.k, v = body && body.data;
      if (typeof k !== 'string' || !k.trim() || k.length > 400 || k === '__proto__') {
        res.status(400).json({ error: 'riga non valida' }); return;
      }
      if (v !== '' && !dataValida(v)) { res.status(400).json({ error: 'data non valida: serve AAAA-MM-GG' }); return; }
      for (let i = 0; i < TENTATIVI; i++) {
        const { date, etag } = await leggi();
        if (v) date[k] = v; else delete date[k];
        try {
          await put(PATH, JSON.stringify(date), {
            access: 'private', token: TOKEN, contentType: 'application/json',
            addRandomSuffix: false, cacheControlMaxAge: 0,
            ...(etag ? { allowOverwrite: true, ifMatch: etag } : { allowOverwrite: false })
          });
          res.status(200).json({ date });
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
