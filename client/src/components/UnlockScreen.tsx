import React, { useState } from 'react';
import { AlertTriangle, Eye, EyeOff, KeyRound, Lock } from '@/components/icons';
import { unlockWithToken, type AuthSessionState } from '@/auth';
import { AmbientCursorGlow } from '@/components/AmbientCursorGlow';
import { BrandMark } from '@/components/BrandMark';
import { LoadingButton } from '@/components/Loading';
import { TiltCard } from '@/components/TiltCard';

interface UnlockScreenProps {
  tokenConfigured: boolean;
  initialError?: string | null;
  onUnlocked: (state: AuthSessionState) => void;
}

export function UnlockScreen({
  tokenConfigured,
  initialError = null,
  onUnlocked,
}: UnlockScreenProps) {
  const [token, setToken] = useState('');
  const [rememberDevice, setRememberDevice] = useState(true);
  const [showToken, setShowToken] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(initialError);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      const result = await unlockWithToken(token, rememberDevice);
      if (!result.ok) {
        if (result.status === 429 && result.retryAfterSec) {
          const mins = Math.ceil(result.retryAfterSec / 60);
          setError(
            `Too many failed attempts. Please wait about ${mins} minute${mins === 1 ? '' : 's'} before trying again.`
          );
        } else {
          setError(result.error);
        }
        return;
      }
      setToken('');
      onUnlocked(result.state);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="app-canvas relative flex min-h-dvh flex-col items-center justify-center overflow-x-clip px-4 pb-[calc(1.5rem+env(safe-area-inset-bottom))] pt-[calc(1.5rem+env(safe-area-inset-top))]">
      <AmbientCursorGlow userEnabled />
      <div className="relative z-10 w-full max-w-md space-y-6">
        <div className="brand-lockup brand-enter flex flex-col items-center text-center">
          <BrandMark size="lg" className="mb-2.5" />
          <span className="brand-wordmark text-3xl">Conclave</span>
          <p className="ui-text-muted mt-2 text-sm">
            Enter your server access token once to unlock AI requests on this device.
          </p>
        </div>

        <TiltCard
          maxTilt={6.5}
          liftPx={6}
          scaleOnHover={1.018}
          flattenOnFocus
          className="glass-panel rounded-2xl"
        >
          <form onSubmit={handleSubmit} className="space-y-4 p-5 sm:p-6">
          <div className="flex items-center gap-2">
            <Lock className="ui-text-accent h-4 w-4 shrink-0" aria-hidden="true" />
            <h1 className="ui-text text-base font-semibold">Unlock workspace</h1>
          </div>

          {!tokenConfigured && (
            <div className="notice-warn flex items-start gap-2 rounded-xl p-3 text-xs">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                <code>ACCESS_TOKEN</code> is not set on the server yet. Add it to your Render
                environment variables or local <code>.env</code> file before unlocking.
              </span>
            </div>
          )}

          {error && (
            <div role="alert" className="notice-error rounded-xl px-3.5 py-2.5 text-xs">
              {error}
            </div>
          )}

          <div className="space-y-1.5">
            <label htmlFor="unlock-access-token" className="ui-text-secondary block text-xs font-medium">
              Access token (<code>ACCESS_TOKEN</code>)
            </label>
            <div className="relative">
              <input
                id="unlock-access-token"
                type={showToken ? 'text' : 'password'}
                autoFocus
                autoComplete="current-password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="Paste your access token"
                className="glass-input w-full rounded-xl py-3 pl-3 pr-12 font-mono text-base placeholder:font-sans sm:py-2.5 sm:pr-11 sm:text-sm"
              />
              <button
                type="button"
                aria-label={showToken ? 'Hide access token' : 'Show access token'}
                onClick={() => setShowToken((v) => !v)}
                className="ui-text-muted hover:ui-text absolute right-1 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-lg"
              >
                {showToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>

          <label className="ui-text-secondary flex cursor-pointer items-start gap-2.5 text-xs">
            <input
              type="checkbox"
              checked={rememberDevice}
              onChange={(e) => setRememberDevice(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded accent-[var(--accent)]"
            />
            <span>
              <span className="ui-text block font-medium">Remember this device</span>
              <span className="ui-text-muted block">
                Keeps you signed in for 30 days with a secure HTTP-only cookie. Uncheck to stay
                unlocked until you close your browser.
              </span>
            </span>
          </label>

          <LoadingButton
            type="submit"
            loading={submitting}
            loadingLabel="Unlocking..."
            idleIcon={<KeyRound className="h-4 w-4 shrink-0" aria-hidden="true" />}
            disabled={!token.trim()}
            className="btn-primary flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-medium disabled:opacity-50"
          >
            Unlock
          </LoadingButton>
          </form>
        </TiltCard>
      </div>
    </div>
  );
}
