import { useEffect, useRef } from 'react';

/**
 * Lightweight app-styled confirmation modal (replacement for window.confirm).
 * Backdrop or Escape cancels unless busy. Focus lands on the cancel button by
 * default for destructive actions so Enter does not trigger accidentally.
 */
export default function ConfirmModal({
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger = true,
  busy = false,
  onConfirm,
  onCancel,
}) {
  const cancelRef = useRef(null);

  useEffect(() => {
    cancelRef.current?.focus();
    const onKey = (e) => {
      if (e.key === 'Escape' && !busy) {
        e.stopPropagation();
        onCancel?.();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [busy, onCancel]);

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      onClick={(e) => { if (e.target === e.currentTarget && !busy) onCancel?.(); }}
      data-testid="confirm-modal"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="bg-gray-900 text-white rounded-xl border border-white/15 shadow-2xl w-full max-w-sm p-5 space-y-4"
      >
        <div className="space-y-1.5">
          <h3 className="text-base font-semibold">{title}</h3>
          {message && <p className="text-xs text-gray-300 leading-relaxed">{message}</p>}
        </div>
        <div className="flex justify-end gap-2">
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-white/10 hover:bg-white/20 text-gray-200 disabled:opacity-50 transition-colors"
            data-testid="confirm-modal-cancel"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className={`px-3.5 py-1.5 text-xs font-semibold rounded-lg text-white disabled:opacity-50 transition-colors ${
              danger ? 'bg-red-600 hover:bg-red-500' : 'bg-emerald-600 hover:bg-emerald-500'
            }`}
            data-testid="confirm-modal-accept"
          >
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
