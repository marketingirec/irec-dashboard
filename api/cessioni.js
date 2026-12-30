// Vercel Serverless Function — /api/cessioni
// Legge il "RESOCONTO CESSIONI LEAD", pubblicato sul web in CSV, e lo restituisce gia'
// interpretato. Passa da qui e non dal browser per gli stessi due motivi delle disdette: il
// CSV pubblicato di Google risponde con un redirect che il browser non puo' seguire fra
// domini, e cosi' il link resta in una variabile d'ambiente invece che scritto nel repo.
//
// Qui il secondo motivo pesa piu' che altrove: il resoconto contiene NOMI DI CLIENTI e note
// commerciali, e il repo irec-dashboard e' pubblico. Niente di tutto questo deve finire in un
// file del repo: ne' il link, ne' tantomeno una copia dei dati. Questa funzione e' l'unico
// punto in cui quei nomi entrano, e la dashboard che la chiama sta dietro alla protezione di
// Vercel. Se un giorno qualcuno pensasse di "mettere i dati nel repo per comodita'", e' questo
// il commento che dice di no.
const CSV_URL = process.env.CESSIONI_CSV_URL || '';

/* L'anno della richiesta. Serve da quando la dashboard mostra due anni: il client ricava il
   mese dalla data prendendo solo le due cifre del mese, quindi senza questo filtro una riga
   del 2026 finirebbe dentro i mesi del 2027 - e sarebbe un errore muto, perche' il numero
   che compare e' plausibile. Il foglio e' il resoconto di un anno solo: filtrare qui, dove
   si calcolano anche i totali, e' l'unico modo perche' totali e mesi raccontino la stessa
   cosa. Una riga senza data non si puo' attribuire a nessun anno: non entra in nessuno dei
   due, e viene contata a parte in senzaData, perche' sparire in silenzio e' peggio. */
const ANNO_DEF = Number(process.env.SF_YEAR || 2026);
function annoDi(req){
  const v = Number((req && req.query && req.query.anno) || ANNO_DEF);
  return (Number.isInteger(v) && v >= 2020 && v <= 2100) ? v : ANNO_DEF;
}

const norm = (s)=> String(s==null?'':s).replace(/\s+/g,' ').trim().toLowerCase();
const pulito = (s)=> String(s==null?'':s).replace(/\s+/g,' ').trim();

/* Importi: nel file sono scritti all'americana ("30,000.00 €", "600.00 €"), ma il foglio e'
   italiano e domani qualcuno potrebbe riscriverli all'italiana ("1.800,00"). Invece di
   scegliere una convenzione e sbagliare meta' delle righe il giorno che cambia, si guarda il
   separatore: con tutti e due, l'ULTIMO e' il decimale; con uno solo, e' separatore di
   migliaia quando ha esattamente tre cifre dopo, altrimenti e' decimale.
   "N.D." e le celle vuote valgono null, non zero: un importo che non si conosce non e' un
   importo di zero euro, e sommarlo come zero abbasserebbe le medie senza che si veda. */
function euro(x){
  const s = String(x==null?'':x).replace(/[€\s ]/g,'').trim();
  if(!s || /^n\.?d\.?$/i.test(s) || s==='-') return null;
  const iC = s.lastIndexOf(','), iP = s.lastIndexOf('.');
  let dec = -1;
  if(iC>=0 && iP>=0){
    dec = Math.max(iC, iP);
  }else if(iC>=0 || iP>=0){
    const i = Math.max(iC, iP);
    const volte = (s.match(iC>=0 ? /,/g : /\./g) || []).length;
    const dopo = s.length - i - 1;
    dec = (volte===1 && dopo!==3) ? i : -1;
  }
  const intero = (dec>=0 ? s.slice(0,dec) : s).replace(/[.,]/g,'');
  const frac   = dec>=0 ? s.slice(dec+1).replace(/[^\d]/g,'') : '';
  const v = Number(intero + (frac ? '.'+frac : ''));
  return Number.isFinite(v) ? v : null;
}
/* Date all'italiana, giorno per primo: "30/7/2026", "22/09/2026". Si restituisce ISO perche'
   il client ordina e raggruppa per mese, e "30/7" non si ordina. Una data assente (c'e' una
   riga che non ha ancora un'opportunita' creata) resta null e la riga vive lo stesso: e' una
   trattativa vera, solo senza data. */
function iso(x){
  const m = String(x==null?'':x).trim().match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if(!m) return null;
  const g = +m[1], me = +m[2];
  const a = m[3].length===2 ? 2000 + (+m[3]) : +m[3];
  const d = new Date(Date.UTC(a, me-1, g));
  if(isNaN(d) || d.getUTCMonth()!==me-1 || d.getUTCDate()!==g) return null;
  return d.toISOString().slice(0,10);
}
// CSV con virgolette: le note contengono virgole, a capo e virgolette doppiate
function righeCsv(testo){
  const out=[]; let riga=[], cella='', q=false;
  for(let i=0;i<testo.length;i++){
    const c=testo[i];
    if(q){ if(c==='"'){ if(testo[i+1]==='"'){cella+='"';i++;} else q=false; } else cella+=c; }
    else if(c==='"')q=true;
    else if(c===','){ riga.push(cella); cella=''; }
    else if(c==='\n'){ riga.push(cella); out.push(riga); riga=[]; cella=''; }
    else if(c!=='\r')cella+=c;
  }
  riga.push(cella); if(riga.length>1||riga[0]!=='')out.push(riga);
  return out;
}
/* Le colonne si cercano per intestazione, non per posizione: il foglio ha gia' due blocchi con
   la stessa intestazione ripetuta e una colonna che in uno dei due resta vuota, e basta che
   qualcuno ne infili un'altra perche' una lettura per indice cominci a riportare la colonna
   sbagliata senza che nessuno se ne accorga. */
const COL = [
  { k:'opp',      re:/^opportunit/ },
  { k:'cliente',  re:/^cliente/ },
  { k:'data',     re:/^data/ },
  { k:'stato',    re:/^stato attuale/ },
  { k:'importo',  re:/importo contratto/ },
  { k:'prodotti', re:/^prodotti acquistati/ },
  { k:'esito',    re:/^esito/ },
  { k:'note',     re:/^note/ }
];
/* ---------- la colonna "prodotti acquistati con cessioni" come cifre ----------
   Una trattativa puo' vendere roba di tutte e due le business unit nello stesso contratto
   ("Partner program 2000+wallet 1000"), e allora l'importo va spaccato. Le cifre stanno
   scritte li' dentro, in italiano, quindi si leggono - ma non si inventano: il risultato
   vale solo se la somma dei pezzi fa esattamente l'importo della riga. Se non torna, la
   riga esce dalla spaccatura e lo dice, invece di dividere i soldi a sentimento. */

const BU_PAROLE = [
  { bu:'RF',   re:/wallet|partner\s*program|prepagat/i },
  { bu:'IREC', re:/negoziazion/i }
];
const CONTA = { un:1, uno:1, una:1, due:2, tre:3, quattro:4, cinque:5, sei:6, sette:7, otto:8, nove:9, dieci:10 };

function numeri(t){
  /* 2.000 e 2000 sono lo stesso numero; 180 l'una e 140EUR pure. Il punto separa le
     migliaia solo se segue un gruppo di tre cifre, se no e' un decimale all'inglese. */
  const out = [];
  const re = /\d[\d.,]*/g; let m;
  while((m = re.exec(t))){
    let g = m[0].replace(/[.,]$/,'');
    let v;
    if(/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(g))      v = parseFloat(g.replace(/\./g,'').replace(',','.'));
    else if(/^\d+,\d+$/.test(g))                  v = parseFloat(g.replace(',','.'));
    else                                          v = parseFloat(g.replace(/[.,]/g,''));
    if(isFinite(v)) out.push({ v, i:m.index, testo:g });
  }
  return out;
}

function buDi(t){
  for(const p of BU_PAROLE) if(p.re.test(t)) return p.bu;
  return null;
}

function pezzo(seg){
  /* Il prezzo e' l'ULTIMO numero del segmento: "Partner Program RF 2000", "da 140EUR",
     "a 180 l'una", "da 500EUR" finiscono tutti col prezzo. Il moltiplicatore, se c'e', apre
     il segmento: "2 wallet da 500", "due negoziazioni assistite a 180 l'una". */
  const t = seg.trim(); if(!t) return null;
  const nn = numeri(t); if(!nn.length) return null;
  const prezzo = nn[nn.length-1];
  let molt = 1;
  const capo = t.match(/^\s*(\d+|[a-z]+)/i);
  if(capo){
    const c = capo[1].toLowerCase();
    if(/^\d+$/.test(c)){ if(capo.index !== prezzo.i) molt = parseInt(c,10); }
    else if(CONTA[c] != null) molt = CONTA[c];
  }
  const eur = prezzo.v * molt;
  return { eur, bu: buDi(t), testo: t };
}

function spacca(testo, totale){
  const t = String(testo||'').trim();
  if(!t) return { pezzi:[], quadra:false, motivo:'colonna vuota' };
  const pezzi = t.split(/\s*\+\s*/).map(pezzo).filter(Boolean);
  if(!pezzi.length) return { pezzi:[], quadra:false, motivo:'nessuna cifra leggibile' };
  const somma = pezzi.reduce((a,p)=>a+p.eur,0);
  const ignoti = pezzi.filter(p=>!p.bu).map(p=>p.testo);
  if(totale == null)                       return { pezzi, quadra:false, motivo:'la riga non ha un importo' };
  if(Math.abs(somma-totale) > 0.5)         return { pezzi, quadra:false, motivo:'i pezzi fanno '+somma+' ma la riga dice '+totale };
  if(ignoti.length)                        return { pezzi, quadra:false, motivo:'prodotto non riconosciuto: '+ignoti.join('; ') };
  return { pezzi, quadra:true, motivo:null };
}

function intestazione(riga){
  const mp = {}; let presi = 0;
  (riga||[]).forEach((c,i)=>{
    const n = norm(c); if(!n) return;
    for(const col of COL){ if(mp[col.k]==null && col.re.test(n)){ mp[col.k]=i; presi++; break; } }
  });
  return (presi>=4 && mp.esito!=null) ? mp : null;
}
/* L'esito e' il campo che comanda, non "Stato attuale". Lo dice il foglio stesso: c'e' una
   riga ferma su "Attesa riscontri" il cui esito e' gia' "persa" perche' la nota del 17/12 dice
   "chiudo", e quattro righe "Rimandata 2027" il cui esito e' persa. Chi aggiorna scrive
   l'esito; lo stato resta indietro. Dove i due non vanno d'accordo la riga porta
   discorde:true e la pagina lo segnala, invece di scegliere in silenzio. */
const ESITI = { vinta:'vinta', vinto:'vinta', 'in pending':'pending', pending:'pending',
                'in attesa':'pending', attesa:'pending', persa:'persa', perso:'persa' };
function esitoDi(x){ const n = norm(x); return ESITI[n] || (n ? 'altro' : null); }
function statoDice(st){
  const n = norm(st);
  if(/^vinta|^chiusa vinta/.test(n)) return 'vinta';
  if(/^chiusa persa/.test(n)) return 'persa';
  return n ? 'pending' : null;
}

export default async function handler(req, res){
  res.setHeader('Access-Control-Allow-Origin','*');
  res.setHeader('Cache-Control','s-maxage=600, stale-while-revalidate=3600');
  if(req.method==='OPTIONS'){ res.status(204).end(); return; }
  if(!CSV_URL){
    /* Il messaggio dice cosa manca ADESSO, non la procedura dall'inizio: il primo testo
       elencava anche la conversione del file, che era gia' stata fatta, e si leggeva come
       "non hai fatto niente" quando mancava solo l'ultimo passaggio. */
    res.status(503).json({ error:'CESSIONI_CSV_URL non e\' fra le variabili d\'ambiente di Vercel.', manca:'env' });
    return;
  }
  try{
    const r = await fetch(CSV_URL, { redirect:'follow', headers:{ 'User-Agent':'irec-dashboard' } });
    if(!r.ok) throw new Error('HTTP '+r.status);
    const testo = await r.text();
    if(/^\s*</.test(testo)) throw new Error('il link non restituisce un CSV: controllare che la pubblicazione sia in formato CSV e non la pagina del foglio');
    const righe = righeCsv(testo);

    /* Il foglio e' diviso in blocchi ("Da LEAD", "Da IREC") da righe che non sono dati: dicono
       da dove arriva la trattativa. Si tiene l'ultimo visto e lo si attacca a ogni riga, cosi'
       la provenienza resta anche quando in pagina le righe vengono ordinate o filtrate. */
    let cols = null, prov = '';
    const out = [];
    for(const riga of righe){
      const h = intestazione(riga);
      if(h){
        /* Nel secondo blocco ("Da IREC") l'intestazione dei prodotti e' vuota, ma la colonna e'
           la stessa del primo: se manca si eredita la posizione, purche' la cella sia davvero
           vuota e non un'altra colonna. Senza, i prodotti di quel blocco sparivano in silenzio. */
        if(h.prodotti==null && cols && cols.prodotti!=null && !norm(riga[cols.prodotti])) h.prodotti = cols.prodotti;
        cols = h; continue;
      }
      const prima = pulito(riga[0]);
      const soloPrima = prima && riga.slice(1).every(c=>!pulito(c));
      if(soloPrima && /^da\s+/i.test(prima)){ prov = prima.replace(/^da\s+/i,'').trim(); continue; }
      if(!cols) continue;
      const g = (k)=> cols[k]==null ? '' : pulito(riga[cols[k]]);
      const cliente = g('cliente'), opp = g('opp');
      if(!cliente && !opp) continue;                       // riga vuota di separazione
      const esito = esitoDi(g('esito'));
      const stato = g('stato');
      const atteso = statoDice(stato);
      out.push({
        prov, opp, cliente,
        data: iso(g('data')), dataTesto: g('data'),
        stato, esito,
        importo: euro(g('importo')),
        prodotti: g('prodotti'),
        spacco: spacca(g('prodotti'), euro(g('importo'))),
        note: g('note'),
        discorde: !!(esito && atteso && esito!==atteso)
      });
    }
    if(!out.length) throw new Error('nel CSV non si trova nessuna riga di trattativa: controllare che la pubblicazione sia sulla scheda giusta');

    /* I totali si calcolano qui e non nel client: la pagina ne mostra piu' d'uno (per esito,
       per mese) e due conti scritti in due posti diversi prima o poi divergono. */
    const anno = annoDi(req);
    const senzaData  = out.filter(x=> !x.data).length;
    const fuoriAnno  = out.filter(x=> x.data && x.data.slice(0,4) !== String(anno)).length;
    const righeAnno = out.filter(x=> x.data && x.data.slice(0,4) === String(anno));

    const tot = { vinta:{n:0,eur:0}, pending:{n:0,eur:0}, persa:{n:0,eur:0}, altro:{n:0,eur:0} };
    righeAnno.forEach(x=>{ const t = tot[x.esito] || tot.altro; t.n++; if(x.importo!=null) t.eur += x.importo; });

    res.status(200).json({
      letto: new Date().toISOString().slice(0,10),
      anno, righe: righeAnno, tot, senzaData, fuoriAnno,
      senzaProdotto: righeAnno.filter(x=>!x.prodotti).length,
      discordi: righeAnno.filter(x=>x.discorde).length
    });
  }catch(e){
    res.status(502).json({ error:'resoconto cessioni non leggibile: '+(e && e.message || e) });
  }
}
