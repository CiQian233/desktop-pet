import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import core from '../dist/main/config-core.js';

const {
  DEFAULT_CONFIG,
  coerceConfig,
  loadConfigFile,
  migrateConfig,
  saveConfigFile,
} = core;

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'calico-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('legacy config is migrated and invalid values are rejected', () => {
  const out = coerceConfig({
    scale: 4,
    mode: 'roam',
    roamSpeed: 'fast',
    facing: -1,
    displayId: 42,
    batterySaver: false,
    petName: '  小团子  ',
    personality: 'lively',
    bubblesEnabled: false,
    randomChatter: false,
    naturalEnabled: false,
    naturalFrequency: 'high',
    settingsTheme: 'pixel',
    autostart: 'yes',
    x: Number.POSITIVE_INFINITY,
  });
  assert.equal(out.configVersion, 1);
  assert.equal(out.scale, 4);
  assert.equal(out.mode, 'roam');
  assert.equal(out.roamSpeed, 'fast');
  assert.equal(out.facing, -1);
  assert.equal(out.displayId, 42);
  assert.equal(out.batterySaver, false);
  assert.equal(out.petName, '小团子');
  assert.equal(out.personality, 'lively');
  assert.equal(out.bubblesEnabled, false);
  assert.equal(out.randomChatter, false);
  assert.equal(out.naturalEnabled, false);
  assert.equal(out.naturalFrequency, 'high');
  assert.equal(out.settingsTheme, 'pixel');
  assert.equal(DEFAULT_CONFIG.settingsTheme, 'warm');
  assert.equal(coerceConfig({ settingsTheme: 'neon' }).settingsTheme, 'warm');
  assert.equal(coerceConfig({ naturalFrequency: 'extreme' }).naturalFrequency, DEFAULT_CONFIG.naturalFrequency);
  assert.equal(coerceConfig({ naturalEnabled: 'no' }).naturalEnabled, DEFAULT_CONFIG.naturalEnabled);
  assert.equal(coerceConfig({ petName: '   ' }).petName, DEFAULT_CONFIG.petName);
  assert.equal(coerceConfig({ personality: 'unknown' }).personality, DEFAULT_CONFIG.personality);
  assert.equal(out.autostart, false);
  assert.equal(out.x, null);
  assert.equal(coerceConfig({ scale: 99 }).scale, DEFAULT_CONFIG.scale);
  assert.equal(coerceConfig(null).mode, DEFAULT_CONFIG.mode);
});

test('legacy configs migrate and future schemas are rejected', () => {
  const migrated = migrateConfig({ scale: 4, mode: 'roam', facing: -1 });
  assert.equal(migrated.configVersion, 1);
  assert.equal(migrated.scale, 4);
  assert.equal(migrated.mode, 'roam');
  assert.equal(migrated.facing, -1);
  assert.equal(migrated.settingsTheme, 'warm');
  assert.throws(() => migrateConfig({ configVersion: 2 }), /Unsupported config version/);
});

test('atomic save round-trips and creates a known-good backup', (t) => {
  const file = join(tempDir(t), 'pet-config.json');
  const expected = coerceConfig({ scale: 6, mode: 'follow', batterySaver: false });
  saveConfigFile(file, expected);
  assert.deepEqual(loadConfigFile(file).data, expected);
  assert.deepEqual(loadConfigFile(`${file}.bak`).data, expected);
  assert.equal(readdirSync(join(file, '..')).some((name) => name.endsWith('.tmp')), false);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).configVersion, 1);
});

test('corrupt main config is preserved and recovered from backup', (t) => {
  const file = join(tempDir(t), 'pet-config.json');
  const expected = coerceConfig({ scale: 2, mode: 'roam', facing: -1 });
  saveConfigFile(file, expected);
  writeFileSync(file, '{ broken json', 'utf8');
  const result = loadConfigFile(file);
  assert.equal(result.source, 'backup');
  assert.equal(result.recovered, true);
  assert.deepEqual(result.data, expected);
  assert.equal(readdirSync(join(file, '..')).some((name) => name.includes('.corrupt')), true);
});

test('unreadable main and backup fall back without throwing', (t) => {
  const file = join(tempDir(t), 'pet-config.json');
  writeFileSync(file, '{ no', 'utf8');
  writeFileSync(`${file}.bak`, '{ also no', 'utf8');
  const result = loadConfigFile(file);
  assert.equal(result.source, 'default');
  assert.equal(result.recovered, true);
  assert.deepEqual(result.data, DEFAULT_CONFIG);
});

test('v1.1 fields take their defaults and keep only valid values', () => {
  const defaults = coerceConfig({});
  assert.equal(defaults.coat, 'calico');
  assert.equal(defaults.autoHideFullscreen, true);
  assert.equal(defaults.pomodoroFocusMinutes, 25);
  assert.equal(defaults.pomodoroBreakMinutes, 5);
  assert.equal(defaults.pomodoroAutoNext, false);
  assert.equal(defaults.breakReminderEnabled, false);
  assert.equal(defaults.breakReminderMinutes, 45);

  const chosen = coerceConfig({
    coat: 'black',
    autoHideFullscreen: false,
    pomodoroFocusMinutes: 90,
    pomodoroBreakMinutes: 1,
    pomodoroAutoNext: true,
    breakReminderEnabled: true,
    breakReminderMinutes: 180,
  });
  assert.equal(chosen.coat, 'black');
  assert.equal(chosen.autoHideFullscreen, false);
  assert.equal(chosen.pomodoroFocusMinutes, 90);
  assert.equal(chosen.pomodoroBreakMinutes, 1);
  assert.equal(chosen.pomodoroAutoNext, true);
  assert.equal(chosen.breakReminderEnabled, true);
  assert.equal(chosen.breakReminderMinutes, 180);

  // the bounds are inclusive
  for (const coat of core.PET_COATS) assert.equal(coerceConfig({ coat }).coat, coat);
  assert.equal(coerceConfig({ pomodoroFocusMinutes: 5 }).pomodoroFocusMinutes, 5);
  assert.equal(coerceConfig({ pomodoroBreakMinutes: 30 }).pomodoroBreakMinutes, 30);
  assert.equal(coerceConfig({ breakReminderMinutes: 10 }).breakReminderMinutes, 10);

  // anything else is the default, never a guess
  for (const bad of ['pink', '', 'CALICO', 3, null, {}, ['calico']]) {
    assert.equal(coerceConfig({ coat: bad }).coat, 'calico', `coat ${JSON.stringify(bad)}`);
  }
  for (const bad of ['false', 'no', 0, 1, null, undefined]) {
    assert.equal(coerceConfig({ autoHideFullscreen: bad }).autoHideFullscreen, true, `autoHideFullscreen ${String(bad)}`);
    assert.equal(coerceConfig({ pomodoroAutoNext: bad }).pomodoroAutoNext, false, `pomodoroAutoNext ${String(bad)}`);
    assert.equal(coerceConfig({ breakReminderEnabled: bad }).breakReminderEnabled, false, `breakReminderEnabled ${String(bad)}`);
  }
  const off = (field, fallback, values) => {
    for (const bad of values) assert.equal(coerceConfig({ [field]: bad })[field], fallback, `${field} ${String(bad)}`);
  };
  off('pomodoroFocusMinutes', 25, [4, 91, 0, -5, 25.5, '25', NaN, Infinity, null, undefined]);
  off('pomodoroBreakMinutes', 5, [0, 31, 2.5, '5', NaN, Infinity, null, undefined]);
  off('breakReminderMinutes', 45, [9, 181, 45.5, '45', NaN, Infinity, null, undefined]);
  // each field stands on its own: one bad value does not take the others with it
  const mixed = coerceConfig({ coat: 'siamese', pomodoroFocusMinutes: 999, breakReminderEnabled: true });
  assert.equal(mixed.coat, 'siamese');
  assert.equal(mixed.pomodoroFocusMinutes, 25);
  assert.equal(mixed.breakReminderEnabled, true);
});

test('a v1.0 config file upgrades in place without losing a single setting', (t) => {
  const file = join(tempDir(t), 'pet-config.json');
  // exactly what v1.0 wrote: no coat and no companion fields at all
  const v10 = {
    configVersion: 1,
    scale: 4,
    mode: 'roam',
    roamSpeed: 'fast',
    paused: true,
    x: 120,
    y: 340,
    facing: -1,
    autostart: true,
    alwaysOnTop: false,
    displayId: 2,
    batterySaver: false,
    petName: '老花',
    personality: 'aloof',
    bubblesEnabled: false,
    randomChatter: false,
    naturalEnabled: false,
    naturalFrequency: 'high',
    settingsTheme: 'pixel',
  };
  writeFileSync(file, JSON.stringify(v10, null, 2), 'utf8');

  const { data, source, recovered } = loadConfigFile(file);
  assert.equal(source, 'file');
  assert.equal(recovered, false);
  for (const [key, value] of Object.entries(v10)) assert.equal(data[key], value, `${key} must carry over`);
  assert.equal(data.coat, 'calico');
  assert.equal(data.autoHideFullscreen, true);
  assert.equal(data.pomodoroFocusMinutes, 25);
  assert.equal(data.pomodoroBreakMinutes, 5);
  assert.equal(data.pomodoroAutoNext, false);
  assert.equal(data.breakReminderEnabled, false);
  assert.equal(data.breakReminderMinutes, 45);
  assert.deepEqual(Object.keys(data).sort(), Object.keys(DEFAULT_CONFIG).sort());

  // written back, it is the same file plus the new fields, and survives a power cut copy
  saveConfigFile(file, data);
  assert.deepEqual(loadConfigFile(file).data, data);
  assert.deepEqual(loadConfigFile(`${file}.bak`).data, data);
  const written = JSON.parse(readFileSync(file, 'utf8'));
  for (const [key, value] of Object.entries(v10)) assert.equal(written[key], value, key);

  // a v1.1 file with every new field set round-trips untouched
  const v11 = coerceConfig({
    ...v10,
    coat: 'siamese',
    autoHideFullscreen: false,
    pomodoroFocusMinutes: 45,
    pomodoroBreakMinutes: 15,
    pomodoroAutoNext: true,
    breakReminderEnabled: true,
    breakReminderMinutes: 60,
  });
  saveConfigFile(file, v11);
  assert.deepEqual(loadConfigFile(file).data, v11);
  // a half-broken new field falls back on its own
  writeFileSync(file, JSON.stringify({ ...v11, coat: 'leopard', pomodoroFocusMinutes: 'forty' }), 'utf8');
  const repaired = loadConfigFile(file).data;
  assert.equal(repaired.coat, 'calico');
  assert.equal(repaired.pomodoroFocusMinutes, 25);
  assert.equal(repaired.pomodoroBreakMinutes, 15);
  assert.equal(repaired.autoHideFullscreen, false);
});

test('the menus, the settings page and the intervals agree with each other', async () => {
  const { COAT_INFO, COATS } = await import('../dist/renderer/renderer/core/coats.js');
  assert.deepEqual([...core.PET_COATS], [...COATS]);
  for (const coat of COATS) assert.equal(core.COAT_LABELS[coat], COAT_INFO[coat].label, coat);
  assert.equal(Object.keys(core.COAT_LABELS).length, COATS.length);
  assert.deepEqual([...core.BREAK_REMINDER_PRESETS], [30, 45, 60]);
  for (const minutes of core.BREAK_REMINDER_PRESETS) {
    assert.ok(minutes >= core.BREAK_REMINDER_RANGE.min && minutes <= core.BREAK_REMINDER_RANGE.max);
  }
  assert.ok(core.BREAK_REMINDER_PRESETS.includes(DEFAULT_CONFIG.breakReminderMinutes));
  assert.ok(DEFAULT_CONFIG.pomodoroFocusMinutes >= core.POMODORO_FOCUS_RANGE.min);
  assert.ok(DEFAULT_CONFIG.pomodoroBreakMinutes <= core.POMODORO_BREAK_RANGE.max);
});

test('configsEqual compares all config fields structurally', () => {
  const a = coerceConfig({});
  const b = coerceConfig({ ...a });
  assert.equal(core.configsEqual(a, b), true);
  assert.equal(core.configsEqual(a, { ...b, x: 42 }), false);
  assert.equal(core.configsEqual(a, { ...b, coat: 'blue' }), false);
  assert.equal(core.configsEqual(a, { ...b, breakReminderMinutes: 60 }), false);
});
