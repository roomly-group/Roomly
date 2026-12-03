import { useMemo } from 'react';
import { CircleAlert, CircleCheck, Scale } from 'lucide-react';
import {
  CONCORDATO_FEATURES,
  CONCORDATO_FLAT_TAX_PCT,
  ConcordatoListingData,
  CONTRACT_CITY,
  FREE_CONTRACT_TENANT_NOTICE_MONTHS,
  FREE_REGIME_FLAT_TAX_PCT,
  NAPOLI_SECTION_CODES,
  NAPOLI_SECTIONS,
  SURFACE_KINDS,
  areaOf,
  concordatoRentRange,
  conventionalSurface,
  italianCityName,
  prestigeStreetsFor,
  type ConcordatoFeature,
  type ContractType,
  type NapoliSection,
  type RentRegime,
  type SurfaceKind,
  type UpdateListingConcordatoBody,
} from '@workspace/api-zod';
import { useLanguage } from '@/lib/i18n';
import { useFormat } from '@/hooks/use-format';
import { cn } from '@/lib/utils';

// Rent regime of a listing (concordato by default, libero after an explicit
// warning) and the Napoli canone concordato data the territorial agreement
// needs, with a live preview of the rent allowed. Used by the listing forms
// and by step 2 of "Importa contratto". The rules live in api-zod
// (concordato-napoli.ts), shared with the backend, which checks them again.

type TranslationKey = Parameters<ReturnType<typeof useLanguage>['t']>[0];

// ===================== CONFIGURATION =====================

/** Shared look of the choice chips (same shape as DepositModeField). */
const CHIP_CLASS = 'min-h-11 rounded-full border px-4 text-left text-sm font-black transition-colors';
const CHIP_ON = 'border-shutter bg-mint-mist text-pine';
const CHIP_OFF = 'border-field bg-paper text-pine hover:border-shutter';
const LABEL_CLASS = 'block text-sm font-black text-pine';
const HINT_CLASS = 'mb-2 mt-0.5 block text-xs font-bold text-sage';
const ERROR_CLASS = 'mt-2 flex items-start gap-1.5 text-xs font-bold text-terracotta';
/** Largest value accepted in the m² fields (same as the server schema). */
const SQM_MAX = 2000;
/** Rooms sharing the common areas, when the owner rents a single room. */
const ROOMS_SHARING_MAX = 20;
/** Contract types whose range is shown in the listing form. */
const LISTING_PREVIEW_TYPES: ConcordatoType[] = ['transitorio_studenti', 'transitorio_ordinario'];

/** Increases the owner can tick (flags of ConcordatoListingData). */
const EXTRA_FLAGS = [
  { key: 'classAAfter2013', label: 'concordato.classA' },
  { key: 'fullyFurnished', label: 'concordato.furnished' },
  { key: 'wideView', label: 'concordato.wideView' },
  { key: 'energySaving', label: 'concordato.energySaving' },
  { key: 'garden', label: 'concordato.garden' },
] as const satisfies readonly { key: keyof ConcordatoListingData; label: TranslationKey }[];

const RANGE_LABELS: Record<ConcordatoType, TranslationKey> = {
  transitorio_studenti: 'concordato.rangeStudents',
  transitorio_ordinario: 'concordato.rangeOrdinary',
};

// ===================== DRAFT (form state) =====================

type ConcordatoType = Exclude<ContractType, 'libero_4_4'>;
type ExtraFlag = (typeof EXTRA_FLAGS)[number]['key'];

/** What the owner is typing: numbers stay strings until they are checked. */
export type ConcordatoDraft = {
  section: NapoliSection | '';
  sheet: string;
  prestigeStreet: string;
  surfaces: Partial<Record<SurfaceKind, string>>;
  features: ConcordatoFeature[];
  isRoom: boolean;
  roomSqm: string;
  sharedSqm: string;
  roomsSharing: string;
} & Record<ExtraFlag, boolean>;

export const EMPTY_CONCORDATO_DRAFT: ConcordatoDraft = {
  section: '',
  sheet: '',
  prestigeStreet: '',
  surfaces: {},
  features: [],
  classAAfter2013: false,
  fullyFurnished: false,
  wideView: false,
  energySaving: false,
  garden: false,
  isRoom: true,
  roomSqm: '',
  sharedSqm: '',
  roomsSharing: '',
};

/** Accepts "12,5" as well as "12.5"; empty or not a number gives NaN. */
const toNumber = (value: string | undefined) => (value && value.trim() ? Number(value.replace(',', '.')) : NaN);

export function draftFromConcordato(data: ConcordatoListingData | null | undefined): ConcordatoDraft {
  if (!data) return EMPTY_CONCORDATO_DRAFT;
  return {
    section: data.section,
    sheet: String(data.sheet),
    prestigeStreet: data.prestigeStreet ?? '',
    surfaces: Object.fromEntries(Object.entries(data.surfaces).map(([kind, sqm]) => [kind, sqm == null ? '' : String(sqm)])),
    features: [...data.features],
    classAAfter2013: data.classAAfter2013,
    fullyFurnished: data.fullyFurnished,
    wideView: data.wideView,
    energySaving: data.energySaving,
    garden: data.garden,
    isRoom: data.portion != null,
    roomSqm: data.portion ? String(data.portion.roomSqm) : '',
    sharedSqm: data.portion ? String(data.portion.sharedSqm) : '',
    roomsSharing: data.portion ? String(data.portion.roomsSharing) : '',
  };
}

/** True when the owner has not started filling the Napoli data. */
export const isConcordatoDraftEmpty = (draft: ConcordatoDraft) => !draft.section && !draft.sheet.trim() && !draft.surfaces.utile?.trim();

/** The checked data, or null when something is missing or not valid. */
export function concordatoFromDraft(draft: ConcordatoDraft): ConcordatoListingData | null {
  const surfaces: Partial<Record<SurfaceKind, number>> = {};
  for (const kind of SURFACE_KINDS) {
    const sqm = toNumber(draft.surfaces[kind]);
    if (!Number.isNaN(sqm)) surfaces[kind] = sqm;
  }
  const parsed = ConcordatoListingData.safeParse({
    section: draft.section || undefined,
    sheet: toNumber(draft.sheet),
    prestigeStreet: draft.prestigeStreet || null,
    surfaces,
    features: draft.features,
    classAAfter2013: draft.classAAfter2013,
    fullyFurnished: draft.fullyFurnished,
    wideView: draft.wideView,
    energySaving: draft.energySaving,
    garden: draft.garden,
    portion: draft.isRoom
      ? { roomSqm: toNumber(draft.roomSqm), sharedSqm: toNumber(draft.sharedSqm) || 0, roomsSharing: toNumber(draft.roomsSharing) || 1 }
      : null,
  });
  return parsed.success ? parsed.data : null;
}

/** Listing form state: the regime and, for concordato in Napoli, the data. */
export type ListingRegimeDraft = { regime: RentRegime; freeConfirmed: boolean; concordato: ConcordatoDraft };

export const DEFAULT_LISTING_REGIME: ListingRegimeDraft = { regime: 'concordato', freeConfirmed: false, concordato: EMPTY_CONCORDATO_DRAFT };

export const isNapoli = (city: string | null | undefined) => Boolean(city) && italianCityName(city ?? '') === CONTRACT_CITY;

/**
 * Body for PUT /owner/listings/:id/concordato, or why it cannot be saved yet:
 *   confirm     canone libero chosen without ticking the warning
 *   incomplete  Napoli data started but not complete (empty is fine)
 */
export function listingRegimeBody(draft: ListingRegimeDraft): UpdateListingConcordatoBody | 'confirm' | 'incomplete' {
  if (draft.regime === 'libero') return draft.freeConfirmed ? { regime: 'libero', freeRegimeConfirmed: true, data: null } : 'confirm';
  if (isConcordatoDraftEmpty(draft.concordato)) return { regime: 'concordato', freeRegimeConfirmed: false, data: null };
  const data = concordatoFromDraft(draft.concordato);
  return data ? { regime: 'concordato', freeRegimeConfirmed: false, data } : 'incomplete';
}

// ===================== PIECES =====================

function Chip({ on, onClick, children, testId }: { on: boolean; onClick: () => void; children: React.ReactNode; testId?: string }) {
  return (
    <button type="button" aria-pressed={on} onClick={onClick} className={cn(CHIP_CLASS, on ? CHIP_ON : CHIP_OFF)} data-testid={testId}>
      {children}
    </button>
  );
}

function SqmInput({ label, value, onChange, testId }: { label: string; value: string; onChange: (value: string) => void; testId?: string }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-xs font-extrabold text-pine">{label}</span>
      <input
        type="number"
        inputMode="decimal"
        min={0}
        max={SQM_MAX}
        step="0.01"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="form-input"
        data-testid={testId}
      />
    </label>
  );
}

/** "Canone concordato / Canone libero", with the warning the owner must accept for libero. */
export function RentRegimeField({
  regime,
  freeConfirmed,
  onChange,
  showConfirmError,
}: {
  regime: RentRegime;
  freeConfirmed: boolean;
  onChange: (next: { regime: RentRegime; freeConfirmed: boolean }) => void;
  showConfirmError?: boolean;
}) {
  const { t } = useLanguage();
  const fill = (text: string) =>
    text
      .replace('{free}', String(FREE_REGIME_FLAT_TAX_PCT))
      .replace('{concordato}', String(CONCORDATO_FLAT_TAX_PCT))
      .replace('{notice}', String(FREE_CONTRACT_TENANT_NOTICE_MONTHS));
  const options: { value: RentRegime; title: TranslationKey; text: TranslationKey }[] = [
    { value: 'concordato', title: 'concordato.regimeConcordato', text: 'concordato.regimeConcordatoText' },
    { value: 'libero', title: 'concordato.regimeLibero', text: 'concordato.regimeLiberoText' },
  ];
  return (
    <fieldset className="mb-5">
      <legend className={LABEL_CLASS}>{t('concordato.regimeLabel')}</legend>
      <span className={HINT_CLASS}>{t('concordato.regimeHint')}</span>
      <div className="grid gap-2 sm:grid-cols-2">
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            aria-pressed={regime === option.value}
            onClick={() => onChange({ regime: option.value, freeConfirmed: option.value === 'libero' ? freeConfirmed : false })}
            className={cn('rounded-xl border p-4 text-left transition-colors', regime === option.value ? CHIP_ON : CHIP_OFF)}
            data-testid={`button-regime-${option.value}`}
          >
            <span className="block text-sm font-black">{t(option.title)}</span>
            <span className="mt-1 block text-xs font-bold leading-5 text-sage">{t(option.text)}</span>
          </button>
        ))}
      </div>
      {regime === 'libero' && (
        <div className="mt-3 rounded-xl bg-cream p-4" role="note">
          <p className="flex items-center gap-2 text-sm font-black text-pine">
            <CircleAlert size={16} className="shrink-0 text-terracotta" aria-hidden /> {t('concordato.freeWarningTitle')}
          </p>
          <p className="mt-1.5 text-sm leading-6 text-ink">{fill(t('concordato.freeWarningText'))}</p>
          <label className="mt-3 flex min-h-11 cursor-pointer items-center gap-3 text-sm font-black text-pine">
            <input
              type="checkbox"
              checked={freeConfirmed}
              onChange={(event) => onChange({ regime: 'libero', freeConfirmed: event.target.checked })}
              className="h-5 w-5 shrink-0 accent-shutter"
              data-testid="checkbox-free-regime-confirm"
            />
            {t('concordato.freeConfirm')}
          </label>
          {showConfirmError && !freeConfirmed && (
            <p className={ERROR_CLASS} role="alert">
              <CircleAlert size={14} className="mt-0.5 shrink-0" aria-hidden /> {t('concordato.freeConfirmRequired')}
            </p>
          )}
        </div>
      )}
    </fieldset>
  );
}

/** Live "Canone ammesso" box for the given contract types. */
function RangePreview({ data, types, price }: { data: ConcordatoListingData | null; types: ConcordatoType[]; price?: number }) {
  const { t } = useLanguage();
  const format = useFormat();
  const ranges = useMemo(
    () => (data ? types.map((type) => ({ type, result: concordatoRentRange(data, type) })) : []),
    [data, types],
  );
  const valid = ranges.flatMap((item) => (item.result.ok ? [{ type: item.type, range: item.result.range }] : []));
  if (!valid.length) {
    return <p className="rounded-xl bg-cream px-4 py-3 text-sm font-bold text-sage">{t('concordato.rangeIncomplete')}</p>;
  }
  const first = valid[0].range;
  const outside = price != null && price > 0 && valid.every(({ range }) => price < range.monthlyMin || price > range.monthlyMax);
  return (
    <div className="rounded-xl bg-mint-mist px-4 py-3" data-testid="text-concordato-range">
      <p className="flex items-center gap-2 text-sm font-black text-pine">
        <Scale size={16} aria-hidden /> {t('concordato.rangeTitle')}
      </p>
      <ul className="mt-1.5 space-y-1">
        {valid.map(({ type, range }) => (
          <li key={type} className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
            {types.length > 1 && <span className="font-bold text-pine-text">{t(RANGE_LABELS[type])}</span>}
            <span className="font-black tabular-nums text-pine">
              {t('concordato.rangeValue').replace('{min}', format.price(range.monthlyMin)).replace('{max}', format.price(range.monthlyMax))}
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-1 text-xs font-bold text-sage">
        {t('concordato.rangeMeta')
          .replace('{area}', String(first.area))
          .replace('{band}', String(first.band))
          .replace('{sqm}', String(first.conventionalSqm))}
      </p>
      {outside && (
        <p className={ERROR_CLASS} role="alert">
          <CircleAlert size={14} className="mt-0.5 shrink-0" aria-hidden /> {t('concordato.priceOutOfRange')}
        </p>
      )}
    </div>
  );
}

/** The "Canone concordato – Napoli" data: cadastral place, surfaces, features, increases, room share. */
export function ConcordatoFields({
  value,
  onChange,
  price,
  types = LISTING_PREVIEW_TYPES,
  showErrors,
}: {
  value: ConcordatoDraft;
  onChange: (next: ConcordatoDraft) => void;
  /** Rent the owner wrote, checked against the range. */
  price?: number;
  /** Contract types whose range is shown (the import passes the one derived from the dates). */
  types?: ConcordatoType[];
  showErrors?: boolean;
}) {
  const { t } = useLanguage();
  const set = (patch: Partial<ConcordatoDraft>) => onChange({ ...value, ...patch });
  const sheet = toNumber(value.sheet);
  const sheetValid = Number.isInteger(sheet) && sheet > 0;
  const area = value.section && sheetValid ? areaOf(value.section, sheet) : null;
  const streets = useMemo(
    () => (value.section && sheetValid ? prestigeStreetsFor(value.section, sheet) : []),
    [value.section, sheet, sheetValid],
  );
  const data = useMemo(() => concordatoFromDraft(value), [value]);
  const conventional = conventionalSurface(
    Object.fromEntries(SURFACE_KINDS.map((kind) => [kind, toNumber(value.surfaces[kind]) || 0])) as Record<SurfaceKind, number>,
  );
  const toggleFeature = (feature: ConcordatoFeature) =>
    set({ features: value.features.includes(feature) ? value.features.filter((item) => item !== feature) : [...value.features, feature] });

  return (
    <section className="mb-5 rounded-2xl border border-line bg-paper p-4 sm:p-5" aria-labelledby="concordato-title" data-testid="section-concordato">
      <h3 id="concordato-title" className="text-base font-black tracking-[-0.02em] text-pine">
        {t('concordato.title')}
      </h3>
      <p className="mt-1 text-xs font-bold leading-5 text-sage">{t('concordato.subtitle')}</p>

      {/* Cadastral place: section + sheet give the area (Allegato A). */}
      <div className="mt-4 grid gap-3 sm:grid-cols-[1fr_140px]">
        <label className="block">
          <span className="mb-1.5 block text-xs font-extrabold text-pine">{t('concordato.section')}</span>
          <select
            value={value.section}
            onChange={(event) => set({ section: event.target.value as NapoliSection | '', prestigeStreet: '' })}
            className="form-input h-12"
            aria-invalid={showErrors && !value.section}
            data-testid="select-concordato-section"
          >
            <option value="">{t('concordato.sectionPlaceholder')}</option>
            {NAPOLI_SECTION_CODES.map((code) => (
              <option key={code} value={code}>
                {NAPOLI_SECTIONS[code]} ({code})
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="mb-1.5 block text-xs font-extrabold text-pine">{t('concordato.sheet')}</span>
          <input
            type="number"
            inputMode="numeric"
            min={1}
            max={200}
            value={value.sheet}
            onChange={(event) => set({ sheet: event.target.value, prestigeStreet: '' })}
            className="form-input"
            aria-invalid={showErrors && !sheetValid}
            data-testid="input-concordato-sheet"
          />
        </label>
      </div>
      {value.section && sheetValid && (
        <p className={cn('mt-2 flex items-start gap-1.5 text-xs font-bold', area ? 'text-shutter' : 'text-terracotta')}>
          {area ? <CircleCheck size={14} className="mt-0.5 shrink-0" aria-hidden /> : <CircleAlert size={14} className="mt-0.5 shrink-0" aria-hidden />}
          {area ? t('concordato.area').replace('{n}', String(area)) : t('concordato.sheetUnknown')}
        </p>
      )}

      {streets.length > 0 && (
        <label className="mt-4 block">
          <span className="block text-xs font-extrabold text-pine">{t('concordato.prestigeStreet')}</span>
          <span className="mb-1.5 mt-0.5 block text-xs font-bold text-sage">{t('concordato.prestigeStreetHint')}</span>
          <select
            value={value.prestigeStreet}
            onChange={(event) => set({ prestigeStreet: event.target.value })}
            className="form-input h-12"
            data-testid="select-concordato-street"
          >
            <option value="">{t('concordato.prestigeNone')}</option>
            {streets.map((street) => (
              <option key={street} value={street}>
                {street}
              </option>
            ))}
          </select>
        </label>
      )}

      {/* Surfaces (Allegato C, part 2): only the usable area is required. */}
      <p className="mt-5 text-sm font-black text-pine">{t('concordato.surfacesTitle')}</p>
      <div className="mt-2 grid gap-3 sm:grid-cols-2">
        <SqmInput
          label={t('concordato.surface.utile')}
          value={value.surfaces.utile ?? ''}
          onChange={(sqm) => set({ surfaces: { ...value.surfaces, utile: sqm } })}
          testId="input-concordato-utile"
        />
      </div>
      <details className="mt-3 rounded-xl border border-line px-4 py-2">
        <summary className="min-h-10 cursor-pointer py-2 text-sm font-black text-shutter">{t('concordato.surfaceOthers')}</summary>
        <div className="grid gap-3 pb-3 pt-1 sm:grid-cols-2">
          {SURFACE_KINDS.filter((kind) => kind !== 'utile').map((kind) => (
            <SqmInput
              key={kind}
              label={t(`concordato.surface.${kind}` as TranslationKey)}
              value={value.surfaces[kind] ?? ''}
              onChange={(sqm) => set({ surfaces: { ...value.surfaces, [kind]: sqm } })}
            />
          ))}
        </div>
      </details>
      {conventional > 0 && <p className="mt-2 text-xs font-bold text-sage">{t('concordato.conventional').replace('{n}', String(conventional))}</p>}

      {/* The 22 features (Allegato C, part 1): their number gives the band. */}
      <p className="mt-5 text-sm font-black text-pine">{t('concordato.featuresTitle')}</p>
      <p className={HINT_CLASS}>{t('concordato.featuresHint').replace('{n}', String(value.features.length))}</p>
      <div className="flex flex-wrap gap-2">
        {CONCORDATO_FEATURES.map((feature) => (
          <Chip key={feature} on={value.features.includes(feature)} onClick={() => toggleFeature(feature)} testId={`chip-feature-${feature}`}>
            {t(`concordato.feature.${feature}` as TranslationKey)}
          </Chip>
        ))}
      </div>

      <p className="mt-5 text-sm font-black text-pine">{t('concordato.extrasTitle')}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {EXTRA_FLAGS.map((flag) => (
          <Chip key={flag.key} on={value[flag.key]} onClick={() => set({ [flag.key]: !value[flag.key] })} testId={`chip-extra-${flag.key}`}>
            {t(flag.label)}
          </Chip>
        ))}
      </div>

      {/* A single room: its share of the home (art. 13 and 24 of the accordo). */}
      <label className="mt-5 flex min-h-11 cursor-pointer items-center gap-3 text-sm font-black text-pine">
        <input
          type="checkbox"
          checked={value.isRoom}
          onChange={(event) => set({ isRoom: event.target.checked })}
          className="h-5 w-5 shrink-0 accent-shutter"
          data-testid="checkbox-concordato-room"
        />
        {t('concordato.portionLabel')}
      </label>
      {value.isRoom && (
        <>
          <p className={HINT_CLASS}>{t('concordato.portionHint')}</p>
          <div className="grid gap-3 sm:grid-cols-3">
            <SqmInput label={t('concordato.roomSqm')} value={value.roomSqm} onChange={(roomSqm) => set({ roomSqm })} testId="input-concordato-room-sqm" />
            <SqmInput label={t('concordato.sharedSqm')} value={value.sharedSqm} onChange={(sharedSqm) => set({ sharedSqm })} />
            <label className="block">
              <span className="mb-1.5 block text-xs font-extrabold text-pine">{t('concordato.roomsSharing')}</span>
              <input
                type="number"
                inputMode="numeric"
                min={1}
                max={ROOMS_SHARING_MAX}
                value={value.roomsSharing}
                onChange={(event) => set({ roomsSharing: event.target.value })}
                className="form-input"
              />
            </label>
          </div>
        </>
      )}

      <div className="mt-5">
        <RangePreview data={data} types={types} price={price} />
      </div>
      {showErrors && !data && (
        <p className={ERROR_CLASS} role="alert">
          <CircleAlert size={14} className="mt-0.5 shrink-0" aria-hidden /> {t('concordato.incomplete')}
        </p>
      )}
    </section>
  );
}

/**
 * The whole block of a listing form: regime and, for concordato, the Napoli
 * data. Outside Napoli only a short note (contracts are Napoli-only).
 */
export function ListingRentRegimeSection({
  city,
  price,
  value,
  onChange,
  showErrors,
}: {
  city: string;
  price: number;
  value: ListingRegimeDraft;
  onChange: (next: ListingRegimeDraft) => void;
  showErrors?: boolean;
}) {
  const { t } = useLanguage();
  if (!city) return null;
  if (!isNapoli(city)) return <p className="mb-5 rounded-xl bg-cream px-4 py-3 text-xs font-bold text-sage">{t('concordato.onlyNapoli')}</p>;
  const problem = showErrors ? listingRegimeBody(value) : null;
  return (
    <>
      <RentRegimeField
        regime={value.regime}
        freeConfirmed={value.freeConfirmed}
        onChange={(next) => onChange({ ...value, ...next })}
        showConfirmError={problem === 'confirm'}
      />
      {value.regime === 'concordato' && (
        <ConcordatoFields
          value={value.concordato}
          onChange={(concordato) => onChange({ ...value, concordato })}
          price={price}
          showErrors={problem === 'incomplete'}
        />
      )}
    </>
  );
}
