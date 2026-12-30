// Vercel Serverless Function — /api/dashboard
// Autentica a Salesforce (JWT Bearer, server-to-server), esegue le query SOQL
// e restituisce il JSON che alimenta la dashboard IREC. Nessuna credenziale
// nel client: tutto server-side, con le env var impostate su Vercel.
import crypto from 'crypto';
import { getAdSpend, getAdPrevisione, getAdSpendIncassi, getAdSpendCessione } from '../lib/adspend.js';

const LOGIN_URL  = process.env.SF_LOGIN_URL || 'https://login.salesforce.com';
const CLIENT_ID  = process.env.SF_CLIENT_ID;
const USERNAME   = process.env.SF_USERNAME;
const PRIVATE_KEY = (process.env.SF_PRIVATE_KEY || '').replace(/\\n/g, '\n');
/* L'anno non e' piu' fisso per tutto il deployment: arriva con la richiesta (?anno=2027),
   cosi' il 2026 si continua ad aggiornare mentre il 2027 cammina, senza ripubblicare niente.
   SF_YEAR resta il default per chi chiama senza parametro.
   Come ci arriva nelle query: le basi (LB, OB, MB) e le query dei builder scrivono il
   segnaposto @@ANNO@@ invece della cifra, e soql() - l'unico punto da cui esce una query -
   lo sostituisce con l'anno di QUESTA richiesta. Cosi' non ci sono ventuno punti da tenere
   allineati a mano: o il segnaposto c'e' e viene sostituito, o non c'e' e la query non
   parla di anni. Il rischio vero di questo giro era un punto dimenticato che continua a
   chiedere il 2026 senza dare errore, e per costruzione qui non puo' succedere. */
const ANNO_DEF = Number(process.env.SF_YEAR || 2026);
const ANNO_MIN = 2020, ANNO_MAX = 2100;
const ANNO = '@@ANNO@@';
function annoDi(req){
  const v = Number((req && req.query && req.query.anno) || ANNO_DEF);
  return (Number.isInteger(v) && v>=ANNO_MIN && v<=ANNO_MAX) ? v : ANNO_DEF;
}
const API_V = 'v60.0';

/* ---------- WHERE clauses (identiche alla dashboard) ---------- */
/* I lead si contano tutti, anche quelli senza utm_source. Il filtro c'era e teneva fuori
   chi non arriva da un link tracciato: innocuo sui canali paid, dove l'utm c'e' sempre,
   ma devastante sul NO PAID, dove quasi nessuno ce l'ha. Il denominatore spariva e il
   numeratore no, cosi' la % MQL del NO PAID usciva sopra il 100% (Ottobre: 10 lead
   contati su 70 veri, con 49 MQL). */
/* Riconoscere un contatto di Incassi Intelligenti: la dicitura nella sorgente dichiarata o in
   uno dei parametri utm del link, in quattro grafie. Serve in due posti opposti: per tenere
   dentro la vista Incassi e per tenere fuori il funnel IREC, che e' un altro prodotto e non
   deve vedersi gonfiare i lead da una campagna che non e' sua. */
const II_CAMPI = ['LeadSource','utm_source__c','utm_medium__c','utm_campaign__c','utm_content__c'];
const II_PAT   = ['%incassi intelligenti%','%incassi-intelligenti%','%incassi_intelligenti%','%incassiintelligenti%'];
const II_W = '(' + II_CAMPI.map(c => II_PAT.map(p => `${c} LIKE '${p}'`).join(' OR ')).join(' OR ') + ')';
/* L'esclusione va scritta campo per campo, non come NOT sull'intera parentesi: in SOQL un
   "NOT ... LIKE" non restituisce i record che hanno quel campo vuoto, e con un NOT globale si
   perderebbero tutti i lead a cui manca anche solo un utm, cioe' quasi tutti. Qui ogni campo
   dice "o sei vuoto, o non contieni la dicitura", e il record resta dentro IREC solo se questo
   vale per tutti e cinque. */
const NON_II = ' AND ' + II_CAMPI.map(c =>
  `(${c}=null OR (` + II_PAT.map(p => `(NOT ${c} LIKE '${p}')`).join(' AND ') + '))'
).join(' AND ');

/* Non basta guardare la provenienza: un'opportunity puo' vendere Incassi Intelligenti anche
   quando il contatto non e' arrivato da una campagna di Incassi (un cliente gia' nostro, un
   partner, il passaparola). Si vede dalle righe prodotto, e quelle opportunity NON sono di
   IREC: nel 2026 sono nove, tutte sotto il RecordType IREC, e stavano in IREC solo perche' il
   filtro per utm non le intercetta (verificato il 2/12/2026: zero di loro passa il filtro per
   provenienza, quindi questa regola non duplica nulla).
   Il discriminante e' la Family del prodotto, 'IREC / Incassi Intelligenti', che oggi raccoglie
   tutti e tre i prodotti (Entry, Value, Premium) e nient'altro - meglio del nome, che prenderebbe
   anche un prodotto battezzato male. La clausola vale solo sulle Opportunity: i Lead non hanno
   righe prodotto, per loro resta la sola provenienza (NON_II). */
const II_FAMILY   = 'IREC / Incassi Intelligenti';
const II_PROD_SUB = `(SELECT OpportunityId FROM OpportunityLineItem WHERE Product2.Family='${II_FAMILY}')`;
const II_PROD_IN  = `Id IN ${II_PROD_SUB}`;        // per tenerle DENTRO Incassi
const NON_II_PROD = ` AND Id NOT IN ${II_PROD_SUB}`;  // per tenerle FUORI da IREC

/* Lead di prova, fuori da tutti i conteggi: "test" o "prova" come parola intera nel nome, "test"
   nell'azienda, o un indirizzo @example.com. Parola intera perche' Testa, Testai, Sumitestil sono
   clienti veri. "prova" nell'azienda non basta: nel campo azienda c'e' anche chi, cliente vero, scrive a caso.
   Vale dal 1 dicembre 2026: i mesi prima sono gia' stati comunicati e non si riscrivono da soli.
   Per estenderla basta spostare la data. */
const TEST_DAL = '2026-11-30T23:00:00Z';   // mezzanotte del 1/12 in Italia
const parola = (campo,p)=> [`${p} %`,`% ${p}`,`% ${p} %`].map(x=>`${campo} LIKE '${x}'`).join(' OR ');
const NO_TEST = ` AND (Data_Compilazione_Questionario__c<${TEST_DAL} OR (NOT (${parola('Name','test')} OR ${parola('Name','prova')} OR Company LIKE 'test' OR ${parola('Company','test')} OR Email LIKE '%@example.com')))`;

const LB = "RecordType.DeveloperName='IREC' AND CALENDAR_YEAR(Data_Compilazione_Questionario__c)=" + ANNO + NON_II + NO_TEST;
const OB = "RecordType.DeveloperName='IREC' AND CALENDAR_YEAR(CloseDate)=" + ANNO + NON_II + NON_II_PROD;
const NP = "'NON IN TARGET PER MANCANZA DOCUMENTAZIONE','NON IN TARGET PER TRADING ONLINE','NON IN TARGET - VITTIMA DI TRUFFA','NON IN TARGET CERCA CESSIONE DEL CREDITO','NON IN TARGET CERCA ASSICURAZIONE DEL CREDITO','NON IN TARGET CERCA RECUPERO CREDITI FISCALI','NON HA CREDITI DA RECUPERARE/ VUOLE SOLO INFO','HA GIÀ RISOLTO / LO HANNO PAGATO','NON GENERA INSOLUTI'";
const NT = "'VUOLE COLLABORARE CON NOI','NON IN TARGET PER MANCANZA DOCUMENTAZIONE','NON IN TARGET PER AZIONE LEGALE IN CORSO','NON IN TARGET PER TRADING ONLINE','NON IN TARGET - VITTIMA DI TRUFFA','NON IN TARGET CERCA CESSIONE DEL CREDITO','NON IN TARGET CERCA ASSICURAZIONE DEL CREDITO','NON IN TARGET CERCA RECUPERO CREDITI FISCALI','NON IN TARGET PER FALLIMENTO/LIQUIDAZIONE/CONCORDATO','NON IN TARGET CERCA FINANZIAMENTO PERSONALE','NON IN TARGET CERCA FINANZIAMENTO AZIENDA','NON HA CREDITI DA RECUPERARE/ VUOLE SOLO INFO','NON GENERA INSOLUTI','HA GIÀ RISOLTO / LO HANNO PAGATO'";
const CM = "CALENDAR_MONTH(Data_Compilazione_Questionario__c)";
const CMC = "CALENDAR_MONTH(CloseDate)";
const DD = "DAY_ONLY(Data_Compilazione_Questionario__c)";
// Motivi Chiuso-Perso che contano comunque come SQL (preventivo/consulenza avvenuta).
const SQLSUB = "(ChiusoPerso_Substage__c='SPIEGATO ITER, NON INTERESSATO A IREC' OR ChiusoPerso_Substage__c LIKE 'NON VUOLE ANTICIPARE SPESE%' OR ChiusoPerso_Substage__c LIKE 'NON CI CONOSCE NON SI FIDA DI NOI%')";

// 8 voci del funnel: oggetto, where, extra, won(=count+sum)
const VW = [
  { o:'Lead', w:LB, extra:'' },
  { o:'Lead', w:LB, extra:" AND (Scartato_Substage__c NOT IN ("+NP+") OR Scartato_Substage__c=null) AND (Scartato_Substage_Answered__c!='NON IN TARGET - MARKETING' OR Scartato_Substage_Answered__c=null)" },
  { o:'Lead', w:LB, extra:" AND Data_Compilazione_Questionario__c!=null AND (Scartato_Substage_Answered__c!='NON IN TARGET - MARKETING' OR Scartato_Substage_Answered__c=null) AND (Scartato_Substage__c NOT IN ("+NT+") OR Scartato_Substage__c=null)" },
  { o:'Lead', w:LB, extra:" AND Data_Compilazione_Questionario__c!=null AND (Scartato_Substage_Answered__c!='NON IN TARGET - MARKETING' OR Scartato_Substage_Answered__c=null) AND (Scartato_Substage_Answered__c NOT IN ('DATI NON CORRETTI','NON HA MAI RISPOSTO') OR Scartato_Substage_Answered__c=null) AND (Scartato_Substage__c NOT IN ("+NT+") OR Scartato_Substage__c=null)" },
  { o:'Opp', w:OB, extra:" AND (LeadSource!='Reopen' OR LeadSource=null)" },                          // MQL senza Reopen
  { o:'Opp', w:OB, extra:" AND (LeadSource!='Reopen' OR LeadSource=null) AND (Amount!=null OR StageName='Trattativa' OR "+SQLSUB+")" }, // SQL: Amount valorizzato (anche 0) o Trattativa o Chiuso-Perso-motivo
  { o:'Opp', w:OB, extra:" AND (LeadSource!='Reopen' OR LeadSource=null) AND Amount!=null" },          // Trattative: Amount valorizzato (0,00 o >0)
  { o:'Opp', w:OB, extra:" AND (LeadSource!='Reopen' OR LeadSource=null) AND StageName IN ('Chiuso - Vinto','Chiuso - Pending')", won:true }
];
const monthGrp = (i)=>{ const g = VW[i].o==='Lead'?CM:CMC; const sel = VW[i].won?'COUNT(Id) c,SUM(Amount) a':'COUNT(Id) t'; const from = VW[i].o==='Lead'?'Lead':'Opportunity'; return `SELECT ${g} m,${sel} FROM ${from} WHERE ${VW[i].w}${VW[i].extra} GROUP BY ${g}`; };
/* La vista Sorgenti raggruppa per LeadSource (la sorgente dichiarata in Salesforce) oppure per
   utm_source (il parametro con cui il contatto e' arrivato): sono due letture diverse dello stesso
   funnel, non due dati diversi. Il campo e' presente su Lead e su Opportunity. */
const SRC_FIELD = { lead:'LeadSource', utm:'utm_source__c' };
const SRC_SEP   = '\u241F';   // separatore interno della chiave LeadSource+utm_source
const srcVuoto  = (by)=> by==='utm' ? 'utm non tracciato' : 'sorgente non trovata';
/* 'both' incrocia le due letture in una query sola: GROUP BY su entrambi i campi. Il client ne
   ricava le colonne annidate (LeadSource sopra, utm_source sotto). */
const srcGrp   = (i,m,by)=>{
  const campi = by==='both' ? 'LeadSource s,utm_source__c u' : (SRC_FIELD[by]||SRC_FIELD.lead)+' s';
  const grp   = by==='both' ? 'LeadSource, utm_source__c' : (SRC_FIELD[by]||SRC_FIELD.lead);
  const dcol = VW[i].o==='Lead'?'Data_Compilazione_Questionario__c':'CloseDate';
  const sel = VW[i].won?'COUNT(Id) c,SUM(Amount) a':'COUNT(Id) t';
  const from = VW[i].o==='Lead'?'Lead':'Opportunity';
  return `SELECT ${campi},${sel} FROM ${from} WHERE ${VW[i].w}${VW[i].extra} AND CALENDAR_MONTH(${dcol})=${m} GROUP BY ${grp}`;
};
/* ---------- Incassi Intelligenti: il terzo prodotto ----------
   Un lead o un'opportunity e' di Incassi Intelligenti quando "incassi intelligenti" compare
   nella sorgente dichiarata (LeadSource) o in uno dei parametri utm del link. Le grafie in
   giro sono piu' d'una - con lo spazio, col trattino, attaccate - percio' si cercano tutte;
   LIKE in SOQL non distingue maiuscole e minuscole, quindi basta la forma minuscola.
   Il RecordType qui NON si filtra, al contrario del funnel IREC: non e' accertato sotto quale
   record type vengano registrati questi contatti, e stringere su 'IREC' rischierebbe di
   restituire zero senza che si capisca perche'. La risposta porta con se' l'elenco delle
   sorgenti intercettate (fonti), cosi' si vede a colpo d'occhio se il filtro prende le cose
   giuste e se ne sta perdendo qualcuna.
   Le voci sono cinque e non otto: lead, MQL, SQL, Trattative, Chiuso-Vinto, cioe' le posizioni
   0,4,5,6,7 del funnel generale, con gli stessi identici criteri (si riusa VW[i].extra). */
/* Sulle Opportunity il filtro e' piu' largo che sui Lead: oltre alla provenienza vale il
   prodotto venduto. Un'opportunity che vende Incassi Intelligenti e' di Incassi anche se il
   contatto e' arrivato da altro - un cliente gia' nostro, un partner, il passaparola - e nel
   2026 sono nove, e otto si riconoscono solo cosi': la nona, quella del link ActiveCampaign,
   ha gia' 'incassi_intelligenti' in utm_campaign e passava di suo (per questo le grafie col
   trattino basso nei pattern non sono un dettaglio).
   E' un OR, quindi chi soddisfa tutte e due le condizioni resta contato una volta sola.
   Sui Lead la regola non esiste e non puo' esistere: un Lead non ha righe prodotto.
   Conseguenza da tenere a mente leggendo la tabella: queste opportunity non hanno un lead
   dentro i Lead totali di Incassi, percio' la "% sui lead" delle voci Opportunity e' calcolata
   su un denominatore che non le comprende. E' scritto anche nella pagina.
   Perche' un elenco di Id e non il semi-join: Salesforce rifiuta un "Id IN (SELECT ...)" dentro
   un OR ("Semi join sub-selects are only allowed at the top level WHERE expressions"), e qui
   serve proprio un OR. Gli Id si leggono percio' una volta sola per richiesta e si scrivono
   nella clausola. Sono nove nel 2026; il tetto di 500 tiene la query lontana dal limite di
   lunghezza di SOQL con larghissimo margine, e se un giorno lo si superasse si vedrebbe come
   una voce che smette di crescere, non come un errore muto. */
const II_PROD_MAX = 500;
const iiProdIds = ()=> `SELECT Id FROM Opportunity WHERE CALENDAR_YEAR(CloseDate)=${ANNO} AND ${II_PROD_IN} LIMIT ${II_PROD_MAX}`;
const iiWOpp = (ids)=> (ids && ids.length)
  ? `(${II_W} OR Id IN ('${ids.join("','")}'))`
  : `(${II_W})`;

const II_VOCI = [{ i:0, v:'Lead totali' },{ i:4, v:'MQL' },{ i:5, v:'SQL' },{ i:6, v:'Trattative' },{ i:7, v:'Chiuso vinto \u00b7 trial attivato con contratto' }];
/* Sulle voci "won" si chiede anche SUM(Amount): e' il venduto, e costa zero in piu' perche'
   viaggia nella stessa query del conteggio. Sulle altre voci non si chiede, non perche' non si
   possa, ma perche' sommare gli importi di una trattativa aperta sarebbe un venduto che non
   c'e' ancora. */
const iiGrp = (i, idsProd)=>{
  const lead = VW[i].o==='Lead';
  const g = lead?CM:CMC, from = lead?'Lead':'Opportunity';
  const anno = lead ? `CALENDAR_YEAR(Data_Compilazione_Questionario__c)=${ANNO}` : `CALENDAR_YEAR(CloseDate)=${ANNO}`;
  const sel = VW[i].won ? 'COUNT(Id) t,SUM(Amount) a' : 'COUNT(Id) t';
  return `SELECT ${g} m,${sel} FROM ${from} WHERE ${anno}${VW[i].extra} AND ${lead?II_W:iiWOpp(idsProd)} GROUP BY ${g}`;
};
/* Le sorgenti, mese per mese e non solo in totale sull'anno. Il totale secco era la sola cifra
   d'anno in una dashboard fatta tutta di mesi: chi leggeva 39 qui e 30 nella colonna di
   Novembre del funnel vedeva due numeri diversi per la stessa cosa e non aveva modo di capire
   che uno era l'anno e l'altro un mese. Con i mesi in riga il conto torna a vista. */
const iiFonti = ()=> `SELECT LeadSource s,${CM} m,COUNT(Id) t FROM Lead WHERE CALENDAR_YEAR(Data_Compilazione_Questionario__c)=${ANNO} AND ${II_W} GROUP BY LeadSource,${CM} LIMIT 200`;
/* Di cui, sui Lead totali: in che stato sta il lead adesso. "Nuovo" e' quello che nessuno ha
   ancora preso in mano, "Attivo - Working" quello che un operatore sta lavorando: insieme
   dicono quanta coda c'e' ancora aperta su quel mese. Gli altri stati del picklist
   (Chiuso - Scartato, Convertito, Scartato, Non Risponde) sono esiti, non coda, e non si
   mostrano - per questo i due "di cui" non arrivano al totale, ed e' voluto.
   Lo stato e' quello di oggi, non una fotografia del mese: un lead di ottobre che viene
   lavorato stasera domani non e' piu' Nuovo. Il mese a cui appartiene resta pero' quello
   della compilazione del questionario, come per i Lead totali sopra.
   Una query sola, raggruppata per mese e stato: gli stati sono sei in tutto, non vale la
   pena di una query per ognuno. */
const II_STATI = ['Nuovo', 'Attivo - Working'];

/* ---------- Cessione: non un prodotto a se', una lente ----------
   La cessione del credito si vende dentro IREC e dentro RF: la singola trattativa si imputa
   all'una o all'altra caso per caso, e la decisione la prende la manager, non questo file.
   Per questo la vista Cessione NON si toglie dal funnel IREC, al contrario di Incassi
   Intelligenti: togliendola si cambierebbero numeri IREC gia' pubblicati per un prodotto che
   a IREC appartiene davvero, almeno in parte. E' una lente sopra gli stessi lead, non un
   terzo binario. Conseguenza da tenere a mente: i lead di Cessione sono contati anche nel
   funnel IREC, e le due tabelle non vanno sommate.

   Un contatto e' di Cessione quando "cession" compare nella sorgente dichiarata o in uno dei
   quattro parametri utm del link. Una radice sola invece di un elenco di grafie: cosi' prende
   "cessione", "cessioni", "Cessione del credito", "rif-cessione", "cessione_credito" senza
   doverle prevedere una per una (LIKE in SOQL ignora maiuscole e minuscole).
   Il prezzo di questa larghezza e' che prende anche "concessione" e "concessionaria", che
   contengono la stessa radice. Non si stringe al buio: la risposta porta con se' l'elenco
   delle sorgenti e delle campagne intercettate, cosi' un falso positivo si vede in pagina
   invece di gonfiare un totale in silenzio. Se ne compare uno, si stringe allora, sapendo
   che cosa si sta escludendo. */
const CE_PAT = ['%cession%'];
const CE_W = '(' + II_CAMPI.map(c => CE_PAT.map(p => `${c} LIKE '${p}'`).join(' OR ')).join(' OR ') + ')';
/* Le stesse cinque voci di Incassi, cioe' le posizioni 0,4,5,6,7 del funnel generale con gli
   stessi identici criteri (si riusa VW[i].extra): lead, MQL, SQL, Trattative, Chiusi vinti.
   Sono quelle che ha chiesto Ileana, e sono le stesse con cui si leggono gli altri prodotti:
   un funnel che conta in modo suo non si puo' confrontare con niente. */
/* Quattro voci, non cinque: i CHIUSI VINTI NON ESCONO DA QUI. Salesforce, su questo prodotto,
   non e' la fonte: una cessione risulta chiusa quando Massimo la segna chiusa nel resoconto, e
   Salesforce resta indietro o non viene aggiornato affatto. Lo ha detto Ileana il 18/12/2026:
   "i chiusi vinti sono solo quelli che vedi nel file resoconto".
   Il conteggio di Salesforce si restituisce lo stesso, ma come vintiSf e non come voce del
   funnel: serve a misurare quanto le due fonti divergono, che e' un'informazione, mentre
   messo in tabella accanto alle altre si leggerebbe come il numero buono. */
/* Solo Lead totali da Salesforce. MQL, SQL e Trattative su questo prodotto li da' il
   resoconto commerciale, con la regola dell'opportunita' (non creata = MQL, creata = SQL):
   le voci di Salesforce contavano una popolazione diversa e, messe nella stessa colonna,
   producevano un funnel che cresceva invece di restringersi. Tolte anche le loro query:
   tre SOQL per dati che nessuno mostra sono tre SOQL di troppo a ogni caricamento. */
const CE_VOCI = [{ i:0, v:'Lead totali' }];
const CE_VINTI_SF = 7;
/* Niente regola sul prodotto venduto, al contrario di Incassi: li' esisteva un elenco di
   Id accertato, qui no. Quando la colonna "prodotti acquistati con cessioni" del resoconto
   sara' compilata, quella diventera' la fonte giusta per riconoscerli, e andra' aggiunta
   qui come OR. Finche' e' vuota, meglio una riga che manca di una inventata. */
const ceGrp = (i)=>{
  const lead = VW[i].o==='Lead';
  const g = lead?CM:CMC, from = lead?'Lead':'Opportunity';
  const anno = lead ? `CALENDAR_YEAR(Data_Compilazione_Questionario__c)=${ANNO}` : `CALENDAR_YEAR(CloseDate)=${ANNO}`;
  const sel = VW[i].won ? 'COUNT(Id) t,SUM(Amount) a' : 'COUNT(Id) t';
  return `SELECT ${g} m,${sel} FROM ${from} WHERE ${anno}${VW[i].extra} AND ${CE_W} GROUP BY ${g}`;
};
/* Le due letture che servono per controllare il filtro: da quali sorgenti dichiarate arrivano
   e dentro quali campagne la parola e' scritta. La seconda e' quella che conta davvero, perche'
   "cessione" sta quasi sempre nell'utm e quasi mai nel LeadSource. */
const ceFonti = ()=> `SELECT LeadSource s,${CM} m,COUNT(Id) t FROM Lead WHERE CALENDAR_YEAR(Data_Compilazione_Questionario__c)=${ANNO} AND ${CE_W} GROUP BY LeadSource,${CM} LIMIT 200`;
const ceCamp  = ()=> `SELECT utm_campaign__c s,COUNT(Id) t FROM Lead WHERE CALENDAR_YEAR(Data_Compilazione_Questionario__c)=${ANNO} AND ${CE_W} GROUP BY utm_campaign__c LIMIT 200`;
const iiStati = ()=> `SELECT ${CM} m,Status s,COUNT(Id) t FROM Lead WHERE CALENDAR_YEAR(Data_Compilazione_Questionario__c)=${ANNO} AND ${II_W} GROUP BY ${CM},Status`;

/* ---------- Incassi Intelligenti: le famiglie di campagna ----------
   Le campagne di Incassi Intelligenti sono di due famiglie: quelle che portano a una landing
   e chiedono i dati subito (lead gen) e quelle che regalano l'ebook in cambio del contatto
   (awareness). Si riconoscono dal nome: l'ebook e' un PDF e nel nome della campagna awareness
   c'e' scritto - "TOFU - Conversioni - Demand Gen - PDF Incassi Intelligenti - ABO - Interessi";
   la lead gen dice invece "Conversioni / Landing".
   Il nome NON sta sempre nello stesso campo: nella campagna awareness e' in utm_campaign__c,
   in quella lead gen in utm_medium__c (il tracciamento li ha invertiti). Si guardano percio'
   tutti e cinque i campi insieme, come fa gia' il filtro di Incassi Intelligenti: cosi' la
   regola regge anche se l'inversione viene corretta.
   Le famiglie sono quattro, non due. Oltre alle due di pubblicita' c'e' ActiveCampaign: il
   contatto che arriva dal link di una mail (utm_source=activecampaign) non e' una campagna
   pubblicitaria e non va contato ne' come lead gen ne' come awareness, ma e' un canale suo e
   merita una colonna, non il cassetto del resto. Tutto quello che non e' nessuna delle tre
   finisce in "Altri canali" e si vede: un nome nuovo che nessuna regola riconosce va li'
   dentro - visibile, da classificare - invece di essere messo in silenzio nella colonna
   sbagliata.
   L'ordine conta, e ActiveCampaign viene prima delle altre due: la mail si riconosce dalla
   sorgente, che e' il canale, mentre awareness e lead gen si riconoscono dal nome della
   campagna. Una mail che porta l'ebook ha "PDF" nel testo ma resta una mail, non un'inserzione
   awareness. Poi l'ebook, che e' il segno distintivo della awareness, e per ultima la lead gen. */
const II_CAMP_CAMPI = ['LeadSource','utm_source__c','utm_medium__c','utm_campaign__c','utm_content__c'];
const II_AWARE   = /\bpdf\b|e-?book|lead\s*magnet/i;
const II_LEADGEN = /landing|lead\s*gen|leadgen|lead\s*ads|leadads|instant\s*form|lead\s*form|modul[oi]/i;
/* Solo ActiveCampaign, in tutte le grafie che il tracciamento usa in giro: attaccato, con lo
   spazio, col trattino, con l'underscore. Niente "email" o "newsletter" in generale: la colonna
   si chiama ActiveCampaign e deve contenere quello, non un'altra mail qualsiasi che finirebbe
   sotto un'etichetta falsa. Un canale mail nuovo atterra in Altri canali, dove si vede. */
const II_EMAIL   = /active\s*[-_]?\s*campaign/i;
const II_TIPI = [
  { k:'leadgen', t:'Campagne lead gen' },
  { k:'aware',   t:'Campagne awareness' },
  { k:'email',   t:'ActiveCampaign' },
  { k:'altri',   t:'Altri canali' }
];
const iiTipoCamp = (r)=>{
  const testo = II_CAMP_CAMPI.map((_f,k)=>String(r['c'+k]||'')).join(' | ');
  if (II_EMAIL.test(testo))   return 'email';
  if (II_AWARE.test(testo))   return 'aware';
  if (II_LEADGEN.test(testo)) return 'leadgen';
  return 'altri';
};
/* Le stesse voci del funnel, ma raggruppate anche per i cinque campi della campagna. Le righe
   che tornano sono una manciata (le campagne sono tre), quindi si classifica qui invece di
   chiedere a Salesforce una query per famiglia. */
const iiGrpCamp = (i, idsProd)=>{
  const lead = VW[i].o==='Lead';
  const g = lead?CM:CMC, from = lead?'Lead':'Opportunity';
  const anno = lead ? `CALENDAR_YEAR(Data_Compilazione_Questionario__c)=${ANNO}` : `CALENDAR_YEAR(CloseDate)=${ANNO}`;
  const campi = II_CAMP_CAMPI.map((f,k)=>`${f} c${k}`).join(',');
  const sel = VW[i].won ? 'COUNT(Id) t,SUM(Amount) a' : 'COUNT(Id) t';
  return `SELECT ${g} m,${campi},${sel} FROM ${from} WHERE ${anno}${VW[i].extra} AND ${lead?II_W:iiWOpp(idsProd)} GROUP BY ${g},${II_CAMP_CAMPI.join(',')}`;
};
const iiGrpStatoCamp = ()=>{
  const campi = II_CAMP_CAMPI.map((f,k)=>`${f} c${k}`).join(',');
  return `SELECT ${CM} m,Status s,${campi},COUNT(Id) t FROM Lead WHERE CALENDAR_YEAR(Data_Compilazione_Questionario__c)=${ANNO} AND ${II_W} GROUP BY ${CM},Status,${II_CAMP_CAMPI.join(',')}`;
};
/* Da righe (mese, campi campagna, conteggio) a tre serie da dodici mesi, una per famiglia.
   I mesi futuri restano null, i mesi gia' passati senza righe vanno a zero: la differenza fra
   "non e' ancora successo" e "nessuno". */
/* L'elenco delle campagne vere dietro le colonne. Senza questo la vista dice "17 awareness
   e 12 lead gen" e bisogna fidarsi: con i nomi davanti si controlla che la riga sia finita nella
   famiglia giusta, e si vede subito se una campagna nuova e' atterrata in Altro.
   Il nome non sta in un campo fisso (il tracciamento ha invertito medium e campaign), quindi si
   prende il piu' lungo fra i quattro campi che possono contenerlo - i nomi delle campagne sono
   lunghi, "lal 6%" e "link" no - e si porta dietro tutti e cinque i valori per il tooltip, cosi'
   non si perde niente. utm_content e' la creativita', non la campagna: resta fuori dal nome. */
/* Le campagne vere dietro i Lead totali, coi loro nomi: servono come prova della
   classificazione, perche' sui numeri da soli non si vede se una campagna e' finita nella
   famiglia sbagliata. Si raggruppa sui primi quattro campi e non su utm_content, che porta
   la creativita' (Single Image 2, Video 2 - Elisa...): tenendolo nella chiave la stessa
   campagna comparirebbe spezzata in piu' righe. */
function iiElencoCamp(recs, curM){
  const CAMPI = II_CAMP_CAMPI.slice(0,4);
  const map = {};
  (recs||[]).forEach(r => {
    const val = CAMPI.map((_f,k)=>String(r['c'+k]||'').trim());
    const chiave = val.join(' \u241f ');
    if (!map[chiave]) {
      /* Il nome: il piu' lungo dei quattro campi, perche' il tracciamento non e' coerente —
         su una campagna il nome sta in utm_campaign, sull'altra in utm_medium. */
      const cand = val.filter(Boolean).sort((a,b)=>b.length-a.length);
      map[chiave] = {
        nome: cand[0] || '(nessun parametro)',
        dettaglio: CAMPI.map((f,k)=>f.replace('__c','') + ': ' + (val[k] || '\u2014')).join(' \u00b7 '),
        tipo: iiTipoCamp(r),
        mesi: new Array(12).fill(null),
        tot: 0
      };
    }
    const m = +r.m; if (!(m>=1 && m<=12)) return;
    const o = map[chiave];
    o.mesi[m-1] = (o.mesi[m-1] || 0) + (r.t == null ? 0 : +r.t);
    o.tot += (r.t == null ? 0 : +r.t);
  });
  return Object.keys(map).map(k=>map[k]).sort((a,b)=>b.tot-a.tot);
}
/* campo: 't' sono i conteggi, 'a' il valore venduto. E' la stessa somma sugli stessi gruppi,
   cambia solo la colonna che si somma. */
function iiPerTipo(recs, curM, filtro, campo){
  const c = campo || 't';
  const out = {};
  II_TIPI.forEach(x => { out[x.k] = new Array(12).fill(null); });
  (recs||[]).forEach(r => {
    if (filtro && !filtro(r)) return;
    const m = +r.m; if (!(m >= 1 && m <= 12)) return;
    const k = iiTipoCamp(r);
    out[k][m-1] = (out[k][m-1] || 0) + (r[c] == null ? 0 : +r[c]);
  });
  II_TIPI.forEach(x => { for (let m = 1; m <= curM && m <= 12; m++) if (out[x.k][m-1] == null) out[x.k][m-1] = 0; });
  return out;
}

/* Albero UTM: una riga per combinazione dei quattro parametri. Le voci Lead sono ancorate alla
   data di compilazione, quelle Opportunity alla CloseDate, come in tutte le altre viste. */
const UTM_LIV = ['LeadSource','utm_source__c','utm_medium__c','utm_campaign__c','utm_content__c'];
const utmGrp = (i,m)=>{
  const dcol = VW[i].o==='Lead'?'Data_Compilazione_Questionario__c':'CloseDate';
  // qui i lead senza utm non hanno posto: l'albero e' fatto dei parametri del link
  const soloTracciati = VW[i].o==='Lead' ? ' AND utm_source__c!=null' : '';
  const sel = VW[i].won?'COUNT(Id) c,SUM(Amount) a':'COUNT(Id) t';
  const from = VW[i].o==='Lead'?'Lead':'Opportunity';
  const campi = UTM_LIV.map((f,k)=>`${f} l${k}`).join(',');
  return `SELECT ${campi},${sel} FROM ${from} WHERE ${VW[i].w}${VW[i].extra}${soloTracciati} AND CALENDAR_MONTH(${dcol})=${m} GROUP BY ${UTM_LIV.join(', ')}`;
};
function buildUtm(recsByVoce){
  const map={};
  for(let i=0;i<8;i++){ (recsByVoce[i]||[]).forEach(r=>{
    const liv = UTM_LIV.map((_f,k)=> (r['l'+k]==null||r['l'+k]==='') ? '' : String(r['l'+k]));
    const k = liv.join(SRC_SEP);
    if(!map[k]) map[k]={ liv, v:[0,0,0,0,0,0,0,0,0] };
    const row=map[k].v;
    row[i]+= (r[VW[i].won?'c':'t']==null?0:+r[VW[i].won?'c':'t']);
    if(VW[i].won) row[8]+= (r.a==null?0:+r.a);
  }); }
  return Object.keys(map).map(k=>({ liv:map[k].liv, v:map[k].v }));
}
/* Motivazioni: la base NON e' quella del funnel (che vuole utm_source valorizzato) ma tutti i
   lead IREC dell'anno per data di compilazione, perche' la vista spiega dove si perdono, e i
   lead senza utm si perdono come gli altri. */
const MB = "RecordType.DeveloperName='IREC' AND CALENDAR_YEAR(Data_Compilazione_Questionario__c)=" + ANNO + NO_TEST;
const QM_TOT  = `SELECT ${CM} m,COUNT(Id) t,COUNT(Scartato_Substage__c) s FROM Lead WHERE ${MB} GROUP BY ${CM}`;
const QM_SUB  = `SELECT ${CM} m,Scartato_Substage__c k,COUNT(Id) t FROM Lead WHERE ${MB} AND Scartato_Substage__c!=null GROUP BY ${CM}, Scartato_Substage__c`;
const QM_MKT  = `SELECT ${CM} m,COUNT(Id) t FROM Lead WHERE ${MB} AND Scartato_Substage_Answered__c='NON IN TARGET - MARKETING' GROUP BY ${CM}`;
const QM_TIPO = `SELECT ${CM} m,Tipologia_Lead__c k,COUNT(Id) t FROM Lead WHERE ${MB} AND Tipologia_Lead__c!=null GROUP BY ${CM}, Tipologia_Lead__c`;
// le chiavi viaggiano senza accenti: il client le confronta con le sue, scritte in ASCII
const senzaAccenti = (x)=>String(x==null?'':x).replace(/[^\x00-\x7F]/g,'');
function serieMese(recs, campo, curM){
  const out=new Array(12).fill(null);
  for(let i=0;i<Math.min(12,curM);i++) out[i]=0;
  (recs||[]).forEach(r=>{ const m=+r.m; if(m>=1&&m<=12) out[m-1]=(out[m-1]||0)+(+(r[campo]||0)); });
  return out;
}
function buildMotiv(tot, sub, mkt, tipo, curM){
  const T=serieMese(tot,'t',curM), S=serieMese(tot,'s',curM);
  const nonScart=T.map((v,i)=> v==null?null:(v-(S[i]||0)));
  const perChiave=(recs)=>{ const o={}; (recs||[]).forEach(r=>{ const k=senzaAccenti(r.k); if(!o[k])o[k]=new Array(12).fill(0);
    const m=+r.m; if(m>=1&&m<=12)o[k][m-1]+=(+(r.t||0)); }); return o; };
  const tp=perChiave(tipo);
  return { tot:T, nonScart, sub:perChiave(sub), mkt:serieMese(mkt,'t',curM),
           tipo:{ priv:tp['Privati']||null, az:tp['Aziende']||null, lp:tp['Liberi professionisti']||null } };
}
const QD_TOT = `SELECT ${DD} d,COUNT(Id) t FROM Lead WHERE ${LB} GROUP BY ${DD} ORDER BY ${DD}`;
const QD_MQL = `SELECT CloseDate d,COUNT(Id) t FROM Opportunity WHERE ${OB} AND (LeadSource!='Reopen' OR LeadSource=null) GROUP BY CloseDate ORDER BY CloseDate`;
const QD_WON = `SELECT CloseDate d,COUNT(Id) c,SUM(Amount) a FROM Opportunity WHERE ${OB} AND StageName IN ('Chiuso - Vinto','Chiuso - Pending') GROUP BY CloseDate ORDER BY CloseDate`;

/* ---------- auth + query helpers ---------- */
const b64url = (b)=>Buffer.from(b).toString('base64').replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
async function getToken(){
  const head = b64url(JSON.stringify({ alg:'RS256', typ:'JWT' }));
  const pay  = b64url(JSON.stringify({ iss:CLIENT_ID, sub:USERNAME, aud:LOGIN_URL, exp:Math.floor(Date.now()/1000)+300 }));
  const input = head+'.'+pay;
  const s = crypto.createSign('RSA-SHA256'); s.update(input); s.end();
  const jwt = input+'.'+b64url(s.sign(PRIVATE_KEY));
  const r = await fetch(LOGIN_URL+'/services/oauth2/token', { method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded'}, body:new URLSearchParams({ grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion:jwt }) });
  const j = await r.json();
  if(!r.ok) throw new Error('Auth Salesforce fallita: '+(j.error_description||j.error||r.status));
  return { token:j.access_token, instance:j.instance_url };
}
async function soql(ctx, q){
  /* Qui il segnaposto diventa l'anno. ctx.anno e' quello della richiesta: se mancasse,
     meglio fermarsi che mandare una query con @@ANNO@@ dentro e vedersela rifiutare da
     Salesforce con un errore che non dice niente. */
  if(q.indexOf(ANNO)>=0){
    if(!ctx || !ctx.anno) throw new Error('anno della richiesta non impostato');
    q = q.split(ANNO).join(String(ctx.anno));
  }
  let url = ctx.instance+`/services/data/${API_V}/query?q=`+encodeURIComponent(q);
  let out = [];
  while(url){
    const r = await fetch(url, { headers:{ Authorization:'Bearer '+ctx.token } });
    const j = await r.json();
    if(!r.ok) throw new Error('SOQL: '+(Array.isArray(j)?j.map(e=>e.message).join('; '):JSON.stringify(j)));
    out = out.concat(j.records||[]);
    url = j.nextRecordsUrl ? ctx.instance+j.nextRecordsUrl : null;
  }
  return out;
}

/* ---------- builders ---------- */
const iso = (d)=>d.toISOString().slice(0,10);
function dayList(day0, n){ const a=[]; const base=new Date(day0+'T00:00:00Z'); for(let i=0;i<n;i++){ const d=new Date(base); d.setUTCDate(d.getUTCDate()+i); a.push(iso(d)); } return a; }
function buildMonthly(recs, key, curM){ const pr={}; recs.forEach(r=>{ pr[+r.m]= r[key]==null?0:+r[key]; }); const a=new Array(12).fill(null); for(let m=1;m<=12;m++){ a[m-1]= pr[m]!=null?pr[m]:(m<=curM?0:null); } return a; }
function buildDaily(recs, key, days){ const mp={}; recs.forEach(r=>{ mp[(r.d||'').slice(0,10)]= r[key]==null?0:+r[key]; }); return days.map(d=>mp[d]||0); }
function buildSrc(recsByVoce, by){
  const map={}; const ens=(k)=>{ if(!map[k]) map[k]=[0,0,0,0,0,0,0,0,0]; return map[k]; };
  for(let i=0;i<8;i++){ (recsByVoce[i]||[]).forEach(r=>{
    const s=(r.s==null||r.s==='')?srcVuoto(by==='both'?'lead':by):r.s;
    const k=by==='both' ? s+SRC_SEP+((r.u==null||r.u==='')?srcVuoto('utm'):r.u) : s;
    const row=ens(k); row[i]= r[VW[i].won?'c':'t']==null?0:+r[VW[i].won?'c':'t']; if(VW[i].won) row[8]= r.a==null?0:+r.a; }); }
  return Object.keys(map).map(k=>{ const p=k.split(SRC_SEP); return by==='both' ? { src:p[0], utm:p[1], v:map[k] } : { src:k, v:map[k] }; });
}

// Operatori Sales (funnel MQL..Chiuso-Vinto per Owner.Name) e TMK (pool Contattabili per Owner.Name x Status) —
// stessa logica client di index.html (opGrp/buildOpRows, tmkGrpAll/buildTmkRows), per la vista senza MCP (?view=operators / ?view=tmk).
const OP_VW = [4,5,6,7];
const opGrp = (vi,m)=>{ const won=(vi===7); const sel = won?'COUNT(Id) c,SUM(Amount) a':'COUNT(Id) t'; return `SELECT Owner.Name o,${sel} FROM Opportunity WHERE ${VW[vi].w}${VW[vi].extra} AND CALENDAR_MONTH(CloseDate)=${m} GROUP BY Owner.Name`; };
/* Dettaglio per stage dentro il perimetro Trattative, per le voci che il funnel a colonne non
   copre: valore delle trattative generate, trattative ancora aperte e trattative perse.
   "In pending" nel booklet sono le trattative ancora in corso, cioe' lo stage 'Trattativa':
   lo stage 'Chiuso - Pending' e' gia' conteggiato fra i vinti. */
const opStage = (m)=>`SELECT Owner.Name o, StageName s, COUNT(Id) t, SUM(Amount) a FROM Opportunity WHERE ${VW[6].w}${VW[6].extra} AND CALENDAR_MONTH(CloseDate)=${m} GROUP BY Owner.Name, StageName`;
function buildOpRows(recsByCol, stageRecs){ const map={}; const ens=(o)=>{ if(!map[o]) map[o]=[0,0,0,0,0,0,0,0,0]; return map[o]; }; OP_VW.forEach((vi,col)=>{ const won=(vi===7); (recsByCol[col]||[]).forEach(r=>{ const row=ens((r.o==null||r.o==='')?'operatore non trovato':r.o); row[col]= r[won?'c':'t']==null?0:+r[won?'c':'t']; if(won) row[4]= r.a==null?0:+r.a; }); });
  (stageRecs||[]).forEach(r=>{ const row=ens((r.o==null||r.o==='')?'operatore non trovato':r.o); const t=r.t==null?0:+r.t, a=r.a==null?0:+r.a;
    row[5]+=a;                                            // valore di tutte le trattative generate
    if(r.s==='Trattativa'){ row[6]+=t; row[7]+=a; }       // ancora aperte
    if(r.s==='Chiuso - Perso') row[8]+=t;                 // perse
  });
  return Object.keys(map).map(o=>({ op:o, v:map[o] })); }
const tmkGrpAll = (m)=>`SELECT Owner.Name o, Status s, COUNT(Id) t FROM Lead WHERE ${VW[3].w}${VW[3].extra} AND CALENDAR_MONTH(Data_Compilazione_Questionario__c)=${m} GROUP BY Owner.Name, Status`;
function buildTmkRows(recs){ const map={}; const ens=(o)=>{ if(!map[o]) map[o]=[0,0,0,0]; return map[o]; }; (recs||[]).forEach(r=>{ const op=(r.o==null||r.o==='')?'operatore non trovato':r.o; const row=ens(op), t=(r.t==null?0:+r.t), s=r.s; row[0]+=t; if(s==='Nuovo') row[1]+=t; else if(s==='Attivo - Working') row[2]+=t; else if(s==='Convertito') row[3]+=t; }); return Object.keys(map).map(o=>({ op:o, v:map[o] })); }

/* ---------- Agente vocale Layla (?view=layla) ----------
   Ogni tentativo di chiamata lascia in Salesforce un Task "Chiamata Sofia" (il nome dell'agente
   fino al 21/12/2026, l'oggetto e' rimasto quello). Il Task non porta l'esito: quello si ricava
   dal lead, cioe' da stato, opportunity generata e ultima nota dell'agente.
   Cluster: prima di chiamare un lead NUOVO l'agente se lo intesta (Owner = "Marketing Irec");
   gli irrintracciabili restano al telemarketer. Conta l'owner al momento della PRIMA chiamata,
   letto dallo storico, cosi' una riassegnazione successiva non sposta il lead di cluster. */
const LY_DAL = '2026-12-10T00:00:00Z';                       // inizio del pilota
/* Il pilota e' partito il 10/12/2026 e da li' in poi la vista pescava tutto, senza
   guardare l'anno scelto in alto: sulla tab 2027 comparivano anche le chiamate di
   dicembre 2026, mescolate alle altre, e il filtro "Periodo: tutto" voleva dire
   davvero tutto. L'anno della dashboard deve essere il primo filtro, prima di
   qualunque altro. Il test A/B Layla vs Natascia resta fuori da questa regola: e' un
   esperimento a finestra fissa partito il 22/12, e tagliarlo a Capodanno lo falserebbe. */
function lyFinestra(anno){
  const da = (anno + '-01-01T00:00:00Z') > LY_DAL ? (anno + '-01-01T00:00:00Z') : LY_DAL;
  return { da, a: (Number(anno) + 1) + '-01-01T00:00:00Z' };
}
const LY_OGG = "'Chiamata Sofia','Chiamata Layla'";
const LY_OWNER = 'Marketing Irec';
const LY_TEST = /(^|[^a-z])(test|prova)([^a-z]|$)/i;         // lead di prova, fuori dai conti
const LY_MUTA = /mai parlato|linea muta|nessuna chiamata|segreteria telefonica|centralino/i;
async function lyIn(ctx, ids, q){
  const out=[];
  for(let i=0;i<ids.length;i+=150){
    const chunk = ids.slice(i,i+150).map(x=>`'${x}'`).join(',');
    out.push(...await soql(ctx, q(chunk)));
  }
  return out;
}
/* La nota tiene solo l'ultimo tentativo: chi ha parlato e poi non ha piu' risposto risulta muto.
   Per questo "ha risposto" e' un minimo, e la pagina lo dice. */
function lyHaParlato(nota){
  const pezzi = String(nota||'').split(/(?=\[(?:Sofia|Layla) \d)/).filter(x=>/^\[(?:Sofia|Layla) \d/.test(x));
  if(!pezzi.length) return false;
  return !LY_MUTA.test(pezzi[pezzi.length-1].slice(0,200));
}
function lyOwnerAl(storia, t, attuale){
  let prima=null;
  for(const h of storia){ if(h.t<=t) prima=h.a; else return prima || h.da; }
  return prima || attuale;
}
async function laylaDati(ctx, perAnno){
  /* perAnno=true: solo le chiamate dell'anno chiesto. Lo passano le viste che stanno
     sotto la tendina dell'anno; non lo passa il test A/B, che ha una finestra sua. */
  const f = perAnno ? lyFinestra(ctx.anno) : { da: LY_DAL, a: null };
  const calls = await soql(ctx, `SELECT WhoId, CreatedDate FROM Task WHERE Subject IN (${LY_OGG}) AND CreatedDate>=${f.da}`
    + (f.a ? ` AND CreatedDate<${f.a}` : '')
    + ` AND WhoId!=null ORDER BY CreatedDate`);
  const who = [...new Set(calls.map(c=>c.WhoId))];
  const F = 'Id, Name, Company, CreatedDate, Data_Compilazione_Questionario__c, LeadSource, Status, Scartato_Substage__c, Owner.Name, Note_Primo_Contatto__c, ConvertedContactId, ConvertedOpportunityId, ConvertedOpportunity.StageName, ConvertedOpportunity.Amount, ConvertedOpportunity.CreatedDate, ConvertedOpportunity.CreatedBy.Name';
  // quando il lead si converte, Salesforce sposta le sue attivita' sul contatto
  const lead = await lyIn(ctx, who.filter(x=>x.startsWith('00Q')), c=>`SELECT ${F} FROM Lead WHERE Id IN (${c})`);
  const conv = await lyIn(ctx, who.filter(x=>x.startsWith('003')), c=>`SELECT ${F} FROM Lead WHERE ConvertedContactId IN (${c}) ORDER BY CreatedDate`);
  const per = {}; lead.forEach(l=>{ per[l.Id]=l; }); conv.forEach(l=>{ per[l.ConvertedContactId]=l; });
  const storie = {};
  const ids = [...new Set(Object.values(per).map(l=>l.Id))];
  (await lyIn(ctx, ids, c=>`SELECT LeadId, CreatedDate, OldValue, NewValue FROM LeadHistory WHERE Field='Owner' AND LeadId IN (${c}) ORDER BY CreatedDate`))
    .forEach(h=>{ if(/^005\w{12,15}$/.test(h.NewValue||'')) return;   // ogni cambio ha due righe: nome e id
      (storie[h.LeadId]=storie[h.LeadId]||[]).push({ t:Date.parse(h.CreatedDate), da:h.OldValue, a:h.NewValue }); });
  const map={}; let test=0, orfane=0;
  calls.forEach(c=>{ const l=per[c.WhoId]; if(!l){ orfane++; return; }
    (map[l.Id]=map[l.Id]||{ l, chiamate:[] }).chiamate.push(c.CreatedDate); });
  const righe=[];
  Object.values(map).forEach(({l,chiamate})=>{
    if(LY_TEST.test(l.Name||'')){ test++; return; }
    const t0 = Date.parse(chiamate[0]);
    const st = (storie[l.Id]||[]).sort((a,b)=>a.t-b.t);
    const nuovo = lyOwnerAl(st, t0, l.Owner && l.Owner.Name)===LY_OWNER;
    const o = l.ConvertedOpportunity;
    const app = !!(o && o.CreatedBy && o.CreatedBy.Name===LY_OWNER && Date.parse(o.CreatedDate)>=t0);
    const esito = app ? 'app' : l.Status==='Convertito' ? 'altri' : l.Status==='Chiuso - Scartato' ? 'scartato' : 'aperto';
    righe.push({ id:l.Id, nome:l.Name||'', az:l.Company||'', src:l.LeadSource||'', cl:nuovo?'nuovi':'irr', esito,
      nato:l.CreatedDate,                                  // serve per isolare la popolazione dell'A/B test
      risp: app || lyHaParlato(l.Note_Primo_Contatto__c),
      comp: String(l.Data_Compilazione_Questionario__c||'').slice(0,7),
      motivo: esito==='scartato' ? (l.Scartato_Substage__c||'') : '',
      opp: app ? { id:l.ConvertedOpportunityId, st:o.StageName||'', amt:o.Amount==null?null:+o.Amount } : null,
      chiamate });
  });
  return { dal:LY_DAL.slice(0,10), base:ctx.instance, test, orfane, righe };
}

/* ---------- Layla vs Natascia ----------
   Le telefonate dell'operatrice non sono in Salesforce, quindi il confronto si fa sui LEAD
   LAVORATI, che lo storico dello stato registra per entrambe:
   - nuovi: per l'operatrice il passaggio Nuovo -> Attivo - Working fatto da lei;
   - irrintracciabili: un lead gia' scartato che lei riapre. Lo storico non dice il motivo dello
     scarto di allora (riaprendo si cancella), percio' qui dentro ci sono scarti di ogni tipo.
   Due periodi: lo stesso di Layla (dalla sua prima chiamata in quel cluster) e quello prima.
   Escono solo totali, nessun nome di lead. */
const LN_OP = 'Natascia Panteca';
const LN_PRIMA = '2026-09-01T00:00:00Z';
/* ---------- Full Funnel Layla / Natascia ----------
   Le stesse otto voci del General (VW), quindi il totale DEVE coincidere col Real del Pivot.
   Ogni record sta in una colonna sola:
   - lead: di Layla se l'ha chiamato lei (salvo quelli poi convertiti da un operatore), altrimenti
     dell'intestatario;
   - opportunity: di chi l'ha creata, cioe' di chi ha fissato la consulenza.
   Ogni operatore ha la sua colonna, col nome che ha in Salesforce: nessun elenco da tenere qui.
   I mesi sono quelli del General: compilazione per i lead, CloseDate per le opportunity. */
async function laylaFunnelDati(ctx){
  const ly = await laylaDati(ctx, true);
  const ids = {
    lead: ly.righe.filter(r=>r.esito!=='altri').map(r=>r.id),
    opp:  ly.righe.filter(r=>r.opp).map(r=>r.opp.id),
  };
  // { nome operatore: [12 mesi] }; Layla ha una chiave sua, che non puo' essere il nome di un utente
  const LAYLA = '*layla', vuoto = ()=>({ [LAYLA]:Array(12).fill(0) });
  const piu = (o,chi,m,v)=>{ (o[chi]=o[chi]||Array(12).fill(0))[m]+=v; };
  const voci = VW.map(vuoto), venduto = vuoto();
  // i "di cui" del Pivot: stesse definizioni, ottenute aggiungendo un campo al raggruppamento
  const CAMPO = { 2:'Scartato_Substage_Answered__c', 3:'Status' };
  const QUALE = { 'DATI NON CORRETTI':'irD', 'NON HA MAI RISPOSTO':'irN', 'Nuovo':'nuovi', 'Attivo - Working':'aw' };
  const sotto = { nuovi:vuoto(), aw:vuoto(), irD:vuoto(), irN:vuoto() };
  const query = (i,filtro)=>{
    const lead = VW[i].o==='Lead', chi = lead?'Owner.Name':'CreatedBy.Name', g = lead?CM:CMC;
    const c = CAMPO[i];
    return `SELECT ${chi} chi,${g} m,${c?c+' f,':''}COUNT(Id) t${VW[i].won?',SUM(Amount) a':''} FROM ${lead?'Lead':'Opportunity'} WHERE ${VW[i].w}${VW[i].extra}${filtro} GROUP BY ${chi},${g}${c?','+c:''}`;
  };
  const pezzi = (a)=>{ const o=[]; for(let j=0;j<a.length;j+=100) o.push(a.slice(j,j+100)); return o; };
  const lavori = [];
  VW.forEach((v,i)=>{
    // prima il totale, per intestatario; poi i record di Layla si spostano da li' alla sua colonna
    lavori.push({ i, sposta:false, q:query(i,'') });
    pezzi(ids[v.o==='Lead'?'lead':'opp']).forEach(c=>
      lavori.push({ i, sposta:true, q:query(i,` AND Id IN (${c.map(x=>`'${x}'`).join(',')})`) }));
  });
  // pochi alla volta, per non aprire una trentina di richieste insieme verso Salesforce
  for(let j=0;j<lavori.length;j+=8){
    const ris = await Promise.all(lavori.slice(j,j+8).map(l=>soql(ctx,l.q)));
    ris.forEach((recs,n)=>{ const { i, sposta } = lavori[j+n];
      recs.forEach(r=>{ const m=(+r.m)-1; if(!(m>=0&&m<12)) return;
        const chi = r.chi||'Senza operatore', t=+r.t||0, a=+r.a||0;
        const metti = (o,v)=>{ if(!sposta) piu(o,chi,m,v); else { piu(o,chi,m,-v); piu(o,LAYLA,m,v); } };
        metti(voci[i],t);
        const s = CAMPO[i] && sotto[QUALE[r.f]];
        if(s) metti(s,t);
        if(VW[i].won) metti(venduto,a);
      }); });
  }
  // mese di compilazione dei lead che Layla ha portato a consulenza: spesso e' precedente
  const comp = ly.righe.filter(r=>r.opp).map(r=>r.comp);
  return { anno:ctx.anno, dal:ly.dal, voci, sotto, venduto, comp };
}
const LN_NO_CONTATTO = /^(IRRINTRACCIABILE|NUMERO INESISTENTE|BLOCCATO SPAM)/i;   // scarti senza aver parlato con nessuno
const lnFase = (st)=> /^Chiuso - (Vinto|Pending)/.test(st||'') ? 'vinte' : /^Chiuso/.test(st||'') ? 'perse' : 'aperte';
const lnVuoto = ()=>({ lead:0, risp:0, app:0, aperte:0, perse:0, vinte:0, lavorazione:0, scartati:0, altri:0 });
function lnSomma(t, x){
  t.lead++; if(x.risp) t.risp++;
  if(x.esito==='app'){ t.app++; t[lnFase(x.st)]++; }
  else t[{ aperto:'lavorazione', scartato:'scartati', altri:'altri' }[x.esito]]++;
  return t;
}
/* Quanti lead sono stati ASSEGNATI a ciascuna nel periodo, che e' una domanda diversa da
   quanti ne hanno lavorati. Il test manda un lead a testa a turno, quindi per sapere se e'
   bilanciato serve il numero in ingresso: i "lavorati" non lo dicono, perche' chi ha
   arretrato ne lavora anche di entrati prima e sembra che gliene arrivino di piu'.
   Si conta per owner attuale: Layla si intesta il lead come 'Marketing Irec', l'operatrice
   tiene i suoi. Un lead riassegnato dopo risulta a chi ce l'ha adesso - e' il limite di
   questo conteggio, ed e' scritto nella nota sotto la tabella. */
async function lnAssegnati(ctx, dal){
  const righe = await soql(ctx,
    `SELECT Owner.Name o, COUNT(Id) n FROM Lead WHERE RecordType.DeveloperName='IREC' `
    +`AND CreatedDate>=${dal}T00:00:00Z AND Owner.Name IN ('${LY_OWNER}','${LN_OP}') GROUP BY Owner.Name`);
  const out = { layla:0, op:0 };
  righe.forEach(r=>{ if(r.o===LY_OWNER) out.layla=r.n||0; else if(r.o===LN_OP) out.op=r.n||0; });
  return out;
}
async function laylaNatDati(ctx){
  const [ly, storia] = await Promise.all([ laylaDati(ctx), soql(ctx,
    `SELECT LeadId, CreatedDate, OldValue, NewValue, Lead.Name, Lead.Status, Lead.CreatedDate, Lead.Scartato_Substage__c, `
    +`Lead.ConvertedOpportunity.StageName, Lead.ConvertedOpportunity.CreatedDate, Lead.ConvertedOpportunity.CreatedBy.Name `
    +`FROM LeadHistory WHERE Field='Status' AND Lead.RecordType.DeveloperName='IREC' AND CreatedBy.Name='${LN_OP}' `
    +`AND CreatedDate>=${LN_PRIMA} ORDER BY CreatedDate`) ]);
  const chiamato = {}; ly.righe.forEach(r=>{ chiamato[r.id]=Date.parse(r.chiamate[0]); });
  const out = { prima:LN_PRIMA.slice(0,10) };
  for(const cl of ['nuovi','irr']){
    const righe = ly.righe.filter(r=>r.cl===cl);
    // da mezzanotte (UTC) del giorno della prima chiamata di Layla in questo cluster
    const dal = righe.length ? righe.map(r=>r.chiamate[0]).sort()[0].slice(0,10) : LY_DAL.slice(0,10);
    const t0 = Date.parse(dal+'T00:00:00Z');
    const g = { dal, layla:lnVuoto(), stesso:lnVuoto(), prima:lnVuoto(), gia:0 };
    /* Popolazione A/B: solo i lead ENTRATI dal giorno zero, cioe' quelli passati dallo split
       50/50. La vista normale conta i lead LAVORATI nel periodo, e li' dentro c'e' anche
       l'arretrato di chi ne aveva: due popolazioni diverse messe a confronto, che e' il
       motivo per cui 59 contro 105 sembrava uno sbilanciamento e non lo era. */
    if(cl==='nuovi') g.ab = { layla:lnVuoto(), stesso:lnVuoto() };
    righe.forEach(r=>{
      const x = { esito:r.esito, risp:r.risp, st:r.opp&&r.opp.st };
      lnSomma(g.layla, x);
      if(g.ab && r.nato && Date.parse(r.nato)>=t0) lnSomma(g.ab.layla, x);
    });
    const visti = { stesso:new Set(), prima:new Set() };
    storia.forEach(h=>{
      const ok = cl==='nuovi' ? (h.OldValue==='Nuovo' && h.NewValue==='Attivo - Working')
                              : (h.OldValue==='Chiuso - Scartato' && h.NewValue==='Attivo - Working');
      const l = h.Lead; if(!ok || !l || LY_TEST.test(l.Name||'')) return;
      const t = Date.parse(h.CreatedDate), k = t>=t0 ? 'stesso' : 'prima';
      if(visti[k].has(h.LeadId)) return; visti[k].add(h.LeadId);
      const tl = chiamato[h.LeadId];
      if(cl==='irr' && tl && tl<t){ g.gia++; return; }       // l'aveva gia' chiamato Layla: non e' un recupero dell'operatrice
      const o = l.ConvertedOpportunity;
      const app = !!(o && o.CreatedBy && o.CreatedBy.Name===LN_OP && Date.parse(o.CreatedDate)>=t-60000);
      const passato = !!(tl && tl>=t);                       // poi e' andato a Layla: per lei si era chiuso senza contatto
      const motivo = l.Scartato_Substage__c||'';
      const esito = passato ? 'scartato' : app ? 'app' : l.Status==='Convertito' ? 'altri' : l.Status==='Chiuso - Scartato' ? 'scartato' : 'aperto';
      const xx = { esito, st:o&&o.StageName, risp: esito==='app' || (esito==='scartato' && !passato && !!motivo && !LN_NO_CONTATTO.test(motivo)) };
      lnSomma(g[k], xx);
      if(g.ab && k==='stesso' && l.CreatedDate && Date.parse(l.CreatedDate)>=t0) lnSomma(g.ab.stesso, xx);
    });
    // solo sul cluster "nuovi": per gli irrintracciabili l'assegnazione in ingresso non vuol dire niente
    if(cl==='nuovi'){ try{ g.assegnati = await lnAssegnati(ctx, dal); }catch(e){ g.assegnati = null; } }
    out[cl]=g;
  }
  return out;
}

/* ---- Chiusi Vinti: split "di cui Nuovi" / "di cui Upsell" + breakdown sorgente/operatore ----
   Stessa regola del client (index.html, doRefreshUnified): un cliente e' NUOVO nel mese m se il suo
   PRIMO chiuso-vinto in assoluto cade in m (dedup per AccountId, esclusi i gia'-clienti di mesi/anni
   precedenti); tutto il resto - duplicati dello stesso mese + gia'-clienti ri-vinti - e' UPSELL.
   Per costruzione Nuovi + Upsell = Chiusi Vinti TOT (stessa WHERE della voce 7 del funnel).
   Il "Nuovo" e' attribuito (opzione B) alla sorgente/operatore del PRIMO contratto del cliente. */
const WONBASE = "RecordType.DeveloperName='IREC' AND StageName IN ('Chiuso - Vinto','Chiuso - Pending')";
async function wonSplit(ctx, curM){
  const nuovi=new Array(12).fill(null), upsell=new Array(12).fill(null), wonbrk={};
  for(let m=1;m<=curM;m++){ nuovi[m-1]=0; upsell[m-1]=0; }
  // tutte le opportunity vinte dell'anno (poche centinaia): mese, cliente, sorgente, operatore
  const det = await soql(ctx, `SELECT Id, AccountId, LeadSource, utm_source__c, Owner.Name, CloseDate FROM Opportunity WHERE ${VW[7].w}${VW[7].extra} ORDER BY CloseDate`);
  if(!det.length) return { nuovi, upsell, wonbrk, prodotti:{} };
  // primo chiuso-vinto IN ASSOLUTO di ciascun cliente (anche di anni precedenti):
  // se cade nel mese in esame, quel cliente e' un cliente netto nuovo. Una query ogni 200 account.
  const ids=[...new Set(det.map(r=>r.AccountId).filter(Boolean))], firstWon={};
  for(let i=0;i<ids.length;i+=200){
    const chunk=ids.slice(i,i+200).map(x=>`'${x}'`).join(',');
    const recs=await soql(ctx, `SELECT AccountId a, MIN(CloseDate) f FROM Opportunity WHERE ${WONBASE} AND AccountId IN (${chunk}) GROUP BY AccountId`);
    recs.forEach(r=>{ if(r.a) firstWon[r.a]=String(r.f||'').slice(0,10); });
  }
  /* Venduto per prodotto: il nome del prodotto sta nelle righe d'ordine dell'opportunity, non
     sull'opportunity. Una query ogni 200. Il totale per prodotto si divide poi fra acquisizione
     e upsell con la stessa regola dei clienti netti nuovi usata qui sotto. */
  const perOpp={};
  const opIds=det.map(r=>r.Id).filter(Boolean);
  for(let i=0;i<opIds.length;i+=200){
    const chunk=opIds.slice(i,i+200).map(x=>`'${x}'`).join(',');
    const recs=await soql(ctx, `SELECT OpportunityId o, Product2.Name p, SUM(TotalPrice) t FROM OpportunityLineItem WHERE OpportunityId IN (${chunk}) GROUP BY OpportunityId, Product2.Name`);
    recs.forEach(r=>{ if(!perOpp[r.o]) perOpp[r.o]=[]; perOpp[r.o].push({ p:r.p||'(senza prodotto)', t:r.t==null?0:+r.t }); });
  }
  const prodotti={};
  const segnaProdotti=(oppId, mi, isNew)=>{
    (perOpp[oppId]||[]).forEach(({p,t})=>{
      if(!prodotti[p]) prodotti[p]={ nuovi:new Array(12).fill(null), upsell:new Array(12).fill(null) };
      const serie=prodotti[p][isNew?'nuovi':'upsell'];
      serie[mi-1]=(serie[mi-1]||0)+t;
    });
  };

  const seen={};
  det.forEach(r=>{
    const d=String(r.CloseDate||'').slice(0,10), mi=+d.slice(5,7);
    if(!(mi>=1&&mi<=12)) return;
    const acc=r.AccountId, src=r.LeadSource||'(non tracciato)', op=(r.Owner&&r.Owner.Name)||'(nessuno)';
    const utm=r.utm_source__c||srcVuoto('utm');
    const par=src+SRC_SEP+utm;
    if(!wonbrk[mi]) wonbrk[mi]={ src:{}, op:{}, utm:{}, par:{} };
    const B=wonbrk[mi];
    if(!B.utm) B.utm={}; if(!B.par) B.par={};
    if(!B.src[src]) B.src[src]={tot:0,nuovi:0,ups:0};
    if(!B.op[op])   B.op[op]={tot:0,nuovi:0,ups:0};
    if(!B.utm[utm]) B.utm[utm]={tot:0,nuovi:0,ups:0};
    if(!B.par[par]) B.par[par]={tot:0,nuovi:0,ups:0};
    B.src[src].tot++; B.op[op].tot++; B.utm[utm].tot++; B.par[par].tot++;
    const isNew = !!acc && firstWon[acc] && firstWon[acc].slice(0,7)===d.slice(0,7) && !seen[acc];
    if(isNew){ seen[acc]=1; nuovi[mi-1]=(nuovi[mi-1]||0)+1; B.src[src].nuovi++; B.op[op].nuovi++; B.utm[utm].nuovi++; B.par[par].nuovi++; }
    else { upsell[mi-1]=(upsell[mi-1]||0)+1; B.src[src].ups++; B.op[op].ups++; B.utm[utm].ups++; B.par[par].ups++; }
    segnaProdotti(r.Id, mi, isNew);
  });
  return { nuovi, upsell, wonbrk, prodotti };
}

export default async function handler(req, res){
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
  if(req.method === 'OPTIONS'){ res.status(204).end(); return; }
  if(!CLIENT_ID || !USERNAME || !PRIVATE_KEY){ res.status(500).json({ error:'Config mancante: impostare SF_CLIENT_ID, SF_USERNAME, SF_PRIVATE_KEY su Vercel.' }); return; }
  try{
    const ctx = await getToken();
    ctx.anno = annoDi(req);
    const now = new Date();
    const curM = now.getUTCFullYear()===ctx.anno ? now.getUTCMonth()+1 : (now.getUTCFullYear()>ctx.anno?12:0);
    const day0 = ctx.anno+'-01-01';
    const today = iso(now);
    const n = Math.max(1, Math.round((new Date(today)-new Date(day0))/86400000)+1);
    const days = dayList(day0, n);

    // vista "sources" per un mese specifico (?view=sources&month=6)
    if((req.query.view||'')==='sources'){
      const m = Math.max(1, Math.min(12, Number(req.query.month)||curM));
      const by = (req.query.by==='utm'||req.query.by==='both') ? req.query.by : 'lead';
      const recsByVoce = [];
      for(let i=0;i<8;i++){ recsByVoce[i] = await soql(ctx, srcGrp(i,m,by)); }
      res.status(200).json({ month:m, year:ctx.anno, by, rows:buildSrc(recsByVoce, by) });
      return;
    }

    // vista "cessione" (?view=cessione): funnel a 5 voci della cessione del credito, mese per mese
    if((req.query.view||'')==='cessione'){
      const voci=[];
      for(const v of CE_VOCI){
        const recs = await soql(ctx, ceGrp(v.i));
        voci.push({ v:v.v, data: buildMonthly(recs,'t',curM) });
      }
      /* Il chiuso vinto secondo Salesforce: fuori dal funnel, serve solo al confronto con il
         resoconto. Se non si legge resta null e la pagina non scrive niente, invece di
         scrivere zero: "zero vinti in Salesforce" e "non lo sappiamo" sono due cose diverse. */
      let vintiSf = null;
      try{
        const recs = await soql(ctx, ceGrp(CE_VINTI_SF));
        vintiSf = { n: buildMonthly(recs,'t',curM), eur: buildMonthly(recs,'a',curM) };
      }catch(_e){ vintiSf = null; }

      /* La spesa pubblicitaria sulle campagne con "cession" nel nome, nei quattro account
         (Meta e Google, IREC e RF). Va in TESTA al funnel e non in fondo: e' quello che entra,
         i lead sono quello che ne esce; messa sotto si leggerebbe come un risultato. */
      let adv = { speso:null, campagne:[], errors:{} };
      try{ adv = await getAdSpendCessione(ctx.anno); }
      catch(_e){ adv = { speso:null, campagne:[], errors:{ tutti:String(_e && _e.message || _e) } }; }
      if(adv.speso) voci.unshift({ v:'Budget ADV speso', data:adv.speso, eur:true, adv:true });
      /* La stessa spesa divisa per account di provenienza. Serve a valle: quando il venduto per
         cessione esce dal fatturato di IREC e di RF, deve uscire anche la spesa che l'ha
         prodotta, altrimenti MER e ROAS perdono i ricavi e si tengono i costi, e quel numero
         non vuol dire piu' niente. La divisione la fa la fonte della campagna, non il nome:
         le campagne cessione girano dentro gli account di IREC e dentro quelli di RF. */
      const cent = (x)=> Math.round((x||0)*100)/100;
      const advBu = { irec:new Array(12).fill(0), rf:new Array(12).fill(0) };
      let advBuVuoto = true;
      (adv.campagne||[]).forEach((c)=>{
        const dove = /-rf$/.test(c.fonte) ? 'rf' : 'irec';
        (c.mesi||[]).forEach((v,i)=>{ if(v){ advBu[dove][i] += v; advBuVuoto = false; } });
      });
      /* Sorgenti e campagne intercettate: non sono un di piu', sono il controllo del filtro.
         Se una di queste righe e' una concessionaria, il filtro sta prendendo troppo e si vede
         qui, invece che dentro un totale. Se falliscono, la pagina resta: si perde il controllo
         del filtro, non il funnel. */
      let fonti=[], campagne=[];
      try{
        const fr = await soql(ctx, ceFonti());
        const mp = {};
        fr.forEach(r=>{
          const k = r.s || '(sorgente non indicata)';
          if(!mp[k]) mp[k] = { s:k, mesi:new Array(12).fill(null), t:0 };
          const m = +r.m; if(!(m>=1 && m<=12)) return;
          mp[k].mesi[m-1] = (mp[k].mesi[m-1]||0) + (r.t==null?0:+r.t);
          mp[k].t += (r.t==null?0:+r.t);
        });
        fonti = Object.keys(mp).map(k=>mp[k]).sort((a,b)=>b.t-a.t);
      }catch(_e){ fonti=[]; }
      try{
        campagne = (await soql(ctx, ceCamp()))
          .map(r=>({ s: r.s || '(senza utm_campaign)', t: r.t==null?0:+r.t }))
          .filter(r=>r.t>0).sort((a,b)=>b.t-a.t);
      }catch(_e){ campagne=[]; }

      res.status(200).json({ year:ctx.anno, curMonth:curM, voci, vintiSf, fonti, campagne,
        advCampagne: adv.campagne, advErr: Object.keys(adv.errors).length ? adv.errors : null,
        advBu: advBuVuoto ? null : { irec: advBu.irec.map(cent), rf: advBu.rf.map(cent) } });
      return;
    }

    // vista "incassi" (?view=incassi): funnel a 5 voci di Incassi Intelligenti, mese per mese
    if((req.query.view||'')==='incassi'){
      /* Gli Id delle opportunity riconosciute dal prodotto: una lettura sola, riusata da tutte
         le voci Opportunity e dallo split per campagna. Se fallisce si prosegue con la sola
         provenienza invece di far cadere la vista: si perdono quelle righe, non la pagina. */
      let idsProd=[];
      try{ idsProd = (await soql(ctx, iiProdIds())).map(r=>r.Id).filter(Boolean); }catch(_e){ idsProd=[]; }

      const voci=[];
      for(const v of II_VOCI){
        const recs = await soql(ctx, iiGrp(v.i, idsProd));
        voci.push({ v:v.v, data: buildMonthly(recs,'t',curM) });
        /* Il venduto sta attaccato alla voce da cui nasce, non in fondo alla tabella: e' il
           valore di quei chiusi vinti, e due righe lontane non si leggono come una cosa sola.
           E' in euro, quindi porta eur:true: senza, il client lo scriverebbe come un conteggio
           e 3576 si leggerebbe "3.576 contratti". */
        if(VW[v.i].won){
          voci.push({ v:'Venduto \u00b7 valore dei chiusi vinti', data: buildMonthly(recs,'a',curM), eur:true });
        }
        /* Subito sotto i Lead totali, il loro di cui per stato. Sta qui e non in fondo
           perche' una riga "di cui" lontana dalla riga di cui parla non si legge. */
        if(v.i===0){
          let perStato=null;
          try{ perStato = await soql(ctx, iiStati()); }catch(_e){ perStato=null; }
          for(const st of II_STATI){
            /* Se la query sugli stati non e' andata, le celle restano vuote: buildMonthly
               riempirebbe di zeri i mesi passati, e uno zero qui si legge "nessun lead in
               quello stato" invece di "non lo sappiamo". */
            voci.push({ v:'di cui '+st, sub:true,
              data: perStato ? buildMonthly(perStato.filter(r=>r.s===st),'t',curM) : new Array(12).fill(null) });
          }
        }
      }
      /* A che sorgenti corrisponde il filtro: serve a vedere se prende le cose giuste.
         Una riga per sorgente, coi dodici mesi, cosi' la somma di questa tabella e la riga
         Lead totali del funnel sono visibilmente lo stesso numero. */
      let fonti=[];
      try{
        const fr = await soql(ctx, iiFonti());
        const mp = {};
        fr.forEach(r=>{
          const k = r.s || '(sorgente non indicata)';
          if(!mp[k]) mp[k] = { s:k, mesi:new Array(12).fill(null), t:0 };
          const m = +r.m; if(!(m>=1 && m<=12)) return;
          mp[k].mesi[m-1] = (mp[k].mesi[m-1]||0) + (r.t==null?0:+r.t);
          mp[k].t += (r.t==null?0:+r.t);
        });
        fonti = Object.keys(mp).map(k=>mp[k]).sort((a,b)=>b.t-a.t);
      }catch(_e){ fonti=[]; }

      /* La spesa pubblicitaria delle sole campagne di Incassi (Meta, filtrate per nome). Non
         blocca niente: se non si puo' leggere, la riga resta vuota e il motivo arriva al
         client in advErr, che lo scrive sotto la tabella invece di lasciare un trattino muto. */
      let adv = { meta:null, campagne:[], errors:{} };
      try{ adv = await getAdSpendIncassi(ctx.anno); }catch(_e){ adv = { meta:null, campagne:[], errors:{ meta:String(_e && _e.message || _e) } }; }
      /* In testa alla tabella e non in fondo: la spesa e' quello che entra nel funnel, i lead
         sono quello che ne esce. Messa sotto, si leggerebbe come un risultato. */
      if(adv.meta) voci.unshift({ v:'Budget ADV investito', data:adv.meta, eur:true, adv:true });

      /* Le stesse voci spaccate per famiglia di campagna: alimenta la vista Campagne, che e'
         separata dalla dashboard proprio per non appesantire questa con altre righe. Se una
         query non va, quella voce resta senza split invece di far fallire tutto: la vista
         mostra un trattino e si capisce dove manca. */
      const campagne=[]; let campElenco=[];
      try{
        const perStatoCamp = await soql(ctx, iiGrpStatoCamp());
        for(const v of II_VOCI){
          const recs = await soql(ctx, iiGrpCamp(v.i, idsProd));
          campagne.push({ v:v.v, tipi: iiPerTipo(recs, curM) });
          /* Lo stesso venduto del funnel, spaccato per famiglia: qui si legge quale delle due
             campagne ha portato i soldi, non solo i lead. iiPerTipo somma il campo che gli si
             dice, quindi serve solo passargli 'a' invece di 't'. */
          if(VW[v.i].won){
            campagne.push({ v:'Venduto \u00b7 valore dei chiusi vinti', tipi: iiPerTipo(recs, curM, null, 'a'), eur:true });
          }
          if(v.i===0) campElenco = iiElencoCamp(recs, curM);   // le campagne dietro i Lead totali
          if(v.i===0){
            for(const st of II_STATI){
              campagne.push({ v:'di cui '+st, sub:true,
                tipi: iiPerTipo(perStatoCamp, curM, (r)=>r.s===st) });
            }
          }
        }
      }catch(_e){ /* la vista Campagne si arrangia: senza dati disegna i trattini */ }

      /* La spesa spaccata per famiglia: la campagna si classifica dal suo nome con la stessa
         regola dei lead (iiTipoCamp), cosi' la tassonomia resta in un posto solo. Il nome va
         nello slot utm_campaign, che e' dove iiTipoCamp si aspetta di trovarlo.
         Sta in testa anche qui, per la stessa ragione del funnel. */
      if(adv.meta && campagne.length){
        const perTipo = {}; II_TIPI.forEach(x=>{ perTipo[x.k] = new Array(12).fill(null); });
        (adv.campagne||[]).forEach(c=>{
          const k = iiTipoCamp({ c0:'', c1:'', c2:'', c3:c.nome, c4:'' });
          (c.mesi||[]).forEach((v2,m)=>{ if(v2!=null) perTipo[k][m] = (perTipo[k][m]||0) + v2; });
        });
        II_TIPI.forEach(x=>{ for(let m=0;m<curM && m<12;m++) if(perTipo[x.k][m]==null) perTipo[x.k][m]=0; });
        campagne.unshift({ v:'Budget ADV investito', tipi:perTipo, eur:true, adv:true });
      }

      res.status(200).json({ year:ctx.anno, curMonth:curM, snapshot:today, voci, fonti,
                             campTipi:II_TIPI, campagne, campElenco,
                             advErr:(adv.errors && adv.errors.meta) || null });
      return;
    }

    /* vista "utmtree" (?view=utmtree&month=10): lo stesso funnel a 8 voci spaccato sui quattro
       parametri del link, dal piu' largo al piu' stretto - piattaforma, campagna, pubblico,
       creativita'. Il client ne disegna un albero richiudibile. */
    if((req.query.view||'')==='utmtree'){
      const m = Math.max(1, Math.min(12, Number(req.query.month)||curM));
      const recsByVoce = [];
      for(let i=0;i<8;i++){ recsByVoce[i] = await soql(ctx, utmGrp(i,m)); }
      res.status(200).json({ month:m, year:ctx.anno, rows:buildUtm(recsByVoce) });
      return;
    }

    // vista "operators" per un mese specifico (?view=operators&month=6): funnel MQL..Chiuso-Vinto per Owner.Name
    if((req.query.view||'')==='operators'){
      const m = Math.max(1, Math.min(12, Number(req.query.month)||curM));
      const recsByCol=[];
      for(let c=0;c<OP_VW.length;c++){ recsByCol[c]=await soql(ctx, opGrp(OP_VW[c],m)); }
      const stageRecs = await soql(ctx, opStage(m));
      res.status(200).json({ month:m, year:ctx.anno, rows:buildOpRows(recsByCol, stageRecs) });
      return;
    }

    // vista "tmk" per un mese specifico (?view=tmk&month=6): pool Contattabili per Owner.Name x Status
    if((req.query.view||'')==='tmk'){
      const m = Math.max(1, Math.min(12, Number(req.query.month)||curM));
      const recs = await soql(ctx, tmkGrpAll(m));
      res.status(200).json({ month:m, year:ctx.anno, rows:buildTmkRows(recs) });
      return;
    }

    // vista "layla": chiamate dell'agente vocale, un record per lead con le sue chiamate
    if((req.query.view||'')==='layla'){
      res.status(200).json(await laylaDati(ctx, true));
      return;
    }

    // vista "laylafunnel": il funnel General diviso per chi ha gestito la fase TMK, mese per mese
    if((req.query.view||'')==='laylafunnel'){
      res.status(200).json(await laylaFunnelDati(ctx));
      return;
    }

    // vista "laylanat": Layla e Natascia a confronto, solo totali
    if((req.query.view||'')==='laylanat'){
      res.status(200).json(await laylaNatDati(ctx));
      return;
    }

    // vista "vinti" per un mese specifico (?view=vinti&month=9): elenco Opportunity Chiuso-Vinto/Pending
    // (per CloseDate, escluse Reopen) con anagrafica + operatore (Owner).
    if((req.query.view||'')==='vinti'){
      const m = Math.max(1, Math.min(12, Number(req.query.month)||curM));
      const recs = await soql(ctx, `SELECT ContactName__c, ContactEmail__c, ContactPhone__c, Owner.Name, StageName, Amount, CloseDate, LeadSource FROM Opportunity WHERE ${VW[7].w}${VW[7].extra} AND CALENDAR_MONTH(CloseDate)=${m} ORDER BY CloseDate DESC`);
      const rows = (recs||[]).map(r => ({ nome:r.ContactName__c||'', email:r.ContactEmail__c||'', tel:r.ContactPhone__c||'', op:(r.Owner&&r.Owner.Name)||'', st:r.StageName||'', amt:r.Amount==null?null:+r.Amount, src:r.LeadSource||'', date:String(r.CloseDate||'').slice(0,10) }));
      res.status(200).json({ month:m, year:ctx.anno, rows });
      return;
    }

    // vista "campopts": elenchi valori per i filtri Dettaglio Campagne (LeadSource/utm_source/utm_medium/utm_campaign)
    if((req.query.view||'')==='campopts'){
      const CF = [['lead','LeadSource'],['src','utm_source__c'],['med','utm_medium__c'],['camp','utm_campaign__c']];
      const opts = {};
      for(const [key,field] of CF){
        const recs = await soql(ctx, `SELECT ${field} v,COUNT(Id) t FROM Lead WHERE ${LB} AND ${field}!=null GROUP BY ${field} ORDER BY COUNT(Id) DESC LIMIT 300`);
        opts[key] = (recs||[]).map(r=>({ v:r.v||'', t:+(r.t||0) })).filter(x=>x.v!=='');
      }
      res.status(200).json({ year:ctx.anno, opts });
      return;
    }

    // vista "campaign": funnel a 8 voci filtrabile per LeadSource/utm_source/utm_medium/utm_campaign
    // (IN entro il campo, AND fra campi). ?filters={"lead":[...],"src":[...],"med":[...],"camp":[...]}
    if((req.query.view||'')==='campaign'){
      const FMAP = { lead:'LeadSource', src:'utm_source__c', med:'utm_medium__c', camp:'utm_campaign__c' };
      let filters = {};
      try { filters = JSON.parse(req.query.filters||'{}') || {}; } catch(_e) { filters = {}; }
      const esc = s => String(s==null?'':s).replace(/\\/g,'\\\\').replace(/'/g,"\\'");
      let where = '';
      for(const key of Object.keys(FMAP)){
        const vs = Array.isArray(filters[key]) ? filters[key] : [];
        if(vs.length) where += ` AND ${FMAP[key]} IN (${vs.map(v=>`'${esc(v)}'`).join(',')})`;
      }
      const data = [];
      for(let i=0;i<8;i++){
        const g = VW[i].o==='Lead'?CM:CMC, from = VW[i].o==='Lead'?'Lead':'Opportunity';
        const recs = await soql(ctx, `SELECT ${g} m,COUNT(Id) t FROM ${from} WHERE ${VW[i].w}${VW[i].extra}${where} GROUP BY ${g}`);
        data[i] = buildMonthly(recs, 't', curM);
      }
      res.status(200).json({ year:ctx.anno, data });
      return;
    }

    // dataset completo
    const real=[]; let contratti=null, fatturato=null;
    for(let i=0;i<8;i++){ const recs=await soql(ctx, monthGrp(i));
      if(VW[i].won){ contratti=buildMonthly(recs,'c',curM); fatturato=buildMonthly(recs,'a',curM); real[i]=contratti; }
      else real[i]=buildMonthly(recs,'t',curM); }
    const dtot=buildDaily(await soql(ctx,QD_TOT),'t',days);
    const dmql=buildDaily(await soql(ctx,QD_MQL),'t',days);
    const dwrec=await soql(ctx,QD_WON); const dwon=buildDaily(dwrec,'c',days), dfat=buildDaily(dwrec,'a',days);
    const recsByVoce=[]; for(let i=0;i<8;i++){ recsByVoce[i]=await soql(ctx, srcGrp(i,curM)); }

    // reopen (voci Opportunity con LeadSource='Reopen'; Lead reopen = 0)
    const rExtra=[" AND LeadSource='Reopen'"," AND LeadSource='Reopen' AND (Amount>0 OR (StageName='Chiuso - Perso' AND Amount=null))"," AND LeadSource='Reopen' AND Amount>0"," AND LeadSource='Reopen' AND StageName IN ('Chiuso - Vinto','Chiuso - Pending')"];
    const reopen=[buildMonthly([],'t',curM),buildMonthly([],'t',curM),buildMonthly([],'t',curM),buildMonthly([],'t',curM)];
    for(let j=0;j<4;j++){ const rr=await soql(ctx, `SELECT ${CMC} m,COUNT(Id) t FROM Opportunity WHERE ${OB}${rExtra[j]} GROUP BY ${CMC}`); reopen.push(buildMonthly(rr,'t',curM)); }

    // "di cui" Contattabili (Nuovi, Attivo-Working) - Contattati = Contattabili - Nuovi - AW (calcolato client)
    const cNuo = buildMonthly(await soql(ctx, `SELECT ${CM} m,COUNT(Id) t FROM Lead WHERE ${VW[3].w}${VW[3].extra} AND Status='Nuovo' GROUP BY ${CM}`), 't', curM);
    const cAw  = buildMonthly(await soql(ctx, `SELECT ${CM} m,COUNT(Id) t FROM Lead WHERE ${VW[3].w}${VW[3].extra} AND Status='Attivo - Working' GROUP BY ${CM}`), 't', curM);
    // Irraggiungibili (In target criteri con risposta DATI NON CORRETTI / NON HA MAI RISPOSTO)
    const irD = buildMonthly(await soql(ctx, `SELECT ${CM} m,COUNT(Id) t FROM Lead WHERE ${VW[2].w}${VW[2].extra} AND Scartato_Substage_Answered__c='DATI NON CORRETTI' GROUP BY ${CM}`), 't', curM);
    const irN = buildMonthly(await soql(ctx, `SELECT ${CM} m,COUNT(Id) t FROM Lead WHERE ${VW[2].w}${VW[2].extra} AND Scartato_Substage_Answered__c='NON HA MAI RISPOSTO' GROUP BY ${CM}`), 't', curM);

    // Tipologia lead (Privati/Aziende/Liberi professionisti) da Tipologia_Lead__c (valorizzato solo Mag-Lug 2026)
    const tipo = { priv:new Array(12).fill(0), az:new Array(12).fill(0), lp:new Array(12).fill(0) };
    const tipoRecs = await soql(ctx, `SELECT ${CM} m, Tipologia_Lead__c t, COUNT(Id) c FROM Lead WHERE ${LB} AND Tipologia_Lead__c!=null GROUP BY ${CM}, Tipologia_Lead__c`);
    tipoRecs.forEach(r=>{ const mi=(+r.m)-1; if(mi<0||mi>11) return; const c=+(r.c||0); if(r.t==='Privati') tipo.priv[mi]=c; else if(r.t==='Aziende') tipo.az[mi]=c; else if(r.t==='Liberi professionisti') tipo.lp[mi]=c; });

    // split Chiusi Vinti (Nuovi/Upsell) - non blocca la dashboard se fallisce: il client
    // riallinea comunque con syncWonSplit() (Nuovi = TOT - Upsell)
    let split = null;
    try { split = await wonSplit(ctx, curM); } catch(_e) { split = null; }

    // spesa ADV (Google Ads + Meta) — non blocca se non configurata o in errore
    let adspend = null;
    try { adspend = await getAdSpend(ctx.anno); } catch(_e) { adspend = null; }
    // previsione di fine mese: speso a ieri + budget giornaliero per i giorni che restano
    let prevAdv = null;
    try { prevAdv = await getAdPrevisione(); } catch(e) { prevAdv = { errors: { previsione: String(e && e.message || e) } }; }

    // motivazioni di scarto + tipologia lead, dal vivo come il resto
    let motiv = null;
    try {
      motiv = buildMotiv(await soql(ctx,QM_TOT), await soql(ctx,QM_SUB), await soql(ctx,QM_MKT), await soql(ctx,QM_TIPO), curM);
    } catch(_e) { motiv = null; }

    res.status(200).json({
      snapshot: today, curMonth: curM, year: ctx.anno, day0, dayN: n, prevAdv,
      real, fatturato, contratti, reopen,
      nuovi: split && split.nuovi, upsell: split && split.upsell, wonbrk: split && split.wonbrk,
      prodotti: split && split.prodotti,
      daily: { tot:dtot, mql:dmql, won:dwon, fat:dfat },
      sources: { month: curM, rows: buildSrc(recsByVoce) },
      motiv,
      contatt: { nuovi: cNuo, aw: cAw, irD, irN },
      tipo,
      adspend
    });
  }catch(e){
    res.status(502).json({ error: String(e && e.message || e) });
  }
}
