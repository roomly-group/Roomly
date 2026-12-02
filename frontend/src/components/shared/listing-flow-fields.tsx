import { CircleAlert, ShieldCheck } from 'lucide-react';
import {
  availableDepositModes,
  exceedsTerritorialAgreement,
  NAPLES_STUDENT_RENT_MAX_EUR,
  type ListingDepositMode,
  type ListingVerificationStatus,
} from '@workspace/api-zod';
import { useLanguage } from '@/lib/i18n';
import { useFormat } from '@/hooks/use-format';
import { cn } from '@/lib/utils';

type TranslationKey = Parameters<ReturnType<typeof useLanguage>['t']>[0];

const DEPOSIT_MODE_LABELS: Record<ListingDepositMode, TranslationKey> = {
  solo_cauzione: 'flow.depositOnly',
  cauzione_o_garanzia: 'flow.depositOrGuarantee',
  solo_garanzia: 'flow.guaranteeOnly',
};

/** Rent above the Napoli territorial agreement: the student contract can't be used. */
export function RentCapWarning({ price, city }: { price: number; city: string }) {
  const { t } = useLanguage();
  const format = useFormat();
  if (!exceedsTerritorialAgreement(Number(price), city)) return null;
  return (
    <span className="mt-2 flex items-start gap-1.5 text-xs font-bold text-[#a74b32]" role="alert" data-testid="text-rent-cap-warning">
      <CircleAlert size={14} className="mt-0.5 shrink-0" />
      {t('flow.rentCapWarning').replace('{price}', format.price(NAPLES_STUDENT_RENT_MAX_EUR))}
    </span>
  );
}

/** «Solo cauzione / cauzione o garanzia / solo garanzia»: only the deposit until the guarantee is live. */
export function DepositModeField({ value, onChange }: { value: ListingDepositMode; onChange: (mode: ListingDepositMode) => void }) {
  const { t } = useLanguage();
  const modes = availableDepositModes();
  return (
    <fieldset className="mb-5">
      <legend className="block text-sm font-black text-[#085041]">{t('flow.depositModeLabel')}</legend>
      <span className="mb-2 mt-0.5 block text-xs font-bold text-[#82978e]">
        {modes.length > 1 ? t('flow.depositModeHint') : t('flow.depositModeHintSoon')}
      </span>
      <div className="flex flex-wrap gap-2">
        {modes.map((mode) => (
          <button
            key={mode}
            type="button"
            aria-pressed={value === mode || modes.length === 1}
            onClick={() => onChange(mode)}
            className={cn(
              'min-h-11 rounded-full border px-4 text-sm font-black transition-colors',
              value === mode || modes.length === 1 ? 'border-[#0F6E56] bg-[#E1F5EE] text-[#085041]' : 'border-[#d8e5df] text-[#085041]',
            )}
            data-testid={`button-deposit-mode-${mode}`}
          >
            {t(DEPOSIT_MODE_LABELS[mode])}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

/** «In verifica» until Roomly's «visita di verifica», then «Verificato». */
export function VerificationNotice({ status }: { status: ListingVerificationStatus | null | undefined }) {
  const { t } = useLanguage();
  const verified = status === 'verificato';
  return (
    <p
      className={cn(
        'mb-5 flex items-start gap-2 rounded-xl px-4 py-3 text-sm font-bold',
        verified ? 'bg-[#E1F5EE] text-[#085041]' : 'bg-[#fdf1dc] text-[#7a4b0b]',
      )}
      data-testid="text-listing-verification"
    >
      <ShieldCheck size={16} className="mt-0.5 shrink-0" />
      {verified ? t('flow.listingVerified') : t('flow.listingInVerification')}
    </p>
  );
}

/** Small badge for the owner's listing cards. */
export function VerificationBadge({ status }: { status: ListingVerificationStatus | null | undefined }) {
  const { t } = useLanguage();
  if (!status) return null;
  const verified = status === 'verificato';
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-black',
        verified ? 'bg-[#E1F5EE] text-[#085041]' : 'bg-[#fdf1dc] text-[#7a4b0b]',
      )}
    >
      <ShieldCheck size={12} aria-hidden /> {verified ? t('flow.badgeVerified') : t('flow.badgeInVerification')}
    </span>
  );
}
