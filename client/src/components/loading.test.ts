import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { RequirementRecord } from '../db/types';
import type { ContextBuildStats } from '../orchestrator/context';
import {
  STILL_WORKING_DELAY_MS,
  formatStillWorkingLabel,
  getLoadingButtonAttrs,
  getSpinnerMotionMode,
  shouldShowSecondaryStillWorking,
} from './loadingLogic';
import { LoadingBlock, LoadingButton, Spinner } from './Loading';
import {
  executeGenerateDraftFlow,
  type GenerateDraftFlowState,
} from '../orchestrator/requirementsDraftFlow';

function makeContextStats(): ContextBuildStats {
  return {
    estimatedTokens: 100,
    budgetTokens: 5000,
    excludedMessages: 0,
    includedMessages: 2,
    includedFiles: [],
    truncatedFiles: [],
    omittedFiles: [],
    summaryIncluded: false,
    approvedIncluded: false,
    draftIncluded: false,
  };
}

function makeDraftRecord(version = 2): RequirementRecord {
  const now = Date.now();
  return {
    id: `req-${version}`,
    project_id: 'proj-1',
    version,
    status: 'draft',
    content: {
      project_overview: {
        project_name: 'Test Project',
        objective: 'Objective',
        problem: 'Problem',
        intended_outcome: 'Outcome',
      },
      functional_requirements: ['REQ-1'],
      non_functional_requirements: [],
      constraints: [],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
    created_at: now,
    updated_at: now,
    approved_at: null,
  };
}

test('loadingLogic: still-working delay threshold and formatting', () => {
  assert.equal(STILL_WORKING_DELAY_MS, 10_000);
  assert.equal(shouldShowSecondaryStillWorking(false, 25_000), false);
  assert.equal(shouldShowSecondaryStillWorking(true, Number.NaN), false);
  assert.equal(shouldShowSecondaryStillWorking(true, 9_999), false);
  assert.equal(shouldShowSecondaryStillWorking(true, 10_000), true);
  assert.equal(formatStillWorkingLabel(9_999), null);
  assert.equal(formatStillWorkingLabel(10_000), 'Still working... (10s)');
  assert.equal(formatStillWorkingLabel(65_400), 'Still working... (1m 5s)');
});

test('loadingLogic: reduced motion mode and button attrs', () => {
  assert.equal(getSpinnerMotionMode(false), 'spin');
  assert.equal(getSpinnerMotionMode(true), 'pulse');

  assert.deepEqual(getLoadingButtonAttrs({ loading: false, disabled: false }), {
    disabled: false,
  });
  assert.deepEqual(getLoadingButtonAttrs({ loading: false, disabled: true }), {
    disabled: true,
  });
  assert.deepEqual(getLoadingButtonAttrs({ loading: true, disabled: false }), {
    disabled: true,
    'aria-busy': true,
  });
  assert.deepEqual(getLoadingButtonAttrs({ loading: true, disabled: true }), {
    disabled: true,
    'aria-busy': true,
  });
});

test('Spinner renders decorative aria-hidden ring with size classes', () => {
  const sm = renderToStaticMarkup(React.createElement(Spinner, { size: 'sm' }));
  assert.match(sm, /aria-hidden="true"/);
  assert.match(sm, /conclave-spinner/);
  assert.match(sm, /h-3\.5 w-3\.5/);

  const md = renderToStaticMarkup(React.createElement(Spinner, { size: 'md' }));
  assert.match(md, /aria-hidden="true"/);
  assert.match(md, /h-5 w-5/);
});

test('LoadingButton toggles disabled, aria-busy, spinner, and label cleanly', () => {
  const idleHtml = renderToStaticMarkup(
    React.createElement(
      LoadingButton,
      { loading: false, loadingLabel: 'Generating...' },
      'Generate draft'
    )
  );
  assert.match(idleHtml, /Generate draft/);
  assert.doesNotMatch(idleHtml, /Generating\.\.\./);
  assert.doesNotMatch(idleHtml, /aria-busy=/);
  assert.doesNotMatch(idleHtml, /disabled=""/);
  assert.doesNotMatch(idleHtml, /conclave-spinner/);

  const loadingHtml = renderToStaticMarkup(
    React.createElement(
      LoadingButton,
      { loading: true, loadingLabel: 'Generating...' },
      'Generate draft'
    )
  );
  assert.match(loadingHtml, /Generating\.\.\./);
  assert.doesNotMatch(loadingHtml, /Generate draft/);
  assert.match(loadingHtml, /aria-busy="true"/);
  assert.match(loadingHtml, /disabled=""/);
  assert.match(loadingHtml, /conclave-spinner/);
  assert.match(loadingHtml, /aria-hidden="true"/);
});

test('LoadingBlock renders status live region, delayed still-working text, and optional Cancel', () => {
  const earlyHtml = renderToStaticMarkup(
    React.createElement(LoadingBlock, {
      label: 'Generating draft...',
      showStillWorking: true,
      elapsedMsOverride: 9_999,
    })
  );
  assert.match(earlyHtml, /role="status"/);
  assert.match(earlyHtml, /aria-live="polite"/);
  assert.match(earlyHtml, /Generating draft\.\.\./);
  assert.doesNotMatch(earlyHtml, /Still working\.\.\./);
  assert.doesNotMatch(earlyHtml, /Cancel/);

  const lateWithCancelHtml = renderToStaticMarkup(
    React.createElement(LoadingBlock, {
      label: 'Generating draft...',
      showStillWorking: true,
      elapsedMsOverride: 10_000,
      onCancel: () => {},
    })
  );
  assert.match(lateWithCancelHtml, /Still working\.\.\. \(10s\)/);
  assert.match(lateWithCancelHtml, />Cancel</);

  const cancellingHtml = renderToStaticMarkup(
    React.createElement(LoadingBlock, {
      label: 'Generating draft...',
      onCancel: () => {},
      cancelling: true,
    })
  );
  assert.match(cancellingHtml, /Cancelling\.\.\./);
  assert.match(cancellingHtml, /aria-busy="true"/);
  assert.match(cancellingHtml, /disabled=""/);
});

test('index.css defines conclave-spinner and switches to pulse under prefers-reduced-motion', () => {
  const cssPath = path.resolve(process.cwd(), 'client/src/index.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.match(css, /\.conclave-spinner\s*\{/);
  assert.match(css, /@keyframes\s+conclave-spin\b/);
  assert.match(css, /@keyframes\s+conclave-pulse\b/);
  assert.match(css, /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/);
  assert.match(css, /animation:\s*conclave-pulse\b/);
});

test('executeGenerateDraftFlow: success path sets loading, reports status, and clears on completion', async () => {
  const states: GenerateDraftFlowState[] = [];
  const successCalls: Array<{ projectId: string; draftId: string }> = [];
  const controller = new AbortController();

  const finalState = await executeGenerateDraftFlow('proj-1', controller, {
    generate: async (_projectId, { onStatus, signal }) => {
      assert.equal(signal, controller.signal);
      onStatus?.('Summarizing decisions...');
      return {
        draft: makeDraftRecord(3),
        error: null,
        repaired: false,
        contextStats: makeContextStats(),
      };
    },
    isCurrentProject: () => true,
    onSuccess: async (projectId, draftId) => {
      successCalls.push({ projectId, draftId });
    },
    onStateChange: (next) => states.push(next),
    formatError: (err, fallback) => (err instanceof Error ? err.message : fallback),
  });

  assert.equal(states[0]?.generating, true);
  assert.equal(states[1]?.generating, true);
  assert.equal(states[1]?.status, 'Summarizing decisions...');
  assert.equal(finalState?.generating, false);
  assert.equal(finalState?.feedback?.tone, 'ok');
  assert.match(finalState?.feedback?.message ?? '', /Draft v3/);
  assert.deepEqual(successCalls, [{ projectId: 'proj-1', draftId: 'req-3' }]);
});

test('executeGenerateDraftFlow: clears loading on returned error and thrown rejection', async () => {
  const errStates: GenerateDraftFlowState[] = [];
  const resErr = await executeGenerateDraftFlow('proj-1', new AbortController(), {
    generate: async () => ({
      draft: null,
      error: 'Model quota reached',
      repaired: false,
      contextStats: makeContextStats(),
    }),
    isCurrentProject: () => true,
    onSuccess: async () => {
      throw new Error('should not be called');
    },
    onStateChange: (next) => errStates.push(next),
    formatError: (err, fallback) => (typeof err === 'string' && err ? err : fallback),
  });
  assert.equal(errStates[0]?.generating, true);
  assert.equal(resErr?.generating, false);
  assert.equal(resErr?.feedback?.tone, 'error');
  assert.equal(resErr?.feedback?.message, 'Model quota reached');

  const throwStates: GenerateDraftFlowState[] = [];
  const resThrow = await executeGenerateDraftFlow('proj-1', new AbortController(), {
    generate: async () => {
      throw new Error('Network dropped');
    },
    isCurrentProject: () => true,
    onSuccess: async () => {},
    onStateChange: (next) => throwStates.push(next),
    formatError: (err, fallback) => (err instanceof Error ? err.message : fallback),
  });
  assert.equal(throwStates[0]?.generating, true);
  assert.equal(resThrow?.generating, false);
  assert.equal(resThrow?.feedback?.tone, 'error');
  assert.equal(resThrow?.feedback?.message, 'Network dropped');
});

test('executeGenerateDraftFlow: handles cancel cleanly and drops stale-project updates', async () => {
  const cancelController = new AbortController();
  const cancelStates: GenerateDraftFlowState[] = [];
  const cancelFinal = await executeGenerateDraftFlow('proj-1', cancelController, {
    generate: async (_id, { signal }) => {
      cancelController.abort();
      assert.equal(signal?.aborted, true);
      return {
        draft: null,
        error: 'Request cancelled',
        repaired: false,
        contextStats: makeContextStats(),
      };
    },
    isCurrentProject: () => true,
    onSuccess: async () => {},
    onStateChange: (next) => cancelStates.push(next),
    formatError: (_err, fallback) => fallback,
  });
  assert.equal(cancelStates[0]?.generating, true);
  assert.equal(cancelFinal?.generating, false);
  assert.equal(cancelFinal?.feedback?.tone, 'error');
  assert.equal(cancelFinal?.feedback?.message, 'Draft generation cancelled.');

  let activeProject = 'proj-1';
  const staleStates: GenerateDraftFlowState[] = [];
  let successCalled = false;
  const staleResult = await executeGenerateDraftFlow('proj-1', new AbortController(), {
    generate: async () => {
      // Simulate user switching to another project mid-flight
      activeProject = 'proj-2';
      return {
        draft: makeDraftRecord(4),
        error: null,
        repaired: false,
        contextStats: makeContextStats(),
      };
    },
    isCurrentProject: (pid) => pid === activeProject,
    onSuccess: async () => {
      successCalled = true;
    },
    onStateChange: (next) => staleStates.push(next),
    formatError: (_err, fallback) => fallback,
  });

  assert.equal(staleResult, null);
  assert.equal(successCalled, false);
  assert.equal(staleStates.length, 1);
  assert.equal(staleStates[0]?.generating, true);
});
