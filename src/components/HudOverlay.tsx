import React, { useMemo, useState } from 'react';
import { Camera, RotateCcw, SlidersHorizontal, Volume2, VolumeX, ChevronDown, ChevronUp, Play, Gamepad2 } from 'lucide-react';
import { CameraMode, SurfaceType, TelemetrySnapshot, TuningConfig } from '../game/types';
import {
  formatGamepadButton,
  GAMEPAD_ACTION_META,
  GamepadAction,
  GamepadMapping,
  GamepadSettings,
} from '../game/gamepad';
import { MinimapStaticData } from '../game/engine';

interface HudOverlayProps {
  telemetry: TelemetrySnapshot | null;
  minimapData: MinimapStaticData | null;
  tuning: TuningConfig;
  tuningOpen: boolean;
  hudHidden: boolean;
  contextLost: boolean;
  gamepadMapping: GamepadMapping;
  gamepadSettings: GamepadSettings;
  onStart: () => void;
  onUpdateTuning: (partial: Partial<TuningConfig>) => void;
  onToggleTuning: () => void;
  onToggleHud: () => void;
  onToggleCamera: () => void;
  onResetTruck: () => void;
  onRestartLap: () => void;
  onTouchInput: (partial: Partial<{ throttle: number; brake: number; steer: number; handbrake: number }>) => void;
  onStartRemap: (action: GamepadAction) => void;
  onCancelRemap: () => void;
  onResetGamepadMapping: () => void;
  onUpdateGamepadSettings: (partial: Partial<GamepadSettings>) => void;
}

function formatLapTime(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return '--:--.---';
  const clamped = Math.max(0, sec);
  const mins = Math.floor(clamped / 60);
  const rem = clamped - mins * 60;
  const whole = Math.floor(rem);
  const ms = Math.floor((rem - whole) * 1000);
  return `${mins}:${whole.toString().padStart(2, '0')}.${ms.toString().padStart(3, '0')}`;
}

function formatDelta(delta: number | null): string {
  if (delta === null || !Number.isFinite(delta)) return '';
  const sign = delta <= 0 ? '-' : '+';
  return `${sign}${Math.abs(delta).toFixed(2)}s`;
}

function surfaceShort(s: SurfaceType): string {
  if (s === SurfaceType.Dirt) return 'DRT';
  if (s === SurfaceType.Sand) return 'SND';
  return 'RCK';
}

export const HudOverlay: React.FC<HudOverlayProps> = ({
  telemetry,
  minimapData,
  tuning,
  tuningOpen,
  hudHidden,
  contextLost,
  gamepadMapping,
  gamepadSettings,
  onStart,
  onUpdateTuning,
  onToggleTuning,
  onToggleHud,
  onToggleCamera,
  onResetTruck,
  onRestartLap,
  onTouchInput,
  onStartRemap,
  onCancelRemap,
  onResetGamepadMapping,
  onUpdateGamepadSettings,
}) => {
  const [drawerTab, setDrawerTab] = useState<'physics' | 'controller'>('physics');
  // Compute SVG minimap path once
  const minimapGeometry = useMemo(() => {
    if (!minimapData) return null;
    const { minX, maxX, minZ, maxZ } = minimapData.bounds;
    const spanX = Math.max(1, maxX - minX);
    const spanZ = Math.max(1, maxZ - minZ);
    const size = 128;
    const pad = 10;
    const scale = (size - pad * 2) / Math.max(spanX, spanZ);
    const offsetX = (size - spanX * scale) * 0.5;
    const offsetZ = (size - spanZ * scale) * 0.5;

    const project = (x: number, z: number) => ({
      px: offsetX + (x - minX) * scale,
      py: offsetZ + (z - minZ) * scale,
    });

    const pts = minimapData.track
      .map((p) => {
        const { px, py } = project(p.x, p.z);
        return `${px.toFixed(1)},${py.toFixed(1)}`;
      })
      .join(' ');

    const cps = minimapData.checkpoints.map((cp, idx) => ({
      ...project(cp.x, cp.z),
      idx,
    }));

    return { size, pts, cps, project };
  }, [minimapData]);

  const started = telemetry?.started ?? false;
  const speedVal = Math.round(telemetry?.speedDisplay ?? 0);
  const rpm = telemetry?.rpm ?? 950;
  const maxRpm = telemetry?.maxRpm ?? 7400;
  const rpmNorm = Math.max(0, Math.min(1, rpm / maxRpm));
  const gearLabel =
    telemetry?.gear === -1 ? 'R' : telemetry?.gear === 0 ? 'N' : String(telemetry?.gear ?? 1);

  // Show split flash for 3.2 seconds after crossing a checkpoint
  const activeSplit =
    telemetry?.lastSplit && performance.now() - telemetry.lastSplit.timestamp < 3200
      ? telemetry.lastSplit
      : null;

  const activeCompletedLap =
    telemetry?.lastCompletedLap && performance.now() - telemetry.lastCompletedLap.timestamp < 4500
      ? telemetry.lastCompletedLap
      : null;

  // Curved RPM arc geometry (240° sweep)
  const arcRadius = 56;
  const startAng = Math.PI * 0.83;
  const endAng = Math.PI * 2.17;
  const sweep = endAng - startAng;
  const polar = (ang: number, r = arcRadius) => ({
    x: 68 + Math.cos(ang) * r,
    y: 68 + Math.sin(ang) * r,
  });
  const arcPath = (frac: number) => {
    const a1 = startAng + sweep * Math.max(0.01, Math.min(1, frac));
    const p0 = polar(startAng);
    const p1 = polar(a1);
    const largeArc = a1 - startAng > Math.PI ? 1 : 0;
    return `M ${p0.x.toFixed(1)} ${p0.y.toFixed(1)} A ${arcRadius} ${arcRadius} 0 ${largeArc} 1 ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
  };

  if (contextLost) {
    return (
      <div className="fixed inset-0 z-30 flex items-center justify-center bg-[#12100e] text-[#f5f3ee] p-6">
        <div className="max-w-sm text-center space-y-3">
          <h2 className="font-display text-2xl font-bold tracking-tight">Graphics context interrupted</h2>
          <p className="text-sm text-white/70">Restoring desert viewport automatically.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="pointer-events-none fixed inset-0 z-10 overflow-hidden">
      {/* ─── Title & Live Start Screen Overlay (No backdrop-blur over WebGL) ─── */}
      {!started && (
        <div className="pointer-events-none fixed inset-0 flex flex-col justify-between p-6 sm:p-10">
          <div className="flex items-start justify-between">
            <div className="space-y-1">
              <div className="text-xs font-medium tracking-wider text-amber-300/90">
                Desert Rally Time Trial
              </div>
              <h1
                className="font-display text-5xl sm:text-7xl font-bold tracking-tight text-[#f8f3e9] leading-none"
                style={{ textShadow: '0 4px 24px rgba(10,6,3,0.65)' }}
              >
                Baja Horizon
              </h1>
            </div>

            {telemetry?.bestLapTime !== null && telemetry?.bestLapTime !== undefined && (
              <div className="text-right">
                <div className="text-xs text-white/70">Personal best</div>
                <div className="font-mono text-xl font-semibold tabular-nums text-amber-300">
                  {formatLapTime(telemetry.bestLapTime)}
                </div>
              </div>
            )}
          </div>

          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-6">
            <div className="text-xs text-white/80 space-y-1.5" style={{ textShadow: '0 1px 6px rgba(0,0,0,0.75)' }}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span><strong className="font-semibold text-white">WASD / Arrows</strong> Drive</span>
                <span aria-hidden="true" className="text-white/40">·</span>
                <span><strong className="font-semibold text-white">Space</strong> Handbrake</span>
                <span aria-hidden="true" className="text-white/40">·</span>
                <span><strong className="font-semibold text-white">C</strong> Camera</span>
                <span aria-hidden="true" className="text-white/40">·</span>
                <span><strong className="font-semibold text-white">T</strong> Tuning</span>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-white/70">
                <span><strong className="font-semibold text-white/90">R</strong> Reset</span>
                <span aria-hidden="true" className="text-white/40">·</span>
                <span><strong className="font-semibold text-white/90">M</strong> Manual / Auto</span>
                <span aria-hidden="true" className="text-white/40">·</span>
                <span><strong className="font-semibold text-white/90">Shift / Ctrl</strong> Gear</span>
              </div>
              {telemetry?.gamepad?.connected && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-amber-300/95 pt-0.5">
                  <span><strong className="font-semibold">Xbox</strong></span>
                  <span aria-hidden="true" className="text-white/40">·</span>
                  <span>{formatGamepadButton(gamepadMapping.throttle)} Gas</span>
                  <span aria-hidden="true" className="text-white/40">·</span>
                  <span>{formatGamepadButton(gamepadMapping.brake)} Brake</span>
                  <span aria-hidden="true" className="text-white/40">·</span>
                  <span>LS Steer</span>
                  <span aria-hidden="true" className="text-white/40">·</span>
                  <span>{formatGamepadButton(gamepadMapping.handbrake)} Drift</span>
                  <span aria-hidden="true" className="text-white/40">·</span>
                  <span>{formatGamepadButton(gamepadMapping.startOrRestart)} Drive</span>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={onStart}
              className="pointer-events-auto inline-flex items-center justify-center gap-2.5 bg-[#b91c1c] hover:bg-[#dc2626] active:scale-[0.98] text-[#f8f3e9] font-display text-xl font-bold tracking-wide px-10 py-4 rounded-sm border border-[#f5d08a]/50 shadow-2xl transition cursor-pointer whitespace-nowrap shrink-0"
            >
              <Play className="w-5 h-5 fill-current" />
              Drive
            </button>
          </div>
        </div>
      )}

      {/* ─── Active Racing HUD ─── */}
      {started && !hudHidden && telemetry && (
        <>
          {/* Top-Left: Unboxed Lap Timer, Best, Checkpoint Progress */}
          <div
            className="fixed top-4 left-4 sm:top-5 sm:left-6 space-y-1"
            style={{ textShadow: '0 2px 10px rgba(0,0,0,0.85)' }}
          >
            <div className="flex items-baseline gap-3">
              <span className="font-display text-3xl sm:text-4xl font-bold tabular-nums text-[#f8f3e9] leading-none">
                {formatLapTime(telemetry.lapTime)}
              </span>
              <span className="text-xs font-medium text-amber-300/95 tabular-nums">
                Lap {telemetry.lapNumber}
              </span>
            </div>

            <div className="flex items-center gap-2 text-xs text-white/80 tabular-nums">
              <span>
                Best {telemetry.bestLapTime !== null ? formatLapTime(telemetry.bestLapTime) : '—'}
              </span>
              <span aria-hidden="true" className="text-white/40">·</span>
              <span>
                CP {Math.min(telemetry.checkpointIndex, telemetry.checkpointTotal)} / {telemetry.checkpointTotal}
              </span>
              {telemetry.hasGhost && (
                <>
                  <span aria-hidden="true" className="text-white/40">·</span>
                  <span className="text-sky-300">Ghost active</span>
                </>
              )}
            </div>

            {activeSplit && (
              <div className="pt-1 flex items-center gap-2 font-mono text-sm font-semibold tabular-nums">
                <span className="text-white/90">CP {activeSplit.checkpointIndex}</span>
                <span className="text-white/70">{formatLapTime(activeSplit.time)}</span>
                {activeSplit.delta !== null && (
                  <span className={activeSplit.delta <= 0 ? 'text-emerald-400' : 'text-red-400'}>
                    {formatDelta(activeSplit.delta)}
                  </span>
                )}
              </div>
            )}

            {activeCompletedLap && (
              <div className="pt-1 flex items-center gap-2 font-mono text-sm font-semibold tabular-nums">
                <span className={activeCompletedLap.isBest ? 'text-amber-300' : 'text-white/90'}>
                  {activeCompletedLap.isBest ? 'New best lap' : 'Lap complete'}
                </span>
                <span className="text-white/85">{formatLapTime(activeCompletedLap.time)}</span>
                {activeCompletedLap.delta !== null && (
                  <span className={activeCompletedLap.delta <= 0 ? 'text-emerald-400' : 'text-red-400'}>
                    {formatDelta(activeCompletedLap.delta)}
                  </span>
                )}
              </div>
            )}
          </div>

          {/* Center-Top: Wrong-Way / Airborne notice only when active */}
          {(telemetry.wrongWay || telemetry.airborne) && (
            <div className="fixed top-6 left-1/2 -translate-x-1/2 text-center pointer-events-none">
              {telemetry.wrongWay ? (
                <div className="px-4 py-1.5 bg-[#991b1b]/90 border border-red-300/40 rounded-sm font-display text-sm font-bold tracking-wider text-white">
                  Wrong way — Press R to reset
                </div>
              ) : (
                <div className="font-display text-sm font-semibold tracking-wider text-amber-300" style={{ textShadow: '0 2px 8px rgba(0,0,0,0.9)' }}>
                  Airborne
                </div>
              )}
            </div>
          )}

          {/* Top-Right: Compact SVG Track Minimap */}
          {minimapGeometry && (
            <div
              className="fixed top-4 right-4 sm:top-5 sm:right-6 rounded-sm border border-white/15 p-1.5"
              style={{ background: 'rgba(15, 14, 13, 0.72)' }}
            >
              <svg
                width={minimapGeometry.size}
                height={minimapGeometry.size}
                viewBox={`0 0 ${minimapGeometry.size} ${minimapGeometry.size}`}
                className="block w-24 h-24 sm:w-28 sm:h-28"
                aria-label="Circuit minimap"
              >
                <polygon
                  points={minimapGeometry.pts}
                  fill="none"
                  stroke="rgba(255,255,255,0.28)"
                  strokeWidth="6"
                  strokeLinejoin="round"
                />
                <polygon
                  points={minimapGeometry.pts}
                  fill="none"
                  stroke="rgba(244,237,224,0.72)"
                  strokeWidth="1.6"
                  strokeLinejoin="round"
                />
                {minimapGeometry.cps.map((cp) => (
                  <circle
                    key={cp.idx}
                    cx={cp.px}
                    cy={cp.py}
                    r={cp.idx === 0 ? 3.2 : 1.7}
                    fill={cp.idx === 0 ? '#f59e0b' : 'rgba(255,255,255,0.45)'}
                  />
                ))}
                {telemetry.ghostPos && (() => {
                  const gp = minimapGeometry.project(telemetry.ghostPos.x, telemetry.ghostPos.z);
                  return <circle cx={gp.px} cy={gp.py} r={3.2} fill="#38bdf8" />;
                })()}
                {(() => {
                  const pp = minimapGeometry.project(telemetry.playerPos.x, telemetry.playerPos.z);
                  const deg = (-telemetry.playerPos.heading * 180) / Math.PI;
                  return (
                    <g transform={`translate(${pp.px.toFixed(1)}, ${pp.py.toFixed(1)}) rotate(${deg.toFixed(1)})`}>
                      <polygon points="0,-5 4,4 0,2 -4,4" fill="#ef4444" stroke="#f8f3e9" strokeWidth="1" />
                    </g>
                  );
                })()}
              </svg>
            </div>
          )}

          {/* Bottom-Left: 4-Corner Live Suspension & Tire Slip Telemetry Widget */}
          <div
            className="hidden sm:block fixed bottom-5 left-6 rounded-sm border border-white/15 px-3 py-2.5"
            style={{ background: 'rgba(15, 14, 13, 0.72)' }}
          >
            <div className="flex items-center justify-between gap-4 mb-2 text-[11px] text-white/65">
              <span>Suspension</span>
              <span className="font-mono tabular-nums text-white/55">Slip</span>
            </div>
            <div className="grid grid-cols-2 gap-x-4 gap-y-2 w-40">
              {telemetry.wheels.map((w) => {
                const slipPct = Math.round(w.slipIntensity * 100);
                const compPct = Math.round(w.compression * 100);
                const slipColor =
                  !w.grounded
                    ? '#94a3b8'
                    : w.slipIntensity > 0.65
                    ? '#ef4444'
                    : w.slipIntensity > 0.35
                    ? '#f59e0b'
                    : '#10b981';
                return (
                  <div key={w.name} className="space-y-0.5">
                    <div className="flex items-center justify-between text-[10px] font-mono tabular-nums">
                      <span className="text-white/80">{w.name}</span>
                      <span style={{ color: slipColor }}>{w.grounded ? `${slipPct}%` : 'AIR'}</span>
                    </div>
                    <div className="h-1.5 w-full bg-white/12 rounded-[1px] overflow-hidden">
                      <div
                        className="h-full transition-[width] duration-75"
                        style={{
                          width: `${compPct}%`,
                          backgroundColor: compPct > 86 ? '#ef4444' : '#f59e0b',
                        }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[9px] text-white/45 font-mono">
                      <span>{surfaceShort(w.surface)}</span>
                      <span>{compPct}%</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Bottom-Right: Speedometer + Curved SVG RPM Tachometer + Gear */}
          <div
            className="fixed bottom-4 right-4 sm:bottom-5 sm:right-6 rounded-sm border border-white/15 p-2 flex items-center gap-2"
            style={{ background: 'rgba(15, 14, 13, 0.72)' }}
          >
            <div className="relative w-[112px] h-[112px] sm:w-[136px] sm:h-[136px] flex items-center justify-center">
              <svg viewBox="0 0 136 136" className="absolute inset-0 w-full h-full">
                {/* Track arc */}
                <path
                  d={arcPath(1)}
                  fill="none"
                  stroke="rgba(255,255,255,0.14)"
                  strokeWidth="8"
                  strokeLinecap="butt"
                />
                {/* Redline zone indicator */}
                <path
                  d={(() => {
                    const p0 = polar(startAng + sweep * 0.82);
                    const p1 = polar(endAng);
                    return `M ${p0.x.toFixed(1)} ${p0.y.toFixed(1)} A ${arcRadius} ${arcRadius} 0 0 1 ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
                  })()}
                  fill="none"
                  stroke="rgba(239,68,68,0.45)"
                  strokeWidth="8"
                />
                {/* Active RPM bar */}
                <path
                  d={arcPath(rpmNorm)}
                  fill="none"
                  stroke={rpmNorm > 0.84 ? '#ef4444' : '#f59e0b'}
                  strokeWidth="8"
                  strokeLinecap="butt"
                />
              </svg>

              <div className="relative text-center mt-1">
                <div className="font-display text-3xl sm:text-4xl font-bold tabular-nums leading-none text-[#f8f3e9]">
                  {speedVal}
                </div>
                <button
                  type="button"
                  onClick={() =>
                    onUpdateTuning({ units: tuning.units === 'mph' ? 'kmh' : 'mph' })
                  }
                  className="pointer-events-auto mt-1 text-[10px] font-mono tracking-wider text-amber-300 hover:text-amber-200 cursor-pointer"
                  title="Toggle MPH / KMH"
                >
                  {tuning.units.toUpperCase()}
                </button>
              </div>

              <div className="absolute bottom-2 inset-x-0 flex items-center justify-center gap-2 text-xs">
                <span className="font-display text-lg font-bold leading-none text-[#f8f3e9]">
                  {gearLabel}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    onUpdateTuning({ manualTransmission: !tuning.manualTransmission })
                  }
                  className="pointer-events-auto text-[10px] font-mono text-white/70 hover:text-white cursor-pointer"
                  title="Toggle Auto / Manual (M)"
                >
                  {tuning.manualTransmission ? 'MAN' : 'AUT'}
                </button>
              </div>
            </div>
          </div>
        </>
      )}

      {/* ─── Unified Bottom-Center Utility Bar ─── */}
      {started && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 flex flex-col items-center gap-2">
          {!hudHidden && (
            <div
              className="pointer-events-auto flex items-center gap-1 p-1 rounded-sm border border-white/15"
              style={{ background: 'rgba(15, 14, 13, 0.78)' }}
            >
              <button
                type="button"
                onClick={onToggleCamera}
                className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-white/85 hover:text-white hover:bg-white/10 rounded-[2px] transition cursor-pointer whitespace-nowrap shrink-0"
                title="Switch Camera (C)"
              >
                <Camera className="w-3.5 h-3.5" />
                <span>{telemetry?.cameraMode === CameraMode.Hood ? 'Hood' : 'Chase'}</span>
              </button>
              <button
                type="button"
                onClick={onToggleTuning}
                className={`flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-[2px] transition cursor-pointer whitespace-nowrap shrink-0 ${
                  tuningOpen ? 'bg-amber-500 text-black' : 'text-white/85 hover:text-white hover:bg-white/10'
                }`}
                title="Live Tuning Drawer (T)"
              >
                <SlidersHorizontal className="w-3.5 h-3.5" />
                <span>Tune</span>
              </button>
              <button
                type="button"
                onClick={() => onUpdateTuning({ muted: !tuning.muted })}
                className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-white/85 hover:text-white hover:bg-white/10 rounded-[2px] transition cursor-pointer whitespace-nowrap shrink-0"
                title={tuning.muted ? 'Unmute Audio' : 'Mute Audio'}
                aria-label={tuning.muted ? 'Unmute Audio' : 'Mute Audio'}
              >
                {tuning.muted ? <VolumeX className="w-3.5 h-3.5 text-red-400" /> : <Volume2 className="w-3.5 h-3.5" />}
              </button>
              <button
                type="button"
                onClick={onResetTruck}
                className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-white/85 hover:text-white hover:bg-white/10 rounded-[2px] transition cursor-pointer whitespace-nowrap shrink-0"
                title="Reset Truck (R)"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Reset</span>
              </button>
              <button
                type="button"
                onClick={onToggleHud}
                className="flex items-center px-2 py-1.5 text-xs text-white/70 hover:text-white hover:bg-white/10 rounded-[2px] transition cursor-pointer"
                title="Hide HUD (H)"
                aria-label="Hide HUD"
              >
                <ChevronDown className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {hudHidden && (
            <button
              type="button"
              onClick={onToggleHud}
              className="pointer-events-auto flex items-center gap-1.5 px-3 py-1.5 text-xs text-white/85 hover:text-white border border-white/15 rounded-sm cursor-pointer"
              style={{ background: 'rgba(15, 14, 13, 0.72)' }}
            >
              <ChevronUp className="w-3.5 h-3.5" />
              <span>Show HUD</span>
            </button>
          )}
        </div>
      )}

      {/* ─── Collapsible Live Tuning & Controller Mapping Drawer (T / View) ─── */}
      {started && tuningOpen && (
        <div
          className="pointer-events-auto fixed bottom-20 left-1/2 -translate-x-1/2 w-[min(94vw,440px)] max-h-[68vh] overflow-y-auto rounded-sm border border-white/15 p-4 space-y-3.5 shadow-2xl"
          style={{ background: 'rgba(15, 14, 13, 0.92)' }}
        >
          <div className="flex items-center justify-between gap-2 border-b border-white/10 pb-2.5">
            <div className="flex items-center gap-1 p-0.5 rounded-[2px] bg-white/8">
              <button
                type="button"
                onClick={() => {
                  onCancelRemap();
                  setDrawerTab('physics');
                }}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-[2px] transition cursor-pointer whitespace-nowrap ${
                  drawerTab === 'physics'
                    ? 'bg-amber-500 text-black'
                    : 'text-white/75 hover:text-white'
                }`}
              >
                <SlidersHorizontal className="w-3 h-3" />
                <span>Tuning</span>
              </button>
              <button
                type="button"
                onClick={() => setDrawerTab('controller')}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-[2px] transition cursor-pointer whitespace-nowrap ${
                  drawerTab === 'controller'
                    ? 'bg-amber-500 text-black'
                    : 'text-white/75 hover:text-white'
                }`}
              >
                <Gamepad2 className="w-3.5 h-3.5" />
                <span>Controller</span>
              </button>
            </div>
            <button
              type="button"
              onClick={onRestartLap}
              className="text-[11px] font-medium text-white/70 hover:text-white cursor-pointer whitespace-nowrap"
            >
              Restart lap
            </button>
          </div>

          {drawerTab === 'physics' ? (
            <>
              <div className="grid grid-cols-1 gap-3 text-xs">
                <SliderRow
                  label="Spring stiffness"
                  value={tuning.springStiffness}
                  display={`${Math.round(tuning.springStiffness * 100)}%`}
                  min={0.5}
                  max={1.8}
                  step={0.05}
                  onChange={(v) => onUpdateTuning({ springStiffness: v })}
                />
                <SliderRow
                  label="Damping"
                  value={tuning.damping}
                  display={`${Math.round(tuning.damping * 100)}%`}
                  min={0.5}
                  max={1.8}
                  step={0.05}
                  onChange={(v) => onUpdateTuning({ damping: v })}
                />
                <SliderRow
                  label="Tire grip"
                  value={tuning.tireGrip}
                  display={`${Math.round(tuning.tireGrip * 100)}%`}
                  min={0.6}
                  max={1.5}
                  step={0.05}
                  onChange={(v) => onUpdateTuning({ tireGrip: v })}
                />
                <SliderRow
                  label="AWD bias (front)"
                  value={tuning.awdBias}
                  display={tuning.awdBias === 0 ? 'RWD' : `${Math.round(tuning.awdBias * 100)}% F`}
                  min={0}
                  max={0.6}
                  step={0.02}
                  onChange={(v) => onUpdateTuning({ awdBias: v })}
                />
                <SliderRow
                  label="Sun elevation"
                  value={tuning.sunElevation}
                  display={`${Math.round(tuning.sunElevation)}°`}
                  min={2}
                  max={62}
                  step={0.5}
                  onChange={(v) => onUpdateTuning({ sunElevation: v })}
                />
              </div>

              <div className="flex items-center justify-between pt-2 border-t border-white/10 text-xs">
                <label className="text-white/75 flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={tuning.muted}
                    onChange={(e) => onUpdateTuning({ muted: e.target.checked })}
                    className="accent-amber-500"
                  />
                  <span>Mute audio</span>
                </label>
                <button
                  type="button"
                  onClick={onToggleTuning}
                  className="text-white/70 hover:text-white cursor-pointer"
                >
                  Close (T)
                </button>
              </div>
            </>
          ) : (
            <div className="space-y-3 text-xs">
              <div className="flex items-center justify-between text-[11px]">
                <span className={telemetry?.gamepad?.connected ? 'text-emerald-400' : 'text-white/55'}>
                  {telemetry?.gamepad?.connected
                    ? `${telemetry.gamepad.name || 'Xbox Controller'} connected`
                    : 'No controller detected — press any button'}
                </span>
                <button
                  type="button"
                  onClick={onResetGamepadMapping}
                  className="text-white/70 hover:text-white cursor-pointer whitespace-nowrap"
                >
                  Reset defaults
                </button>
              </div>

              {/* Live analog steer / trigger readout */}
              <div className="grid grid-cols-3 gap-2 py-1.5 border-y border-white/10 font-mono text-[10px] tabular-nums">
                <div className="space-y-1">
                  <div className="flex justify-between text-white/65">
                    <span>LS</span>
                    <span>{Math.round((telemetry?.gamepad?.liveSteer ?? 0) * 100)}%</span>
                  </div>
                  <div className="relative h-1.5 bg-white/12 rounded-[1px] overflow-hidden">
                    <div
                      className="absolute top-0 bottom-0 w-1.5 bg-amber-400"
                      style={{
                        left: `calc(${50 + (telemetry?.gamepad?.liveSteer ?? 0) * 44}% - 3px)`,
                      }}
                    />
                  </div>
                </div>
                <div className="space-y-1">
                  <div className="flex justify-between text-white/65">
                    <span>LT</span>
                    <span>{Math.round((telemetry?.gamepad?.liveBrake ?? 0) * 100)}%</span>
                  </div>
                  <div className="h-1.5 bg-white/12 rounded-[1px] overflow-hidden">
                    <div
                      className="h-full bg-red-400"
                      style={{ width: `${Math.round((telemetry?.gamepad?.liveBrake ?? 0) * 100)}%` }}
                    />
                  </div>
                </div>
                <div className="space-y-1">
                  <div className="flex justify-between text-white/65">
                    <span>RT</span>
                    <span>{Math.round((telemetry?.gamepad?.liveThrottle ?? 0) * 100)}%</span>
                  </div>
                  <div className="h-1.5 bg-white/12 rounded-[1px] overflow-hidden">
                    <div
                      className="h-full bg-emerald-400"
                      style={{ width: `${Math.round((telemetry?.gamepad?.liveThrottle ?? 0) * 100)}%` }}
                    />
                  </div>
                </div>
              </div>

              {/* Steering deadzone & rumble */}
              <div className="space-y-2.5">
                <SliderRow
                  label="Steering deadzone"
                  value={gamepadSettings.deadzone}
                  display={`${Math.round(gamepadSettings.deadzone * 100)}%`}
                  min={0.02}
                  max={0.3}
                  step={0.01}
                  onChange={(v) => onUpdateGamepadSettings({ deadzone: v })}
                />
                <label className="text-white/75 flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={gamepadSettings.rumble}
                    onChange={(e) => onUpdateGamepadSettings({ rumble: e.target.checked })}
                    className="accent-amber-500"
                  />
                  <span>Vibration / rumble feedback</span>
                </label>
              </div>

              {/* Remappable Xbox button bindings */}
              <div className="space-y-1 pt-1 border-t border-white/10">
                <div className="flex items-center justify-between text-[10px] text-white/50 mb-1">
                  <span>Action (Left Stick steers)</span>
                  <span>Button</span>
                </div>
                <div className="grid grid-cols-1 divide-y divide-white/8">
                  {GAMEPAD_ACTION_META.map(({ action, label }) => {
                    const isListening = telemetry?.gamepad?.remappingAction === action;
                    return (
                      <div key={action} className="flex items-center justify-between py-1.5">
                        <span className="text-white/85">{label}</span>
                        {isListening ? (
                          <button
                            type="button"
                            onClick={onCancelRemap}
                            className="px-2 py-0.5 text-[11px] font-mono bg-amber-500 text-black rounded-[2px] cursor-pointer whitespace-nowrap"
                          >
                            Press button…
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => onStartRemap(action)}
                            className="px-2 py-0.5 text-[11px] font-mono text-amber-300 bg-white/8 hover:bg-white/16 border border-white/12 rounded-[2px] cursor-pointer whitespace-nowrap"
                            title="Click to remap button"
                          >
                            {formatGamepadButton(gamepadMapping[action])}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="flex justify-end pt-1 border-t border-white/10">
                <button
                  type="button"
                  onClick={onToggleTuning}
                  className="text-white/70 hover:text-white cursor-pointer"
                >
                  Close (T)
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ─── Subtle On-Screen Touch Controls (Narrow / Touch viewports only) ─── */}
      {started && !hudHidden && (
        <div className="md:hidden pointer-events-none fixed inset-x-3 bottom-24 flex items-end justify-between">
          <div className="pointer-events-auto flex gap-2">
            <button
              type="button"
              onPointerDown={() => onTouchInput({ steer: -1 })}
              onPointerUp={() => onTouchInput({ steer: 0 })}
              onPointerCancel={() => onTouchInput({ steer: 0 })}
              onPointerLeave={() => onTouchInput({ steer: 0 })}
              className="w-12 h-12 rounded-sm border border-white/20 text-white font-bold text-lg active:bg-white/20"
              style={{ background: 'rgba(15,14,13,0.55)' }}
              aria-label="Steer Left"
            >
              ‹
            </button>
            <button
              type="button"
              onPointerDown={() => onTouchInput({ steer: 1 })}
              onPointerUp={() => onTouchInput({ steer: 0 })}
              onPointerCancel={() => onTouchInput({ steer: 0 })}
              onPointerLeave={() => onTouchInput({ steer: 0 })}
              className="w-12 h-12 rounded-sm border border-white/20 text-white font-bold text-lg active:bg-white/20"
              style={{ background: 'rgba(15,14,13,0.55)' }}
              aria-label="Steer Right"
            >
              ›
            </button>
          </div>
          <div className="pointer-events-auto flex gap-2">
            <button
              type="button"
              onPointerDown={() => onTouchInput({ handbrake: 1 })}
              onPointerUp={() => onTouchInput({ handbrake: 0 })}
              onPointerCancel={() => onTouchInput({ handbrake: 0 })}
              className="px-3 h-12 rounded-sm border border-white/20 text-amber-300 text-xs font-semibold active:bg-white/20"
              style={{ background: 'rgba(15,14,13,0.55)' }}
            >
              Drift
            </button>
            <button
              type="button"
              onPointerDown={() => onTouchInput({ brake: 1 })}
              onPointerUp={() => onTouchInput({ brake: 0 })}
              onPointerCancel={() => onTouchInput({ brake: 0 })}
              className="px-3 h-12 rounded-sm border border-red-400/35 text-red-300 text-xs font-semibold active:bg-red-500/20"
              style={{ background: 'rgba(15,14,13,0.55)' }}
            >
              Brk
            </button>
            <button
              type="button"
              onPointerDown={() => onTouchInput({ throttle: 1 })}
              onPointerUp={() => onTouchInput({ throttle: 0 })}
              onPointerCancel={() => onTouchInput({ throttle: 0 })}
              className="px-4 h-12 rounded-sm border border-amber-400/45 text-amber-200 text-xs font-bold active:bg-amber-500/30"
              style={{ background: 'rgba(185,28,28,0.68)' }}
            >
              Gas
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

interface SliderRowProps {
  label: string;
  value: number;
  display: string;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
}

const SliderRow: React.FC<SliderRowProps> = ({ label, value, display, min, max, step, onChange }) => (
  <div className="space-y-1">
    <div className="flex items-center justify-between">
      <span className="text-white/80">{label}</span>
      <span className="font-mono tabular-nums text-amber-300">{display}</span>
    </div>
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(e) => onChange(parseFloat(e.target.value))}
      className="rally-slider"
    />
  </div>
);
