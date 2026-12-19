/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { MinimapStaticData, RallyGameEngine } from './game/engine';
import {
  DEFAULT_GAMEPAD_MAPPING,
  DEFAULT_GAMEPAD_SETTINGS,
  GamepadAction,
  GamepadMapping,
  GamepadSettings,
} from './game/gamepad';
import { DEFAULT_TUNING, TelemetrySnapshot, TuningConfig } from './game/types';
import { HudOverlay } from './components/HudOverlay';

export default function App() {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<RallyGameEngine | null>(null);

  const [telemetry, setTelemetry] = useState<TelemetrySnapshot | null>(null);
  const [minimapData, setMinimapData] = useState<MinimapStaticData | null>(null);
  const [tuning, setTuning] = useState<TuningConfig>(DEFAULT_TUNING);
  const [tuningOpen, setTuningOpen] = useState(false);
  const [hudHidden, setHudHidden] = useState(false);
  const [contextLost, setContextLost] = useState(false);
  const [gamepadMapping, setGamepadMapping] = useState<GamepadMapping>(DEFAULT_GAMEPAD_MAPPING);
  const [gamepadSettings, setGamepadSettings] = useState<GamepadSettings>(DEFAULT_GAMEPAD_SETTINGS);

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const engine = new RallyGameEngine({
      container,
      onTelemetry: (snap) => setTelemetry(snap),
      onToggleTuning: () => setTuningOpen((prev) => !prev),
      onToggleHud: () => setHudHidden((prev) => !prev),
      onContextLost: (lost) => setContextLost(lost),
    });

    engineRef.current = engine;
    setMinimapData(engine.getMinimapData());
    setTuning(engine.getTuning());
    setGamepadMapping(engine.getGamepadMapping());
    setGamepadSettings(engine.getGamepadSettings());

    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  const handleStart = useCallback(() => {
    engineRef.current?.startGame();
  }, []);

  const handleUpdateTuning = useCallback((partial: Partial<TuningConfig>) => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.updateTuning(partial);
    setTuning(engine.getTuning());
  }, []);

  const handleToggleTuning = useCallback(() => {
    setTuningOpen((prev) => {
      if (prev) engineRef.current?.cancelGamepadRemap();
      return !prev;
    });
  }, []);

  const handleToggleHud = useCallback(() => {
    setHudHidden((prev) => !prev);
  }, []);

  const handleToggleCamera = useCallback(() => {
    engineRef.current?.toggleCamera();
  }, []);

  const handleResetTruck = useCallback(() => {
    engineRef.current?.resetTruck();
  }, []);

  const handleRestartLap = useCallback(() => {
    engineRef.current?.restartLap();
  }, []);

  const handleTouchInput = useCallback(
    (partial: Partial<{ throttle: number; brake: number; steer: number; handbrake: number }>) => {
      engineRef.current?.setTouchInput(partial);
    },
    []
  );

  const handleStartRemap = useCallback((action: GamepadAction) => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.startGamepadRemap(action, () => {
      setGamepadMapping(engine.getGamepadMapping());
    });
  }, []);

  const handleCancelRemap = useCallback(() => {
    engineRef.current?.cancelGamepadRemap();
  }, []);

  const handleResetGamepadMapping = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.resetGamepadMapping();
    setGamepadMapping(engine.getGamepadMapping());
  }, []);

  const handleUpdateGamepadSettings = useCallback((partial: Partial<GamepadSettings>) => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.updateGamepadSettings(partial);
    setGamepadSettings(engine.getGamepadSettings());
  }, []);

  return (
    <main className="relative w-screen h-screen overflow-hidden bg-[#0e0f12]">
      {/* Isolated WebGL canvas mount point */}
      <div ref={mountRef} className="w-full h-full" />

      {/* Motorsport DOM HUD & Tuning / Controller Drawer */}
      <HudOverlay
        telemetry={telemetry}
        minimapData={minimapData}
        tuning={tuning}
        tuningOpen={tuningOpen}
        hudHidden={hudHidden}
        contextLost={contextLost}
        gamepadMapping={gamepadMapping}
        gamepadSettings={gamepadSettings}
        onStart={handleStart}
        onUpdateTuning={handleUpdateTuning}
        onToggleTuning={handleToggleTuning}
        onToggleHud={handleToggleHud}
        onToggleCamera={handleToggleCamera}
        onResetTruck={handleResetTruck}
        onRestartLap={handleRestartLap}
        onTouchInput={handleTouchInput}
        onStartRemap={handleStartRemap}
        onCancelRemap={handleCancelRemap}
        onResetGamepadMapping={handleResetGamepadMapping}
        onUpdateGamepadSettings={handleUpdateGamepadSettings}
      />
    </main>
  );
}
