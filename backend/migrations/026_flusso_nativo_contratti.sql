-- 026_flusso_nativo_contratti.sql
--
-- SCHEMA migration: Napoli rules on contracts prepared by Roomly ("Fase B",
-- decisions of December 2026).
--
--   1. proposte_contratto: dates and rent proposed in the chat after the
--      acceptance (owner or student), confirmed by the other person. The
--      accepted proposal fixes dates, rent and the contract type.
--   2. dichiarazioni_studente: the student's declaration for a transitorio
--      studenti (university, course, residence outside Napoli, enrolment PDF),
--      reviewed by an admin before the contract can be prepared.
--   3. contratti_documenti: files of the chat flow (need of a transitorio
--      ordinario, enrolment certificate, attestazione) uploaded by the student,
--      the owner or an admin before/after the contract exists.
--   4. contratti: new steps "in_attesa_attestazione" (concordato signed, waiting
--      for the attestazione di rispondenza) and "rinnovato" (4+4 renewed by law),
--      the accepted proposal, second term, tenant's withdrawal (recesso) and
--      owner's notice (disdetta, art. 3 L. 431/1998).
--
-- Same access model as 010/024/025: RLS on with no policies, only the backend
-- (service role) reads and writes. Additive, safe to run more than once.
-- Run it BEFORE deploying the backend that reads these columns.

-- ===================== 1. PROPOSALS =====================

CREATE TABLE IF NOT EXISTS public.proposte_contratto (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversazione_id bigint NOT NULL REFERENCES public.conversazioni(id) ON DELETE CASCADE,
  proposta_da uuid REFERENCES public.utenti(id) ON DELETE SET NULL,
  ruolo text NOT NULL CHECK (ruolo IN ('proprietario', 'studente')),
  data_inizio date NOT NULL,
  -- 4+4: the end of the first term (start + 4 years - 1 day), computed by the backend.
  data_fine date NOT NULL,
  canone_mensile numeric(10, 2) NOT NULL CHECK (canone_mensile > 0),
  -- Transitorio ordinario: whose need (art. 15 of the accordo) and which one.
  esigenza_parte text CHECK (esigenza_parte IS NULL OR esigenza_parte IN ('proprietario', 'conduttore')),
  esigenza_motivo varchar(60),
  esigenza_dettaglio varchar(500),
  -- Type derived from listing regime + dates + need (never chosen by hand).
  tipo_derivato text NOT NULL CHECK (tipo_derivato IN ('transitorio_studenti', 'transitorio_ordinario', 'libero_4_4')),
  stato text NOT NULL DEFAULT 'in_attesa'
    CHECK (stato IN ('in_attesa', 'accettata', 'rifiutata', 'superata', 'ritirata')),
  created_at timestamptz NOT NULL DEFAULT now(),
  risposta_at timestamptz,
  CONSTRAINT proposte_contratto_periodo_check CHECK (data_fine > data_inizio),
  CONSTRAINT proposte_contratto_esigenza_check
    CHECK (tipo_derivato <> 'transitorio_ordinario' OR (esigenza_parte IS NOT NULL AND esigenza_motivo IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS proposte_contratto_conversazione_idx ON public.proposte_contratto (conversazione_id, created_at DESC);
-- One proposal waiting for an answer and one accepted proposal per request.
CREATE UNIQUE INDEX IF NOT EXISTS proposte_contratto_in_attesa_key
  ON public.proposte_contratto (conversazione_id) WHERE stato = 'in_attesa';
CREATE UNIQUE INDEX IF NOT EXISTS proposte_contratto_accettata_key
  ON public.proposte_contratto (conversazione_id) WHERE stato = 'accettata';

ALTER TABLE public.proposte_contratto ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.proposte_contratto FROM anon, authenticated;

-- ===================== 2. CONTRACT DOCUMENTS (chat flow) =====================

-- Files of the chat flow have no owner "wizard" (proprietario_id stays NULL):
-- they belong to the request (conversazione_id) and later to its contract.
ALTER TABLE public.contratti_documenti ALTER COLUMN proprietario_id DROP NOT NULL;
ALTER TABLE public.contratti_documenti
  ADD COLUMN IF NOT EXISTS caricato_da uuid REFERENCES public.utenti(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS conversazione_id bigint REFERENCES public.conversazioni(id) ON DELETE SET NULL;
-- Files of the import wizard were uploaded by their owner.
UPDATE public.contratti_documenti SET caricato_da = proprietario_id WHERE caricato_da IS NULL AND proprietario_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS contratti_documenti_conversazione_idx ON public.contratti_documenti (conversazione_id)
  WHERE conversazione_id IS NOT NULL;

-- ===================== 3. STUDENT DECLARATION =====================

CREATE TABLE IF NOT EXISTS public.dichiarazioni_studente (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversazione_id bigint NOT NULL REFERENCES public.conversazioni(id) ON DELETE CASCADE,
  studente_id uuid NOT NULL REFERENCES public.utenti(id) ON DELETE CASCADE,
  universita varchar(200) NOT NULL,
  corso varchar(100) NOT NULL,
  comune_residenza varchar(80) NOT NULL,
  -- Enrolment certificate or university fees receipt (PDF).
  documento_id bigint NOT NULL REFERENCES public.contratti_documenti(id) ON DELETE CASCADE,
  -- When the student ticked "dichiaro che i dati sono veri".
  veridicita_at timestamptz NOT NULL,
  stato text NOT NULL DEFAULT 'in_revisione' CHECK (stato IN ('in_revisione', 'approvata', 'rifiutata')),
  nota_admin varchar(500),
  deciso_da uuid REFERENCES public.utenti(id) ON DELETE SET NULL,
  deciso_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dichiarazioni_studente_conversazione_idx ON public.dichiarazioni_studente (conversazione_id, created_at DESC);
-- A refused declaration stays (history); only one live declaration per request.
CREATE UNIQUE INDEX IF NOT EXISTS dichiarazioni_studente_attiva_key
  ON public.dichiarazioni_studente (conversazione_id) WHERE stato IN ('in_revisione', 'approvata');

ALTER TABLE public.dichiarazioni_studente ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.dichiarazioni_studente FROM anon, authenticated;

-- ===================== 4. CONTRACTS =====================

-- New steps. The CHECK of 010 was declared inline, so Postgres named it contratti_stato_check.
ALTER TABLE public.contratti DROP CONSTRAINT IF EXISTS contratti_stato_check;
ALTER TABLE public.contratti ADD CONSTRAINT contratti_stato_check
  CHECK (stato IN ('bozza', 'in_attesa_firma', 'firmato', 'in_attesa_attestazione', 'registrato', 'rinnovato', 'concluso', 'annullato'));

ALTER TABLE public.contratti
  ADD COLUMN IF NOT EXISTS proposta_id bigint REFERENCES public.proposte_contratto(id) ON DELETE SET NULL,
  -- 4+4: end of the second term (start + 8 years - 1 day), set at the renewal.
  ADD COLUMN IF NOT EXISTS seconda_scadenza date,
  ADD COLUMN IF NOT EXISTS rinnovato_il date,
  -- Day the tenancy really ends after a recesso or a disdetta (NULL = the current term).
  ADD COLUMN IF NOT EXISTS data_fine_effettiva date,
  -- Tenant's withdrawal (6 months' notice): the day it was communicated.
  ADD COLUMN IF NOT EXISTS recesso_comunicato_il date,
  -- Owner's notice of non-renewal at the first term (art. 3 L. 431/1998).
  ADD COLUMN IF NOT EXISTS disdetta_il date,
  ADD COLUMN IF NOT EXISTS disdetta_motivo text;

DO $$ BEGIN
  ALTER TABLE public.contratti ADD CONSTRAINT contratti_disdetta_motivo_check
    CHECK (disdetta_motivo IS NULL OR disdetta_motivo IN ('art3_a', 'art3_b', 'art3_c', 'art3_d', 'art3_e', 'art3_f', 'art3_g'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.contratti ADD CONSTRAINT contratti_disdetta_check
    CHECK ((disdetta_il IS NULL) = (disdetta_motivo IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  -- Withdrawal, notice and renewal only exist on 4+4 contracts.
  ALTER TABLE public.contratti ADD CONSTRAINT contratti_eventi_4_4_check
    CHECK (tipo = 'libero_4_4' OR (recesso_comunicato_il IS NULL AND disdetta_il IS NULL AND seconda_scadenza IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- The renewal job looks for 4+4 contracts at their first term.
CREATE INDEX IF NOT EXISTS contratti_prima_scadenza_idx ON public.contratti (prima_scadenza)
  WHERE tipo = 'libero_4_4' AND stato = 'registrato';
