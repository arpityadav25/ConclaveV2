import { db } from '@/db';
import type { CollabRunRecord, FinalOutputPartKey, FinalOutputRecord, MessageRecord } from '@/db/types';
import { formatInt, totalRunTokens } from './depth';
import { FINAL_OUTPUT_PART_KEYS } from './finalOutputLogic';
import { getRunState } from './runner';

export interface ProjectTokenTotals {
  run: number;
  finalOutput: number;
  claimsAudit: number;
  orchestratorChat: number;
  total: number;
  partial: boolean;
}

function sumUsageFields(usage: {
  tokens_in?: number;
  tokens_out?: number;
  tokens_thinking?: number;
}): number {
  return (usage.tokens_in ?? 0) + (usage.tokens_out ?? 0) + (usage.tokens_thinking ?? 0);
}

/**
 * Pure aggregator for total project token consumption across the collaboration run,
 * all saved final output versions, all saved claims audits, and orchestrator chat messages.
 * Marks `partial: true` when any written final output part or model-backed claims audit
 * lacks saved usage fields (legacy versions).
 */
export function computeProjectTokenTotals(input: {
  runState?: Pick<CollabRunRecord, 'tokens_in' | 'tokens_out' | 'tokens_thinking'> | null;
  finalOutputs?: Array<Pick<FinalOutputRecord, 'part_status' | 'source' | 'claims_audit'>>;
  orchestratorMessages?: Array<Pick<MessageRecord, 'tokens_in' | 'tokens_out' | 'tokens_thinking'>>;
}): ProjectTokenTotals {
  const run = totalRunTokens(input.runState);
  let finalOutput = 0;
  let claimsAudit = 0;
  let orchestratorChat = 0;
  let partial = false;

  for (const out of input.finalOutputs ?? []) {
    const tokenUsage = out.source?.token_usage;
    for (const part of FINAL_OUTPUT_PART_KEYS as readonly FinalOutputPartKey[]) {
      const partUsage = tokenUsage?.[part];
      if (partUsage) {
        finalOutput += sumUsageFields(partUsage);
      } else if (out.part_status?.[part] === 'complete' || out.part_status?.[part] === 'partial') {
        partial = true;
      }
    }

    const audit = out.claims_audit;
    if (audit) {
      const hasUsage =
        typeof audit.tokens_in === 'number' ||
        typeof audit.tokens_out === 'number' ||
        typeof audit.tokens_thinking === 'number';
      if (hasUsage) {
        claimsAudit += sumUsageFields(audit);
      } else if (audit.source === 'model') {
        partial = true;
      }
    }
  }

  for (const msg of input.orchestratorMessages ?? []) {
    orchestratorChat += sumUsageFields(msg);
  }

  return {
    run,
    finalOutput,
    claimsAudit,
    orchestratorChat,
    total: run + finalOutput + claimsAudit + orchestratorChat,
    partial,
  };
}

/**
 * Reads run state, all final output versions, and orchestrator chat messages from
 * Dexie and returns aggregated token totals for the project.
 */
export async function getProjectTokenTotals(projectId: string): Promise<ProjectTokenTotals> {
  const [runState, finalOutputs, orchestratorMessages] = await Promise.all([
    getRunState(projectId),
    db.final_outputs.where('project_id').equals(projectId).toArray(),
    db.messages.where('[project_id+channel]').equals([projectId, 'orchestrator']).toArray(),
  ]);
  return computeProjectTokenTotals({ runState, finalOutputs, orchestratorMessages });
}

/**
 * Formats the single-line project token summary displayed on the Collaboration page.
 */
export function formatProjectTokensLine(totals: ProjectTokenTotals): string {
  const breakdownParts = [
    `run ${formatInt(totals.run)}`,
    `final output ${formatInt(totals.finalOutput)}`,
    `claims audit ${formatInt(totals.claimsAudit)}`,
  ];
  if (totals.orchestratorChat > 0) {
    breakdownParts.push(`chat ${formatInt(totals.orchestratorChat)}`);
  }
  const suffix = totals.partial ? ' · partial' : '';
  return `Project tokens: ${formatInt(totals.total)} (${breakdownParts.join(', ')})${suffix}`;
}
