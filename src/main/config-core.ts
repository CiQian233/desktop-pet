import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

import type { PetConfig } from '../shared/pet-config';

export type {
  NaturalFrequency,
  PetConfig,
  PetMode,
  PetPersonality,
  PetScale,
  RoamSpeed,
  SettingsTheme,
} from '../shared/pet-config';

export const CURRENT_CONFIG_VERSION = 1;
/** the pet's name is shown in the bubble header; longer input is cut to this */
export const PET_NAME_MAX_LENGTH = 12;

export const DEFAULT_CONFIG: PetConfig = {
  configVersion: CURRENT_CONFIG_VERSION,
  scale: 3,
  mode: 'rest',
  roamSpeed: 'normal',
  paused: false,
  x: null,
  y: null,
  facing: 1,
  autostart: false,
  alwaysOnTop: true,
  displayId: null,
  batterySaver: true,
  petName: '三花',
  personality: 'gentle',
  bubblesEnabled: true,
  randomChatter: true,
  naturalEnabled: true,
  naturalFrequency: 'low',
  settingsTheme: 'warm',
};

const CONFIG_MIGRATIONS: Record<number, (raw: Record<string, unknown>) => Record<string, unknown>> = {
  // v0 had no explicit version. Its facing convention and missing fields are
  // normalised by coerceConfig after the version marker is added.
  0: (raw) => ({ ...raw, configVersion: CURRENT_CONFIG_VERSION }),
};

/** Upgrade recognised config versions, rejecting files from a newer schema. */
export function migrateConfig(raw: unknown): PetConfig {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_CONFIG };
  const record = raw as Record<string, unknown>;
  const version = typeof record.configVersion === 'number' &&
    Number.isInteger(record.configVersion) && record.configVersion >= 0
    ? record.configVersion
    : 0;
  if (version > CURRENT_CONFIG_VERSION) {
    throw new Error(`Unsupported config version: ${record.configVersion}`);
  }
  let migrated = record;
  for (let from = version; from < CURRENT_CONFIG_VERSION; from++) {
    const migrate = CONFIG_MIGRATIONS[from];
    if (!migrate) throw new Error(`Missing config migration: ${from} -> ${from + 1}`);
    migrated = migrate(migrated);
  }
  return coerceConfig(migrated);
}

/** Coerce untyped/old JSON into the current schema without trusting its content. */
export function coerceConfig(raw: unknown): PetConfig {
  const out: PetConfig = { ...DEFAULT_CONFIG };
  if (!raw || typeof raw !== 'object') return out;
  const r = raw as Record<string, unknown>;
  if (r.scale === 2 || r.scale === 3 || r.scale === 4 || r.scale === 6) out.scale = r.scale;
  if (r.mode === 'rest' || r.mode === 'roam' || r.mode === 'follow') out.mode = r.mode;
  if (r.roamSpeed === 'slow' || r.roamSpeed === 'normal' || r.roamSpeed === 'fast') out.roamSpeed = r.roamSpeed;
  if (typeof r.paused === 'boolean') out.paused = r.paused;
  if (typeof r.x === 'number' && Number.isFinite(r.x)) out.x = r.x;
  if (typeof r.y === 'number' && Number.isFinite(r.y)) out.y = r.y;
  // Pre-session-8 builds persisted the opposite facing convention. Keep the
  // established migration: only -1 is meaningful from those files.
  if (r.facing === -1) out.facing = -1;
  if (typeof r.autostart === 'boolean') out.autostart = r.autostart;
  if (typeof r.alwaysOnTop === 'boolean') out.alwaysOnTop = r.alwaysOnTop;
  if (typeof r.displayId === 'number' && Number.isFinite(r.displayId)) out.displayId = r.displayId;
  if (typeof r.batterySaver === 'boolean') out.batterySaver = r.batterySaver;
  if (typeof r.petName === 'string' && r.petName.trim()) out.petName = r.petName.trim().slice(0, PET_NAME_MAX_LENGTH);
  if (r.personality === 'gentle' || r.personality === 'lively' || r.personality === 'aloof') {
    out.personality = r.personality;
  }
  if (typeof r.bubblesEnabled === 'boolean') out.bubblesEnabled = r.bubblesEnabled;
  if (typeof r.randomChatter === 'boolean') out.randomChatter = r.randomChatter;
  if (typeof r.naturalEnabled === 'boolean') out.naturalEnabled = r.naturalEnabled;
  if (r.naturalFrequency === 'low' || r.naturalFrequency === 'normal' || r.naturalFrequency === 'high') {
    out.naturalFrequency = r.naturalFrequency;
  }
  if (r.settingsTheme === 'warm' || r.settingsTheme === 'pixel') {
    out.settingsTheme = r.settingsTheme;
  }
  return out;
}

export interface ConfigLoadResult {
  data: PetConfig;
  source: 'file' | 'backup' | 'default';
  recovered: boolean;
  error?: string;
}

function readConfig(file: string): PetConfig {
  return migrateConfig(JSON.parse(readFileSync(file, 'utf8')));
}

function preserveCorrupt(file: string): void {
  try {
    if (!existsSync(file)) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    renameSync(file, `${file}.${stamp}.corrupt`);
  } catch {
    // Recovery must still proceed if the broken file is locked. Never delete it.
  }
}

/** Load main -> backup -> defaults, preserving malformed input for diagnosis. */
export function loadConfigFile(file: string): ConfigLoadResult {
  let error = '';
  if (existsSync(file)) {
    try {
      return { data: readConfig(file), source: 'file', recovered: false };
    } catch (err) {
      error = String(err);
    }
  }

  const backup = `${file}.bak`;
  if (existsSync(backup)) {
    try {
      const data = readConfig(backup);
      if (error) preserveCorrupt(file);
      return { data, source: 'backup', recovered: true, error: error || undefined };
    } catch (err) {
      error = `${error}; backup: ${String(err)}`;
    }
  }

  if (error) preserveCorrupt(file);
  return {
    data: { ...DEFAULT_CONFIG },
    source: 'default',
    recovered: Boolean(error),
    error: error || undefined,
  };
}

/** Debounced caller supplies the file; this function provides the atomic write. */
export function saveConfigFile(file: string, data: PetConfig): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const clean = coerceConfig(data);
  writeFileSync(tmp, JSON.stringify(clean, null, 2), 'utf8');
  renameSync(tmp, file);
  // A known-good copy lets the next launch recover from truncation or external
  // editor damage. It is small, local and written only after the atomic rename.
  copyFileSync(file, `${file}.bak`);
}
