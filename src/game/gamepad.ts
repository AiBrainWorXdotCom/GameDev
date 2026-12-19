export type GamepadAction =
  | 'throttle'
  | 'brake'
  | 'handbrake'
  | 'shiftUp'
  | 'shiftDown'
  | 'camera'
  | 'reset'
  | 'toggleTransmission'
  | 'toggleTuning'
  | 'startOrRestart'
  | 'toggleHud';

export interface GamepadMapping {
  throttle: number; // default RT (7)
  brake: number; // default LT (6)
  handbrake: number; // default A (0)
  shiftUp: number; // default RB (5)
  shiftDown: number; // default LB (4)
  camera: number; // default Y (3)
  reset: number; // default B (1)
  toggleTransmission: number; // default X (2)
  toggleTuning: number; // default View (8)
  startOrRestart: number; // default Menu (9)
  toggleHud: number; // default D-Pad Down (13)
}

export interface GamepadSettings {
  /** Left-stick X deadzone (0.02 - 0.30) */
  deadzone: number;
  /** Enable controller vibration/rumble */
  rumble: boolean;
}

export const DEFAULT_GAMEPAD_MAPPING: GamepadMapping = {
  throttle: 7, // RT
  brake: 6, // LT
  handbrake: 0, // A
  shiftUp: 5, // RB
  shiftDown: 4, // LB
  camera: 3, // Y
  reset: 1, // B
  toggleTransmission: 2, // X
  toggleTuning: 8, // View
  startOrRestart: 9, // Menu
  toggleHud: 13, // D-Pad Down
};

export const DEFAULT_GAMEPAD_SETTINGS: GamepadSettings = {
  deadzone: 0.1,
  rumble: true,
};

/** Standard W3C / XInput Xbox button labels */
export const XBOX_BUTTON_LABELS: Record<number, string> = {
  0: 'A',
  1: 'B',
  2: 'X',
  3: 'Y',
  4: 'LB',
  5: 'RB',
  6: 'LT',
  7: 'RT',
  8: 'View',
  9: 'Menu',
  10: 'LS',
  11: 'RS',
  12: 'D-Up',
  13: 'D-Down',
  14: 'D-Left',
  15: 'D-Right',
  16: 'Xbox',
};

export function formatGamepadButton(index: number): string {
  return XBOX_BUTTON_LABELS[index] ?? `Btn ${index}`;
}

export const GAMEPAD_ACTION_META: Array<{
  action: GamepadAction;
  label: string;
  analog?: boolean;
}> = [
  { action: 'throttle', label: 'Throttle', analog: true },
  { action: 'brake', label: 'Brake / Reverse', analog: true },
  { action: 'handbrake', label: 'Handbrake / Drift' },
  { action: 'shiftUp', label: 'Shift Up (Manual)' },
  { action: 'shiftDown', label: 'Shift Down (Manual)' },
  { action: 'camera', label: 'Switch Camera' },
  { action: 'reset', label: 'Reset Truck' },
  { action: 'toggleTransmission', label: 'Auto / Manual' },
  { action: 'toggleTuning', label: 'Tuning Drawer' },
  { action: 'startOrRestart', label: 'Drive / Restart Lap' },
  { action: 'toggleHud', label: 'Hide / Show HUD' },
];

export interface GamepadPollResult {
  connected: boolean;
  name: string;
  throttle: number; // 0..1
  brake: number; // 0..1
  steer: number; // -1..1
  handbrake: number; // 0..1
  pressed: Record<GamepadAction, boolean>; // edge-triggered rising edge
}

export interface GamepadStatusSnapshot {
  connected: boolean;
  name: string;
  remappingAction: GamepadAction | null;
  liveSteer: number;
  liveThrottle: number;
  liveBrake: number;
  liveHandbrake: boolean;
}

const STORAGE_MAPPING_KEY = 'baja_horizon_gamepad_map_v1';
const STORAGE_SETTINGS_KEY = 'baja_horizon_gamepad_cfg_v1';

export class XboxGamepadManager {
  public mapping: GamepadMapping;
  public settings: GamepadSettings;

  private prevButtons: boolean[] = [];
  private activePadIndex: number | null = null;
  private activePadName = '';
  private remappingAction: GamepadAction | null = null;
  private waitForReleaseBeforeCapture = false;
  private onRemapComplete?: (action: GamepadAction, buttonIndex: number) => void;
  private lastRumbleTime = 0;

  public liveSteer = 0;
  public liveThrottle = 0;
  public liveBrake = 0;
  public liveHandbrake = false;

  constructor() {
    this.mapping = this.loadMapping();
    this.settings = this.loadSettings();

    window.addEventListener('gamepadconnected', this.handleConnected);
    window.addEventListener('gamepaddisconnected', this.handleDisconnected);
  }

  private handleConnected = (e: GamepadEvent): void => {
    this.activePadIndex = e.gamepad.index;
    this.activePadName = this.cleanPadName(e.gamepad.id);
    this.prevButtons = e.gamepad.buttons.map((b) => b.pressed);
  };

  private handleDisconnected = (e: GamepadEvent): void => {
    if (this.activePadIndex === e.gamepad.index) {
      this.activePadIndex = null;
      this.activePadName = '';
      this.prevButtons = [];
      this.liveSteer = 0;
      this.liveThrottle = 0;
      this.liveBrake = 0;
      this.liveHandbrake = false;
    }
  };

  private cleanPadName(raw: string): string {
    if (!raw) return 'Controller';
    if (/xbox/i.test(raw)) return 'Xbox Controller';
    if (/xinput/i.test(raw)) return 'Xbox / XInput Pad';
    const trimmed = raw.replace(/\s*\(.*?\)\s*/g, '').trim();
    return trimmed.length > 26 ? `${trimmed.slice(0, 26)}…` : trimmed || 'Controller';
  }

  private findActiveGamepad(): Gamepad | null {
    if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') {
      return null;
    }
    const pads = navigator.getGamepads();
    if (!pads) return null;

    if (this.activePadIndex !== null && pads[this.activePadIndex]?.connected) {
      return pads[this.activePadIndex]!;
    }
    for (let i = 0; i < pads.length; i++) {
      const p = pads[i];
      if (p && p.connected) {
        this.activePadIndex = p.index;
        this.activePadName = this.cleanPadName(p.id);
        return p;
      }
    }
    return null;
  }

  public startRemap(
    action: GamepadAction,
    onComplete?: (action: GamepadAction, buttonIndex: number) => void
  ): void {
    this.remappingAction = action;
    this.onRemapComplete = onComplete;
    this.waitForReleaseBeforeCapture = true;
  }

  public cancelRemap(): void {
    this.remappingAction = null;
    this.onRemapComplete = undefined;
    this.waitForReleaseBeforeCapture = false;
  }

  public setBinding(action: GamepadAction, buttonIndex: number): void {
    this.mapping = { ...this.mapping, [action]: buttonIndex };
    this.saveMapping();
  }

  public resetMapping(): void {
    this.mapping = { ...DEFAULT_GAMEPAD_MAPPING };
    this.saveMapping();
  }

  public updateSettings(partial: Partial<GamepadSettings>): void {
    this.settings = { ...this.settings, ...partial };
    this.saveSettings();
  }

  public getStatus(): GamepadStatusSnapshot {
    const pad = this.findActiveGamepad();
    return {
      connected: Boolean(pad),
      name: pad ? this.activePadName : '',
      remappingAction: this.remappingAction,
      liveSteer: this.liveSteer,
      liveThrottle: this.liveThrottle,
      liveBrake: this.liveBrake,
      liveHandbrake: this.liveHandbrake,
    };
  }

  private applyDeadzoneCurve(raw: number): number {
    const dz = Math.max(0.01, Math.min(0.35, this.settings.deadzone));
    const abs = Math.abs(raw);
    if (abs <= dz) return 0;
    const norm = Math.min(1, (abs - dz) / (1 - dz));
    // Mild non-linear curve for fine center steering + full lock at edge
    return Math.sign(raw) * Math.pow(norm, 1.32);
  }

  private readAnalog(pad: Gamepad, buttonIndex: number): number {
    const b = pad.buttons[buttonIndex];
    if (!b) return 0;
    return Math.max(0, Math.min(1, b.value));
  }

  public poll(): GamepadPollResult {
    const pressed: Record<GamepadAction, boolean> = {
      throttle: false,
      brake: false,
      handbrake: false,
      shiftUp: false,
      shiftDown: false,
      camera: false,
      reset: false,
      toggleTransmission: false,
      toggleTuning: false,
      startOrRestart: false,
      toggleHud: false,
    };

    const pad = this.findActiveGamepad();
    if (!pad) {
      this.liveSteer = 0;
      this.liveThrottle = 0;
      this.liveBrake = 0;
      this.liveHandbrake = false;
      return {
        connected: false,
        name: '',
        throttle: 0,
        brake: 0,
        steer: 0,
        handbrake: 0,
        pressed,
      };
    }

    const currButtons = pad.buttons.map((b) => b.pressed || b.value > 0.55);

    // Interactive button remapping capture flow
    if (this.remappingAction) {
      if (this.waitForReleaseBeforeCapture) {
        const anyDown = currButtons.some(Boolean);
        if (!anyDown) this.waitForReleaseBeforeCapture = false;
      } else {
        for (let i = 0; i < currButtons.length; i++) {
          if (currButtons[i] && !this.prevButtons[i]) {
            const action = this.remappingAction;
            this.setBinding(action, i);
            const cb = this.onRemapComplete;
            this.cancelRemap();
            cb?.(action, i);
            break;
          }
        }
      }
      this.prevButtons = currButtons;
      return {
        connected: true,
        name: this.activePadName,
        throttle: 0,
        brake: 0,
        steer: 0,
        handbrake: 0,
        pressed,
      };
    }

    // Analog steering on Left Stick X (axis 0)
    const steer = this.applyDeadzoneCurve(pad.axes[0] ?? 0);
    const throttle = this.readAnalog(pad, this.mapping.throttle);
    const brake = this.readAnalog(pad, this.mapping.brake);
    const handbrake = pad.buttons[this.mapping.handbrake]?.pressed ? 1 : 0;

    // Edge-triggered digital button actions
    (Object.keys(this.mapping) as GamepadAction[]).forEach((action) => {
      const idx = this.mapping[action];
      if (currButtons[idx] && !this.prevButtons[idx]) {
        pressed[action] = true;
      }
    });

    this.prevButtons = currButtons;
    this.liveSteer = steer;
    this.liveThrottle = throttle;
    this.liveBrake = brake;
    this.liveHandbrake = handbrake > 0.5;

    return {
      connected: true,
      name: this.activePadName,
      throttle,
      brake,
      steer,
      handbrake,
      pressed,
    };
  }

  public pulseRumble(strongMagnitude: number, weakMagnitude: number, durationMs: number): void {
    if (!this.settings.rumble) return;
    const now = performance.now();
    if (now - this.lastRumbleTime < 55) return;
    const pad = this.findActiveGamepad() as (Gamepad & {
      vibrationActuator?: {
        playEffect?: (
          type: string,
          params: {
            startDelay: number;
            duration: number;
            weakMagnitude: number;
            strongMagnitude: number;
          }
        ) => Promise<void>;
      };
    }) | null;
    if (!pad?.vibrationActuator?.playEffect) return;
    this.lastRumbleTime = now;
    pad.vibrationActuator
      .playEffect('dual-rumble', {
        startDelay: 0,
        duration: Math.max(25, Math.min(350, durationMs)),
        weakMagnitude: Math.max(0, Math.min(1, weakMagnitude)),
        strongMagnitude: Math.max(0, Math.min(1, strongMagnitude)),
      })
      .catch(() => {});
  }

  private loadMapping(): GamepadMapping {
    try {
      const raw = localStorage.getItem(STORAGE_MAPPING_KEY);
      if (!raw) return { ...DEFAULT_GAMEPAD_MAPPING };
      return { ...DEFAULT_GAMEPAD_MAPPING, ...JSON.parse(raw) };
    } catch {
      return { ...DEFAULT_GAMEPAD_MAPPING };
    }
  }

  private saveMapping(): void {
    try {
      localStorage.setItem(STORAGE_MAPPING_KEY, JSON.stringify(this.mapping));
    } catch {
      // ignore
    }
  }

  private loadSettings(): GamepadSettings {
    try {
      const raw = localStorage.getItem(STORAGE_SETTINGS_KEY);
      if (!raw) return { ...DEFAULT_GAMEPAD_SETTINGS };
      return { ...DEFAULT_GAMEPAD_SETTINGS, ...JSON.parse(raw) };
    } catch {
      return { ...DEFAULT_GAMEPAD_SETTINGS };
    }
  }

  private saveSettings(): void {
    try {
      localStorage.setItem(STORAGE_SETTINGS_KEY, JSON.stringify(this.settings));
    } catch {
      // ignore
    }
  }

  public dispose(): void {
    window.removeEventListener('gamepadconnected', this.handleConnected);
    window.removeEventListener('gamepaddisconnected', this.handleDisconnected);
  }
}
