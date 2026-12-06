import { useRef } from 'react';
import { Loader2, Upload } from 'lucide-react';
import { CONTRACT_FILE_MAX_BYTES, CONTRACT_FILE_MIME, type ContractProposal } from '@workspace/api-zod';
import { useLanguage } from '@/lib/i18n';
import { useFormat } from '@/hooks/use-format';
import { nativeFlowErrorOf } from '@/hooks/use-native-flow';
import { cn } from '@/lib/utils';

// Small pieces shared by the chat strip, the student's contract page, the
// owner's contracts and the admin desk for contracts prepared by Roomly
// ("Fase B"): proposal text, friendly error text and the PDF picker.

type TranslationKey = Parameters<ReturnType<typeof useLanguage>['t']>[0];

/** Dashed upload button, same look as the import wizard's file slots. */
const PICK_CLASS =
  'flex min-h-12 w-full items-center justify-center gap-2 rounded-xl border-2 border-dashed border-outline bg-mint-mist px-4 text-sm font-black text-pine transition-colors hover:bg-mint-wash/40 disabled:opacity-60';

/** A YYYY-MM-DD date read at midday, so no time zone moves it to the day before. */
const midday = (isoDate: string) => `${isoDate}T12:00:00`;

/** "1 set 2027 – 31 ago 2028 · 450 € al mese · Transitorio per studenti universitari" */
export function useProposalTerms() {
  const { t } = useLanguage();
  const format = useFormat();
  return (proposal: Pick<ContractProposal, 'startDate' | 'endDate' | 'monthlyRent' | 'type'>) =>
    t('proposal.terms')
      .replace('{start}', format.date(midday(proposal.startDate)))
      .replace('{end}', format.date(midday(proposal.endDate)))
      .replace('{rent}', format.price(proposal.monthlyRent))
      .replace('{type}', t(`contractType.${proposal.type}` as TranslationKey));
}

/** Turns a failed request of this flow into a friendly, translated sentence (never a raw error). */
export function useNativeFlowErrorText() {
  const { t } = useLanguage();
  const format = useFormat();
  return (error: unknown) => {
    const info = nativeFlowErrorOf(error);
    if (!info?.code) return t('nativeFlow.error.generic');
    const text = t(`nativeFlow.error.${info.code}` as TranslationKey);
    if (info.code === 'rent_out_of_range' && info.monthlyMin != null && info.monthlyMax != null) {
      return text.replace('{min}', format.price(info.monthlyMin)).replace('{max}', format.price(info.monthlyMax));
    }
    return text;
  };
}

/** Quick check before uploading (the server checks the PDF signature again): null when fine. */
export function pdfFileProblem(file: File): 'nativeFlow.fileTooBig' | 'nativeFlow.fileNotPdf' | null {
  const isPdf = file.type === CONTRACT_FILE_MIME || file.name.toLowerCase().endsWith('.pdf');
  if (!isPdf || file.size === 0) return 'nativeFlow.fileNotPdf';
  if (file.size > CONTRACT_FILE_MAX_BYTES) return 'nativeFlow.fileTooBig';
  return null;
}

/** Button that opens the file picker for one PDF. */
export function PdfPickButton({
  label,
  pending,
  onPick,
  testId,
  className,
}: {
  label: string;
  pending: boolean;
  onPick: (file: File) => void;
  testId?: string;
  className?: string;
}) {
  const { t } = useLanguage();
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" onClick={() => inputRef.current?.click()} disabled={pending} className={cn(PICK_CLASS, className)}>
        {pending ? <Loader2 size={18} className="animate-spin text-shutter" aria-hidden /> : <Upload size={18} className="text-shutter" aria-hidden />}
        {pending ? t('import.uploading') : label}
      </button>
      <input
        ref={inputRef}
        type="file"
        accept="application/pdf,.pdf"
        className="sr-only"
        tabIndex={-1}
        data-testid={testId}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) onPick(file);
        }}
      />
    </>
  );
}
