import orchestratorPromptRaw from './config/orchestrator.md?raw';
import agentRulesRaw from './config/agent_rules.md?raw';

export interface SeedTagData {
  id: string;
  name: string;
  category: string;
  mission: string;
  focus_areas: string[];
  challenges: string[];
  out_of_scope: string[];
  output_format: string;
}

export interface SeedTeamPresetAgentData {
  name: string;
  primary_tag: string;
  secondary_tags: string[];
}

export interface SeedTeamPresetData {
  id: string;
  name: string;
  description: string;
  agents: SeedTeamPresetAgentData[];
}

const tagModules = import.meta.glob<SeedTagData | { default: SeedTagData }>(
  './tags/*.json',
  { eager: true }
);

export const SEED_TAGS: SeedTagData[] = Object.values(tagModules)
  .map((mod) => ('default' in mod ? mod.default : mod))
  .sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));

const presetModules = import.meta.glob<SeedTeamPresetData | { default: SeedTeamPresetData }>(
  './presets/*.json',
  { eager: true }
);

export const SEED_PRESETS: SeedTeamPresetData[] = Object.values(presetModules)
  .map((mod) => ('default' in mod ? mod.default : mod))
  .sort((a, b) => a.name.localeCompare(b.name));

export const DEFAULT_ORCHESTRATOR_PROMPT: string = orchestratorPromptRaw.trim();
export const DEFAULT_AGENT_RULES: string = agentRulesRaw.trim();
