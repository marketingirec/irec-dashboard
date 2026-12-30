// Vercel Serverless Function — /api/costi-servizi
// Legge la tab "Costi servizi 2026" del budget 2027, pubblicata in CSV, e la restituisce
// gia' interpretata: un elenco di servizi con stato, ricorrenza, prossimo rinnovo e, per
// quelli a consumo, le ricariche lette dalle note.
//
// Passa da qui e non dal browser per i soliti due motivi: il CSV pubblicato di Google
// risponde con un redirect che il browser non puo' seguire fra domini, e cosi' il link
// resta in una variabile d'ambiente invece che scritto nel repo.
//
// Il link va pubblicato SOLO su quella tab, non sull'intero file: nelle altre c'e' il
// budget e la riconciliazione finance. E niente di tutto questo va copiato nel repo, che
// e' pubblico: qui dentro ci sono costi, numeri di fattura, codici di transazione e nomi
// di colleghi. Questa funzione e' l'unico punto da cui entrano.
const CSV_URL = process.env.COSTI_SERVIZI_CSV_URL || '';

const pulito = (s)=> String(s==null?'':s).replace(/\s+/g,' ').trim();
const norm   = (s)=> pulito(s).toLowerCase();

/* Importi all'italiana ("€ 1.976,40") o all'americana ("1,976.40"): si guarda quale
   separatore viene per ultimo. "-" e vuoto valgono null e non zero: un servizio senza
   importo non costa zero euro, semplicemente non sappiamo quanto costa, e sommarlo come
   zero farebbe sembrare il totale piu' preciso di quello che e'.
   Le parentesi sono il segno meno della contabilita': "(€ 2.200)" vale -2200. */
function euro(x){
  let s = pulito(x).replace(/[€\s ]/g,'');
  if(!s || s==='-' || /^n\.?d\.?$/i.test(s)) return null;
  let neg = false;
  if(/^\(.*\)$/.test(s)){ neg = true; s = s.slice(1,-1); }
  if(s.startsWith('-')){ neg = true; s = s.slice(1); }
  const iC = s.lastIndexOf(','), iP = s.lastIndexOf('.');
  let dec = -1;
  if(iC>=0 && iP>=0) dec = Math.max(iC,iP);
  else if(iC>=0 || iP>=0){
    const i = Math.max(iC,iP);
    if(s.length - i - 1 !== 3) dec = i;          // tre cifre dopo = migliaia, non decimali
  }
  let intero, frazione='';
  if(dec>=0){ intero = s.slice(0,dec); frazione = s.slice(dec+1); } else intero = s;
  const n = Number(intero.replace(/[.,]/g,'') + (frazione?('.'+frazione):''));
  if(!isFinite(n)) return null;
  return neg ? -n : n;
}

/* CSV con virgolette: Google mette fra virgolette ogni cella che contiene virgole o
   a capo, e le note di questo foglio ne sono piene. Un split(",") le spezzerebbe a meta'. */
function righeCsv(testo){
  const righe = []; let riga = []; let cella = ''; let dentro = false;
  const t = String(testo).replace(/\r\n/g,'\n').replace(/\r/g,'\n');
  for(let i=0;i<t.length;i++){
    const c = t[i];
    if(dentro){
      if(c === '"'){ if(t[i+1] === '"'){ cella += '"'; i++; } else dentro = false; }
      else cella += c;
    } else if(c === '"') dentro = true;
    else if(c === ','){ riga.push(cella); cella = ''; }
    else if(c === '\n'){ riga.push(cella); righe.push(riga); riga = []; cella = ''; }
    else cella += c;
  }
  if(cella.length || riga.length){ riga.push(cella); righe.push(riga); }
  return righe;
}

/* La prossima scadenza vera, quella che serve al calendario dei rinnovi. Per un servizio
   mensile conta il giorno ricorrente e non la data scritta nella nota, che e' quella
   dell'ultimo addebito e quindi gia' passata: Claude ha "prossimo addebito 11/12/2026",
   ma a gennaio la risposta giusta e' l'11 gennaio, non una data dell'anno scorso. */
function prossimaData(oggi, dataEsplicita, giorno, volteAnno){
  /* La data si compone a mano invece di passare da toISOString: quello converte in UTC, e
     l'Italia e' avanti di un'ora, quindi la mezzanotte del 5 diventava le 23 del 4 e tutte
     le scadenze uscivano con un giorno di anticipo. */
  const iso = (a,m,g)=> a+'-'+String(m+1).padStart(2,'0')+'-'+String(g).padStart(2,'0');
  const oggiIso = iso(oggi.getFullYear(), oggi.getMonth(), oggi.getDate());
  if(giorno){
    let a = oggi.getFullYear(), m = oggi.getMonth();
    if(giorno < oggi.getDate()){ m++; if(m>11){ m = 0; a++; } }
    /* Un giorno che in quel mese non esiste (il 31 a febbraio) scala all'ultimo giorno,
       invece di scivolare nel mese dopo come farebbe Date da solo. */
    const ultimo = new Date(a, m+1, 0).getDate();
    return iso(a, m, Math.min(giorno, ultimo));
  }
  if(dataEsplicita && dataEsplicita >= oggiIso) return dataEsplicita;
  /* Data esplicita gia' passata. Capita appena un rinnovo scavalca l'anno: Canva ha scritto
     "rinnovo 3 dic 2026", e il 30 dicembre quella riga spariva dai promemoria proprio mentre
     il rinnovo 2027 si avvicinava. Se la ricorrenza e' nota si avanza di un periodo alla
     volta finche' la data non e' futura: annuale +12 mesi, trimestrale +3, e cosi' via.
     Senza ricorrenza (i servizi a consumo) non si inventa niente e resta null. */
  if(dataEsplicita && volteAnno > 0){
    const passo = Math.max(1, Math.round(12 / volteAnno));
    let a = +dataEsplicita.slice(0,4), m = +dataEsplicita.slice(5,7) - 1;
    const g = +dataEsplicita.slice(8,10);
    for(let giri = 0; giri < 240; giri++){
      m += passo; a += Math.floor(m / 12); m = ((m % 12) + 12) % 12;
      const ultimo = new Date(a, m+1, 0).getDate();
      const cand = iso(a, m, Math.min(g, ultimo));
      if(cand >= oggiIso) return cand;
    }
  }
  return null;
}

/* Date all'italiana nel testo libero: "13/07", "19/11/2026", "09/02/2027".
   Senza anno si usa quello passato, perche' nelle note del 2026 "13/07" e' del 2026. */
function dateNel(testo, annoDefault){
  const out = [];
  const re = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/g;
  let m;
  while((m = re.exec(String(testo||'')))){
    const g = +m[1], ms = +m[2], a = m[3] ? +m[3] : annoDefault;
    if(g>=1 && g<=31 && ms>=1 && ms<=12) out.push(`${a}-${String(ms).padStart(2,'0')}-${String(g).padStart(2,'0')}`);
  }
  return out.filter((v,i,arr)=>arr.indexOf(v)===i).sort();
}

/* Il giorno fisso di un addebito mensile: "Mensile, il 5", "Mensile, l'11",
   "Mensile, fattura Shopify del 26". Serve a disegnare i pallini dei mesi futuri. */
function giornoMensile(testo){
  // "il 5", "l'11", "del 26", "intorno al 27": tutte e quattro le forme che usa il foglio
  const m = /\b(?:il|l'|del|al|a)\s*(\d{1,2})\b/i.exec(String(testo||''));
  if(!m) return null;
  const g = +m[1];
  return (g>=1 && g<=31) ? g : null;
}

const RICORRENZE = [
  [/mensil/i,        'mensile',    12],
  [/trimestral/i,    'trimestrale', 4],
  [/semestral/i,     'semestrale',  2],
  [/ogni 2 anni/i,   'biennale',    0.5],
  [/annual/i,        'annuale',     1],
  [/una tantum/i,    'una tantum',  0],
  [/a consumo/i,     'a consumo',   null],
  [/gratuit/i,       'gratuito',    0]
];
function ricorrenzaDi(testo){
  for(const [re, nome, volte] of RICORRENZE) if(re.test(testo||'')) return { nome, volte };
  return { nome: pulito(testo) || 'non indicata', volte: null };
}

function statoDi(s){
  const n = norm(s);
  if(/disattiv|dismess/.test(n)) return 'dismesso';
  if(/una tantum/.test(n))       return 'una tantum';
  if(/gratuit/.test(n))          return 'attivo gratuito';
  if(/attiv/.test(n))            return 'attivo';
  return pulito(s) || 'da verificare';
}

export default async function handler(req, res){
  if(!CSV_URL){
    res.status(500).json({ error:"Manca COSTI_SERVIZI_CSV_URL: pubblicare in CSV la sola tab 'Costi servizi 2026' e mettere il link fra le variabili d'ambiente su Vercel." });
    return;
  }
  try{
    const r = await fetch(CSV_URL, { redirect:'follow' });
    if(!r.ok) throw new Error('CSV non raggiungibile: HTTP '+r.status);
    const testo = await r.text();
    if(/^\s*<!doctype html/i.test(testo)) throw new Error("Il link non restituisce un CSV ma una pagina HTML: la tab non e' pubblicata, oppure il link e' quello di modifica.");

    const righe = righeCsv(testo);

    // L'intestazione del dettaglio e' la riga che comincia con "Servizio": sopra ci sono i
    // riepiloghi, che hanno un numero di colonne diverso. Cercarla invece di contare le
    // righe vuol dire che il foglio puo' crescere in testa senza rompere niente.
    let h = -1;
    for(let i=0;i<righe.length;i++) if(norm(righe[i][0])==='servizio' && righe[i].length>8){ h = i; break; }
    if(h<0) throw new Error("Non trovo la riga di intestazione del dettaglio (la cella 'Servizio').");

    const col = {};
    righe[h].forEach((c,i)=>{ col[norm(c)] = i; });
    const C = (...nomi)=>{ for(const n of nomi){ const k = Object.keys(col).find(x=>x.indexOf(n)===0); if(k!=null) return col[k]; } return -1; };
    const iServizio = C('servizio'), iStato27 = C('stato nel 2027'), iReparto = C('reparto'),
          iCateg = C('categoria'), iBrand = C('brand'), iCosa = C('a cosa serve'),
          iStato = C('stato'), iOwner = C('owner'), iCosto = C('costo'), iRic = C('ricorrenza'),
          iPrev26 = C('previsto 2026'), iEff26 = C('effettivo 2026'), iNote = C('note'),
          iPrev27 = C('previsione 2027'), iRinnovo = C('prossimo rinnovo'), iVerifica = C('verifica fatture');

    const servizi = [];
    let totaliFoglio = null;
    for(let i=h+1;i<righe.length;i++){
      const r0 = righe[i];
      const nome = pulito(r0[iServizio]);
      if(!nome) continue;
      if(norm(nome)==='totale'){                       // la riga dei totali del foglio
        totaliFoglio = { previsto2026: euro(r0[iPrev26]), effettivo2026: euro(r0[iEff26]), rinnovo2027: euro(r0[iPrev27]) };
        continue;
      }
      if(/^\d+\./.test(nome) || norm(nome).indexOf('controlli rispetto')===0) break;   // sezioni successive

      const ric = ricorrenzaDi(pulito(r0[iRic]));
      const stato = statoDi(r0[iStato27] || r0[iStato]);
      const note = pulito(r0[iNote]);
      const rinnovoTxt = pulito(r0[iRinnovo]);

      /* Le ricariche: per i servizi a consumo le date degli acquisti stanno dentro le note,
         scritte a mano insieme ai numeri di fattura. Si leggono da li' perche' una colonna
         dedicata non c'e'. E' una lettura del testo, non un dato strutturato: se qualcuno
         riscrive la nota con altre parole, le date si perdono senza rumore. La soluzione
         vera e' una colonna "ricariche" nel foglio - segnalato a Ileana. */
      const aConsumo = ric.nome==='a consumo' || /ricaric|pacchett|a soglia/i.test(pulito(r0[iRic])+' '+rinnovoTxt);
      const ricariche = aConsumo ? dateNel(note, 2026) : [];

      servizi.push({
        servizio: nome,
        stato,
        statoTesto: pulito(r0[iStato27]),
        reparto: pulito(r0[iReparto]) || 'non indicato',
        categoria: pulito(r0[iCateg]) || 'non indicata',
        brand: pulito(r0[iBrand]) || 'non indicato',
        cosaServe: pulito(r0[iCosa]),
        owner: pulito(r0[iOwner]),
        costo: euro(r0[iCosto]),
        ricorrenza: ric.nome,
        volteAnno: ric.volte,
        ricorrenzaTesto: pulito(r0[iRic]),
        previsto2026: euro(r0[iPrev26]),
        effettivo2026: euro(r0[iEff26]),
        rinnovo2027: euro(r0[iPrev27]),
        prossimoRinnovo: rinnovoTxt,
        dataRinnovo: (dateNel(rinnovoTxt, 2027)[0] || null),
        giornoMensile: ric.nome==='mensile' ? giornoMensile(rinnovoTxt) : null,
        manuale: /manuale|senza rinnovo automatico/i.test(rinnovoTxt+' '+note),
        prossimaData: (stato==='attivo') ? prossimaData(new Date(), (dateNel(rinnovoTxt,2027)[0]||null), ric.nome==='mensile' ? giornoMensile(rinnovoTxt) : null, ric.volte) : null,
        aConsumo,
        ricariche,
        note,
        verifica: pulito(r0[iVerifica])
      });
    }

    const somma = (f)=> servizi.reduce((t,s)=> t + (f(s)||0), 0);
    const attivi = servizi.filter(s=> s.stato==='attivo' || s.stato==='attivo gratuito');
    const per = (campo)=>{
      const m = {};
      servizi.forEach(s=>{
        const k = s[campo];
        if(!m[k]) m[k] = { chiave:k, servizi:0, attivi:0, previsto2026:0, effettivo2026:0, rinnovo2027:0 };
        m[k].servizi++;
        if(s.stato==='attivo'||s.stato==='attivo gratuito') m[k].attivi++;
        m[k].previsto2026  += (s.previsto2026||0);
        m[k].effettivo2026 += (s.effettivo2026||0);
        m[k].rinnovo2027   += (s.rinnovo2027||0);
      });
      return Object.values(m).sort((a,b)=> b.rinnovo2027 - a.rinnovo2027);
    };

    res.setHeader('Cache-Control','s-maxage=600, stale-while-revalidate=1800');
    res.status(200).json({
      servizi,
      totali: {
        calcolati: { previsto2026: somma(s=>s.previsto2026), effettivo2026: somma(s=>s.effettivo2026), rinnovo2027: somma(s=>s.rinnovo2027) },
        /* Il totale scritto nel foglio e quello sommato riga per riga vengono dati tutti e
           due: se non coincidono c'e' una riga fuori posto, ed e' meglio vederlo. */
        foglio: totaliFoglio
      },
      conteggi: { servizi: servizi.length, attivi: attivi.length, dismessi: servizi.filter(s=>s.stato==='dismesso').length, unaTantum: servizi.filter(s=>s.stato==='una tantum').length },
      perReparto: per('reparto'),
      perBrand: per('brand'),
      perCategoria: per('categoria'),
      letto: new Date().toISOString().slice(0,10)
    });
  }catch(e){
    res.status(502).json({ error: String(e && e.message || e) });
  }
}
