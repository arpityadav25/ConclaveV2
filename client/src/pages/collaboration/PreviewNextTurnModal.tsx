import React from 'react';
import { X } from '@/components/icons';
import type { PreviewNextTurnResult } from '@/engine';
import { humanizeErrorMessage } from '@/providers';
import { Modal } from '@/components/Modal';

export interface PreviewNextTurnModalProps {
  previewData: PreviewNextTurnResult | null;
  onClose: () => void;
}

export function PreviewNextTurnModal({ previewData, onClose }: PreviewNextTurnModalProps) {
  return (
    <Modal
      open={Boolean(previewData)}
      onClose={onClose}
      ariaLabel="Preview next turn context"
      closeOnBackdrop={true}
      backdropClassName="glass-backdrop fixed inset-0 z-50 flex items-end md:items-center justify-center overflow-y-auto overscroll-contain p-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))] pt-[calc(0.75rem+env(safe-area-inset-top))] md:p-4"
      panelClassName="glass-modal flex max-h-[88dvh] w-full max-w-4xl min-w-0 flex-col overflow-hidden rounded-2xl"
    >
      {previewData && (
        <>
          <div className="glass-divider flex items-start justify-between gap-3 border-b px-4 py-3.5 sm:px-5">
            <div className="min-w-0">
              <h2 className="ui-text text-base font-semibold">
                Preview next step (no API call)
              </h2>
              {previewData.ok && (
                <p className="ui-text-muted mt-0.5 break-words text-xs tabular-nums">
                  Round {previewData.roundNumber} · {previewData.agentName} ·{' '}
                  {previewData.modelName} · About{' '}
                  {previewData.trim?.estimatedTokens.toLocaleString()} /{' '}
                  {previewData.trim?.budgetTokens.toLocaleString()} tokens (80% of{' '}
                  {previewData.trim?.contextWindow.toLocaleString()})
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close preview"
              className="btn-ghost -mr-1.5 -mt-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg md:mr-0 md:mt-0 md:h-auto md:w-auto md:p-1"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
          <div className="min-w-0 flex-1 space-y-4 overflow-y-auto p-4 text-xs sm:p-5">
            {!previewData.ok ? (
              <p className="notice-error break-words rounded-xl px-3 py-2 text-sm">
                {humanizeErrorMessage(
                  previewData.error,
                  'Could not build a preview for the next turn yet.'
                )}
              </p>
            ) : (
              <>
                {previewData.trim &&
                  (previewData.trim.trimmedPreviousOutputs ||
                    previewData.trim.trimmedResolvedLedger ||
                    previewData.trim.trimmedSummary) && (
                    <p className="notice-warn break-words rounded-xl px-3 py-2">
                      Trimmed to fit the model&apos;s memory:
                      {previewData.trim.trimmedPreviousOutputs ? ' earlier replies' : ''}
                      {previewData.trim.trimmedResolvedLedger ? ' closed notes' : ''}
                      {previewData.trim.trimmedSummary ? ' extra summary detail' : ''}
                    </p>
                  )}
                <div className="min-w-0">
                  <h3 className="ui-text-secondary mb-1.5 font-semibold">
                    Role instructions sent to this member
                  </h3>
                  <pre className="glass-inset ui-text-secondary overflow-x-auto whitespace-pre-wrap break-words rounded-xl p-3 font-mono text-[11px] leading-relaxed">
                    {previewData.systemPrompt}
                  </pre>
                </div>
                <div className="min-w-0">
                  <h3 className="ui-text-secondary mb-1.5 font-semibold">
                    Shared context (requirements, summary &amp; notes)
                  </h3>
                  <pre className="glass-inset ui-text-secondary overflow-x-auto whitespace-pre-wrap break-words rounded-xl p-3 font-mono text-[11px] leading-relaxed">
                    {previewData.userPrompt}
                  </pre>
                </div>
              </>
            )}
          </div>
        </>
      )}
    </Modal>
  );
}
