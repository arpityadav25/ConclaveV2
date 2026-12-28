import React from 'react';
import { X } from '@/components/icons';
import { Modal } from './Modal';
import { LoadingButton } from './Loading';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  details?: string[];
  confirmLabel?: string;
  cancelLabel?: string;
  busyLabel?: string;
  tone?: 'danger' | 'primary';
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  details,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  busyLabel = 'Working...',
  tone = 'primary',
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const titleId = React.useId();

  return (
    <Modal
      open={open}
      onClose={onCancel}
      labelledBy={titleId}
      busy={busy}
      closeOnBackdrop={!busy}
      backdropClassName="glass-backdrop fixed inset-0 z-50 flex items-center justify-center overflow-y-auto overscroll-contain p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-[calc(0.75rem+env(safe-area-inset-top))] sm:p-4"
      panelClassName="glass-modal max-h-[calc(100dvh-1.5rem)] w-full max-w-md overflow-y-auto overscroll-contain rounded-2xl p-5 sm:max-h-[calc(100dvh-2rem)] sm:p-6"
    >
      <div className="flex items-start justify-between gap-4">
        <h2
          id={titleId}
          className="text-base font-semibold ui-text"
        >
          {title}
        </h2>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          aria-label="Close dialog"
          className="btn-ghost rounded-lg p-1 disabled:opacity-50"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <p className="mt-2 whitespace-pre-line text-sm leading-relaxed ui-text-secondary">
        {description}
      </p>

      {details && details.length > 0 && (
        <ul className="glass-inset mt-3 max-h-40 space-y-1 overflow-y-auto rounded-xl px-3 py-2 text-xs ui-text-secondary">
          {details.map((item, idx) => (
            <li key={`${item}-${idx}`} className="break-words">
              {item}
            </li>
          ))}
        </ul>
      )}

      <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          data-modal-autofocus
          onClick={onCancel}
          disabled={busy}
          className="btn-secondary whitespace-nowrap shrink-0 rounded-xl px-4 py-2 text-sm font-medium disabled:opacity-50"
        >
          {cancelLabel}
        </button>
        <LoadingButton
          type="button"
          onClick={onConfirm}
          loading={busy}
          loadingLabel={busyLabel}
          className={`inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 rounded-xl px-4 py-2 text-sm font-medium disabled:opacity-50 ${
            tone === 'danger' ? 'btn-danger' : 'btn-primary'
          }`}
        >
          {confirmLabel}
        </LoadingButton>
      </div>
    </Modal>
  );
}
