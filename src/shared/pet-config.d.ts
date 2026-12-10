export type PetMode = 'rest' | 'roam' | 'follow';
export type PetScale = 2 | 3 | 4 | 6;
export type RoamSpeed = 'slow' | 'normal' | 'fast';
export type PetPersonality = 'gentle' | 'lively' | 'aloof';
export type NaturalFrequency = 'low' | 'normal' | 'high';
export type SettingsTheme = 'warm' | 'pixel';

export interface PetConfig {
  configVersion: 1;
  scale: PetScale;
  mode: PetMode;
  roamSpeed: RoamSpeed;
  paused: boolean;
  x: number | null;
  y: number | null;
  /** 1 = right, -1 = left; artwork itself faces left */
  facing: 1 | -1;
  autostart: boolean;
  alwaysOnTop: boolean;
  displayId: number | null;
  batterySaver: boolean;
  petName: string;
  personality: PetPersonality;
  bubblesEnabled: boolean;
  randomChatter: boolean;
  naturalEnabled: boolean;
  naturalFrequency: NaturalFrequency;
  settingsTheme: SettingsTheme;
}
