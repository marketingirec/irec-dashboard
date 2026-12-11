# Disdette — da dove arrivano i numeri del booklet

Le schede **Disdette** del booklet (`/booklet/`, sezione Customer Care) non leggono il foglio
delle disdette riga per riga: leggono la scheda **Summary** di quel foglio, attraverso
`api/disdette.js` e il CSV pubblicato in `DISDETTE_CSV_URL`. Quindi **se il Summary sbaglia,
sbaglia il booklet**, e nessuno se ne accorge guardando il booklet.

Foglio: *IREC disdette 2025 - 2026* — `1T0E4F4MfJvOKl1jwsjVwl3eMXMuESXW1Bitldc_GMlo`.

## La regola (dall'11/12/2026)

I dodici mesi del 2026, celle `Summary!B3:B14`, contano la colonna **F "Data disdetta"** della
scheda `2026`. Una formula per mese, qui con mese = 1:

```
=SUMPRODUCT(('2026'!$F$2:$F<>"")*(IFERROR(MONTH('2026'!$F$2:$F);0)=1))
```

Il foglio e' in **locale italiano**: il separatore di argomenti e' il punto e virgola. Con la
virgola Google risponde `#ERROR!` (errore di sintassi, non di calcolo).

Tre scelte dentro quella formula, tutte deliberate:

- **`MONTH(...)` e non un intervallo di date.** Conta il mese qualunque sia l'anno. Nel foglio
  ci sono date con l'anno sbagliato (2025, 2006, 2004): sono refusi di battitura, non disdette
  di altri anni, e filtrando sul 2026 sparirebbero sei disdette vere. Il prezzo: una riga messa
  li' apposta con una data del 2025 verrebbe contata nel 2026. La scheda si chiama "2026",
  quindi l'assunzione e' gia' quella del foglio.
- **`<>""` prima di tutto.** Senza, `MONTH` di una cella vuota vale 12 (il seriale 0 e' il
  30/12/1899) e le circa novecento righe vuote finirebbero tutte in Dicembre.
- **`IFERROR(...;0)`.** Una cella con del testo, o con un seriale negativo, non fa cadere la
  formula: non viene contata. Vedi sotto perche' questo conta.

## Com'era prima, e perche' e' cambiata

Ogni mese era una `COUNTA` scritta a mano su **righe fisse**, da aggiornare a ogni chiusura
sapendo dove comincia e dove finisce il blocco. Per questo Dicembre era vuoto. Era anche
sbagliata in piu' punti: Marzo contava la colonna A invece della F, Maggio si fermava a riga 88
mentre il blocco arriva a 91, Agosto (`F130:F135`) si sovrapponeva a Luglio (`F110:F130`) sulla
riga 130.

Le formule vecchie, se mai servisse tornare indietro:

| Mese | Formula | Valore |
|---|---|---|
| Gennaio | `=COUNTA('2026'!F3:F14)` | 12 |
| Febbraio | `=COUNTA('2026'!F15:F32)` | 17 |
| Marzo | `=COUNTA('2026'!A34:A59)` | 26 |
| Aprile | `=COUNTA('2026'!F61:F79)` | 19 |
| Maggio | `=COUNTA('2026'!F81:F88)` | 8 |
| Giugno | `=COUNTA('2026'!F93:F109)` | 17 |
| Luglio | `=COUNTA('2026'!F110:F130)` | 18 |
| Agosto | `=COUNTA('2026'!F130:F135)` | 5 |
| Settembre | `=COUNTA('2026'!F137:F153)` | 16 |
| Ottobre | `=COUNTA('2026'!F155:F173)` | 18 |
| Novembre | `=COUNTA('2026'!F176:F196)` | 21 |
| Dicembre | *(nessuna)* | — |

Totale vecchio 177, totale nuovo **181**. I mesi che cambiano: Maggio 8 → 9, Giugno 17 → 18,
Settembre 16 → 15, Ottobre 18 → 19, Dicembre vuoto → 2.

## Le righe da sistemare (fotografia dell'11/12/2026)

Non sono state corrette: la correzione la decide chi tiene il foglio.

| Riga | Cella F | Cosa c'e' che non va |
|---|---|---|
| **159** | si legge `01/05/26` | il valore vero e' l'anno **1026** (seriale negativo). **Non viene contata da nessun mese**: questa disdetta oggi non esiste in nessun totale. Sta nel blocco di Ottobre, quindi era quasi certamente `01/10/2026` |
| 88 | `21/10/26` | sta nel blocco di **Maggio** ma e' datata Ottobre: conta in Ottobre |
| 148 | `16/06/26` | sta nel blocco di **Settembre** ma e' datata Giugno: conta in Giugno |
| 14 | `28/01/2025` | anno 2025 |
| 18 | `03/02/2025` | anno 2025 |
| 22 | `26/02/2004` | anno 2004 |
| 29 | `19/02/2025` | anno 2025 |
| 51 | `11/03/2006` | anno 2006 |
| 57 | `23/03/2026` | anno a quattro cifre dove le altre righe ne usano due: innocuo |
| 100 | `11/06/2006` | anno 2006 |

Sistemata la riga 159, il totale 2026 diventa 182 e Ottobre 20. Sistemate anche 88 e 148,
Maggio e Settembre tornano a quello che dice il blocco in cui le righe stanno.

## Il controllo mensile

Un task programmato in cloud, `trig_01K7fjibL7oxWVk3Vdi32TQw`, parte il **1&deg; di ogni mese**
alle 07:12 UTC e rilegge il foglio: verifica che le dodici celle abbiano ancora la formula,
ricalcola i conteggi dalla colonna F e li confronta, ed elenca le righe anomale con il numero di
riga. **Non scrive niente**, nemmeno per correggere un refuso evidente, e non riporta nomi di
clienti: nel foglio ce ne sono, nelle colonne B e C.

Si gestisce da <https://claude.ai/code/routines/trig_01K7fjibL7oxWVk3Vdi32TQw>.

## Da fare

`DISDETTE_CSV_URL` non e' impostata su Vercel: finche' manca, `api/disdette.js` non risponde e
il booklet mostra i valori importati con la loro data, invece di quelli vivi. Il link e' quello
della pubblicazione in CSV della **sola scheda Summary** (File &rarr; Condividi &rarr; Pubblica
sul web), e va messo in una variabile d'ambiente, non nel repository: questo repository e'
pubblico.
