# Roomly: elenco dei problemi legali

Checklist ricavata da [LEGAL_AUDIT_REPORT.md](LEGAL_AUDIT_REPORT.md) (19 novembre 2026). Per norme, conseguenze e dettagli di ogni punto, vedi il report usando l'ID.

**Legenda "Chi":** Dev = sviluppatori · Titolare = chi gestisce Roomly · Legale = avvocato · Comm. = commercialista

| Gravità | Numero |
|---|---|
| 🔴 CRITICO | 2 |
| 🟠 ALTO | 5 |
| 🟡 MEDIO | 8 |
| 🟢 BASSO | 9 |
| **Totale** | **24** |

---

## 🔴 CRITICO

- [ ] **C1. Titolare del sito e del trattamento non identificato**
  - **Area:** Privacy · Obblighi del sito
  - **Dove:** `frontend/src/lib/legal-content.ts:13-14` (`[Ragione sociale]`, `[numero]`); footer `frontend/src/lib/i18n.tsx:1054`; email `hello@roomly.it` mentre il dominio è `roomly.group`
  - **Norma:** art. 13 GDPR · art. 7 D.Lgs. 70/2003 · art. 35 DPR 633/1972 · art. 2250 c.c.
  - **Cosa fare:** inserire ragione sociale, sede e P. IVA (+ REA e capitale se società) nei testi legali e nel footer di ogni pagina; allineare l'email al dominio
  - **Chi:** Titolare + Dev

- [ ] **C2. Verifica dell'identità con dati biometrici non conforme**
  - **Area:** Privacy (art. 9) · AI
  - **Dove:** `backend/src/routes/roomly.ts:411,917` (verifica obbligatoria per i proprietari); `backend/migrations/011_verifiche_identita.sql:38` (consenso all'addestramento senza data); `docs/dpia-identity-verification.md` (bozza non firmata)
  - **Problemi:** consenso non libero per i proprietari; addestramento di un modello che non esiste; nessuna data di consenso o revoca; nessun limite per i tentativi in attesa; nessun log degli accessi dei revisori
  - **Norma:** artt. 7.4, 9, 35, 36 GDPR · art. 2-septies Codice Privacy · AI Act (in futuro)
  - **Cosa fare:** alternativa non biometrica per i proprietari; sospendere il consenso all'addestramento; aggiungere `consenso_addestramento_at`, limite per i tentativi in attesa e log degli accessi; completare e firmare la DPIA
  - **Chi:** Legale + Dev + Titolare

---

## 🟠 ALTO

- [ ] **A1. Un proprietario può bloccare la cancellazione dell'account di uno studente**
  - **Area:** Privacy (diritti degli interessati)
  - **Dove:** `backend/migrations/016_elimina_account.sql:90-96` (blocca con qualsiasi contratto non annullato, anche bozza o concluso); Termini §9 `legal-content.ts:313-314` (dicono "scrivi una email")
  - **Norma:** artt. 5.1.e, 12, 17 GDPR
  - **Cosa fare:** annullare bozze e contratti in attesa di firma alla cancellazione; per i contratti firmati o conclusi, conservare solo il minimo per un periodo definito; allineare Termini e informativa
  - **Chi:** Dev + Comm. (durata della conservazione)

- [ ] **A2. Contratti "transitori per studenti" senza i vincoli di legge**
  - **Area:** Locazioni
  - **Dove:** `backend/local-libs/api-zod/src/contracts.ts:93-101` (qualsiasi durata, deposito fino a 100.000 €); `frontend/src/lib/i18n-student-contract.ts:153`
  - **Norma:** art. 5 L. 431/1998 e D.M. 16/01/2017 (6-36 mesi) · art. 11 L. 392/1978 (deposito ≤ 3 mensilità) · artt. 21-22 Codice del Consumo
  - **Cosa fare:** validare durata e deposito lato server; conferma dello studente per "firmato" e "registrato"; disclaimer
  - **Chi:** Dev + Legale

- [ ] **A3. Annunci privi di informazioni obbligatorie o essenziali**
  - **Area:** Locazioni · Consumo
  - **Dove:** `backend/local-libs/api-zod/src/listing-input.ts` (nessun campo APE, importo delle spese, importo della cauzione, durata o tipo di contratto); `tipo_utente` mai letto dal backend
  - **Norma:** art. 6 c. 8 D.Lgs. 192/2005 (APE) · artt. 21-22 e 49-bis Codice del Consumo · L. 39/1989
  - **Cosa fare:** aggiungere i campi APE, spese, cauzione, durata e tipo di contratto; badge Privato/Agenzia
  - **Chi:** Dev + Legale

- [ ] **A4. Claim di marketing non presenti nel prodotto**
  - **Area:** Consumo (pratiche commerciali)
  - **Dove:** `frontend/src/lib/i18n.tsx:1476` ("nessun dettaglio nascosto"), `:1478` ("algoritmo… stile di vita"); `frontend/index.html:7` ("real listings", "fast matching")
  - **Norma:** artt. 20-22 Codice del Consumo · D.Lgs. 145/2007
  - **Cosa fare:** rimuovere i claim o riformularli al futuro, con affermazioni verificabili
  - **Chi:** Dev + Titolare

- [ ] **A5. Moderazione senza motivazione e senza esito al segnalante**
  - **Area:** DSA
  - **Dove:** `backend/src/routes/safety.ts:411-460` (sospensione e nascondi-annuncio senza motivo né notifica), `:377` (chiusura della segnalazione); `019_segnalazioni_blocchi.sql:38` (mancano i motivi "illegale" e "discriminazione")
  - **Norma:** artt. 16, 17 DSA (Reg. UE 2022/2065)
  - **Cosa fare:** salvare e inviare la motivazione all'utente; comunicare l'esito al segnalante; aggiungere i motivi mancanti; pubblicare una policy di moderazione
  - **Chi:** Dev + Legale

---

## 🟡 MEDIO

- [ ] **M1. Informativa privacy e cookie policy incomplete o inesatte**
  - **Area:** Privacy
  - **Dove:** `frontend/src/lib/legal-content.ts`:
    - §2 non cita foto, bio, università, corso, date di arrivo e permanenza, fonti di scoperta, inviti, contratti, segnalazioni;
    - §5 (righe 17-32) non cita Google login, Geoapify Places, CARTO, OSM e Unsplash;
    - §8 non indica la conservazione di contratti, segnalazioni e chat;
    - le righe 444 e 499 dicono, sbagliando, che Overpass riceve l'IP del visitatore;
    - §7 sui trasferimenti è generico;
    - manca la motivazione sull'assenza del DPO
  - **Norma:** artt. 5.1.a, 13, 14, 37 GDPR
  - **Chi:** Legale + Dev

- [ ] **M2. Consenso ai Termini non registrato per gli account Google creati dal login**
  - **Area:** Contratti · Privacy
  - **Dove:** `frontend/src/pages/login.tsx:143`; `backend/src/routes/auth.ts:680`; nessuna richiesta di riaccettazione quando cambia `SIGNUP_CONSENT_VERSION` (`constants.ts:151`)
  - **Norma:** art. 7.1 GDPR · art. 12 D.Lgs. 70/2003 · artt. 1341-1342 c.c.
  - **Cosa fare:** chiedere l'accettazione nell'onboarding quando manca o è di una versione vecchia
  - **Chi:** Dev

- [ ] **M3. Rischio di essere considerati mediatori immobiliari**
  - **Area:** Locazioni
  - **Dove:** gestione di richieste e contratti (`010_contratti.sql`); Termini §1 `legal-content.ts:257` ("eventuali costi futuri")
  - **Norma:** artt. 1754 e ss. c.c. · L. 39/1989
  - **Cosa fare:** parere legale prima di qualsiasi compenso legato alla conclusione della locazione
  - **Chi:** Legale + Titolare

- [ ] **M4. Possibili obblighi DAC7**
  - **Area:** Fiscale
  - **Dove:** `contratti.canone_mensile`; export CSV `backend/src/routes/contracts.ts:32,279`
  - **Norma:** D.Lgs. 32/2023
  - **Cosa fare:** valutare l'inquadramento; se l'obbligo c'è, raccogliere i dati dei locatori e fare la comunicazione annuale
  - **Chi:** Comm.

- [ ] **M5. Testo dei messaggi segnalati conservato senza limite**
  - **Area:** Privacy
  - **Dove:** `backend/migrations/019_segnalazioni_blocchi.sql:48`; non gestito da `016_elimina_account.sql`
  - **Norma:** artt. 5.1.e, 17 GDPR
  - **Cosa fare:** definire una durata di conservazione con job di pulizia; dichiararla nell'informativa
  - **Chi:** Dev + Legale

- [ ] **M6. Discriminazione negli annunci non presidiata**
  - **Area:** Locazioni · Antidiscriminazione
  - **Dove:** descrizione libera (`listing-input.ts`); enum `genere_preferito_enum` (`claude_workspace/database.sql:306-308`)
  - **Norma:** art. 43 D.Lgs. 286/1998 · D.Lgs. 215/2003 · D.Lgs. 198/2006
  - **Cosa fare:** avviso nel form, controllo di parole chiave, motivo di segnalazione dedicato
  - **Chi:** Dev + Legale

- [ ] **M7. Nessuna durata minima: possibili locazioni brevi senza CIN**
  - **Area:** Locazioni brevi
  - **Dove:** `disponibile_da` / `disponibile_a` (`claude_workspace/database.sql:117-123`)
  - **Norma:** art. 13-ter D.L. 145/2023 · art. 4 D.L. 50/2017
  - **Cosa fare:** imporre una durata minima, oppure aggiungere il campo CIN
  - **Chi:** Dev + Titolare

- [ ] **M8. Nessun termine P2B per proprietari e agenzie**
  - **Area:** P2B
  - **Dove:** Termini unici in `legal-content.ts`; ruolo `agente` nello schema
  - **Norma:** Reg. UE 2019/1150, artt. 3, 4, 5
  - **Cosa fare:** Termini per i professionisti con criteri di ordinamento, regole di sospensione e reclamo interno
  - **Chi:** Legale

---

## 🟢 BASSO

| ID | Problema | Dove | Cosa fare | Chi |
|---|---|---|---|---|
| ☐ B1 | Il consenso ai cookie non scade mai | `frontend/src/lib/analytics.ts:63` | Salvare la data; richiedere di nuovo dopo 6-12 mesi | Dev |
| ☐ B2 | Cookie policy incompleta (`sb-pkce-verifier`, `sb-recovery`, `sb-signup-consent`, CSRF, `roomly.account` e altre chiavi localStorage) | `backend/src/routes/auth.ts:72,87,114`; `frontend/src/lib/account-cache.ts:33` | Completare l'elenco | Dev + Legale |
| ☐ B3 | Zoom bloccato su mobile (WCAG 1.4.4) | `frontend/index.html:5` | Togliere `maximum-scale=1`; audit WCAG 2.2 AA | Dev |
| ☐ B4 | Mappe: tile OSM senza contratto, caching di Geoapify/OSM, manca l'attribuzione a Geoapify | `listing-map.tsx:13-17`; `nearby-places.ts:15`; `005_stanze_luoghi_vicini.sql` | Provider di tile con contratto; verificare i termini Geoapify; aggiungere le attribuzioni | Dev |
| ☐ B5 | Licenze: `ffmpeg-static` GPL-3.0, libvips LGPL, nessun file di note di licenza | `backend/package.json` | Creare `THIRD_PARTY_NOTICES`; non distribuire binari con ffmpeg senza rispettare la GPL | Dev |
| ☐ B6 | Annunci dimostrativi inventati ("Stanza di Marco", 420 €) con foto Unsplash, senza etichetta "esempio" | `frontend/src/components/shared/hero-cards.tsx:11-23` | Etichetta "Esempio" o illustrazioni; ospitare le immagini in locale | Dev |
| ☐ B7 | L'esportazione dei dati include i messaggi dell'altra persona | `backend/src/lib/account.ts:233-290` | Motivare la scelta nel registro dei trattamenti, oppure ridurre i dati altrui | Legale |
| ☐ B8 | Chat e richieste senza durata massima di conservazione | Informativa §8; `016_elimina_account.sql` | Cancellare automaticamente le chat inattive (per esempio dopo 24 mesi) | Dev + Legale |
| ☐ B9 | Nessun opt-out automatico dalle comunicazioni della lista d'attesa | nessun endpoint di disiscrizione | Link di opt-out in ogni email; consenso separato per il marketing | Dev |

---

## 📄 Documenti da creare o aggiornare

- [ ] Informativa privacy: completare (C1, M1, A1, M5)
- [ ] Cookie policy: completare (B2)
- [ ] Termini per gli studenti: aggiornare §9 e separarli da quelli per i professionisti
- [ ] Termini per proprietari e agenzie (P2B), M8
- [ ] DPIA per la verifica dell'identità: completare e firmare (C2)
- [ ] Registro dei trattamenti (art. 30 GDPR)
- [ ] DPA ex art. 28 con Supabase, Vercel, Railway, Cloudflare, Google, Geoapify, CARTO
- [ ] Procedura per i data breach e registro delle violazioni (artt. 33-34)
- [ ] Valutazione scritta sulla nomina del DPO (art. 37)
- [ ] Lettere di autorizzazione e riservatezza per admin e revisori
- [ ] Policy di moderazione e segnalazioni (DSA), A5
- [ ] Disclaimer sui contratti, A2
- [ ] Pagina di consigli anti-truffa per gli studenti
- [ ] `THIRD_PARTY_NOTICES`, B5

---

## 🔍 Da verificare (fuori dal codice)

| Cosa | Chi |
|---|---|
| Forma giuridica, sede, P. IVA, REA; titolarità di `roomly.it` e `roomly.group` | Titolare |
| Dimensione dell'impresa (esenzioni DSA, P2B, EAA) | Titolare + Comm. |
| Inquadramento DAC7 (M4) | Comm. |
| Per quanto tempo conservare i contratti a fini fiscali (A1) | Comm. |
| Regioni effettive di Supabase, Railway e Vercel | Dev (dashboard) |
| DPA firmati e meccanismo di trasferimento (DPF/SCC) per ogni fornitore | Titolare |
| Fornitore SMTP delle email di Supabase Auth | Dev (dashboard) |
| Durata dei backup Supabase (incide sulle promesse di cancellazione) | Dev (dashboard) |
| Restrizioni sulle chiavi Geoapify/CARTO e piano Geoapify | Dev (dashboard) |
| Impostazioni GA4 (conservazione a 14 mesi, Signals disattivato, nessun collegamento ad Ads) | Dev (dashboard) |
| Elenco degli utenti con `admin = true` | Titolare |
| Base giuridica della verifica biometrica; consultazione preventiva del Garante (C2) | Legale |
| Conformità del flusso contratti agli accordi territoriali (A2) | Legale |
| Obbligo APE per gli annunci di singole stanze (A3) | Legale |
| Qualifica di "mercato online" (art. 49-bis Codice del Consumo, art. 30 DSA) | Legale |
| Ricerca di anteriorità sul marchio "Roomly" (UIBM, EUIPO, WIPO) | Legale |

---

## 🗓️ Priorità

1. **Subito:** C1, C2, A1, A4, DPA dei fornitori
2. **Entro 30 giorni:** A2, A3, A5, M1, M2, M5, M6, M7, B2, registro dei trattamenti, procedura per i data breach
3. **Lungo termine:** M3, M4, M8, B1, B3-B9

> Analisi tecnica preliminare: non sostituisce il parere di un avvocato o di un commercialista.
