export type PetMode = 'rest' | 'roam' | 'follow';
export type PetScale = 2 | 3 | 4 | 6;
export type RoamSpeed = 'slow' | 'normal' | 'fast';
export type PetPersonality = 'gentle' | 'lively' | 'aloof';
export type NaturalFrequency = 'low' | 'normal' | 'high';
export type SettingsTheme = 'warm' | 'pixel';
/**
 * Fur coat. `calico` is the untouched source artwork; every other coat is the
 * same 76x68 frames with the 22-colour palette remapped at runtime.
 */
export type PetCoat = 'calico' | 'ginger' | 'tuxedo' | 'blue' | 'siamese' | 'black';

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
  coat: PetCoat;
  /** hide temporarily while a full-screen window covers the pet's display */
  autoHideFullscreen: boolean;
  pomodoroFocusMinutes: number;
  pomodoroBreakMinutes: number;
  /** start the next focus session as soon as a break ends */
  pomodoroAutoNext: boolean;
  /** off by default: a silent companion never interrupts out of the box */
  breakReminderEnabled: boolean;
  breakReminderMinutes: number;
}
