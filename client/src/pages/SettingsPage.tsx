import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Eye,
  EyeOff,
  Globe,
  LogOut,
  RotateCcw,
  Trash2,
  Upload,
} from '@/components/icons';
import { DEFAULT_AGENT_RULES, DEFAULT_ORCHESTRATOR_PROMPT } from '@seed/index';
import { SETTING_KEYS, getSetting, setSetting } from '@/db';
import {
  exportBackup,
  importBackup,
  inspectBackupSections,
  validateBackupJson,
} from '@/db/backup';
import type { BackupPayload, ChatRetentionPolicy, ResearchProviderId } from '@/db/types';
import {
  clearAllChatHistory,
  clearProjectChatHistory,
  formatBytes,
  setChatRetentionSetting,
} from '@/orchestrator';
import { fetchResearchStatus, type ResearchBackendStatus } from '@/engine';
import { humanizeErrorMessage } from '@/providers';
import { applyManualAccessTokenFallback, type AuthSessionState } from '@/auth';
import {
  getResearchApiKey,
  getResearchCseId,
  isVaultUnlocked,
  setResearchApiKey,
  setResearchCseId,
} from '@/vault';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { LoadingButton } from '@/components/Loading';
import { ProjectMemoryCard } from '@/components/ProjectMemoryCard';
import { TiltCard } from '@/components/TiltCard';
import { triggerBlobDownload } from '@/utils/download';

interface SettingsPageProps {
  activeProjectId: string | null;
  activeProjectName: string | null;
  chatRetention: ChatRetentionPolicy;
  collabTestMode: boolean;
  onToggleCollabTestMode: (enabled: boolean) => Promise<void>;
  orchestratorPrompt: string;
  agentRules: string;
  lastExportAt: string | null;
  storagePersisted: boolean | null;
  onRequestPersist: () => Promise<void>;
  authState: AuthSessionState;
  onAuthUpdated: (next: AuthSessionState) => void;
  onSignOut: () => Promise<void>;
  onRefresh: () => Promise<void>;
}

export function SettingsPage({
  activeProjectId,
  activeProjectName,
  chatRetention,
  collabTestMode,
  onToggleCollabTestMode,
  orchestratorPrompt,
  agentRules,
  lastExportAt,
  storagePersisted,
  onRequestPersist,
  authState,
  onAuthUpdated,
  onSignOut,
  onRefresh,
}: SettingsPageProps) {
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const [orchDraft, setOrchDraft] = useState(orchestratorPrompt);
  const [rulesDraft, setRulesDraft] = useState(agentRules);
  const [showManualToken, setShowManualToken] = useState(false);
  const [tokenDraft, setTokenDraft] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [includeKeys, setIncludeKeys] = useState(false);

  const [pendingBackup, setPendingBackup] = useState<{
    fileName: string;
    payload: BackupPayload;
  } | null>(null);
  const [importing, setImporting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [readingBackup, setReadingBackup] = useState(false);
  const [savingOrch, setSavingOrch] = useState(false);
  const [resettingOrch, setResettingOrch] = useState(false);
  const [savingRules, setSavingRules] = useState(false);
  const [resettingRules, setResettingRules] = useState(false);
  const [savingToken, setSavingToken] = useState(false);
  const [requestingPersist, setRequestingPersist] = useState(false);
  const [clearScope, setClearScope] = useState<'project' | 'all' | null>(null);
  const [clearing, setClearing] = useState(false);
  const [retentionDraft, setRetentionDraft] = useState<ChatRetentionPolicy>(chatRetention);
  const [testModeDraft, setTestModeDraft] = useState(collabTestMode);
  const [researchStatus, setResearchStatus] = useState<ResearchBackendStatus | null>(null);
  const [researchProvider, setResearchProvider] = useState<ResearchProviderId>('auto');
  const [researchKeyDraft, setResearchKeyDraft] = useState('');
  const [showResearchKey, setShowResearchKey] = useState(false);
  const [researchCseDraft, setResearchCseDraft] = useState('');
  const [savingResearch, setSavingResearch] = useState(false);
  const [savedResearchKeyLast4, setSavedResearchKeyLast4] = useState<string>('');
  const [excludedReport, setExcludedReport] = useState<Array<{ filename: string; reason: string }>>(
    []
  );
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; message: string } | null>(null);

  useEffect(() => {
    setRetentionDraft(chatRetention);
  }, [chatRetention]);

  useEffect(() => {
    setTestModeDraft(collabTestMode);
  }, [collabTestMode]);

  useEffect(() => {
    setOrchDraft(orchestratorPrompt);
  }, [orchestratorPrompt]);

  useEffect(() => {
    setRulesDraft(agentRules);
  }, [agentRules]);

  function syncResearchSettingsFromStorage() {
    void fetchResearchStatus().then((st) => {
      setResearchStatus(st);
    });
    void getSetting(SETTING_KEYS.RESEARCH_PROVIDER).then((saved) => {
      const p: ResearchProviderId =
        saved === 'tavily' ||
        saved === 'brave' ||
        saved === 'serper' ||
        saved === 'google_cse' ||
        saved === 'wikipedia' ||
        saved === 'duckduckgo'
          ? saved
          : 'auto';
      setResearchProvider(p);
      const existingKey = getResearchApiKey(p);
      setSavedResearchKeyLast4(existingKey ? existingKey.slice(-4) : '');
      setResearchCseDraft(getResearchCseId() ?? '');
    });
  }

  useEffect(() => {
    syncResearchSettingsFromStorage();
  }, []);

  const sessionDetail =
    authState.via === 'bearer'
      ? 'Manual token active in memory for this tab'
      : authState.remembered
        ? 'Remembered on this device (30-day HTTP-only session)'
        : 'Unlocked for this browser session';

  const keyConfigurableProvider =
    researchProvider === 'tavily' ||
    researchProvider === 'brave' ||
    researchProvider === 'serper' ||
    researchProvider === 'google_cse';

  async function handleResearchProviderChange(next: ResearchProviderId) {
    const prevProvider = researchProvider;
    const prevLast4 = savedResearchKeyLast4;
    const prevCse = researchCseDraft;
    setResearchProvider(next);
    setResearchKeyDraft('');
    const existing = getResearchApiKey(next);
    setSavedResearchKeyLast4(existing ? existing.slice(-4) : '');
    setResearchCseDraft(getResearchCseId() ?? '');
    try {
      await setSetting(SETTING_KEYS.RESEARCH_PROVIDER, next);
      await onRefresh();
      setFeedback({
        tone: 'ok',
        message: `Web search backend preference updated to "${next === 'auto' ? 'Auto' : next}".`,
      });
    } catch (err) {
      setResearchProvider(prevProvider);
      setSavedResearchKeyLast4(prevLast4);
      setResearchCseDraft(prevCse);
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, 'Could not update search backend preference.'),
      });
    }
  }

  async function handleSaveResearchCredentials(e: React.FormEvent) {
    e.preventDefault();
    if (!keyConfigurableProvider || savingResearch) return;
    if (!isVaultUnlocked()) {
      setFeedback({
        tone: 'error',
        message: 'Unlock the Vault before saving a search API key.',
      });
      return;
    }
    setSavingResearch(true);
    setFeedback(null);
    try {
      if (researchKeyDraft.trim()) {
        const last4 = await setResearchApiKey(researchProvider, researchKeyDraft);
        setSavedResearchKeyLast4(last4);
        setResearchKeyDraft('');
      }
      if (researchProvider === 'google_cse') {
        await setResearchCseId(researchCseDraft);
      }
      await onRefresh();
      setFeedback({
        tone: 'ok',
        message: `Saved ${researchProvider} credentials in your local encrypted Vault.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, 'Could not save search credentials.'),
      });
    } finally {
      setSavingResearch(false);
    }
  }

  async function handleClearResearchKey() {
    if (!keyConfigurableProvider || savingResearch) return;
    setSavingResearch(true);
    setFeedback(null);
    try {
      await setResearchApiKey(researchProvider, '');
      if (researchProvider === 'google_cse') {
        await setResearchCseId('');
        setResearchCseDraft('');
      }
      setSavedResearchKeyLast4('');
      setResearchKeyDraft('');
      await onRefresh();
      setFeedback({
        tone: 'ok',
        message: `Removed saved ${researchProvider} key from Vault.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, 'Could not clear saved search key.'),
      });
    } finally {
      setSavingResearch(false);
    }
  }

  async function saveOrchPrompt() {
    if (savingOrch || resettingOrch) return;
    setSavingOrch(true);
    try {
      await setSetting(SETTING_KEYS.ORCHESTRATOR_PROMPT, orchDraft);
      await onRefresh();
      setFeedback({ tone: 'ok', message: 'Orchestrator instructions saved.' });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, 'Could not save Orchestrator instructions.'),
      });
    } finally {
      setSavingOrch(false);
    }
  }

  async function resetOrchPrompt() {
    if (savingOrch || resettingOrch) return;
    setResettingOrch(true);
    try {
      setOrchDraft(DEFAULT_ORCHESTRATOR_PROMPT);
      await setSetting(SETTING_KEYS.ORCHESTRATOR_PROMPT, DEFAULT_ORCHESTRATOR_PROMPT);
      await onRefresh();
      setFeedback({ tone: 'ok', message: 'Orchestrator instructions reset to default.' });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, 'Could not reset Orchestrator instructions.'),
      });
    } finally {
      setResettingOrch(false);
    }
  }

  async function saveAgentRules() {
    if (savingRules || resettingRules) return;
    setSavingRules(true);
    try {
      await setSetting(SETTING_KEYS.AGENT_RULES, rulesDraft);
      await onRefresh();
      setFeedback({ tone: 'ok', message: 'Shared team guidelines saved.' });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, 'Could not save shared team guidelines.'),
      });
    } finally {
      setSavingRules(false);
    }
  }

  async function resetAgentRules() {
    if (savingRules || resettingRules) return;
    setResettingRules(true);
    try {
      setRulesDraft(DEFAULT_AGENT_RULES);
      await setSetting(SETTING_KEYS.AGENT_RULES, DEFAULT_AGENT_RULES);
      await onRefresh();
      setFeedback({ tone: 'ok', message: 'Shared team guidelines reset to default.' });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, 'Could not reset shared team guidelines.'),
      });
    } finally {
      setResettingRules(false);
    }
  }

  async function handleSignOut() {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await onSignOut();
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, 'Could not sign out on this device. Please try again.'),
      });
    } finally {
      setSigningOut(false);
    }
  }

  async function saveManualTokenFallback(e: React.FormEvent) {
    e.preventDefault();
    if (savingToken) return;
    setSavingToken(true);
    setFeedback(null);
    try {
      const result = await applyManualAccessTokenFallback(tokenDraft);
      if (!result.ok) {
        setFeedback({
          tone: 'error',
          message: result.error,
        });
        return;
      }
      setTokenDraft('');
      setShowManualToken(false);
      onAuthUpdated(result.state);
      setFeedback({
        tone: 'ok',
        message: 'Manual access token verified in memory for this tab.',
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, 'Could not apply manual access token. Please try again.'),
      });
    } finally {
      setSavingToken(false);
    }
  }

  async function handleRequestPersist() {
    if (requestingPersist) return;
    setRequestingPersist(true);
    try {
      await onRequestPersist();
    } finally {
      setRequestingPersist(false);
    }
  }

  async function handleRetentionChange(next: ChatRetentionPolicy) {
    const prev = retentionDraft;
    setRetentionDraft(next);
    try {
      await setChatRetentionSetting(next);
      await onRefresh();
      const label =
        next === 'never' ? 'Keep forever' : next === '7_days' ? '7 days' : '30 days';
      setFeedback({
        tone: 'ok',
        message: `Chat cleanup updated to "${label}". It runs each time you open Conclave.`,
      });
    } catch (err) {
      setRetentionDraft(prev);
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, 'Could not update chat cleanup preference.'),
      });
    }
  }

  async function confirmClearChat() {
    if (!clearScope) return;
    setClearing(true);
    try {
      const report =
        clearScope === 'project' && activeProjectId
          ? await clearProjectChatHistory(activeProjectId)
          : await clearAllChatHistory();
      setClearScope(null);
      await onRefresh();
      setFeedback({
        tone: 'ok',
        message: `Cleared ${report.deletedMessages} message(s) and freed about ${formatBytes(report.freedBytes)}. Your requirements, decisions, summaries, and saved files were kept.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, 'Could not clear chat history. Please try again.'),
      });
      setClearScope(null);
    } finally {
      setClearing(false);
    }
  }

  async function handleExport() {
    if (exporting) return;
    setExporting(true);
    try {
      const { json, fileName, report } = await exportBackup(includeKeys);
      setExcludedReport(report.excludedFiles);
      const blob = new Blob([json], { type: 'application/json' });
      triggerBlobDownload(fileName, blob);
      await onRefresh();
      const summary = `Saved ${fileName} with ${report.messageCount} messages, ${report.requirementCount} requirement versions, ${report.finalOutputCount} final plans, and ${report.teamPresetCount} team presets.`;
      setFeedback({
        tone: 'ok',
        message: includeKeys
          ? `${summary} Includes your saved API keys.`
          : `${summary} API keys were left out.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, 'Could not create your backup file. Please try again.'),
      });
    } finally {
      setExporting(false);
    }
  }

  async function handleBackupFilePicked(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || readingBackup) return;
    setReadingBackup(true);
    setFeedback(null);
    try {
      const text = await file.text();
      const result = validateBackupJson(text);
      if (!result.ok) {
        setFeedback({
          tone: 'error',
          message: humanizeErrorMessage(
            result.error,
            'That file does not look like a valid Conclave backup.'
          ),
        });
        return;
      }
      setPendingBackup({ fileName: file.name, payload: result.payload });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, 'Could not read that backup file.'),
      });
    } finally {
      setReadingBackup(false);
      e.target.value = '';
    }
  }

  async function confirmImportBackup() {
    if (!pendingBackup) return;
    setImporting(true);
    try {
      const res = await importBackup(pendingBackup.payload);
      setPendingBackup(null);
      syncResearchSettingsFromStorage();
      await onRefresh();
      const notes = [
        'Backup restored.',
        res.restoredKeys ? 'Saved API keys were updated.' : 'Your existing API keys were kept.',
      ];
      if (res.prunedOrphansCount > 0) {
        notes.push(`Cleaned up ${res.prunedOrphansCount} leftover item(s) from removed projects.`);
      }
      if (res.skippedLedgerWithoutProjectId > 0) {
        notes.push(
          `Skipped ${res.skippedLedgerWithoutProjectId} ledger item(s) missing a project ID.`
        );
      }
      if (res.restoredFilesWithoutBinary > 0) {
        notes.push(
          `${res.restoredFilesWithoutBinary} large file(s) restored with their extracted text only.`
        );
      }
      setFeedback({
        tone: 'ok',
        message: notes.join(' '),
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, 'Could not restore that backup. Please try another file.'),
      });
      setPendingBackup(null);
    } finally {
      setImporting(false);
    }
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header className="glass-divider border-b pb-5">
        <h1 className="ui-text text-2xl font-semibold tracking-tight">Settings</h1>
        <p className="ui-text-muted mt-1 text-sm">
          Team guidelines, device session, browser storage, and backups.
        </p>
      </header>

      {feedback && (
        <div
          role={feedback.tone === 'error' ? 'alert' : 'status'}
          className={`rounded-xl px-4 py-3 text-sm ${
            feedback.tone === 'error' ? 'notice-error' : 'notice-ok'
          }`}
        >
          {feedback.message}
        </div>
      )}

      {/* Orchestrator Instructions */}
      <TiltCard as="section" maxTilt={3.5} flattenOnFocus className="glass-panel space-y-3 rounded-2xl p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="ui-text text-base font-semibold">Orchestrator instructions</h2>
            <p className="ui-text-muted text-xs">
              Guides how the Orchestrator talks with you and leads each project.
            </p>
          </div>
          <LoadingButton
            type="button"
            loading={resettingOrch}
            loadingLabel="Resetting..."
            idleIcon={<RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            disabled={savingOrch}
            onClick={() => void resetOrchPrompt()}
            className="btn-secondary inline-flex min-h-[40px] shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-3 py-2 text-xs font-medium disabled:opacity-50 md:min-h-0 md:py-1.5"
          >
            Reset default
          </LoadingButton>
        </div>

        <textarea
          aria-label="Orchestrator system prompt"
          rows={8}
          value={orchDraft}
          onChange={(e) => setOrchDraft(e.target.value)}
          className="glass-input w-full rounded-xl p-3 font-mono text-xs leading-relaxed"
        />

        <div className="flex justify-end">
          <LoadingButton
            type="button"
            loading={savingOrch}
            loadingLabel="Saving..."
            disabled={resettingOrch}
            onClick={() => void saveOrchPrompt()}
            className="btn-primary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-medium disabled:opacity-50"
          >
            Save instructions
          </LoadingButton>
        </div>
      </TiltCard>

      {/* Shared Team Rules */}
      <TiltCard as="section" maxTilt={3.5} flattenOnFocus className="glass-panel space-y-3 rounded-2xl p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="ui-text text-base font-semibold">Shared team guidelines</h2>
            <p className="ui-text-muted text-xs">
              Added to every specialist team member so everyone follows the same ground rules.
            </p>
          </div>
          <LoadingButton
            type="button"
            loading={resettingRules}
            loadingLabel="Resetting..."
            idleIcon={<RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            disabled={savingRules}
            onClick={() => void resetAgentRules()}
            className="btn-secondary inline-flex min-h-[40px] shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-3 py-2 text-xs font-medium disabled:opacity-50 md:min-h-0 md:py-1.5"
          >
            Reset default
          </LoadingButton>
        </div>

        <textarea
          aria-label="Shared agent rules"
          rows={5}
          value={rulesDraft}
          onChange={(e) => setRulesDraft(e.target.value)}
          className="glass-input w-full rounded-xl p-3 font-mono text-xs leading-relaxed"
        />

        <div className="flex justify-end">
          <LoadingButton
            type="button"
            loading={savingRules}
            loadingLabel="Saving..."
            disabled={resettingRules}
            onClick={() => void saveAgentRules()}
            className="btn-primary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-medium disabled:opacity-50"
          >
            Save guidelines
          </LoadingButton>
        </div>
      </TiltCard>

      {/* Server Access & Storage */}
      <TiltCard as="section" maxTilt={3.5} flattenOnFocus className="glass-panel space-y-5 rounded-2xl p-5">
        <h2 className="ui-text text-base font-semibold">Connection &amp; storage</h2>

        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="ui-text-accent mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div>
                <p className="ui-text text-sm font-medium">Unlocked on this device</p>
                <p className="ui-text-muted text-xs">{sessionDetail}</p>
              </div>
            </div>
            <LoadingButton
              type="button"
              loading={signingOut}
              loadingLabel="Signing out..."
              idleIcon={<LogOut className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
              onClick={() => void handleSignOut()}
              className="btn-danger-outline inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3.5 py-2 text-xs font-medium disabled:opacity-50"
            >
              Sign out / forget this device
            </LoadingButton>
          </div>

          <div>
            <button
              type="button"
              onClick={() => setShowManualToken((v) => !v)}
              className="ui-text-muted hover:ui-text text-xs underline underline-offset-4"
            >
              {showManualToken ? 'Hide manual token fallback' : 'Enter token manually'}
            </button>
          </div>

          {showManualToken && (
            <form onSubmit={saveManualTokenFallback} className="space-y-2 rounded-xl border border-[var(--glass-border)] p-3">
              <label
                htmlFor="settings-access-token"
                className="ui-text-secondary block text-xs font-medium"
              >
                Manual access token fallback (kept in memory only)
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <div className="relative flex-1">
                  <input
                    id="settings-access-token"
                    type={showToken ? 'text' : 'password'}
                    autoComplete="off"
                    value={tokenDraft}
                    onChange={(e) => setTokenDraft(e.target.value)}
                    placeholder="Enter your access token"
                    className="glass-input w-full rounded-xl py-2 pl-3 pr-11 font-mono text-sm placeholder:font-sans"
                  />
                  <button
                    type="button"
                    aria-label={showToken ? 'Hide access token' : 'Show access token'}
                    onClick={() => setShowToken((v) => !v)}
                    className="ui-text-muted hover:ui-text absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-r-xl"
                  >
                    {showToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
                <LoadingButton
                  type="submit"
                  loading={savingToken}
                  loadingLabel="Checking..."
                  disabled={!tokenDraft.trim()}
                  className="btn-secondary inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl px-4 py-2 text-sm font-medium disabled:opacity-50"
                >
                  Apply token
                </LoadingButton>
              </div>
            </form>
          )}
        </div>

        {/* Persistent storage */}
        <div className="glass-divider space-y-2 border-t pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="ui-text-secondary text-xs font-medium">Local browser storage</h3>
              <p className="ui-text mt-0.5 text-sm font-medium">
                {storagePersisted === true
                  ? 'Protected — your browser will keep your projects safe.'
                  : storagePersisted === false
                    ? 'Not protected — your browser may clear data if storage runs low.'
                    : 'Storage protection status is not available in this browser.'}
              </p>
            </div>
            {storagePersisted === false && (
              <LoadingButton
                type="button"
                loading={requestingPersist}
                loadingLabel="Requesting..."
                onClick={() => void handleRequestPersist()}
                className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
              >
                Protect storage
              </LoadingButton>
            )}
          </div>
          {storagePersisted === false && (
            <div className="notice-warn flex items-start gap-2 rounded-xl p-3 text-xs">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                Your browser has not locked this data yet. Export a backup occasionally so your
                projects, drafts, and saved keys stay safe.
              </span>
            </div>
          )}
        </div>
      </TiltCard>

      {/* Chat History & Storage */}
      <TiltCard as="section" maxTilt={3.5} flattenOnFocus className="glass-panel space-y-4 rounded-2xl p-5">
        <div>
          <h2 className="ui-text text-base font-semibold">Chat history &amp; cleanup</h2>
          <p className="ui-text-muted mt-1 text-xs">
            Automatically clears old chat messages when you open Conclave. Your requirements,
            decisions, summaries, final plans, team setups, and uploaded files are never deleted.
          </p>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <label htmlFor="chat-retention-select" className="ui-text-secondary text-sm font-medium">
            Remove chat messages older than
          </label>
          <select
            id="chat-retention-select"
            value={retentionDraft}
            onChange={(e) => void handleRetentionChange(e.target.value as ChatRetentionPolicy)}
            className="glass-input rounded-xl px-3 py-2 text-sm"
          >
            <option value="never">Keep forever (default)</option>
            <option value="7_days">7 days</option>
            <option value="30_days">30 days</option>
          </select>
        </div>

        <div className="glass-divider flex flex-wrap items-center gap-2 border-t pt-4">
          <button
            type="button"
            disabled={!activeProjectId}
            onClick={() => setClearScope('project')}
            className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3.5 py-2 text-sm font-medium disabled:opacity-50"
          >
            <Trash2 className="h-4 w-4" />
            <span>Clear this project&apos;s chat</span>
          </button>
          <button
            type="button"
            onClick={() => setClearScope('all')}
            className="btn-danger-outline inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3.5 py-2 text-sm font-medium"
          >
            <Trash2 className="h-4 w-4" />
            <span>Clear all chats</span>
          </button>
        </div>
      </TiltCard>

      {/* Practice / Test mode */}
      <TiltCard as="section" maxTilt={3.5} flattenOnFocus className="glass-panel space-y-3 rounded-2xl p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-xl">
            <h2 className="ui-text text-base font-semibold">Practice mode</h2>
            <p className="ui-text-muted mt-1 text-xs">
              Off by default. Turn this on to try team reviews, final plans, and team suggestions
              using built-in sample replies with zero API calls or cost.
            </p>
          </div>
          <label className="ui-text inline-flex shrink-0 cursor-pointer items-center gap-2.5 text-sm font-medium">
            <input
              type="checkbox"
              checked={testModeDraft}
              onChange={(e) => {
                const next = e.target.checked;
                setTestModeDraft(next);
                void (async () => {
                  try {
                    await onToggleCollabTestMode(next);
                    setFeedback({
                      tone: 'ok',
                      message: next
                        ? 'Practice mode is on. Reviews will use sample replies with no API calls.'
                        : 'Practice mode is off. Your connected AI models will be used.',
                    });
                  } catch (err) {
                    setTestModeDraft(!next);
                    setFeedback({
                      tone: 'error',
                      message: humanizeErrorMessage(
                        err,
                        'Could not switch practice mode. Please try again.'
                      ),
                    });
                  }
                })();
              }}
              className="h-4 w-4 rounded accent-[var(--accent)]"
            />
            <span>Test mode (no API calls)</span>
          </label>
        </div>
      </TiltCard>

      {/* Web Research & Search Backend */}
      <TiltCard as="section" maxTilt={3.5} flattenOnFocus className="glass-panel space-y-4 rounded-2xl p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="ui-text inline-flex items-center gap-2 text-base font-semibold">
              <Globe className="h-4 w-4 ui-text-accent" aria-hidden="true" />
              <span>Web research &amp; search backend</span>
            </h2>
            <p className="ui-text-muted mt-1 text-xs">
              Configure which search engine serves live web lookups when Web research is enabled for a team review or claims audit. All outbound lookups run through Conclave&apos;s SSRF-protected proxy.
            </p>
          </div>
          {researchStatus && (
            <span
              className={`rounded-md px-2 py-1 text-[11px] font-medium ${
                researchStatus.serverSearchConfigured ? 'notice-ok' : 'notice-info'
              }`}
            >
              {researchStatus.serverSearchConfigured
                ? `Server keys active: ${researchStatus.configuredProviders.join(', ')}`
                : 'Wikipedia & DuckDuckGo public fallback ready'}
            </span>
          )}
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <label htmlFor="research-provider-select" className="ui-text-secondary text-sm font-medium">
            Preferred search backend
          </label>
          <select
            id="research-provider-select"
            value={researchProvider}
            onChange={(e) => void handleResearchProviderChange(e.target.value as ResearchProviderId)}
            className="glass-input rounded-xl px-3 py-2 text-sm"
          >
            <option value="auto">Auto (Server key / Vault key / Public fallback)</option>
            <option value="tavily">Tavily Search API</option>
            <option value="brave">Brave Search API</option>
            <option value="serper">Serper.dev (Google SERP)</option>
            <option value="google_cse">Google Programmable Search (CSE)</option>
            <option value="wikipedia">Wikipedia API (no key required)</option>
            <option value="duckduckgo">DuckDuckGo Instant Answer (no key required)</option>
          </select>
        </div>

        {keyConfigurableProvider && (
          <form
            onSubmit={handleSaveResearchCredentials}
            className="glass-inset space-y-3 rounded-xl p-3.5 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="ui-text font-medium">
                Optional personal {researchProvider} API key (stored in local Vault)
              </span>
              <span className="ui-text-muted tabular-nums">
                {savedResearchKeyLast4
                  ? `Saved in Vault (••••${savedResearchKeyLast4})`
                  : 'Using server key if configured'}
              </span>
            </div>

            <div className="flex flex-col gap-2 sm:flex-row">
              <div className="relative flex-1">
                <input
                  id="research-api-key-input"
                  type={showResearchKey ? 'text' : 'password'}
                  autoComplete="off"
                  value={researchKeyDraft}
                  onChange={(e) => setResearchKeyDraft(e.target.value)}
                  placeholder={
                    savedResearchKeyLast4
                      ? 'Enter a new key to replace the saved key'
                      : `Enter ${researchProvider} API key`
                  }
                  aria-label="Personal search API key"
                  className="glass-input w-full rounded-xl py-2 pl-3 pr-11 font-mono text-xs placeholder:font-sans"
                />
                <button
                  type="button"
                  aria-label={showResearchKey ? 'Hide search API key' : 'Show search API key'}
                  onClick={() => setShowResearchKey((v) => !v)}
                  className="ui-text-muted hover:ui-text absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-r-xl"
                >
                  {showResearchKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
              <LoadingButton
                type="submit"
                loading={savingResearch}
                loadingLabel="Saving..."
                disabled={
                  !researchKeyDraft.trim() &&
                  !(
                    researchProvider === 'google_cse' &&
                    researchCseDraft.trim() !== (getResearchCseId() ?? '')
                  )
                }
                className="btn-primary inline-flex shrink-0 items-center justify-center rounded-xl px-4 py-2 text-xs font-medium disabled:opacity-50"
              >
                Save in Vault
              </LoadingButton>
              {savedResearchKeyLast4 && (
                <button
                  type="button"
                  disabled={savingResearch}
                  onClick={() => void handleClearResearchKey()}
                  className="btn-danger-outline shrink-0 rounded-xl px-3 py-2 text-xs font-medium disabled:opacity-50"
                >
                  Clear key
                </button>
              )}
            </div>

            {researchProvider === 'google_cse' && (
              <div>
                <label
                  htmlFor="research-cse-id-input"
                  className="ui-text-secondary mb-1 block text-xs font-medium"
                >
                  Google Programmable Search Engine ID (cx)
                </label>
                <input
                  id="research-cse-id-input"
                  type="text"
                  autoComplete="off"
                  value={researchCseDraft}
                  onChange={(e) => setResearchCseDraft(e.target.value)}
                  placeholder="e.g. 0123456789abcdef0:ghijklm"
                  className="glass-input w-full rounded-xl px-3 py-2 font-mono text-xs placeholder:font-sans"
                />
              </div>
            )}
          </form>
        )}
      </TiltCard>

      {activeProjectId && (
        <ProjectMemoryCard
          projectId={activeProjectId}
          projectName={activeProjectName}
          collabTestMode={collabTestMode}
        />
      )}

      {/* Backup & Restore */}
      <TiltCard as="section" maxTilt={3.5} flattenOnFocus className="glass-panel space-y-4 rounded-2xl p-5">
        <div>
          <h2 className="ui-text text-base font-semibold">Backup &amp; restore</h2>
          <p className="ui-text-muted mt-1 text-xs">
            Last backup:{' '}
            <span className="ui-text tabular-nums font-medium">
              {(() => {
                if (!lastExportAt) return 'Never exported';
                const ts = new Date(lastExportAt).getTime();
                return Number.isFinite(ts) ? new Date(ts).toLocaleString() : 'Never exported';
              })()}
            </span>
          </p>
        </div>

        <label className="ui-text-secondary flex items-start gap-2.5 text-sm">
          <input
            type="checkbox"
            checked={includeKeys}
            onChange={(e) => setIncludeKeys(e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded accent-[var(--accent)]"
          />
          <span>
            Include saved API keys (saved as readable text inside the backup file; access token is never exported)
          </span>
        </label>

        {includeKeys && (
          <div className="notice-warn flex items-start gap-2 rounded-xl p-3 text-xs">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              Anyone who opens this backup file will be able to read your API keys. Keep it
              somewhere private and avoid sharing it.
            </span>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <LoadingButton
            type="button"
            loading={exporting}
            loadingLabel="Preparing backup..."
            idleIcon={<Download className="h-4 w-4 shrink-0" aria-hidden="true" />}
            onClick={() => void handleExport()}
            className="btn-primary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-4 py-2 text-sm font-medium disabled:opacity-50"
          >
            Download backup
          </LoadingButton>

          <input
            ref={importInputRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={handleBackupFilePicked}
            aria-label="Import backup JSON file"
          />
          <LoadingButton
            type="button"
            loading={readingBackup}
            loadingLabel="Reading file..."
            idleIcon={<Upload className="h-4 w-4 shrink-0" aria-hidden="true" />}
            disabled={importing}
            onClick={() => importInputRef.current?.click()}
            className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-4 py-2 text-sm font-medium disabled:opacity-50"
          >
            Restore backup
          </LoadingButton>
        </div>

        <p className="ui-text-muted text-xs">
          Backups save your projects, team members, role tags, settings, chats, requirements,
          summaries, decisions, final plans, team presets, and uploaded file text. Very large file
          attachments over 5 MB (25 MB total) are skipped and listed below.
        </p>

        {excludedReport.length > 0 && (
          <div className="notice-warn rounded-xl p-3 text-xs">
            <p className="font-semibold">Large attachments left out of the last backup:</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              {excludedReport.map((item, idx) => (
                <li key={idx}>
                  <span className="font-mono">{item.filename}</span> — {item.reason}
                </li>
              ))}
            </ul>
          </div>
        )}
      </TiltCard>

      <ConfirmDialog
        open={clearScope !== null}
        title={
          clearScope === 'project'
            ? `Clear chat history for "${activeProjectName ?? 'this project'}"?`
            : 'Clear all chat history?'
        }
        description={
          clearScope === 'project'
            ? 'This removes chat messages and unused chat attachments for this project. Your requirements, decisions, summaries, final plans, and project files are kept.'
            : 'This removes chat messages and unused chat attachments from every project. Your projects, teams, roles, requirements, decisions, summaries, final plans, and files are kept.'
        }
        confirmLabel={clearScope === 'project' ? 'Clear project chat' : 'Clear all chats'}
        tone="danger"
        busy={clearing}
        onConfirm={confirmClearChat}
        onCancel={() => setClearScope(null)}
      />

      <ConfirmDialog
        open={Boolean(pendingBackup)}
        title="Restore from backup?"
        description={
          pendingBackup
            ? `Restore "${pendingBackup.fileName}" (format v${pendingBackup.payload.version}):`
            : ''
        }
        details={
          pendingBackup
            ? (() => {
                const inspection = inspectBackupSections(pendingBackup.payload);
                const d = pendingBackup.payload.data;
                return [
                  `Will replace: ${inspection.replaced.join(', ')}.`,
                  `Will keep: ${inspection.kept.join(', ')}.`,
                  ...(inspection.pruneOrphans
                    ? ['Will remove leftover items from projects not in this backup.']
                    : []),
                  `Projects: ${d.projects.length} · Team members: ${d.agents.length} · Roles: ${d.tags.length} · Models: ${d.models?.length ?? 0}`,
                  `Messages: ${d.messages?.length ?? 0} · Requirements: ${d.requirements?.length ?? 0} · Files: ${d.project_files?.length ?? 0}`,
                  `Decisions: ${d.ledger_items?.length ?? 0} · Rounds: ${d.rounds?.length ?? 0} · Swaps: ${d.model_swaps?.length ?? 0}`,
                  `Final plans: ${d.final_outputs?.length ?? 0} · Presets: ${d.team_presets?.length ?? 0}`,
                  `API keys included: ${pendingBackup.payload.includes_vault ? 'Yes' : 'No'}`,
                ];
              })()
            : undefined
        }
        confirmLabel="Restore backup"
        tone="danger"
        busy={importing}
        onConfirm={confirmImportBackup}
        onCancel={() => setPendingBackup(null)}
      />
    </div>
  );
}
