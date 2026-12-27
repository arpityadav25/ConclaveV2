import type {
  FinalOutputPartKey,
  FinalOutputRecord,
  LedgerItemRecord,
  MessageRecord,
  ProjectFileRecord,
  RequirementRecord,
  ResearchSourceRecord,
  RoundRecord,
} from '@/db/types';
import {
  getFinalOutputMode,
  getFinalOutputPartLabels,
  resolveCitedSourcesForExport,
} from '@/engine/finalOutputLogic';
import {
  getOpenAuthorObjectionIdsForRound,
  hasRequirementChangePrefix,
} from '@/engine/ledger';
import {
  formatCoverageCheckLine,
  getRoundCoverageCheckLine,
  getTrailingNoFindingsFocusedRounds,
  selectLatestSubstantiveSummaryRound,
} from '@/engine/focusedPass';
import { formatRoundProgressLine } from '@/engine/progress';
import { sanitizeResearchUrl } from '@/engine/research';
import { hasFinalOutputRequirement } from '@/orchestrator/requirementsLogic';
import type { DiscussionMessageGroup } from '@/engine/runStore';
import { sanitizeModelOutput } from '@/engine/untrusted';
import { stripReadyToDraftMarker } from '@/orchestrator/draftProposal';
import { formatTokenUsageSummary } from '@/providers/adapters';
import {
  formatDownloadDate,
  formatPlainTextHeading,
  markdownToPlainText,
} from './plainText';

function formatTimestamp(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

function heading(text: string, level: 1 | 2 | 3 = 1): string {
  return formatPlainTextHeading(text.trim().toUpperCase(), level);
}

function finalizeLines(lines: string[]): string {
  const cleaned = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return cleaned ? `${cleaned}\n` : '';
}

function hasDisplayTarget(target: string | null | undefined): target is string {
  if (!target) return false;
  const trimmed = target.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  return lower !== 'none' && lower !== 'null' && lower !== 'n/a';
}

export function formatFinalPlanSectionPlainText(
  projectName: string,
  record: FinalOutputRecord,
  part: FinalOutputPartKey,
  date: Date | string = new Date()
): string {
  const content = sanitizeModelOutput(record[part]);
  if (!content) return '';
  const mode = getFinalOutputMode(record);
  const partLabel = getFinalOutputPartLabels(mode)[part];
  const modelUsed = record.source.models_used[part];
  const citedSources = resolveCitedSourcesForExport(record, content);
  const referencesBlock =
    citedSources.length > 0
      ? [
          '',
          '----------------------------------------',
          '',
          heading('References', 2),
          '',
          ...citedSources.map((s) => {
            const safeTitle =
              sanitizeModelOutput(s.title).replace(/\s+/g, ' ').trim() || s.domain || 'Source';
            const safeUrl = sanitizeResearchUrl(s.url);
            return safeUrl ? `- [${s.id}] ${safeTitle} (${safeUrl})` : `- [${s.id}] ${safeTitle}`;
          }),
        ]
      : [];
  const header = [
    heading(`${projectName} - ${partLabel} (v${record.version})`, 1),
    '',
    `Exported: ${formatDownloadDate(date)}`,
    `Status: ${record.part_status[part]}`,
    modelUsed ? `Written with: ${modelUsed}` : '',
    '',
    '----------------------------------------',
    '',
    markdownToPlainText(content).trimEnd(),
    ...referencesBlock,
  ].filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''));
  return finalizeLines(header);
}

export function formatDiscussionPlainText(
  projectName: string,
  groups: DiscussionMessageGroup[],
  roundOutputLookup: Map<string, RoundRecord['agent_outputs'][number]>,
  date: Date | string = new Date(),
  options: {
    rounds?: RoundRecord[];
    ledger?: LedgerItemRecord[];
    researchSources?: ResearchSourceRecord[];
  } = {}
): string {
  const totalMessages = groups.reduce((sum, g) => sum + g.items.length, 0);
  if (totalMessages === 0) return '';
  const roundByNumber = new Map<number, RoundRecord>(
    (options.rounds ?? []).map((r) => [r.number, r])
  );
  const ledger = options.ledger ?? [];

  const phaseTotals = {
    firstPass: { in: 0, out: 0, thinking: 0 },
    crossReview: { in: 0, out: 0, thinking: 0 },
    focused: { in: 0, out: 0, thinking: 0 },
    orchestrator: { in: 0, out: 0, thinking: 0 },
  };
  for (const group of groups) {
    for (const msg of group.items) {
      const target =
        msg.author === 'orchestrator'
          ? phaseTotals.orchestrator
          : msg.turn_phase === 'cross_review'
            ? phaseTotals.crossReview
            : msg.turn_phase === 'focused'
              ? phaseTotals.focused
              : phaseTotals.firstPass;
      target.in += msg.tokens_in || 0;
      target.out += msg.tokens_out || 0;
      target.thinking += msg.tokens_thinking || 0;
    }
  }
  const phaseTotalParts: string[] = [];
  const pushPhaseTotal = (label: string, t: { in: number; out: number; thinking: number }) => {
    if (t.in > 0 || t.out > 0 || t.thinking > 0) {
      phaseTotalParts.push(
        `${label}: ${formatTokenUsageSummary({
          tokensIn: t.in,
          tokensOut: t.out,
          tokensThinking: t.thinking,
        })}`
      );
    }
  };
  pushPhaseTotal('first pass', phaseTotals.firstPass);
  pushPhaseTotal('cross-review', phaseTotals.crossReview);
  pushPhaseTotal('focused pass', phaseTotals.focused);
  pushPhaseTotal('orchestrator', phaseTotals.orchestrator);

  const lines: string[] = [
    heading(`${projectName} - Discussion`, 1),
    '',
    `Exported: ${formatDownloadDate(date)}`,
    `Messages: ${totalMessages}`,
  ];
  if (phaseTotalParts.length > 0) {
    lines.push(`Tokens by phase: ${phaseTotalParts.join(' | ')}`);
  }

  for (const group of groups) {
    if (group.items.length === 0) continue;
    lines.push('', heading(group.label, 2));

    for (const msg of group.items) {
      const isOrchestrator = msg.author === 'orchestrator';
      const isCrossReviewMsg = !isOrchestrator && msg.turn_phase === 'cross_review';
      const isFocusedMsg = !isOrchestrator && msg.turn_phase === 'focused';
      const msgRound = msg.round !== null ? roundByNumber.get(msg.round) : undefined;
      const focusedLensText = msgRound?.lens
        ? msgRound.lens[0].toUpperCase() + msgRound.lens.slice(1)
        : null;
      const structured =
        !isOrchestrator && msg.round !== null && msg.author_agent_id
          ? roundOutputLookup.get(
              isCrossReviewMsg
                ? `${msg.round}:${msg.author_agent_id}:cross_review`
                : `${msg.round}:${msg.author_agent_id}`
            )
          : undefined;

      const speaker = isOrchestrator
        ? 'Orchestrator'
        : msg.author_name ?? 'Team member';
      const metaParts = [speaker];
      if (!isOrchestrator && msg.author_primary_tag) {
        metaParts.push(msg.author_primary_tag);
      }
      if (!isOrchestrator) {
        const phaseText = isCrossReviewMsg
          ? 'cross-review'
          : isFocusedMsg
            ? focusedLensText
              ? `Focused pass: ${focusedLensText}`
              : 'Focused pass'
            : 'first pass';
        metaParts.push(msg.round !== null ? `Round ${msg.round}, ${phaseText}` : phaseText);
      }
      if (isOrchestrator && msg.turn_phase === 'stall_ruling') {
        metaParts.push('Orchestrator ruling');
      }
      if (isOrchestrator && msg.event_kind === 'round_summary' && msgRound?.kind === 'focused' && focusedLensText) {
        metaParts.push(`Focused pass: ${focusedLensText}`);
      }
      if (isOrchestrator && msg.event_kind) {
        metaParts.push(msg.event_kind.replace(/_/g, ' '));
      }
      if (msg.model_used) metaParts.push(msg.model_used);
      const tokensIn = msg.tokens_in || 0;
      const tokensOut = msg.tokens_out || 0;
      const tokensThinking = msg.tokens_thinking ?? structured?.tokens_thinking ?? 0;
      if (tokensIn > 0 || tokensOut > 0 || tokensThinking > 0) {
        metaParts.push(
          `tokens ${formatTokenUsageSummary({
            tokensIn,
            tokensOut,
            tokensThinking,
          })}`
        );
      }
      if (msg.created_at) metaParts.push(formatTimestamp(msg.created_at));
      if (msg.invalid_turn) metaParts.push('invalid output (skipped)');

      lines.push('', `[${metaParts.join(' | ')}]`);

      if (structured?.output) {
        const out = structured.output;
        if (out.agreements.length > 0) {
          lines.push('Agreements:');
          for (const a of out.agreements) {
            const note = sanitizeModelOutput(a.note);
            lines.push(`- [${a.ref}] ${note || 'Agreed'}`);
          }
        }
        if (out.objections.length > 0) {
          lines.push('Concerns:');
          for (const o of out.objections) {
            const refParts: string[] = [];
            if (hasDisplayTarget(o.target)) refParts.push(`about ${o.target.trim()}`);
            if (o.repeats && hasDisplayTarget(o.repeats)) refParts.push(`repeats ${o.repeats.trim()}`);
            const refSuffix = refParts.length > 0 ? ` (${refParts.join(', ')})` : '';
            lines.push(`- [${o.severity.toUpperCase()}]${refSuffix}: ${sanitizeModelOutput(o.text)}`);
            if (o.evidence) lines.push(`  Why: ${sanitizeModelOutput(o.evidence)}`);
            if (o.fix) lines.push(`  Suggested fix: ${sanitizeModelOutput(o.fix)}`);
          }
        }
        if (out.proposals.length > 0) {
          lines.push('Suggestions:');
          for (const p of out.proposals) {
            const needsDecisionTag = hasRequirementChangePrefix(p.text)
              ? '[NEEDS YOUR DECISION] '
              : '';
            lines.push(
              `- ${needsDecisionTag}${sanitizeModelOutput(p.text)}${p.revises ? ` (updates ${p.revises})` : ''}`
            );
            if (p.rationale) lines.push(`  Reason: ${sanitizeModelOutput(p.rationale)}`);
          }
        }
        if (out.position_changes.length > 0) {
          lines.push('Changed views:');
          for (const pc of out.position_changes) {
            const note = sanitizeModelOutput(pc.note);
            lines.push(`- [${pc.ref}] ${pc.change}${note ? ` - ${note}` : ''}`);
          }
        }
        if (out.sign_off) {
          const verdictLabel = out.sign_off.verdict === 'approve' ? 'Approve' : 'Object';
          const note = sanitizeModelOutput(out.sign_off.note);
          const conflictIds =
            out.sign_off.verdict === 'approve' && msg.round !== null && msg.author_agent_id
              ? getOpenAuthorObjectionIdsForRound(ledger, msg.author_agent_id, msg.round)
              : [];
          const conflictSuffix =
            conflictIds.length > 0
              ? ` (sign-off conflicts with own open objection ${conflictIds.join(', ')})`
              : '';
          lines.push(`Sign-off: ${verdictLabel}${conflictSuffix}${note ? ` - ${note}` : ''}`);
        }
        if (out.coverage_check && out.coverage_check.length > 0) {
          lines.push(formatCoverageCheckLine(out.coverage_check));
        }
        if (out.no_findings) {
          const nfNote = out.no_findings_note
            ? `No new findings - ${sanitizeModelOutput(out.no_findings_note)}`
            : 'No new findings.';
          lines.push(nfNote);
        }
        if (out.warnings && out.warnings.length > 0) {
          lines.push(`Warnings: ${out.warnings.map((w) => sanitizeModelOutput(w)).join(' | ')}`);
        }
      } else {
        const body = markdownToPlainText(msg.content).trimEnd();
        if (body) lines.push(body);
        if (isOrchestrator && msg.event_kind === 'round_summary' && msg.round !== null) {
          const roundRec = roundByNumber.get(msg.round);
          if (roundRec?.progress) {
            lines.push(
              formatRoundProgressLine(msg.round, roundRec.progress, {
                kind: roundRec.kind,
                lens: roundRec.lens,
                beyondRoundCap: roundRec.beyond_round_cap,
                crossReviewSkippedReason: roundRec.cross_review_skipped_reason,
              })
            );
          }
          const coverageLine = getRoundCoverageCheckLine(roundRec);
          if (coverageLine && !body.includes(coverageLine)) {
            lines.push(coverageLine);
          }
          const consistencyNote = roundRec?.consistency_note?.trim();
          if (consistencyNote) {
            lines.push(`Consistency note: ${sanitizeModelOutput(consistencyNote)}`);
          }
        }
      }
    }
  }

  const retrievedSources: ResearchSourceRecord[] =
    options.researchSources && options.researchSources.length > 0
      ? options.researchSources
      : (options.rounds ?? []).flatMap((r) => r.research_sources ?? []);

  if (retrievedSources.length > 0) {
    const cleanInline = (val: string): string =>
      sanitizeModelOutput(val).replace(/\s+/g, ' ').trim();
    lines.push('', heading('Sources retrieved', 2));
    for (const s of retrievedSources) {
      const meta: string[] = [cleanInline(s.id)];
      if (s.source_origin === 'claims_audit') {
        meta.push('Claims audit');
      } else if (typeof s.round === 'number') {
        meta.push(`Round ${s.round}`);
      }
      if (s.requested_by_name) meta.push(`by ${cleanInline(s.requested_by_name)}`);
      const safeTitle = cleanInline(s.title || s.domain || 'Source') || 'Source';
      lines.push('', `[${meta.join(' | ')}] ${safeTitle}`);
      const safeUrl = sanitizeResearchUrl(s.url);
      if (safeUrl) {
        lines.push(`URL: ${safeUrl}`);
      }
      if (s.query) {
        lines.push(`Query: ${cleanInline(s.query)}`);
      }
    }
  }

  return finalizeLines(lines);
}

export function formatLedgerPlainText(
  projectName: string,
  items: LedgerItemRecord[],
  date: Date | string = new Date(),
  options?: { engineRulesVersion?: number | null }
): string {
  if (items.length === 0) return '';

  const typeOrder: Array<{ type: LedgerItemRecord['type']; label: string }> = [
    { type: 'decision', label: 'Decisions' },
    { type: 'objection', label: 'Concerns' },
    { type: 'open_issue', label: 'Open questions' },
    { type: 'proposal', label: 'Suggestions' },
  ];

  const lines: string[] = [
    heading(`${projectName} - Decisions & Notes`, 1),
    '',
    `Exported: ${formatDownloadDate(date)}`,
    `Items: ${items.length}`,
  ];
  if (
    typeof options?.engineRulesVersion === 'number' &&
    Number.isFinite(options.engineRulesVersion)
  ) {
    lines.push(`Engine rules: v${options.engineRulesVersion}`);
  }

  for (const section of typeOrder) {
    const group = items.filter((item) => item.type === section.type);
    if (group.length === 0) continue;
    lines.push('', heading(`${section.label} (${group.length})`, 2));

    for (const item of group) {
      const statusText = item.unresolved
        ? `${item.status} (unresolved at end of run)`
        : item.status;
      const roundText =
        item.updated_round !== item.round
          ? `R${item.round}->R${item.updated_round}`
          : `R${item.round}`;
      const needsUserDecision =
        !item.user_decision &&
        (item.requires_user_approval === true ||
          (item.type === 'proposal' && hasRequirementChangePrefix(item.text)));
      const meta = [
        item.id,
        statusText,
        needsUserDecision ? 'NEEDS YOUR DECISION' : '',
        item.severity ? `priority: ${item.severity}` : '',
        roundText,
        `by ${item.author_name}`,
      ].filter(Boolean);
      lines.push('', meta.join(' | '));
      lines.push(markdownToPlainText(item.text).trimEnd());
      if (item.user_decision) {
        const decisionNote = item.user_decision.note?.trim();
        lines.push(
          decisionNote
            ? `  Decided by you: ${item.user_decision.decision} - ${sanitizeModelOutput(decisionNote)}`
            : `  Decided by you: ${item.user_decision.decision}`
        );
      }
      if (hasDisplayTarget(item.target_id)) lines.push(`  Target: ${item.target_id.trim()}`);
      if (item.evidence) lines.push(`  Why: ${sanitizeModelOutput(item.evidence)}`);
      if (item.fix) lines.push(`  Suggested fix: ${sanitizeModelOutput(item.fix)}`);
      if (item.raise_count && item.raise_count > 1) {
        lines.push(`  Times raised: ${item.raise_count}`);
      }
      if (item.history && item.history.length > 0) {
        lines.push('  History:');
        for (const h of item.history) {
          lines.push(`  - R${h.round} ${h.action.replace(/_/g, ' ')} (${h.status}): ${sanitizeModelOutput(h.note)}`);
        }
      }
    }
  }

  return finalizeLines(lines);
}

export function formatSummaryPlainText(
  projectName: string,
  rounds: RoundRecord[],
  date: Date | string = new Date()
): string {
  const withSummary = [...rounds]
    .sort((a, b) => a.number - b.number)
    .filter((r) => r.summary.trim().length > 0);
  if (withSummary.length === 0) return '';

  const latest = selectLatestSubstantiveSummaryRound(withSummary) ?? withSummary[withSummary.length - 1];
  const latestReason = latest.end_reason ?? latest.outcome;
  const trailingFocused = getTrailingNoFindingsFocusedRounds(withSummary, latest);

  const lines: string[] = [
    heading(`${projectName} - Summary`, 1),
    '',
    `Exported: ${formatDownloadDate(date)}`,
    '',
    heading(`Latest Summary (Round ${latest.number})`, 2),
  ];

  if (latestReason) {
    lines.push(`Outcome: ${latestReason.replace(/_/g, ' ')}`);
  }
  lines.push('', markdownToPlainText(latest.summary).trimEnd());
  if (trailingFocused.length > 0) {
    lines.push('');
    for (const r of trailingFocused) {
      lines.push(`After Round ${r.number}: ${r.summary.trim()}`);
    }
  }

  if (withSummary.length > 1) {
    lines.push('', heading('All Round Summaries', 2));
    for (const round of withSummary) {
      const reason = round.end_reason ?? round.outcome;
      lines.push(
        '',
        `Round ${round.number} (${round.status}${reason ? ` - ${reason.replace(/_/g, ' ')}` : ''})`
      );
      lines.push(markdownToPlainText(round.summary).trimEnd());
    }
  }

  return finalizeLines(lines);
}

export function formatRequirementsPlainText(
  projectName: string,
  record: RequirementRecord,
  date: Date | string = new Date()
): string {
  const c = record.content;
  const lines: string[] = [
    heading(`${projectName} - Requirements (v${record.version})`, 1),
    '',
    `Exported: ${formatDownloadDate(date)}`,
    `Status: ${record.status}`,
    `Updated: ${formatTimestamp(record.updated_at)}`,
    ...(record.approved_at ? [`Approved: ${formatTimestamp(record.approved_at)}`] : []),
    '',
    heading('1. Overview', 2),
    `Project name: ${sanitizeModelOutput(c.project_overview.project_name)}`,
    `Main goal: ${sanitizeModelOutput(c.project_overview.objective)}`,
    `Problem to solve: ${sanitizeModelOutput(c.project_overview.problem)}`,
    `What success looks like: ${sanitizeModelOutput(c.project_overview.intended_outcome)}`,
    '',
    heading('Final Output', 2),
    ...(hasFinalOutputRequirement(c) && c.final_output
      ? [
          `What is being produced: ${sanitizeModelOutput(c.final_output.deliverable) || 'Not set'}`,
          `Structure, length & style cues: ${sanitizeModelOutput(c.final_output.structure) || 'Not set'}`,
          `Preferred format: ${sanitizeModelOutput(c.final_output.format) || 'Not set'}`,
          `Confirmation status: ${c.final_output.confirmed ? 'Confirmed' : 'Proposed (awaiting confirmation)'}`,
        ]
      : ['Not set']),
    '',
    heading('2. Key Features', 2),
    ...(c.functional_requirements.length > 0
      ? c.functional_requirements.map((item) => `- ${markdownToPlainText(item).trimEnd()}`)
      : ['None listed.']),
    '',
    heading('3. Quality Goals', 2),
  ];

  if (c.non_functional_requirements.length === 0) {
    lines.push('None listed.');
  } else {
    for (const group of c.non_functional_requirements) {
      lines.push('', `${sanitizeModelOutput(group.category)}:`);
      for (const item of group.items) {
        lines.push(`- ${markdownToPlainText(item).trimEnd()}`);
      }
    }
  }

  const pushBulletSection = (title: string, items: string[], emptyText: string) => {
    lines.push('', heading(title, 2));
    if (items.length === 0) {
      lines.push(emptyText);
    } else {
      for (const item of items) {
        lines.push(`- ${markdownToPlainText(item).trimEnd()}`);
      }
    }
  };

  pushBulletSection('4. Limits & Boundaries', c.constraints, 'None listed.');
  pushBulletSection('5. Assumptions', c.assumptions, 'None recorded.');
  pushBulletSection('6. Open Questions', c.open_questions, 'No open questions.');
  pushBulletSection('7. Confirmed Decisions', c.important_decisions, 'No confirmed decisions yet.');

  return finalizeLines(lines);
}

export function formatOrchestratorChatPlainText(
  projectName: string,
  messages: MessageRecord[],
  filesById: Map<string, ProjectFileRecord>,
  orchestratorName = 'Orchestrator',
  date: Date | string = new Date()
): string {
  if (messages.length === 0) return '';

  const lines: string[] = [
    heading(`${projectName} - Orchestrator Chat`, 1),
    '',
    `Exported: ${formatDownloadDate(date)}`,
    `Messages: ${messages.length}`,
  ];

  for (const msg of messages) {
    if (msg.event_kind === 'model_swap') {
      lines.push(
        '',
        `[System | ${formatTimestamp(msg.created_at)}] ${markdownToPlainText(msg.content).trimEnd()}`
      );
      continue;
    }

    const sender = msg.author === 'user' ? 'You' : orchestratorName;
    const meta = [sender, formatTimestamp(msg.created_at)];
    if (msg.author !== 'user' && msg.model_used) {
      meta.push(msg.model_used);
    }
    lines.push('', heading(meta.join(' | '), 3));
    const rawBody = markdownToPlainText(msg.content).trimEnd();
    const body = msg.author === 'user' ? rawBody : stripReadyToDraftMarker(rawBody);
    if (body) lines.push(body);

    const attachedNames = (msg.attachment_ids ?? [])
      .map((id) => filesById.get(id)?.filename)
      .filter((name): name is string => Boolean(name));
    if (attachedNames.length > 0) {
      lines.push(`Attachments: ${attachedNames.join(', ')}`);
    }
    if (msg.error) {
      lines.push(`Note: ${msg.error}`);
    }
  }

  return finalizeLines(lines);
}
