import { useState } from 'react';
import { CalendarClock, MapPin, Trash2 } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { getListMessagesQueryKey, type Conversation } from '@workspace/api-client-react';
import { VISIT_SLOTS_MAX_PER_ROOM } from '@workspace/api-zod';
import { useLanguage } from '@/lib/i18n';
import { useToast } from '@/hooks/use-toast';
import { useConversationVisits, useRoomVisitSlotActions, useRoomVisitSlots, useVisitAction } from '@/hooks/use-flow';
import { Button } from '@/components/shared/button';
import { Input } from '@/components/ui/input';

// «Visita della stanza» (student + owner), booked in the app from the owner's
// slots once the request is accepted. Not to be confused with the «visita di
// verifica» that Roomly does before a listing goes online.

const formatSlot = (value: string, language: string) =>
  new Intl.DateTimeFormat(language, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Rome',
  }).format(new Date(value));

/** The owner's free times for the room visits of one room. */
function OwnerSlotsEditor({ roomId }: { roomId: number }) {
  const { t, language } = useLanguage();
  const { toast } = useToast();
  const { data } = useRoomVisitSlots(roomId);
  const { add, remove } = useRoomVisitSlotActions(roomId);
  const [start, setStart] = useState('');
  const slots = data?.slots ?? [];

  const addSlot = async () => {
    const date = new Date(start);
    if (!start || Number.isNaN(date.getTime()) || date.getTime() <= Date.now()) {
      toast({ title: t('flow.visitSlotFuture'), variant: 'destructive' });
      return;
    }
    try {
      await add.mutateAsync([date.toISOString()]);
      setStart('');
    } catch {
      toast({ title: t('flow.visitFailed'), variant: 'destructive' });
    }
  };

  return (
    <div className="mt-3 space-y-3 rounded-xl bg-paper p-3">
      <p className="text-xs leading-5 text-sage">{t('flow.visitSlotsHint')}</p>
      {slots.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {slots.map((slot) => (
            <li key={slot.id} className="inline-flex items-center gap-1 rounded-full border border-line py-1 pl-3 pr-1 text-xs font-bold text-ink">
              {formatSlot(slot.start, language)}
              {slot.booked ? (
                <span className="px-2 text-shutter">{t('flow.visitSlotBooked')}</span>
              ) : (
                <button
                  type="button"
                  onClick={() => remove.mutate(slot.id)}
                  aria-label={t('flow.visitSlotRemove')}
                  className="grid h-7 w-7 place-items-center rounded-full text-sage hover:bg-cream hover:text-terracotta"
                >
                  <Trash2 size={13} aria-hidden />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {slots.length < VISIT_SLOTS_MAX_PER_ROOM && (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="datetime-local"
            value={start}
            onChange={(event) => setStart(event.target.value)}
            aria-label={t('flow.visitSlotAdd')}
            className="h-10 w-auto"
            data-testid="input-visit-slot"
          />
          <Button onClick={() => void addSlot()} disabled={!start || add.isPending} className="h-10 rounded-xl px-4" data-testid="button-add-visit-slot">
            {t('flow.visitSlotAdd')}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Strip under the chat header: exact address, booked visit, booking or slots. */
export function ChatVisits({ conversation }: { conversation: Conversation }) {
  const { t, language } = useLanguage();
  const { toast } = useToast();
  const client = useQueryClient();
  const accepted = conversation.requestStatus === 'accettata';
  const { data } = useConversationVisits(accepted ? conversation.id : null);
  const { book, cancel, noShow } = useVisitAction(conversation.id);
  const [open, setOpen] = useState(false);
  if (!accepted || !data) return null;

  const isOwner = conversation.role === 'owner';
  const live = data.visits.find((visit) => visit.status === 'confermata');
  const reportable = data.visits.find((visit) => visit.canReportNoShow);
  const freeSlots = data.slots.filter((slot) => !slot.booked);

  const run = async (action: () => Promise<unknown>, done?: string) => {
    try {
      await action();
      if (done) toast({ title: done });
      setOpen(false);
      await client.invalidateQueries({ queryKey: getListMessagesQueryKey(conversation.id) });
    } catch {
      toast({ title: t('flow.visitFailed'), variant: 'destructive' });
    }
  };

  return (
    <div className="border-b border-line bg-mint-mist/50 px-4 py-2.5 lg:px-8" data-testid="strip-chat-visits">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs lg:text-sm">
        {data.address && (
          <p className="flex min-w-0 items-center gap-1.5 font-bold text-ink">
            <MapPin size={15} className="shrink-0 text-shutter" aria-hidden />
            <span className="truncate">{data.address}</span>
          </p>
        )}
        <p className="flex items-center gap-1.5 font-bold text-pine">
          <CalendarClock size={15} className="shrink-0 text-shutter" aria-hidden />
          {live
            ? t('flow.visitBooked').replace('{date}', formatSlot(live.start, language))
            : isOwner
              ? t('flow.visitTitle')
              : data.canBook
                ? t('flow.visitToBook')
                : t('flow.visitTitle')}
        </p>
        <div className="ml-auto flex flex-wrap gap-2">
          {live && new Date(live.start).getTime() > Date.now() && (
            <Button variant="outline" className="h-9 rounded-xl px-3" disabled={cancel.isPending} onClick={() => void run(() => cancel.mutateAsync(live.id))}>
              {t('flow.visitCancel')}
            </Button>
          )}
          {!isOwner && reportable && (
            <Button
              variant="outline"
              className="h-9 rounded-xl px-3"
              disabled={noShow.isPending}
              onClick={() => void run(() => noShow.mutateAsync(reportable.id), t('flow.visitNoShowDone'))}
              data-testid="button-visit-no-show"
            >
              {t('flow.visitNoShow')}
            </Button>
          )}
          {(isOwner || (data.canBook && !live)) && (
            <Button variant="outline" className="h-9 rounded-xl px-3" onClick={() => setOpen((value) => !value)} aria-expanded={open} data-testid="button-toggle-visits">
              {isOwner ? t('flow.visitSlotsManage') : t('flow.visitBook')}
            </Button>
          )}
        </div>
      </div>

      {open && isOwner && <OwnerSlotsEditor roomId={conversation.roomId} />}
      {open && !isOwner && (
        <div className="mt-3 rounded-xl bg-paper p-3">
          {freeSlots.length === 0 ? (
            <p className="text-xs leading-5 text-sage">{t('flow.visitNoSlots')}</p>
          ) : (
            <>
              <p className="mb-2 text-xs font-bold text-sage">{t('flow.visitPickSlot')}</p>
              <ul className="flex flex-wrap gap-2">
                {freeSlots.map((slot) => (
                  <li key={slot.id}>
                    <button
                      type="button"
                      disabled={book.isPending}
                      onClick={() => void run(() => book.mutateAsync(slot.id))}
                      className="min-h-10 rounded-full border border-field px-3 text-xs font-black text-pine transition-colors hover:border-shutter hover:bg-mint-mist disabled:opacity-60"
                      data-testid={`button-book-slot-${slot.id}`}
                    >
                      {formatSlot(slot.start, language)}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}
