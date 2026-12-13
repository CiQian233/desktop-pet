/** Renderer-side contract; the schema itself is shared with the main process. */

export type {
  NaturalFrequency,
  PetCoat,
  PetConfig,
  PetMode,
  PetPersonality,
  PetScale,
  RoamSpeed,
  SettingsTheme,
} from '../shared/pet-config';

export type { CompanionCue, FrameInfo, PomodoroPhase, Rect } from '../shared/ipc';

/** the bridge the pet page talks to; named `Bridge` historically in the renderer */
export type { PetBridge as Bridge } from '../shared/ipc';

declare global {
  interface Window {
    pet: import('../shared/ipc').PetBridge;
  }
}
