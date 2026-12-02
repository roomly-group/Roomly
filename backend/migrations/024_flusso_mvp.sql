-- 024_flusso_mvp.sql
--
-- SCHEMA + DATA migration: the MVP flow agreed in December 2026.
--
--   1. Listings: deposit/guarantee choice (garanzia_modalita) and the Roomly
--      check visit (verifica_stato). A new listing starts 'in_verifica' and is
--      not public until an admin marks it 'verificato' after the "visita di
--      verifica". Listings that are already online are set 'verificato' so
--      nothing disappears from search when this runs.
--   2. City names: the address picker returned English names ("Naples",
--      "Rome"); the frontend now asks for Italian ones, this fixes old rows.
--   3. Guarantee pre-approval for students (parents' income documents),
--      reviewed by an admin. Files go to the private bucket "garanzie".
--   4. Room visits between student and owner: the owner's free slots and the
--      booked visits (reminders, "Ti è piaciuta?", owner no-shows).
--   5. Deposit or guarantee chosen by the student on an accepted request.
--   6. Payments (Stripe Connect): owner connected account and one row per
--      payment (entry fee + first month at signing, monthly rent after).
--
-- Same access model as 008/010: RLS on with no policies, only the backend
-- (service role) reads and writes these tables.
--
-- Additive, safe to run more than once. Run it BEFORE deploying the backend
-- that reads these columns.

-- ===================== 1. LISTINGS =====================

ALTER TABLE public.stanze
  ADD COLUMN IF NOT EXISTS garanzia_modalita text NOT NULL DEFAULT 'solo_cauzione';
DO $$ BEGIN
  ALTER TABLE public.stanze ADD CONSTRAINT stanze_garanzia_modalita_check
    CHECK (garanzia_modalita IN ('solo_cauzione', 'cauzione_o_garanzia', 'solo_garanzia'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Existing rows get 'verificato' (they are online today); new ones start 'in_verifica'.
ALTER TABLE public.stanze
  ADD COLUMN IF NOT EXISTS verifica_stato text NOT NULL DEFAULT 'verificato';
ALTER TABLE public.stanze ALTER COLUMN verifica_stato SET DEFAULT 'in_verifica';
DO $$ BEGIN
  ALTER TABLE public.stanze ADD CONSTRAINT stanze_verifica_stato_check
    CHECK (verifica_stato IN ('in_verifica', 'verificato'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE public.stanze ADD COLUMN IF NOT EXISTS verificato_at timestamptz;

-- ===================== 2. CITY NAMES =====================

UPDATE public.stanze SET citta = 'Napoli' WHERE citta = 'Naples';
UPDATE public.stanze SET citta = 'Roma' WHERE citta = 'Rome';

-- ===================== 3. GUARANTEE PRE-APPROVAL =====================

CREATE TABLE IF NOT EXISTS public.garanzie_preapprovazioni (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  studente_id uuid NOT NULL UNIQUE REFERENCES public.utenti(id) ON DELETE CASCADE,
  stato text NOT NULL DEFAULT 'in_revisione'
    CHECK (stato IN ('in_revisione', 'approvata', 'rifiutata')),
  -- Storage paths in the "garanzie" bucket: <student id>/<file>.
  documenti text[] NOT NULL DEFAULT '{}',
  nota_admin varchar(500),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deciso_at timestamptz
);
ALTER TABLE public.garanzie_preapprovazioni ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.garanzie_preapprovazioni FROM anon, authenticated;

INSERT INTO storage.buckets (id, name, public)
VALUES ('garanzie', 'garanzie', false)
ON CONFLICT (id) DO NOTHING;

-- ===================== 4. ROOM VISITS =====================

CREATE TABLE IF NOT EXISTS public.visite_disponibilita (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  stanza_id bigint NOT NULL REFERENCES public.stanze(id) ON DELETE CASCADE,
  inizio timestamptz NOT NULL,
  fine timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT visite_disponibilita_periodo_check CHECK (fine > inizio)
);
CREATE INDEX IF NOT EXISTS visite_disponibilita_stanza_idx ON public.visite_disponibilita (stanza_id, inizio);
CREATE UNIQUE INDEX IF NOT EXISTS visite_disponibilita_stanza_inizio_key ON public.visite_disponibilita (stanza_id, inizio);

CREATE TABLE IF NOT EXISTS public.visite (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  disponibilita_id bigint REFERENCES public.visite_disponibilita(id) ON DELETE SET NULL,
  conversazione_id bigint NOT NULL REFERENCES public.conversazioni(id) ON DELETE CASCADE,
  stanza_id bigint NOT NULL REFERENCES public.stanze(id) ON DELETE CASCADE,
  inizio timestamptz NOT NULL,
  fine timestamptz NOT NULL,
  stato text NOT NULL DEFAULT 'confermata'
    CHECK (stato IN ('confermata', 'annullata', 'svolta', 'proprietario_assente')),
  promemoria_inviato_at timestamptz,
  dopo_visita_inviato_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT visite_periodo_check CHECK (fine > inizio)
);
CREATE INDEX IF NOT EXISTS visite_conversazione_idx ON public.visite (conversazione_id);
CREATE INDEX IF NOT EXISTS visite_stanza_stato_idx ON public.visite (stanza_id, stato);
-- One live booking per free slot.
CREATE UNIQUE INDEX IF NOT EXISTS visite_disponibilita_confermata_key
  ON public.visite (disponibilita_id) WHERE stato = 'confermata' AND disponibilita_id IS NOT NULL;
-- One live booking per request.
CREATE UNIQUE INDEX IF NOT EXISTS visite_conversazione_confermata_key
  ON public.visite (conversazione_id) WHERE stato = 'confermata';

ALTER TABLE public.visite_disponibilita ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.visite ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.visite_disponibilita FROM anon, authenticated;
REVOKE ALL ON public.visite FROM anon, authenticated;

-- ===================== 5. DEPOSIT OR GUARANTEE =====================

ALTER TABLE public.conversazioni ADD COLUMN IF NOT EXISTS copertura text;
DO $$ BEGIN
  ALTER TABLE public.conversazioni ADD CONSTRAINT conversazioni_copertura_check
    CHECK (copertura IS NULL OR copertura IN ('cauzione', 'garanzia'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE public.conversazioni ADD COLUMN IF NOT EXISTS copertura_scelta_at timestamptz;

-- ===================== 6. PAYMENTS =====================

ALTER TABLE public.utenti ADD COLUMN IF NOT EXISTS stripe_account_id varchar(64);
ALTER TABLE public.contratti ADD COLUMN IF NOT EXISTS ingresso_confermato_il date;

CREATE TABLE IF NOT EXISTS public.pagamenti (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contratto_id bigint NOT NULL REFERENCES public.contratti(id) ON DELETE RESTRICT,
  -- firma: entry fee + first month, paid by the student at signing.
  -- affitto: one monthly rent after moving in.
  tipo text NOT NULL CHECK (tipo IN ('firma', 'affitto')),
  -- For 'affitto': the month it pays, as YYYY-MM-01.
  mese date,
  quota_ingresso numeric(10, 2) NOT NULL DEFAULT 0 CHECK (quota_ingresso >= 0),
  canone numeric(10, 2) NOT NULL CHECK (canone >= 0),
  -- What Roomly keeps from the rent before it goes to the owner (€60/€99 on the first month, €25 after).
  trattenuta_proprietario numeric(10, 2) NOT NULL DEFAULT 0 CHECK (trattenuta_proprietario >= 0),
  stato text NOT NULL DEFAULT 'in_attesa'
    CHECK (stato IN ('in_attesa', 'pagato', 'trasferito', 'rimborsato', 'annullato')),
  stripe_checkout_session_id varchar(255) UNIQUE,
  stripe_payment_intent_id varchar(255),
  stripe_transfer_id varchar(255),
  pagato_at timestamptz,
  trasferito_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pagamenti_contratto_idx ON public.pagamenti (contratto_id);
CREATE UNIQUE INDEX IF NOT EXISTS pagamenti_firma_key ON public.pagamenti (contratto_id)
  WHERE tipo = 'firma' AND stato <> 'annullato';
CREATE UNIQUE INDEX IF NOT EXISTS pagamenti_affitto_mese_key ON public.pagamenti (contratto_id, mese)
  WHERE tipo = 'affitto' AND stato <> 'annullato';

ALTER TABLE public.pagamenti ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pagamenti FROM anon, authenticated;
