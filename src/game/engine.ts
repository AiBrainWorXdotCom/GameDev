import * as THREE from 'three';
import { Sky } from 'three/addons/objects/Sky.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { DesertTerrain } from './terrain';
import { TrophyTruckPhysics } from './physics';
import { GhostTruckVisual, TrophyTruckVisual } from './vehicle';
import { DesertParticleSystem } from './particles';
import { RallyAudioEngine } from './audio';
import {
  GamepadAction,
  GamepadMapping,
  GamepadSettings,
  XboxGamepadManager,
} from './gamepad';
import {
  BestLapRecord,
  CameraMode,
  DEFAULT_TUNING,
  GhostSample,
  InputState,
  MinimapPoint,
  SplitFlash,
  TelemetrySnapshot,
  TuningConfig,
} from './types';

const STORAGE_PB_KEY = 'baja_horizon_pb_v1';
const STORAGE_TUNING_KEY = 'baja_horizon_tuning_v1';

// Subtle motorsport vignette + film grain ShaderPass
const VignetteGrainShader = {
  uniforms: {
    tDiffuse: { value: null },
    uTime: { value: 0 },
    uVignette: { value: 0.36 },
    uGrain: { value: 0.022 },
  },
  vertexShader: `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: `
    uniform sampler2D tDiffuse;
    uniform float uTime;
    uniform float uVignette;
    uniform float uGrain;
    varying vec2 vUv;
    float hash(vec2 p) {
      return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
    }
    void main() {
      vec4 col = texture2D(tDiffuse, vUv);
      vec2 centered = vUv - 0.5;
      float vig = 1.0 - dot(centered, centered) * uVignette * 2.2;
      col.rgb *= clamp(vig, 0.55, 1.0);
      float g = (hash(vUv * 512.0 + fract(uTime) * 100.0) - 0.5) * uGrain;
      col.rgb += g;
      gl_FragColor = col;
    }
  `,
};

function detectSoftwareWebGL(): boolean {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param) ?? '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return false;
  }
}

export interface EngineInitOptions {
  container: HTMLElement;
  onTelemetry: (snapshot: TelemetrySnapshot) => void;
  onToggleTuning?: () => void;
  onToggleHud?: () => void;
  onContextLost?: (lost: boolean) => void;
}

export interface MinimapStaticData {
  track: MinimapPoint[];
  checkpoints: MinimapPoint[];
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number };
}

export class RallyGameEngine {
  private readonly container: HTMLElement;
  private readonly onTelemetry: (snapshot: TelemetrySnapshot) => void;
  private readonly onToggleTuning?: () => void;
  private readonly onToggleHud?: () => void;
  private readonly onContextLost?: (lost: boolean) => void;

  private readonly isSoftwareGl: boolean;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly composer: EffectComposer | null = null;
  private readonly bloomPass: UnrealBloomPass | null = null;
  private readonly filmPass: ShaderPass | null = null;

  private readonly sky: Sky;
  private readonly skyScene: THREE.Scene;
  private readonly skyBakeCopy: Sky;
  private readonly pmremGenerator: THREE.PMREMGenerator;
  private envRT: THREE.WebGLRenderTarget | null = null;
  private readonly sunLight: THREE.DirectionalLight;
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly fog: THREE.FogExp2;
  private readonly sunDirection = new THREE.Vector3();
  private lastBakedElevation = -999;
  private envBakeTimer = 0;

  public readonly terrain: DesertTerrain;
  public readonly physics: TrophyTruckPhysics;
  public readonly truckVisual: TrophyTruckVisual;
  public readonly ghostVisual: GhostTruckVisual;
  public readonly particles: DesertParticleSystem;
  public readonly audio: RallyAudioEngine;
  public readonly gamepad: XboxGamepadManager;

  // Game & tuning state
  private tuning: TuningConfig;
  private started = false;
  private cameraMode: CameraMode = CameraMode.Orbit;
  private orbitAngle = 0.65;
  private readonly input: InputState = {
    throttle: 0,
    brake: 0,
    steer: 0,
    handbrake: 0,
    shiftUpRequested: false,
    shiftDownRequested: false,
    resetRequested: false,
  };
  private readonly keys = new Set<string>();
  private readonly touchInput = { throttle: 0, brake: 0, steer: 0, handbrake: 0 };

  // Time trial & ghost state
  private lapNumber = 1;
  private lapTime = 0;
  private lapArmed = false; // starts timing once player begins driving after crossing start/first throttle
  private currentSplits: number[] = [];
  private nextCheckpoint = 1; // start line is index 0, first gate to hit is index 1
  private bestRecord: BestLapRecord | null = null;
  private recordingGhost: GhostSample[] = [];
  private ghostRecordAccum = 0;
  private lastSplit: SplitFlash | null = null;
  private lastCompletedLap: { time: number; delta: number | null; isBest: boolean; timestamp: number } | null = null;
  private ghostPosSnapshot: { x: number; z: number } | null = null;
  private ghostDelta: number | null = null;
  private prevCheckPlaneSign: number[] = [];

  // Camera spring smoothing state
  private readonly camPos = new THREE.Vector3(0, 5, 112);
  private readonly camLookAt = new THREE.Vector3(0, 2.5, 96);
  private camShake = 0;

  // Loop & timing
  private frameId = 0;
  private disposed = false;
  private lastTime = 0;
  private elapsed = 0;
  private accumulator = 0;
  private telemetryAccum = 0;

  // Pre-allocated math helpers
  private readonly _vA = new THREE.Vector3();
  private readonly _vB = new THREE.Vector3();
  private readonly _vFwd = new THREE.Vector3();
  private readonly _vUp = new THREE.Vector3();
  private readonly _vRight = new THREE.Vector3();
  private readonly _qA = new THREE.Quaternion();
  private readonly _qB = new THREE.Quaternion();

  constructor(options: EngineInitOptions) {
    this.container = options.container;
    this.onTelemetry = options.onTelemetry;
    this.onToggleTuning = options.onToggleTuning;
    this.onToggleHud = options.onToggleHud;
    this.onContextLost = options.onContextLost;

    this.tuning = this.loadTuning();
    this.bestRecord = this.loadBestLap();
    this.isSoftwareGl = detectSoftwareWebGL();

    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);

    this.renderer = new THREE.WebGLRenderer({
      antialias: !this.isSoftwareGl,
      powerPreference: 'high-performance',
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.62;
    this.renderer.setPixelRatio(this.isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height);
    this.renderer.shadowMap.enabled = !this.isSoftwareGl;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.domElement.style.display = 'block';
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    this.container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.environmentIntensity = 0.28; // Three.js Sky PMREM is high-radiance HDR
    this.fog = new THREE.FogExp2('#C88456', 0.00205);
    this.scene.fog = this.fog;

    this.camera = new THREE.PerspectiveCamera(62, width / height, 0.25, 1600);

    // ─── Sky Shader (Rayleigh/Mie golden-hour scattering) + PMREM Env Bake ───
    this.sky = new Sky();
    this.sky.scale.setScalar(1400);
    this.scene.add(this.sky);

    this.skyScene = new THREE.Scene();
    this.skyBakeCopy = new Sky();
    this.skyBakeCopy.scale.setScalar(100);
    this.skyScene.add(this.skyBakeCopy);
    this.pmremGenerator = new THREE.PMREMGenerator(this.renderer);

    // ─── Warm/Cool Desert Lighting Rig ───
    this.hemiLight = new THREE.HemisphereLight('#E8B48A', '#52321E', 0.46);
    this.scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight('#FFD09B', 2.0);
    this.sunLight.castShadow = !this.isSoftwareGl;
    this.sunLight.shadow.mapSize.set(2048, 2048);
    const d = 44;
    this.sunLight.shadow.camera.left = -d;
    this.sunLight.shadow.camera.right = d;
    this.sunLight.shadow.camera.top = d;
    this.sunLight.shadow.camera.bottom = -d;
    this.sunLight.shadow.camera.near = 10;
    this.sunLight.shadow.camera.far = 220;
    this.sunLight.shadow.bias = -0.0005;
    this.sunLight.shadow.normalBias = 0.04;
    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);

    // Subtle cool rim fill light from opposite sky dome for crisp silhouette separation
    const fillLight = new THREE.DirectionalLight('#7A9EC4', 0.28);
    fillLight.position.set(-80, 45, -70);
    this.scene.add(fillLight);

    // ─── Build World, Vehicle, Ghost, Particles & Audio ───
    const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
    this.terrain = new DesertTerrain(maxAniso);
    this.scene.add(this.terrain.group);

    this.audio = new RallyAudioEngine();
    this.audio.setMuted(this.tuning.muted);

    this.gamepad = new XboxGamepadManager();

    this.particles = new DesertParticleSystem();
    this.scene.add(this.particles.group);

    this.physics = new TrophyTruckPhysics({
      onUpshift: (intensity) => {
        this.audio.playUpshiftChirp(intensity);
        this.gamepad.pulseRumble(0.18 * intensity, 0.25 * intensity, 70);
      },
      onImpact: (intensity) => {
        this.audio.playImpactThud(intensity);
        this.particles.emitLandingBurst(this.physics, intensity);
        this.camShake = Math.max(this.camShake, intensity * 0.45);
        this.gamepad.pulseRumble(Math.min(1, intensity * 0.9), Math.min(1, intensity * 0.5), 140);
      },
    });

    this.truckVisual = new TrophyTruckVisual(this.physics);
    this.scene.add(this.truckVisual.root);
    this.scene.add(this.truckVisual.contactShadow);

    this.ghostVisual = new GhostTruckVisual();
    this.scene.add(this.ghostVisual.group);

    // Place truck on the start/finish straight facing north (-Z) toward Start/Finish arch
    const startSample = this.terrain.getTrackSampleAtT(0.015);
    this.physics.setPositionOnTrack(this.terrain, startSample.x, startSample.z, startSample.tx, startSample.tz);
    this.syncCheckpointPlaneSigns();

    const startGround = this.terrain.getTerrainHeight(this.physics.position.x, this.physics.position.z);
    this.truckVisual.syncFromPhysics(this.physics, false, startGround);

    // Apply initial sun elevation & bake PMREM sky reflection
    this.applySunElevation(this.tuning.sunElevation, true);

    // ─── Post-Processing Pipeline (GPU only; skipped on software WebGL) ───
    if (!this.isSoftwareGl) {
      this.composer = new EffectComposer(this.renderer);
      this.composer.addPass(new RenderPass(this.scene, this.camera));

      // High HDR threshold so only emissive lights/brake lights bloom, never the sky or dunes
      this.bloomPass = new UnrealBloomPass(
        new THREE.Vector2(Math.max(1, width / 2), Math.max(1, height / 2)),
        0.16,
        0.35,
        2.2
      );
      this.composer.addPass(this.bloomPass);

      // OutputPass applies ACESFilmicToneMapping + sRGB transfer properly inside EffectComposer
      const outputPass = new OutputPass();
      this.composer.addPass(outputPass);

      this.filmPass = new ShaderPass(VignetteGrainShader);
      this.composer.addPass(this.filmPass);

      // Pre-warm shaders on GPU
      this.renderer.compile(this.scene, this.camera);
    }

    // Bind events
    window.addEventListener('resize', this.handleResize);
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    this.renderer.domElement.addEventListener('webglcontextlost', this.handleContextLost);
    this.renderer.domElement.addEventListener('webglcontextrestored', this.handleContextRestored);

    // Position orbit camera immediately for frame 1
    this.updateCamera(0.016);
    this.emitTelemetry();

    // Start loop
    this.lastTime = performance.now();
    this.tick(this.lastTime);
  }

  public getMinimapData(): MinimapStaticData {
    return {
      track: this.terrain.minimapTrack,
      checkpoints: this.terrain.minimapCheckpoints,
      bounds: this.terrain.minimapBounds,
    };
  }

  public getTuning(): TuningConfig {
    return { ...this.tuning };
  }

  public updateTuning(partial: Partial<TuningConfig>): void {
    const prevSun = this.tuning.sunElevation;
    this.tuning = { ...this.tuning, ...partial };
    this.audio.setMuted(this.tuning.muted);
    if (partial.sunElevation !== undefined && Math.abs(partial.sunElevation - prevSun) > 0.05) {
      this.applySunElevation(this.tuning.sunElevation, false);
    }
    this.saveTuning();
    this.emitTelemetry();
  }

  public startGame(): void {
    this.audio.unlock();
    this.audio.setMuted(this.tuning.muted);
    this.started = true;
    this.cameraMode = CameraMode.Chase;
    this.lapNumber = 1;
    this.lapTime = 0;
    this.lapArmed = false;
    this.nextCheckpoint = 1;
    this.currentSplits = [];
    this.recordingGhost = [];
    this.lastSplit = null;
    this.lastCompletedLap = null;

    // Smoothly seed chase camera behind the truck
    this._vFwd.set(0, 0, -1).applyQuaternion(this.physics.quaternion);
    this.camPos.copy(this.physics.position).addScaledVector(this._vFwd, -9.5).add(new THREE.Vector3(0, 4.2, 0));
    this.camLookAt.copy(this.physics.position).addScaledVector(this._vFwd, 6);
    this.emitTelemetry();
  }

  public toggleCamera(): void {
    if (!this.started) return;
    this.cameraMode = this.cameraMode === CameraMode.Chase ? CameraMode.Hood : CameraMode.Chase;
    this.emitTelemetry();
  }

  public resetTruck(): void {
    this.physics.resetUprightOnNearestTrack(this.terrain);
    this.particles.resetTracks();
    this.syncCheckpointPlaneSigns();
    this.emitTelemetry();
  }

  public restartLap(): void {
    const startSample = this.terrain.getTrackSampleAtT(0.015);
    this.physics.setPositionOnTrack(this.terrain, startSample.x, startSample.z, startSample.tx, startSample.tz);
    this.particles.resetTracks();
    this.lapTime = 0;
    this.lapArmed = false;
    this.nextCheckpoint = 1;
    this.currentSplits = [];
    this.recordingGhost = [];
    this.lastSplit = null;
    this.syncCheckpointPlaneSigns();
    this.emitTelemetry();
  }

  public setTouchInput(partial: Partial<{ throttle: number; brake: number; steer: number; handbrake: number }>): void {
    Object.assign(this.touchInput, partial);
  }

  public getGamepadMapping(): GamepadMapping {
    return { ...this.gamepad.mapping };
  }

  public getGamepadSettings(): GamepadSettings {
    return { ...this.gamepad.settings };
  }

  public startGamepadRemap(
    action: GamepadAction,
    onComplete?: (action: GamepadAction, buttonIndex: number) => void
  ): void {
    this.gamepad.startRemap(action, (a, idx) => {
      onComplete?.(a, idx);
      this.emitTelemetry();
    });
    this.emitTelemetry();
  }

  public cancelGamepadRemap(): void {
    this.gamepad.cancelRemap();
    this.emitTelemetry();
  }

  public resetGamepadMapping(): void {
    this.gamepad.resetMapping();
    this.emitTelemetry();
  }

  public updateGamepadSettings(partial: Partial<GamepadSettings>): void {
    this.gamepad.updateSettings(partial);
    this.emitTelemetry();
  }

  private applySunElevation(elevationDeg: number, immediateBake: boolean): void {
    const elev = THREE.MathUtils.clamp(elevationDeg, 2, 65);
    const phi = THREE.MathUtils.degToRad(90 - elev);
    const theta = THREE.MathUtils.degToRad(-122); // Dramatic cross-lighting across the start dunes
    this.sunDirection.setFromSphericalCoords(1, phi, theta);

    // Interpolation factor 0 = deep golden sunset, 1 = high noon
    const noonT = THREE.MathUtils.clamp((elev - 4) / 48, 0, 1);

    const configureSky = (s: Sky) => {
      const u = s.material.uniforms;
      u['turbidity'].value = THREE.MathUtils.lerp(7.8, 3.6, noonT);
      u['rayleigh'].value = THREE.MathUtils.lerp(2.3, 1.25, noonT);
      u['mieCoefficient'].value = THREE.MathUtils.lerp(0.0042, 0.0022, noonT);
      u['mieDirectionalG'].value = THREE.MathUtils.lerp(0.82, 0.76, noonT);
      u['sunPosition'].value.copy(this.sunDirection);
    };
    configureSky(this.sky);
    configureSky(this.skyBakeCopy);

    // Calibrated exposure & PMREM energy so golden-hour shadows stay crisp and deep
    this.renderer.toneMappingExposure = THREE.MathUtils.lerp(0.58, 0.68, noonT);
    this.scene.environmentIntensity = THREE.MathUtils.lerp(0.24, 0.34, noonT);

    // Warm sunset amber -> crisp desert daylight
    const sunColor = new THREE.Color('#FF9B54').lerp(new THREE.Color('#FFF0D4'), noonT);
    this.sunLight.color.copy(sunColor);
    this.sunLight.intensity = THREE.MathUtils.lerp(1.85, 2.35, noonT);

    const hemiSky = new THREE.Color('#E3A87D').lerp(new THREE.Color('#B5D0EB'), noonT);
    const hemiGround = new THREE.Color('#51301B').lerp(new THREE.Color('#7B5636'), noonT);
    this.hemiLight.color.copy(hemiSky);
    this.hemiLight.groundColor.copy(hemiGround);
    this.hemiLight.intensity = THREE.MathUtils.lerp(0.42, 0.56, noonT);

    // Horizon-matching exponential haze
    const fogColor = new THREE.Color('#C47F50').lerp(new THREE.Color('#D5BA95'), noonT);
    this.fog.color.copy(fogColor);
    this.fog.density = THREE.MathUtils.lerp(0.0023, 0.00145, noonT);

    // Bake sky into PMREM environment map for metallic reflections on panels, rims & roll cage
    if (immediateBake || Math.abs(elev - this.lastBakedElevation) > 2.2) {
      if (immediateBake) {
        this.bakeSkyEnvironment();
        this.lastBakedElevation = elev;
      } else {
        window.clearTimeout(this.envBakeTimer);
        this.envBakeTimer = window.setTimeout(() => {
          if (!this.disposed) {
            this.bakeSkyEnvironment();
            this.lastBakedElevation = elev;
          }
        }, 100);
      }
    }
  }

  private bakeSkyEnvironment(): void {
    const newRT = this.pmremGenerator.fromScene(this.skyScene, 0.02);
    this.scene.environment = newRT.texture;
    if (this.envRT) {
      this.envRT.dispose();
    }
    this.envRT = newRT;
  }

  private updateShadowFrustumFollow(): void {
    // Snap shadow camera center to world texel grid so dune shadows never shimmer
    const worldUnitsPerTexel = 88 / 2048;
    const cx = Math.floor(this.physics.position.x / worldUnitsPerTexel) * worldUnitsPerTexel;
    const cy = Math.floor(this.physics.position.y / worldUnitsPerTexel) * worldUnitsPerTexel;
    const cz = Math.floor(this.physics.position.z / worldUnitsPerTexel) * worldUnitsPerTexel;
    this.sunLight.target.position.set(cx, cy, cz);
    this.sunLight.position.set(
      cx + this.sunDirection.x * 110,
      cy + this.sunDirection.y * 110,
      cz + this.sunDirection.z * 110
    );
  }

  private syncCheckpointPlaneSigns(): void {
    this.prevCheckPlaneSign = this.terrain.checkpoints.map((cp) => {
      const dx = this.physics.position.x - cp.position.x;
      const dz = this.physics.position.z - cp.position.z;
      return dx * cp.tangent.x + dz * cp.tangent.z;
    });
  }

  private updateTimeTrial(dt: number): void {
    if (!this.started) return;

    // Start clock on first throttle input so player gets a fair launch
    if (!this.lapArmed && (this.input.throttle > 0.1 || this.physics.speed > 1.5)) {
      this.lapArmed = true;
      this.lapTime = 0;
      this.recordingGhost = [];
      this.ghostRecordAccum = 0;
    }

    if (this.lapArmed) {
      this.lapTime += dt;
      this.ghostRecordAccum += dt;
      if (this.ghostRecordAccum >= 0.065) {
        this.ghostRecordAccum = 0;
        this.recordingGhost.push({
          t: this.lapTime,
          px: this.physics.position.x,
          py: this.physics.position.y,
          pz: this.physics.position.z,
          qx: this.physics.quaternion.x,
          qy: this.physics.quaternion.y,
          qz: this.physics.quaternion.z,
          qw: this.physics.quaternion.w,
        });
      }
    }

    // Check sequential checkpoint gate crossings
    const cp = this.terrain.checkpoints[this.nextCheckpoint];
    const dx = this.physics.position.x - cp.position.x;
    const dz = this.physics.position.z - cp.position.z;
    const planeDist = dx * cp.tangent.x + dz * cp.tangent.z;
    const lateralDist = Math.abs(dx * cp.right.x + dz * cp.right.z);
    const prevSign = this.prevCheckPlaneSign[this.nextCheckpoint] ?? -1;

    if (prevSign < 0 && planeDist >= 0 && lateralDist < cp.width * 0.92) {
      if (this.nextCheckpoint === 0) {
        // Completed a full lap!
        if (this.lapArmed && this.lapTime > 12) {
          const prevBest = this.bestRecord?.lapTime ?? null;
          const isBest = prevBest === null || this.lapTime < prevBest;
          const delta = prevBest !== null ? this.lapTime - prevBest : null;
          this.lastCompletedLap = { time: this.lapTime, delta, isBest, timestamp: performance.now() };
          this.audio.playCheckpointChime(true, isBest);

          if (isBest) {
            this.bestRecord = {
              lapTime: this.lapTime,
              splits: [...this.currentSplits],
              ghost: [...this.recordingGhost],
            };
            this.saveBestLap(this.bestRecord);
          }

          // Immediately roll into next flying lap
          this.lapNumber += 1;
          this.lapTime = 0;
          this.currentSplits = [];
          this.recordingGhost = [];
          this.ghostRecordAccum = 0;
          this.nextCheckpoint = 1;
        }
      } else {
        // Sector checkpoint passed
        const splitTime = this.lapTime;
        const pbSplit = this.bestRecord?.splits?.[this.nextCheckpoint - 1] ?? null;
        const delta = pbSplit !== null ? splitTime - pbSplit : null;
        this.currentSplits[this.nextCheckpoint - 1] = splitTime;
        this.lastSplit = {
          checkpointIndex: this.nextCheckpoint,
          time: splitTime,
          delta,
          timestamp: performance.now(),
        };
        this.audio.playCheckpointChime(false, delta === null || delta <= 0);
        this.nextCheckpoint = (this.nextCheckpoint + 1) % this.terrain.checkpoints.length;
      }
    }

    // Update all plane signs for accurate next-frame crossing detection
    for (let i = 0; i < this.terrain.checkpoints.length; i++) {
      const c = this.terrain.checkpoints[i];
      this.prevCheckPlaneSign[i] =
        (this.physics.position.x - c.position.x) * c.tangent.x +
        (this.physics.position.z - c.position.z) * c.tangent.z;
    }

    // Update personal-best ghost playback
    this.updateGhostPlayback();
  }

  private updateGhostPlayback(): void {
    const ghost = this.bestRecord?.ghost;
    if (!this.lapArmed || !ghost || ghost.length < 2) {
      this.ghostVisual.group.visible = false;
      this.ghostPosSnapshot = null;
      this.ghostDelta = null;
      return;
    }

    const t = this.lapTime;
    if (t > ghost[ghost.length - 1].t) {
      this.ghostVisual.group.visible = false;
      this.ghostPosSnapshot = null;
      return;
    }

    // Find bracketing samples
    let hi = 1;
    while (hi < ghost.length - 1 && ghost[hi].t < t) hi++;
    const a = ghost[hi - 1];
    const b = ghost[hi];
    const span = Math.max(0.0001, b.t - a.t);
    const k = THREE.MathUtils.clamp((t - a.t) / span, 0, 1);

    this.ghostVisual.group.visible = true;
    this.ghostVisual.group.position.set(
      THREE.MathUtils.lerp(a.px, b.px, k),
      THREE.MathUtils.lerp(a.py, b.py, k),
      THREE.MathUtils.lerp(a.pz, b.pz, k)
    );
    this._qA.set(a.qx, a.qy, a.qz, a.qw);
    this._qB.set(b.qx, b.qy, b.qz, b.qw);
    this.ghostVisual.group.quaternion.copy(this._qA).slerp(this._qB, k);

    this.ghostPosSnapshot = { x: this.ghostVisual.group.position.x, z: this.ghostVisual.group.position.z };
    this.ghostDelta = this.lastSplit?.delta ?? null;
  }

  private pollCombinedInputs(): void {
    const gp = this.gamepad.poll();

    if (!this.started) {
      if (gp.pressed.startOrRestart || gp.pressed.handbrake) {
        this.startGame();
      }
      this.input.throttle = 0;
      this.input.brake = 0;
      this.input.steer = 0;
      this.input.handbrake = 1; // keep idling truck parked cleanly
      return;
    }

    // Handle edge-triggered Xbox controller button actions
    if (gp.pressed.camera) this.toggleCamera();
    if (gp.pressed.reset) this.input.resetRequested = true;
    if (gp.pressed.shiftUp) this.input.shiftUpRequested = true;
    if (gp.pressed.shiftDown) this.input.shiftDownRequested = true;
    if (gp.pressed.toggleTransmission) {
      this.updateTuning({ manualTransmission: !this.tuning.manualTransmission });
    }
    if (gp.pressed.toggleTuning) this.onToggleTuning?.();
    if (gp.pressed.toggleHud) this.onToggleHud?.();
    if (gp.pressed.startOrRestart) this.restartLap();

    const kThrottle = this.keys.has('KeyW') || this.keys.has('ArrowUp') ? 1 : 0;
    const kBrake = this.keys.has('KeyS') || this.keys.has('ArrowDown') ? 1 : 0;
    const kLeft = this.keys.has('KeyA') || this.keys.has('ArrowLeft') ? 1 : 0;
    const kRight = this.keys.has('KeyD') || this.keys.has('ArrowRight') ? 1 : 0;
    const kHandbrake = this.keys.has('Space') ? 1 : 0;

    this.input.throttle = Math.max(kThrottle, this.touchInput.throttle, gp.throttle);
    this.input.brake = Math.max(kBrake, this.touchInput.brake, gp.brake);
    this.input.steer = Math.max(-1, Math.min(1, kRight - kLeft + this.touchInput.steer + gp.steer));
    this.input.handbrake = Math.max(kHandbrake, this.touchInput.handbrake, gp.handbrake);

    if (this.input.resetRequested) {
      this.input.resetRequested = false;
      this.resetTruck();
    }

    // Subtle continuous gravel/sand tire-slip rumble on Xbox controller
    if (gp.connected && this.physics.speed > 6) {
      let maxSlip = 0;
      for (const w of this.physics.wheels) {
        if (w.grounded && w.slipIntensity > maxSlip) maxSlip = w.slipIntensity;
      }
      if (maxSlip > 0.45) {
        const amt = Math.min(0.45, (maxSlip - 0.45) * 0.55);
        this.gamepad.pulseRumble(amt * 0.45, amt, 65);
      }
    }
  }

  private updateCamera(dt: number): void {
    if (this.cameraMode === CameraMode.Orbit || !this.started) {
      // Dramatic low-angle sunlit circling attract shot of the idling Baja truck
      this.orbitAngle += dt * 0.22;
      const dist = 7.6;
      const targetX = this.physics.position.x + Math.sin(this.orbitAngle) * dist;
      const targetZ = this.physics.position.z + Math.cos(this.orbitAngle) * dist;
      const terrainY = this.terrain.getTerrainHeight(targetX, targetZ);
      const targetY = Math.max(terrainY + 1.15, this.physics.position.y + 1.55 + Math.sin(this.orbitAngle * 1.6) * 0.35);

      this.camera.position.set(targetX, targetY, targetZ);
      this.camera.lookAt(this.physics.position.x, this.physics.position.y + 0.55, this.physics.position.z);
      this.camera.fov = THREE.MathUtils.damp(this.camera.fov, 48, 5, dt);
      this.camera.updateProjectionMatrix();
      return;
    }

    if (this.cameraMode === CameraMode.Hood) {
      this.truckVisual.getHoodCameraWorldPosition(this._vA);
      this._vFwd.set(0, 0, -1).applyQuaternion(this.physics.quaternion);
      this._vUp.set(0, 1, 0).applyQuaternion(this.physics.quaternion);
      this.camera.position.copy(this._vA);
      this._vB.copy(this._vA).addScaledVector(this._vFwd, 18).addScaledVector(this._vUp, -0.5);
      this.camera.lookAt(this._vB);
      this.camera.up.lerp(this._vUp, 0.25).normalize();

      const targetFov = 68 + THREE.MathUtils.clamp((this.physics.speed - 12) * 0.36, 0, 15);
      this.camera.fov = THREE.MathUtils.damp(this.camera.fov, targetFov, 6, dt);
      this.camera.updateProjectionMatrix();
      return;
    }

    // Smooth spring-damped Chase camera with velocity look-ahead & dynamic FOV boost
    this.camera.up.set(0, 1, 0);
    this._vFwd.set(0, 0, -1).applyQuaternion(this.physics.quaternion);
    this._vFwd.y = 0;
    if (this._vFwd.lengthSq() > 0.001) this._vFwd.normalize();

    // Blend heading with velocity vector during drifts so player always sees apex ahead
    this._vA.copy(this.physics.velocity);
    this._vA.y = 0;
    const hSpeed = this._vA.length();
    if (hSpeed > 5.0) {
      this._vA.divideScalar(hSpeed);
      this._vFwd.lerp(this._vA, THREE.MathUtils.clamp((hSpeed - 5) / 22, 0, 0.42)).normalize();
    }

    const followDist = 7.4 + THREE.MathUtils.clamp(this.physics.speed * 0.055, 0, 2.2);
    const followHeight = 3.05 + THREE.MathUtils.clamp(this.physics.speed * 0.015, 0, 0.65);

    const desiredPosX = this.physics.position.x - this._vFwd.x * followDist;
    const desiredPosZ = this.physics.position.z - this._vFwd.z * followDist;
    const groundBelowCam = this.terrain.getTerrainHeight(desiredPosX, desiredPosZ);
    const desiredPosY = Math.max(groundBelowCam + 1.35, this.physics.position.y + followHeight);

    const dampPos = 1 - Math.exp(-7.8 * dt);
    this.camPos.x += (desiredPosX - this.camPos.x) * dampPos;
    this.camPos.y += (desiredPosY - this.camPos.y) * dampPos;
    this.camPos.z += (desiredPosZ - this.camPos.z) * dampPos;

    // Velocity-based look-ahead
    const lookAhead = 6.0 + THREE.MathUtils.clamp(this.physics.speed * 0.16, 0, 8.5);
    const targetLookX = this.physics.position.x + this._vFwd.x * lookAhead;
    const targetLookY = this.physics.position.y + 1.15;
    const targetLookZ = this.physics.position.z + this._vFwd.z * lookAhead;

    const dampLook = 1 - Math.exp(-10.5 * dt);
    this.camLookAt.x += (targetLookX - this.camLookAt.x) * dampLook;
    this.camLookAt.y += (targetLookY - this.camLookAt.y) * dampLook;
    this.camLookAt.z += (targetLookZ - this.camLookAt.z) * dampLook;

    // Micro camera shake on hard dune landings
    this.camShake = Math.max(0, this.camShake - dt * 2.4);
    const sx = (Math.random() - 0.5) * this.camShake * 0.35;
    const sy = (Math.random() - 0.5) * this.camShake * 0.35;

    this.camera.position.set(this.camPos.x + sx, this.camPos.y + sy, this.camPos.z);
    this.camera.lookAt(this.camLookAt);

    // Subtle dynamic bank into high-speed cornering
    this._vRight.set(1, 0, 0).applyQuaternion(this.physics.quaternion);
    const latSpeed = this.physics.velocity.dot(this._vRight);
    this.camera.rotation.z += THREE.MathUtils.clamp(latSpeed * -0.0028, -0.04, 0.04);

    // Dynamic FOV boost at high speed
    const targetFov = 60 + THREE.MathUtils.clamp((this.physics.speed - 8) * 0.42, 0, 18);
    this.camera.fov = THREE.MathUtils.damp(this.camera.fov, targetFov, 5.2, dt);
    this.camera.updateProjectionMatrix();
  }

  private emitTelemetry(): void {
    const speedMs = this.physics.speed;
    const speedDisplay = this.tuning.units === 'mph' ? speedMs * 2.23694 : speedMs * 3.6;
    this._vFwd.set(0, 0, -1).applyQuaternion(this.physics.quaternion);
    const heading = Math.atan2(this._vFwd.x, this._vFwd.z);

    this.onTelemetry({
      started: this.started,
      cameraMode: this.cameraMode,
      speedMs,
      speedDisplay,
      units: this.tuning.units,
      rpm: this.physics.rpm,
      maxRpm: this.physics.maxRpm,
      gear: this.physics.gear,
      manualTransmission: this.tuning.manualTransmission,
      throttle: this.input.throttle,
      brake: this.input.brake,
      handbrake: this.input.handbrake > 0.1,
      airborne: this.physics.airborne,
      lapNumber: this.lapNumber,
      lapTime: this.lapTime,
      bestLapTime: this.bestRecord?.lapTime ?? null,
      checkpointIndex: this.nextCheckpoint === 0 ? this.terrain.checkpoints.length : this.nextCheckpoint,
      checkpointTotal: this.terrain.checkpoints.length,
      lastSplit: this.lastSplit,
      lastCompletedLap: this.lastCompletedLap,
      hasGhost: Boolean(this.bestRecord?.ghost && this.bestRecord.ghost.length > 2),
      ghostDelta: this.ghostDelta,
      wheels: this.physics.getWheelTelemetry(),
      playerPos: { x: this.physics.position.x, z: this.physics.position.z, heading },
      ghostPos: this.ghostPosSnapshot,
      wrongWay: this.physics.wrongWay,
      gamepad: this.gamepad.getStatus(),
    });
  }

  private afterDraw(cb: () => void): void {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    if (gl && typeof gl.fenceSync === 'function') {
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      const poll = () => {
        if (this.disposed) {
          if (sync) gl.deleteSync(sync);
          return;
        }
        const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (state === gl.UNSIGNALED) {
          this.frameId = window.setTimeout(poll, 5);
        } else {
          if (sync) gl.deleteSync(sync);
          this.frameId = window.setTimeout(cb, 80);
        }
      };
      this.frameId = window.setTimeout(poll, 5);
    } else {
      this.frameId = window.setTimeout(cb, 90);
    }
  }

  private tick = (now?: number): void => {
    if (this.disposed) return;
    const tNow = now ?? performance.now();
    const rawDt = Math.max(0, (tNow - this.lastTime) / 1000);
    this.lastTime = tNow;
    const frameDt = Math.min(rawDt, TrophyTruckPhysics.MAX_FRAME_DT);
    this.elapsed += frameDt;

    this.pollCombinedInputs();

    // Fixed-timestep physics accumulator (120 Hz)
    this.accumulator += frameDt;
    while (this.accumulator >= TrophyTruckPhysics.FIXED_DT) {
      this.physics.step(TrophyTruckPhysics.FIXED_DT, this.input, this.terrain, this.tuning);
      this.accumulator -= TrophyTruckPhysics.FIXED_DT;
    }

    // Visual sync
    const groundY = this.terrain.getTerrainHeight(this.physics.position.x, this.physics.position.z);
    const isBraking = this.input.brake > 0.1 || this.input.handbrake > 0.1;
    this.truckVisual.syncFromPhysics(this.physics, isBraking, groundY);
    this.terrain.update(this.elapsed);
    this.particles.update(frameDt, this.elapsed, this.physics, this.terrain);
    this.audio.update(this.physics, this.started);
    this.updateTimeTrial(frameDt);
    this.updateShadowFrustumFollow();
    this.updateCamera(frameDt);

    if (this.filmPass) {
      this.filmPass.uniforms['uTime'].value = this.elapsed;
    }

    if (this.composer && !this.isSoftwareGl) {
      this.composer.render();
    } else {
      this.renderer.render(this.scene, this.camera);
    }

    // Emit HUD telemetry snapshot at ~20 Hz to avoid saturating React
    this.telemetryAccum += frameDt;
    if (this.telemetryAccum >= 0.05) {
      this.telemetryAccum = 0;
      this.emitTelemetry();
    }

    if (this.isSoftwareGl) {
      this.afterDraw(() => this.tick());
    } else {
      this.frameId = requestAnimationFrame(this.tick);
    }
  };

  private handleResize = (): void => {
    if (this.disposed) return;
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    if (this.composer) {
      this.composer.setSize(w, h);
    }
    if (this.bloomPass) {
      this.bloomPass.resolution.set(Math.max(1, w / 2), Math.max(1, h / 2));
    }
  };

  private handleKeyDown = (e: KeyboardEvent): void => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) {
      e.preventDefault();
    }
    this.keys.add(e.code);

    if (!this.started) {
      if (e.code === 'Enter' || e.code === 'Space') {
        this.startGame();
      }
      return;
    }

    if (e.repeat) return;

    if (e.code === 'KeyR') {
      this.input.resetRequested = true;
    } else if (e.code === 'KeyC') {
      this.toggleCamera();
    } else if (e.code === 'KeyM') {
      this.updateTuning({ manualTransmission: !this.tuning.manualTransmission });
    } else if (e.code === 'KeyT') {
      this.onToggleTuning?.();
    } else if (e.code === 'KeyH') {
      this.onToggleHud?.();
    } else if (e.code === 'ShiftLeft' || e.code === 'ShiftRight' || e.code === 'KeyE') {
      this.input.shiftUpRequested = true;
    } else if (e.code === 'ControlLeft' || e.code === 'ControlRight' || e.code === 'KeyQ') {
      this.input.shiftDownRequested = true;
    }
  };

  private handleKeyUp = (e: KeyboardEvent): void => {
    this.keys.delete(e.code);
  };

  private handleContextLost = (e: Event): void => {
    e.preventDefault();
    this.onContextLost?.(true);
  };

  private handleContextRestored = (): void => {
    this.onContextLost?.(false);
  };

  private loadBestLap(): BestLapRecord | null {
    try {
      const raw = localStorage.getItem(STORAGE_PB_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as BestLapRecord;
      if (typeof parsed.lapTime === 'number' && Array.isArray(parsed.ghost)) {
        return parsed;
      }
    } catch {
      // ignore corrupted storage
    }
    return null;
  }

  private saveBestLap(record: BestLapRecord): void {
    try {
      // Cap ghost samples cleanly to stay well within localStorage quota
      const trimmed = record.ghost.length > 1400 ? record.ghost.filter((_, i) => i % 2 === 0) : record.ghost;
      localStorage.setItem(STORAGE_PB_KEY, JSON.stringify({ ...record, ghost: trimmed }));
    } catch {
      // ignore quota errors
    }
  }

  private loadTuning(): TuningConfig {
    try {
      const raw = localStorage.getItem(STORAGE_TUNING_KEY);
      if (!raw) return { ...DEFAULT_TUNING };
      return { ...DEFAULT_TUNING, ...JSON.parse(raw) };
    } catch {
      return { ...DEFAULT_TUNING };
    }
  }

  private saveTuning(): void {
    try {
      localStorage.setItem(STORAGE_TUNING_KEY, JSON.stringify(this.tuning));
    } catch {
      // ignore
    }
  }

  public dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.frameId);
    window.clearTimeout(this.frameId);
    window.clearTimeout(this.envBakeTimer);

    window.removeEventListener('resize', this.handleResize);
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    this.renderer.domElement.removeEventListener('webglcontextlost', this.handleContextLost);
    this.renderer.domElement.removeEventListener('webglcontextrestored', this.handleContextRestored);

    this.terrain.dispose();
    this.truckVisual.dispose();
    this.ghostVisual.dispose();
    this.particles.dispose();
    this.audio.dispose();
    this.gamepad.dispose();

    if (this.envRT) this.envRT.dispose();
    this.pmremGenerator.dispose();
    this.composer?.dispose();
    this.renderer.dispose();

    if (this.renderer.domElement.parentNode === this.container) {
      this.container.removeChild(this.renderer.domElement);
    }
  }
}
