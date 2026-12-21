import React, { useEffect, useRef } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  ariaLabel?: string;
  labelledBy?: string;
  busy?: boolean;
  closeOnBackdrop?: boolean;
  backdropClassName?: string;
  panelClassName?: string;
  children: React.ReactNode;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.offsetParent !== null || el === document.activeElement
  );
}

/**
 * Accessible dialog wrapper providing Escape-to-close, optional backdrop click-to-close,
 * focus entry/restoration, and Tab focus trapping.
 */
export function Modal({
  open,
  onClose,
  ariaLabel,
  labelledBy,
  busy = false,
  closeOnBackdrop = true,
  backdropClassName = 'glass-backdrop fixed inset-0 z-50 flex items-center justify-center p-4',
  panelClassName = 'glass-modal w-full max-w-md rounded-2xl p-6',
  children,
}: ModalProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  const busyRef = useRef(busy);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  useEffect(() => {
    if (!open) return;

    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = panelRef.current;

    if (panel && !panel.contains(document.activeElement)) {
      const autoFocusTarget = panel.querySelector<HTMLElement>('[data-modal-autofocus]');
      const focusables = getFocusableElements(panel);
      const initialTarget = autoFocusTarget ?? focusables[0] ?? panel;
      initialTarget.focus();
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (!busyRef.current) {
          e.preventDefault();
          onCloseRef.current();
        }
        return;
      }

      if (e.key === 'Tab' && panel) {
        const focusables = getFocusableElements(panel);
        if (focusables.length === 0) {
          e.preventDefault();
          panel.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;

        if (e.shiftKey) {
          if (active === first || !panel.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !panel.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      if (previouslyFocused && document.contains(previouslyFocused)) {
        previouslyFocused.focus();
      }
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      className={backdropClassName}
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      aria-labelledby={labelledBy}
      onMouseDown={(e) => {
        if (closeOnBackdrop && !busy && e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div ref={panelRef} tabIndex={-1} className={`${panelClassName} focus:outline-none`}>
        {children}
      </div>
    </div>
  );
}
