import type { GamepadStatusSnapshot } from './gamepad';

export enum SurfaceType {
  Dirt = 'dirt',
  Sand = 'sand',
  Rock = 'rock',
}

export enum CameraMode {
  Orbit = 'orbit',
  Chase = 'chase',
  Hood = 'hood',
}

export type SpeedUnit = 'mph' | 'kmh';

export interface TuningConfig {
  /** Multiplier around baseline spring rate (0.5 - 1.8) */
  springStiffness: number;
  /** Multiplier around baseline bump/rebound damping (0.5 - 1.8) */
  damping: number;
  /** Multiplier around baseline tire friction coefficient (0.6 - 1.5) */
  tireGrip: number;
  /** Front torque bias 0 = pure RWD, 0.5 = 50/50 AWD (0.0 - 0.6) */
  awdBias: number;
  /** Sun elevation angle in degrees (2 = deep sunset, 62 = high noon) */
  sunElevation: number;
  /** Audio mute toggle */
  muted: boolean;
  /** Display unit for speedometer */
  units: SpeedUnit;
  /** True = manual shift (Shift/Ctrl or E/Q), False = automatic */
  manualTransmission: boolean;
}

export const DEFAULT_TUNING: TuningConfig = {
  springStiffness: 1.0,
  damping: 1.0,
  tireGrip: 1.0,
  awdBias: 0.32,
  sunElevation: 11.5,
  muted: false,
  units: 'mph',
  manualTransmission: false,
};

export interface InputState {
  throttle: number; // 0..1
  brake: number; // 0..1
  steer: number; // -1 (left) .. +1 (right)
  handbrake: number; // 0..1
  shiftUpRequested: boolean;
  shiftDownRequested: boolean;
  resetRequested: boolean;
}

export interface WheelTelemetry {
  name: 'FL' | 'FR' | 'RL' | 'RR';
  /** 0 = fully drooped, 1 = bottomed out */
  compression: number;
  grounded: boolean;
  surface: SurfaceType;
  slipRatio: number;
  slipAngle: number;
  /** Combined slip magnitude 0..1+ for HUD coloring */
  slipIntensity: number;
}

export interface GhostSample {
  t: number;
  px: number;
  py: number;
  pz: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
}

export interface BestLapRecord {
  lapTime: number;
  splits: number[];
  ghost: GhostSample[];
}

export interface SplitFlash {
  checkpointIndex: number;
  time: number;
  delta: number | null; // negative = faster than PB
  timestamp: number;
}

export interface MinimapPoint {
  x: number;
  z: number;
}

export interface TelemetrySnapshot {
  started: boolean;
  cameraMode: CameraMode;
  speedMs: number;
  speedDisplay: number;
  units: SpeedUnit;
  rpm: number;
  maxRpm: number;
  gear: number; // -1 = R, 0 = N, 1..5
  manualTransmission: boolean;
  throttle: number;
  brake: number;
  handbrake: boolean;
  airborne: boolean;
  lapNumber: number;
  lapTime: number;
  bestLapTime: number | null;
  checkpointIndex: number;
  checkpointTotal: number;
  lastSplit: SplitFlash | null;
  lastCompletedLap: { time: number; delta: number | null; isBest: boolean; timestamp: number } | null;
  hasGhost: boolean;
  ghostDelta: number | null;
  wheels: [WheelTelemetry, WheelTelemetry, WheelTelemetry, WheelTelemetry];
  playerPos: { x: number; z: number; heading: number };
  ghostPos: { x: number; z: number } | null;
  wrongWay: boolean;
  gamepad: GamepadStatusSnapshot;
}
