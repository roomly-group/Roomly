-- 025_contratti_importati.sql
--
-- SCHEMA migration: imported contracts and the Napoli canone concordato rules
-- (decisions of December 2026, "Fase A").
--
--   1. Listings: rent regime (concordato / libero) and the data the Napoli
--      territorial agreement needs to compute the allowed rent (dati_concordato).
--   2. Contracts: contract types (transitorio studenti, transitorio ordinario,
--      4+4 libero), contracts imported by the owner with an external tenant,
--      payment day/method, "Gestione Roomly", Roomly guarantee review.
--   3. contratti_documenti: PDF files of a contract (the contract, the
--      registration receipt, renewals, addenda, closures...).
--   4. Payments: method (Stripe, bank transfer, cash, paid outside Roomly
--      before the import) and due date; genera_rate_contratto() creates the
--      monthly rows of a contract.
--   5. Private bucket "contratti" (PDF only, 10 MB).
--
-- Same access model as 008/010/024: RLS on with no policies, only the backend
-- (service role) reads and writes. Additive, safe to run more than once.
-- Run it BEFORE deploying the backend that reads these columns.

-- ===================== 1. LISTINGS =====================

ALTER TABLE public.stanze ADD COLUMN IF NOT EXISTS regime_canone text NOT NULL DEFAULT 'concordato';
DO $$ BEGIN
  ALTER TABLE public.stanze ADD CONSTRAINT stanze_regime_canone_check
    CHECK (regime_canone IN ('concordato', 'libero'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- When the owner confirmed the free-regime warning (cedolare 21%, no IMU relief).
ALTER TABLE public.stanze ADD COLUMN IF NOT EXISTS regime_libero_confermato_at timestamptz;
DO $$ BEGIN
  ALTER TABLE public.stanze ADD CONSTRAINT stanze_regime_libero_confermato_check
    CHECK (regime_canone <> 'libero' OR regime_libero_confermato_at IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- Cadastral section/sheet, surfaces, features... validated by the backend
-- (ConcordatoListingData in api-zod/src/concordato-napoli.ts).
ALTER TABLE public.stanze ADD COLUMN IF NOT EXISTS dati_concordato jsonb;

-- ===================== 2. CONTRACTS =====================

-- Imported contracts may have a tenant who is not on Roomly.
ALTER TABLE public.contratti ALTER COLUMN studente_id DROP NOT NULL;

ALTER TABLE public.contratti
  ADD COLUMN IF NOT EXISTS inquilino_nome varchar(80),
  ADD COLUMN IF NOT EXISTS inquilino_cognome varchar(80),
  ADD COLUMN IF NOT EXISTS inquilino_codice_fiscale varchar(16),
  ADD COLUMN IF NOT EXISTS inquilino_email varchar(254),
  -- Student contracts only: where the tenant lives and studies.
  ADD COLUMN IF NOT EXISTS inquilino_comune_residenza varchar(80),
  ADD COLUMN IF NOT EXISTS inquilino_universita varchar(200),
  ADD COLUMN IF NOT EXISTS regime_canone text NOT NULL DEFAULT 'concordato',
  ADD COLUMN IF NOT EXISTS origine text NOT NULL DEFAULT 'roomly',
  ADD COLUMN IF NOT EXISTS stato_import text,
  ADD COLUMN IF NOT EXISTS nota_admin_import varchar(500),
  ADD COLUMN IF NOT EXISTS import_deciso_at timestamptz,
  ADD COLUMN IF NOT EXISTS gestione boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS metodo_pagamento text,
  ADD COLUMN IF NOT EXISTS giorno_pagamento smallint,
  ADD COLUMN IF NOT EXISTS cedolare_secca boolean,
  ADD COLUMN IF NOT EXISTS spese_mensili numeric(10, 2),
  -- 4+4: end of the first term (start + 4 years); data_fine is the current term.
  ADD COLUMN IF NOT EXISTS prima_scadenza date,
  -- Transitorio ordinario: whose need (art. 15 of the accordo) and which one.
  ADD COLUMN IF NOT EXISTS esigenza_parte text,
  ADD COLUMN IF NOT EXISTS esigenza_motivo varchar(60),
  ADD COLUMN IF NOT EXISTS esigenza_dettaglio varchar(500);

-- Contract types: 010 only allowed 'transitorio_studenti'.
ALTER TABLE public.contratti DROP CONSTRAINT IF EXISTS contratti_tipo_check;
ALTER TABLE public.contratti ADD CONSTRAINT contratti_tipo_check
  CHECK (tipo IN ('transitorio_studenti', 'transitorio_ordinario', 'libero_4_4'));

DO $$ BEGIN
  ALTER TABLE public.contratti ADD CONSTRAINT contratti_regime_canone_check
    CHECK (regime_canone IN ('concordato', 'libero'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.contratti ADD CONSTRAINT contratti_origine_check
    CHECK (origine IN ('roomly', 'importato'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.contratti ADD CONSTRAINT contratti_stato_import_check
    CHECK (stato_import IS NULL OR stato_import IN ('confermato', 'garanzia_in_revisione', 'garanzia_approvata', 'garanzia_rifiutata'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.contratti ADD CONSTRAINT contratti_metodo_pagamento_check
    CHECK (metodo_pagamento IS NULL OR metodo_pagamento IN ('stripe', 'bonifico', 'contanti'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.contratti ADD CONSTRAINT contratti_giorno_pagamento_check
    CHECK (giorno_pagamento IS NULL OR giorno_pagamento BETWEEN 1 AND 31);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.contratti ADD CONSTRAINT contratti_spese_mensili_check
    CHECK (spese_mensili IS NULL OR spese_mensili >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  -- Codice fiscale: 16 letters/digits, uppercase (omocodia replaces digits with letters).
  ALTER TABLE public.contratti ADD CONSTRAINT contratti_codice_fiscale_check
    CHECK (inquilino_codice_fiscale IS NULL OR inquilino_codice_fiscale ~ '^[A-Z0-9]{16}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.contratti ADD CONSTRAINT contratti_esigenza_parte_check
    CHECK (esigenza_parte IS NULL OR esigenza_parte IN ('proprietario', 'conduttore'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  -- A Roomly contract always has a Roomly student.
  ALTER TABLE public.contratti ADD CONSTRAINT contratti_studente_roomly_check
    CHECK (origine = 'importato' OR studente_id IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  -- Required fields of an imported contract (team decision, point 13).
  ALTER TABLE public.contratti ADD CONSTRAINT contratti_importato_campi_check
    CHECK (origine <> 'importato' OR (
      inquilino_nome IS NOT NULL AND inquilino_cognome IS NOT NULL
      AND inquilino_codice_fiscale IS NOT NULL AND inquilino_email IS NOT NULL
      AND giorno_pagamento IS NOT NULL AND metodo_pagamento IS NOT NULL
      AND registrato_il IS NOT NULL AND estremi_registrazione IS NOT NULL
      AND stato_import IS NOT NULL
    ));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  -- "Gestione Roomly" means the rent is paid on Roomly with Stripe.
  ALTER TABLE public.contratti ADD CONSTRAINT contratti_gestione_check
    CHECK (NOT gestione OR metodo_pagamento = 'stripe');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.contratti ADD CONSTRAINT contratti_esigenza_check
    CHECK (tipo <> 'transitorio_ordinario' OR (esigenza_parte IS NOT NULL AND esigenza_motivo IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.contratti ADD CONSTRAINT contratti_prima_scadenza_check
    CHECK (tipo <> 'libero_4_4' OR prima_scadenza IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS contratti_inquilino_cf_idx ON public.contratti (inquilino_codice_fiscale)
  WHERE inquilino_codice_fiscale IS NOT NULL;
CREATE INDEX IF NOT EXISTS contratti_inquilino_email_idx ON public.contratti (lower(inquilino_email))
  WHERE inquilino_email IS NOT NULL;

-- ===================== 3. CONTRACT DOCUMENTS =====================

CREATE TABLE IF NOT EXISTS public.contratti_documenti (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- NULL while the owner is still in the import wizard (file uploaded, contract
  -- not confirmed yet). The backend removes such rows after a day.
  contratto_id bigint REFERENCES public.contratti(id) ON DELETE RESTRICT,
  proprietario_id uuid NOT NULL REFERENCES public.utenti(id) ON DELETE RESTRICT,
  tipo text NOT NULL CHECK (tipo IN (
    'contratto', 'ricevuta_registrazione', 'esigenza', 'iscrizione_universita',
    'rinnovo', 'addendum', 'chiusura', 'attestazione'
  )),
  -- Path in the "contratti" bucket: <owner id>/<uuid>.pdf
  percorso text NOT NULL UNIQUE,
  sha256 char(64) NOT NULL,
  dimensione integer NOT NULL CHECK (dimensione > 0),
  -- Renewal/addendum/closure: the day it takes effect.
  efficacia_dal date,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS contratti_documenti_contratto_idx ON public.contratti_documenti (contratto_id);
-- Same file twice for the same owner = duplicate (team decision, point 14).
CREATE UNIQUE INDEX IF NOT EXISTS contratti_documenti_hash_key ON public.contratti_documenti (proprietario_id, sha256);

ALTER TABLE public.contratti_documenti ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.contratti_documenti FROM anon, authenticated;

-- ===================== 4. PAYMENTS =====================

ALTER TABLE public.pagamenti ADD COLUMN IF NOT EXISTS metodo text NOT NULL DEFAULT 'stripe';
DO $$ BEGIN
  -- esterno = paid outside Roomly before the contract was imported (method unknown).
  ALTER TABLE public.pagamenti ADD CONSTRAINT pagamenti_metodo_check
    CHECK (metodo IN ('stripe', 'bonifico', 'contanti', 'esterno'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE public.pagamenti ADD COLUMN IF NOT EXISTS scadenza date;

-- Creates the monthly rent rows of a contract from p_dal to its end date.
--   months before p_oggi's month: already paid outside Roomly (stato pagato, metodo esterno)
--   later months: waiting, with the contract's method; p_trattenuta = Roomly's
--   monthly fee when the contract has "Gestione Roomly" (0 otherwise).
-- Months that already have a live row are left alone. Returns the rows created.
CREATE OR REPLACE FUNCTION public.genera_rate_contratto(
  p_contratto bigint,
  p_dal date,
  p_oggi date,
  p_trattenuta numeric
) RETURNS integer
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_contratto public.contratti%ROWTYPE;
  v_mese date;
  v_ultimo date;
  v_giorno integer;
  v_creati integer := 0;
  v_righe integer;
BEGIN
  SELECT * INTO v_contratto FROM public.contratti WHERE id = p_contratto;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Contract % not found', p_contratto USING ERRCODE = 'P0002';
  END IF;
  IF v_contratto.metodo_pagamento IS NULL OR v_contratto.giorno_pagamento IS NULL THEN
    RAISE EXCEPTION 'Contract % has no payment method or day', p_contratto USING ERRCODE = '22023';
  END IF;

  v_mese := date_trunc('month', greatest(p_dal, v_contratto.data_inizio))::date;
  v_ultimo := date_trunc('month', v_contratto.data_fine)::date;
  WHILE v_mese <= v_ultimo LOOP
    -- Payment day clamped to the month's last day (31 → 30 in April).
    v_giorno := least(v_contratto.giorno_pagamento, extract(day FROM (v_mese + interval '1 month - 1 day'))::integer);
    INSERT INTO public.pagamenti (contratto_id, tipo, mese, canone, trattenuta_proprietario, stato, metodo, scadenza, pagato_at)
    VALUES (
      p_contratto,
      'affitto',
      v_mese,
      v_contratto.canone_mensile,
      CASE WHEN v_mese < date_trunc('month', p_oggi)::date THEN 0
           WHEN v_contratto.gestione THEN least(v_contratto.canone_mensile, p_trattenuta)
           ELSE 0 END,
      CASE WHEN v_mese < date_trunc('month', p_oggi)::date THEN 'pagato' ELSE 'in_attesa' END,
      CASE WHEN v_mese < date_trunc('month', p_oggi)::date THEN 'esterno' ELSE v_contratto.metodo_pagamento END,
      make_date(extract(year FROM v_mese)::integer, extract(month FROM v_mese)::integer, v_giorno),
      CASE WHEN v_mese < date_trunc('month', p_oggi)::date THEN now() ELSE NULL END
    )
    ON CONFLICT (contratto_id, mese) WHERE tipo = 'affitto' AND stato <> 'annullato' DO NOTHING;
    GET DIAGNOSTICS v_righe = ROW_COUNT;
    v_creati := v_creati + v_righe;
    v_mese := (v_mese + interval '1 month')::date;
  END LOOP;
  RETURN v_creati;
END;
$$;

-- Only the backend calls it (same rule as 014).
REVOKE EXECUTE ON FUNCTION public.genera_rate_contratto(bigint, date, date, numeric) FROM PUBLIC, anon, authenticated;

-- ===================== 5. PRIVATE BUCKET =====================

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('contratti', 'contratti', false, 10485760, ARRAY['application/pdf'])
ON CONFLICT (id) DO UPDATE
  SET public = false, file_size_limit = EXCLUDED.file_size_limit, allowed_mime_types = EXCLUDED.allowed_mime_types;
-- No policy on storage.objects for this bucket: anon/authenticated get nothing,
-- the backend uses the service role and short-lived signed URLs (as in 015).
