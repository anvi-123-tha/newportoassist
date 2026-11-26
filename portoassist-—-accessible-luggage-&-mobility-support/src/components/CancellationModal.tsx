import React, { useEffect, useState } from 'react';
import { AlertTriangle, ShieldAlert, X } from 'lucide-react';
import { apiRequest } from '../api';
import type { BookingRecord, CancellationQuote } from '../types';

interface CancellationModalProps {
  booking: BookingRecord | null;
  onClose: () => void;
  onCancelled: (updatedBooking: BookingRecord, quote?: CancellationQuote) => Promise<void> | void;
}

const PRESET_REASONS = [
  'Change in travel schedule',
  'Booked by mistake',
  'No longer need luggage assistance',
  'Waiting time took longer than expected',
  'Other reason',
];

export const CancellationModal: React.FC<CancellationModalProps> = ({
  booking,
  onClose,
  onCancelled,
}) => {
  const [quote, setQuote] = useState<CancellationQuote | null>(null);
  const [loadingQuote, setLoadingQuote] = useState(false);
  const [selectedPreset, setSelectedPreset] = useState(PRESET_REASONS[0]);
  const [customReason, setCustomReason] = useState('');
  const [paymentAuthorized, setPaymentAuthorized] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!booking) return;
    let active = true;
    setLoadingQuote(true);
    setError('');
    setPaymentAuthorized(false);
    setSelectedPreset(PRESET_REASONS[0]);
    setCustomReason('');

    apiRequest<{ quote: CancellationQuote }>(`/api/bookings/${booking.id}/cancellation-quote`)
      .then((res) => {
        if (!active) return;
        setQuote(res.quote);
        if (res.quote.cancellationFee === 0 || res.quote.policyAccepted) {
          setPaymentAuthorized(true);
        }
      })
      .catch((err: any) => {
        if (!active) return;
        setError(err?.message || 'Unable to load cancellation fee details.');
      })
      .finally(() => {
        if (active) setLoadingQuote(false);
      });

    return () => {
      active = false;
    };
  }, [booking?.id]);

  if (!booking) return null;

  const finalReason =
    selectedPreset === 'Other reason'
      ? customReason.trim() || 'Cancelled by passenger'
      : selectedPreset;

  const hasFee = (quote?.cancellationFee ?? 0) > 0;

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (hasFee && !paymentAuthorized) {
      setError('Please confirm authorization for the cancellation charge before proceeding.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiRequest<{ booking: BookingRecord; cancellationQuote?: CancellationQuote }>(
        `/api/bookings/${booking.id}/cancel`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            reason: finalReason,
            confirmCancellation: true,
            paymentAuthorized: hasFee ? paymentAuthorized : true,
          }),
        }
      );
      await onCancelled(res.booking, res.cancellationQuote);
    } catch (err: any) {
      setError(err?.message || 'Unable to cancel booking.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/55 px-4 py-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cancel-modal-title"
    >
      <div className="bg-white rounded-xl border border-slate-200 max-w-lg w-full shadow-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between bg-[#F5F8FC]">
          <div className="flex items-center gap-2.5">
            {hasFee ? (
              <ShieldAlert className="w-5 h-5 text-amber-600 shrink-0" />
            ) : (
              <AlertTriangle className="w-5 h-5 text-[#123B67] shrink-0" />
            )}
            <div>
              <h3 id="cancel-modal-title" className="font-display font-bold text-base text-[#0B2545]">
                Confirm Booking Cancellation
              </h3>
              <p className="text-xs font-mono text-[#526174]">{booking.booking_code}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-200/70"
            aria-label="Close cancellation dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleConfirm} className="p-5 space-y-4">
          {loadingQuote ? (
            <div className="py-6 text-center text-sm text-[#526174]">
              Calculating cancellation policy &amp; fee details...
            </div>
          ) : quote ? (
            <>
              <div
                className={`p-3.5 rounded-lg border text-xs leading-relaxed ${
                  hasFee
                    ? 'bg-amber-50 border-amber-300 text-amber-950'
                    : 'bg-teal-50 border-teal-200 text-teal-950'
                }`}
              >
                <p className="font-bold text-sm mb-1">{quote.warningTitle}</p>
                <p>{quote.warningMessage}</p>
              </div>

              <div className="grid grid-cols-2 gap-3 p-3.5 rounded-lg border border-slate-200 bg-slate-50/70 text-xs">
                <div>
                  <span className="text-slate-500 block">Original Booking Fare</span>
                  <span className="font-mono font-bold text-sm text-[#0B2545] tabular-nums">
                    ₹{quote.originalFare.toFixed(2)}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 block">
                    Cancellation Fee ({quote.multiplier > 0 ? `${quote.multiplier}× fare` : 'Free'})
                  </span>
                  <span
                    className={`font-mono font-bold text-sm tabular-nums ${
                      hasFee ? 'text-red-700' : 'text-[#11827E]'
                    }`}
                  >
                    ₹{quote.cancellationFee.toFixed(2)}
                  </span>
                </div>
                <div className="col-span-2 pt-2 border-t border-slate-200/80 text-[11px] text-[#526174]">
                  {quote.policySummary}
                </div>
              </div>
            </>
          ) : null}

          <div className="space-y-2">
            <label className="block text-xs font-semibold text-slate-700">
              Reason for Cancellation *
            </label>
            <select
              value={selectedPreset}
              onChange={(e) => setSelectedPreset(e.target.value)}
              className="w-full px-3 py-2.5 rounded-lg border border-slate-300 text-sm bg-white"
            >
              {PRESET_REASONS.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
            {selectedPreset === 'Other reason' && (
              <input
                type="text"
                value={customReason}
                onChange={(e) => setCustomReason(e.target.value)}
                placeholder="Briefly describe your reason..."
                className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm"
              />
            )}
          </div>

          {hasFee && quote && (
            <label className="flex items-start gap-2.5 p-3 rounded-lg border border-amber-200 bg-amber-50/50 cursor-pointer text-xs text-[#0B2545]">
              <input
                type="checkbox"
                checked={paymentAuthorized}
                onChange={(e) => setPaymentAuthorized(e.target.checked)}
                className="mt-0.5 w-4 h-4 accent-[#123B67]"
              />
              <span>
                I confirm cancellation of <strong>{booking.booking_code}</strong> and authorize the
                cancellation charge of <strong>₹{quote.cancellationFee.toFixed(2)}</strong> ({quote.chargeStatusPreview}).
              </span>
            </label>
          )}

          {error && (
            <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-800 font-medium">
              {error}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2 border-t border-slate-200">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="px-4 py-2.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold"
            >
              Keep Booking
            </button>
            <button
              type="submit"
              disabled={loadingQuote || submitting}
              className="px-4 py-2.5 rounded-lg bg-red-700 hover:bg-red-800 text-white text-xs font-semibold disabled:opacity-60"
            >
              {submitting
                ? 'Cancelling...'
                : hasFee && quote
                ? `Cancel & Pay ₹${quote.cancellationFee.toFixed(2)}`
                : 'Confirm Free Cancellation'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
