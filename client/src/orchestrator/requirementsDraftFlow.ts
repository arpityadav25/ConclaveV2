import type { GenerateRequirementsResult } from '@/orchestrator/chat';

export interface GenerateDraftFlowState {
  generating: boolean;
  cancelling: boolean;
  status: string;
  feedback: { tone: 'ok' | 'error'; message: string } | null;
}

export interface GenerateDraftFlowDeps {
  generate: (
    projectId: string,
    options: { onStatus?: (status: string) => void; signal?: AbortSignal }
  ) => Promise<GenerateRequirementsResult>;
  isCurrentProject: (projectId: string) => boolean;
  onSuccess: (projectId: string, draftId: string) => Promise<void>;
  onStateChange: (next: GenerateDraftFlowState) => void;
  formatError: (err: unknown, fallback: string) => string;
}

export async function executeGenerateDraftFlow(
  projectId: string,
  controller: AbortController,
  deps: GenerateDraftFlowDeps
): Promise<GenerateDraftFlowState | null> {
  const emit = (state: GenerateDraftFlowState) => {
    if (deps.isCurrentProject(projectId)) {
      deps.onStateChange(state);
    }
  };

  let status = 'Drafting requirements...';
  emit({
    generating: true,
    cancelling: false,
    status,
    feedback: null,
  });

  try {
    const res = await deps.generate(projectId, {
      signal: controller.signal,
      onStatus: (msg) => {
        status = msg || status;
        emit({
          generating: true,
          cancelling: controller.signal.aborted,
          status,
          feedback: null,
        });
      },
    });

    if (!deps.isCurrentProject(projectId)) {
      return null;
    }

    if (controller.signal.aborted || res.error === 'Request cancelled') {
      const cancelledState: GenerateDraftFlowState = {
        generating: false,
        cancelling: false,
        status: '',
        feedback: { tone: 'error', message: 'Draft generation cancelled.' },
      };
      emit(cancelledState);
      return cancelledState;
    }

    if (res.error || !res.draft) {
      const errState: GenerateDraftFlowState = {
        generating: false,
        cancelling: false,
        status: '',
        feedback: {
          tone: 'error',
          message: deps.formatError(
            res.error,
            'Could not create a project brief right now. Please try again.'
          ),
        },
      };
      emit(errState);
      return errState;
    }

    await deps.onSuccess(projectId, res.draft.id);
    if (!deps.isCurrentProject(projectId)) {
      return null;
    }

    const okState: GenerateDraftFlowState = {
      generating: false,
      cancelling: false,
      status: '',
      feedback: {
        tone: 'ok',
        message: `Created Draft v${res.draft.version}. Look it over before approving.`,
      },
    };
    emit(okState);
    return okState;
  } catch (err) {
    if (!deps.isCurrentProject(projectId)) {
      return null;
    }
    const errState: GenerateDraftFlowState = {
      generating: false,
      cancelling: false,
      status: '',
      feedback: controller.signal.aborted
        ? { tone: 'error', message: 'Draft generation cancelled.' }
        : {
            tone: 'error',
            message: deps.formatError(
              err,
              'Could not create a project brief right now. Please try again.'
            ),
          },
    };
    emit(errState);
    return errState;
  }
}
