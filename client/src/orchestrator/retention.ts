import { db, SETTING_KEYS, getSetting, setSetting } from '@/db';
import type { ChatRetentionPolicy, MessageRecord } from '@/db/types';
import { garbageCollectUnreferencedAttachments } from './files';

export const DEFAULT_CHAT_RETENTION: ChatRetentionPolicy = 'never';

export function isValidRetentionPolicy(value: string | null): value is ChatRetentionPolicy {
  return value === '7_days' || value === '30_days' || value === 'never';
}

export function estimateMessageBytes(message: MessageRecord): number {
  return new TextEncoder().encode(JSON.stringify(message)).byteLength;
}

export async function getChatRetentionSetting(): Promise<ChatRetentionPolicy> {
  const raw = await getSetting(SETTING_KEYS.CHAT_RETENTION);
  return isValidRetentionPolicy(raw) ? raw : DEFAULT_CHAT_RETENTION;
}

export async function setChatRetentionSetting(policy: ChatRetentionPolicy): Promise<void> {
  await setSetting(SETTING_KEYS.CHAT_RETENTION, policy);
}

export interface CleanupReport {
  deletedMessages: number;
  orchestratorDeleted: number;
  discussionDeleted: number;
  deletedAttachments: number;
  freedBytes: number;
}

function isRetainableTranscriptMessage(msg: MessageRecord): boolean {
  return msg.channel === 'orchestrator' || msg.channel === 'agent_discussion';
}

function summarizeDeletedMessages(messages: MessageRecord[]): {
  ids: string[];
  orchestratorDeleted: number;
  discussionDeleted: number;
  freedBytes: number;
} {
  let freedBytes = 0;
  let orchestratorDeleted = 0;
  let discussionDeleted = 0;
  const ids: string[] = [];

  for (const msg of messages) {
    freedBytes += estimateMessageBytes(msg);
    ids.push(msg.id);
    if (msg.channel === 'agent_discussion') {
      discussionDeleted += 1;
    } else if (msg.channel === 'orchestrator') {
      orchestratorDeleted += 1;
    }
  }

  return { ids, orchestratorDeleted, discussionDeleted, freedBytes };
}

/**
 * Runs automatic chat retention cleanup on application startup.
 * - No-op when retention is 'never' (default).
 * - Removes ONLY 'orchestrator' and 'agent_discussion' messages older than 7 or 30 days.
 * - Never deletes ledger_items, rounds (including agent_outputs and rolling summaries),
 *   model_swaps, final_outputs, team_presets, run records, requirements, agent identities,
 *   tags, models, settings, or persistent project reference files (scope === 'project').
 */
export async function runAutoChatCleanup(): Promise<CleanupReport> {
  const policy = await getChatRetentionSetting();
  if (policy === 'never') {
    return {
      deletedMessages: 0,
      orchestratorDeleted: 0,
      discussionDeleted: 0,
      deletedAttachments: 0,
      freedBytes: 0,
    };
  }

  const maxAgeDays = policy === '7_days' ? 7 : 30;
  const cutoffMs = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;

  const oldMessages = await db.messages
    .filter((m) => isRetainableTranscriptMessage(m) && m.created_at < cutoffMs)
    .toArray();

  if (oldMessages.length === 0) {
    return {
      deletedMessages: 0,
      orchestratorDeleted: 0,
      discussionDeleted: 0,
      deletedAttachments: 0,
      freedBytes: 0,
    };
  }

  const summary = summarizeDeletedMessages(oldMessages);
  await db.messages.bulkDelete(summary.ids);
  const gc = await garbageCollectUnreferencedAttachments();

  return {
    deletedMessages: summary.ids.length,
    orchestratorDeleted: summary.orchestratorDeleted,
    discussionDeleted: summary.discussionDeleted,
    deletedAttachments: gc.deletedCount,
    freedBytes: summary.freedBytes + gc.freedBytes,
  };
}

/**
 * Manually clears both Orchestrator Chat and Agent Discussion transcript messages
 * for a single project. Preserves ledger_items, rounds (including agent_outputs
 * and rolling summaries), run records, requirements, and project reference files.
 */
export async function clearProjectChatHistory(projectId: string): Promise<CleanupReport> {
  const messages = await db.messages
    .where('project_id')
    .equals(projectId)
    .filter(isRetainableTranscriptMessage)
    .toArray();

  const summary = summarizeDeletedMessages(messages);

  await db.transaction('rw', [db.messages], async () => {
    if (summary.ids.length > 0) {
      await db.messages.bulkDelete(summary.ids);
    }
  });

  const gc = await garbageCollectUnreferencedAttachments(projectId);

  return {
    deletedMessages: summary.ids.length,
    orchestratorDeleted: summary.orchestratorDeleted,
    discussionDeleted: summary.discussionDeleted,
    deletedAttachments: gc.deletedCount,
    freedBytes: summary.freedBytes + gc.freedBytes,
  };
}

/**
 * Manually clears Orchestrator Chat and Agent Discussion transcript messages
 * across all projects. Preserves ledger_items, rounds, rolling summaries,
 * run records, projects, agents, models, tags, settings, requirements, and
 * persistent project reference files.
 */
export async function clearAllChatHistory(): Promise<CleanupReport> {
  const messages = await db.messages
    .filter(isRetainableTranscriptMessage)
    .toArray();

  const summary = summarizeDeletedMessages(messages);

  await db.transaction('rw', [db.messages], async () => {
    if (summary.ids.length > 0) {
      await db.messages.bulkDelete(summary.ids);
    }
  });

  const gc = await garbageCollectUnreferencedAttachments();

  return {
    deletedMessages: summary.ids.length,
    orchestratorDeleted: summary.orchestratorDeleted,
    discussionDeleted: summary.discussionDeleted,
    deletedAttachments: gc.deletedCount,
    freedBytes: summary.freedBytes + gc.freedBytes,
  };
}
