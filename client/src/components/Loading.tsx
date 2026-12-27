import React, { useEffect, useState } from 'react';
import { X } from '@/components/icons';
import {
  STILL_WORKING_DELAY_MS,
  formatStillWorkingLabel,
  getLoadingButtonAttrs,
} from './loadingLogic';

export type SpinnerSize = 'sm' | 'md';

export interface SpinnerProps {
  size?: SpinnerSize;
  className?: string;
}

const SPINNER_SIZE_CLASSES: Record<SpinnerSize, string> = {
  sm: 'h-3.5 w-3.5 border-2',
  md: 'h-5 w-5 border-2',
};

/**
 * Decorative CSS loading ring. Always hidden from assistive tech; wrap it
 * inside a container with `role="status"` / `aria-live="polite"` or a
 * `LoadingButton` (`aria-busy`). Respects `prefers-reduced-motion` via CSS.
 */
export function Spinner({ size = 'sm', className = '' }: SpinnerProps) {
  return (
    <span
      aria-hidden="true"
      className={`conclave-spinner shrink-0 ${SPINNER_SIZE_CLASSES[size]} ${className}`.trim()}
    />
  );
}

/**
 * Tracks elapsed ms while `active` is true, updating once per second after mount.
 * Returns 0 when inactive and resets cleanly on deactivation or unmount.
 */
export function useElapsedWhileActive(active: boolean): number {
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    if (!active) {
      setElapsedMs(0);
      return;
    }
    const startedAt = Date.now();
    setElapsedMs(0);
    const timer = window.setInterval(() => {
      setElapsedMs(Date.now() - startedAt);
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [active]);

  return elapsedMs;
}

export interface LoadingButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  loading?: boolean;
  loadingLabel?: React.ReactNode;
  idleIcon?: React.ReactNode;
  spinnerSize?: SpinnerSize;
}

/**
 * Reusable button that prevents double clicks while loading, shows the shared
 * Spinner plus a short loading label, disables itself, and sets `aria-busy`.
 */
export function LoadingButton({
  loading = false,
  loadingLabel,
  idleIcon,
  spinnerSize = 'sm',
  disabled,
  children,
  type = 'button',
  ...rest
}: LoadingButtonProps) {
  const attrs = getLoadingButtonAttrs({ loading, disabled });
  return (
    <button
      {...rest}
      type={type}
      disabled={attrs.disabled}
      aria-busy={attrs['aria-busy']}
    >
      {loading ? <Spinner size={spinnerSize} /> : idleIcon}
      <span>{loading && loadingLabel !== undefined ? loadingLabel : children}</span>
    </button>
  );
}

export interface LoadingBlockProps {
  label: string;
  size?: SpinnerSize;
  variant?: 'inline' | 'panel' | 'inset';
  showStillWorking?: boolean;
  stillWorkingDelayMs?: number;
  elapsedMsOverride?: number;
  onCancel?: () => void;
  cancelLabel?: string;
  cancelling?: boolean;
  className?: string;
}

/**
 * Accessible inline loading region (`role="status"`, `aria-live="polite"`)
 * for areas that fill in after an async action. Optionally shows a secondary
 * "Still working..." line after ~10s and an optional Cancel button.
 */
export function LoadingBlock({
  label,
  size = 'sm',
  variant = 'inline',
  showStillWorking = false,
  stillWorkingDelayMs = STILL_WORKING_DELAY_MS,
  elapsedMsOverride,
  onCancel,
  cancelLabel = 'Cancel',
  cancelling = false,
  className = '',
}: LoadingBlockProps) {
  const trackedElapsed = useElapsedWhileActive(
    showStillWorking && elapsedMsOverride === undefined
  );
  const elapsedMs = elapsedMsOverride ?? trackedElapsed;
  const secondaryText = showStillWorking
    ? formatStillWorkingLabel(elapsedMs, stillWorkingDelayMs)
    : null;

  const variantClasses =
    variant === 'panel'
      ? 'glass-panel rounded-2xl p-6'
      : variant === 'inset'
        ? 'glass-inset rounded-xl px-3.5 py-2.5'
        : '';

  return (
    <div
      role="status"
      aria-live="polite"
      className={`flex flex-wrap items-center justify-between gap-3 ${variantClasses} ${className}`.trim()}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <Spinner size={size} className="ui-text-accent" />
        <div className="min-w-0 space-y-0.5">
          <p className="ui-text-secondary break-words text-sm font-medium">{label}</p>
          {secondaryText && (
            <p className="ui-text-muted break-words text-xs tabular-nums">{secondaryText}</p>
          )}
        </div>
      </div>

      {onCancel && (
        <LoadingButton
          type="button"
          loading={cancelling}
          loadingLabel="Cancelling..."
          idleIcon={<X className="h-3.5 w-3.5" aria-hidden="true" />}
          onClick={onCancel}
          className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
        >
          {cancelLabel}
        </LoadingButton>
      )}
    </div>
  );
}
