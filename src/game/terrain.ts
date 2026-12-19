import * as THREE from 'three';
import { MinimapPoint, SurfaceType } from './types';

// Deterministic pseudo-random helper so every session generates the exact same rally circuit
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Fast smooth 2D value/gradient noise for procedural dunes and rock strata
function hash2(ix: number, iz: number): number {
  const n = Math.sin(ix * 127.1 + iz * 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

function noise2(x: number, z: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz);
  const b = hash2(ix + 1, iz);
  const c = hash2(ix, iz + 1);
  const d = hash2(ix + 1, iz + 1);
  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

function fbm(x: number, z: number, octaves = 4): number {
  let value = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    value += amp * noise2(x * freq, z * freq);
    norm += amp;
    freq *= 2.02;
    amp *= 0.48;
  }
  return value / norm;
}

function ridgedNoise(x: number, z: number): number {
  const n = noise2(x, z) * 2 - 1;
  return 1 - Math.abs(n);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export interface SurfaceProperties {
  grip: number;
  rollingResistance: number;
  dustColor: number;
}

export const SURFACE_PROPS: Record<SurfaceType, SurfaceProperties> = {
  [SurfaceType.Dirt]: {
    grip: 1.15,
    rollingResistance: 0.015,
    dustColor: 0xc28a58,
  },
  [SurfaceType.Sand]: {
    grip: 0.84,
    rollingResistance: 0.036,
    dustColor: 0xdfb174,
  },
  [SurfaceType.Rock]: {
    grip: 1.22,
    rollingResistance: 0.013,
    dustColor: 0x8d7261,
  },
};

export interface CheckpointData {
  index: number;
  position: THREE.Vector3;
  tangent: THREE.Vector3;
  right: THREE.Vector3;
  width: number;
  yaw: number;
}

export interface TrackSample {
  x: number;
  z: number;
  y: number;
  tx: number;
  tz: number;
  rx: number;
  rz: number;
  s: number; // arc length
  bank: number; // radians tilt (positive raises outer right edge)
}

export class DesertTerrain {
  public readonly size = 640;
  public readonly halfSize = 320;
  public readonly segments = 200; // 3.2m grid resolution
  public readonly cellSize: number;

  private readonly stride: number;
  private readonly heights: Float32Array;
  private readonly trackDistField: Float32Array;
  private readonly rockMask: Float32Array;

  public readonly trackCurve: THREE.CatmullRomCurve3;
  public readonly trackSamples: TrackSample[] = [];
  public readonly trackLength: number;
  public readonly trackWidth = 17.0; // wide rally stage for big drifts
  public readonly checkpoints: CheckpointData[] = [];
  public readonly minimapTrack: MinimapPoint[] = [];
  public readonly minimapCheckpoints: MinimapPoint[] = [];
  public readonly minimapBounds: { minX: number; maxX: number; minZ: number; maxZ: number };

  public readonly group = new THREE.Group();
  public readonly terrainMesh: THREE.Mesh;
  private flagUniforms: Array<{ uTime: { value: number } }> = [];
  private disposables: Array<{ dispose: () => void }> = [];

  constructor(maxAnisotropy: number) {
    this.cellSize = this.size / this.segments;
    this.stride = this.segments + 1;
    this.heights = new Float32Array(this.stride * this.stride);
    this.trackDistField = new Float32Array(this.stride * this.stride);
    this.rockMask = new Float32Array(this.stride * this.stride);

    // 1. Define a dramatic, flowing desert rally circuit inside [-195, 195]
    // Direction flows north (-Z) along the start straight, clockwise around canyons and dunes
    const controlPts = [
      new THREE.Vector3(0, 0, 118),     // Start/finish straight entry
      new THREE.Vector3(0, 0, 46),      // Start/finish arch zone
      new THREE.Vector3(-4, 0, -24),    // Fast crest jump approach
      new THREE.Vector3(18, 0, -108),   // Sweeping right bowl entry
      new THREE.Vector3(96, 0, -152),   // North mesa sweeper
      new THREE.Vector3(168, 0, -104),  // Canyon ridge bend
      new THREE.Vector3(180, 0, -22),   // Fast east straight (jump #2)
      new THREE.Vector3(142, 0, 62),    // Dune rollers
      new THREE.Vector3(168, 0, 134),   // Southeast hairpin wide outer
      new THREE.Vector3(98, 0, 174),    // South dry wash sweeper
      new THREE.Vector3(24, 0, 166),    // Final return bend
    ];

    this.trackCurve = new THREE.CatmullRomCurve3(controlPts, true, 'catmullrom', 0.45);
    this.trackLength = this.trackCurve.getLength();

    // Pre-sample 480 densely spaced spline frames for fast track carving + banking
    const sampleCount = 480;
    const up = new THREE.Vector3(0, 1, 0);
    for (let i = 0; i < sampleCount; i++) {
      const t = i / sampleCount;
      const p = this.trackCurve.getPointAt(t);
      const tan = this.trackCurve.getTangentAt(t);
      const tx = tan.x;
      const tz = tan.z;
      const tLen = Math.hypot(tx, tz) || 1;
      const ntx = tx / tLen;
      const ntz = tz / tLen;
      // Right vector = tan x up
      const rx = -ntz;
      const rz = ntx;

      // Signed curvature estimate for realistic banked corners
      const tPrev = (i - 3 + sampleCount) % sampleCount;
      const tNext = (i + 3) % sampleCount;
      const tanPrev = this.trackCurve.getTangentAt(tPrev / sampleCount);
      const tanNext = this.trackCurve.getTangentAt(tNext / sampleCount);
      const crossY = tanPrev.z * tanNext.x - tanPrev.x * tanNext.z;
      const bank = THREE.MathUtils.clamp(crossY * 0.65, -0.18, 0.18);

      // Desired track elevation profile: smooth dunes + 2 signature rally jump rollers
      let y = 1.6 + Math.sin(t * Math.PI * 2 * 2 + 0.4) * 2.2 + Math.cos(t * Math.PI * 2 * 3 - 0.6) * 1.4;
      // Flat start/finish pad around t = 0.08
      const startDist = this.wrapDist(t, 0.065);
      const startFlat = 1 - smoothstep(0.025, 0.075, startDist);
      y = THREE.MathUtils.lerp(y, 1.4, startFlat);

      // Signature tabletop jump #1 on north straight (around t = 0.13)
      const j1 = this.wrapDist(t, 0.135);
      if (j1 < 0.038) {
        const k = Math.cos((j1 / 0.038) * Math.PI * 0.5);
        y += k * k * 4.4;
      }

      // Signature rolling double jump #2 on east straight (around t = 0.55)
      const j2 = this.wrapDist(t, 0.54);
      if (j2 < 0.028) {
        const k = Math.cos((j2 / 0.028) * Math.PI * 0.5);
        y += k * k * 3.8;
      }
      const j3 = this.wrapDist(t, 0.595);
      if (j3 < 0.026) {
        const k = Math.cos((j3 / 0.026) * Math.PI * 0.5);
        y += k * k * 3.0;
      }

      // Elevated canyon ridge bend (around t = 0.36)
      const ridge = this.wrapDist(t, 0.36);
      if (ridge < 0.12) {
        const k = Math.cos((ridge / 0.12) * Math.PI * 0.5);
        y += k * k * 5.2;
      }

      // Keep track smoothly grounded with zero harsh kinks
      this.trackSamples.push({
        x: p.x,
        z: p.z,
        y,
        tx: ntx,
        tz: ntz,
        rx,
        rz,
        s: t * this.trackLength,
        bank,
      });
    }

    // 2. Bake exact heightfield grid, track distance field, and rock outcrop mask
    this.bakeHeightfield();

    // 3. Build 8 sequential checkpoints (0 = Start/Finish)
    const cpCount = 8;
    for (let i = 0; i < cpCount; i++) {
      // Place CP 0 just past start line near z = 62 (t = 0.05)
      const t = (0.045 + i / cpCount) % 1;
      const sample = this.getTrackSampleAtT(t);
      const y = this.getTerrainHeight(sample.x, sample.z);
      const pos = new THREE.Vector3(sample.x, y, sample.z);
      const tangent = new THREE.Vector3(sample.tx, 0, sample.tz).normalize();
      const right = new THREE.Vector3().crossVectors(tangent, up).normalize();
      this.checkpoints.push({
        index: i,
        position: pos,
        tangent,
        right,
        width: this.trackWidth + 2.5,
        yaw: Math.atan2(tangent.x, tangent.z),
      });
      this.minimapCheckpoints.push({ x: sample.x, z: sample.z });
    }

    // Minimap polyline
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < sampleCount; i += 4) {
      const s = this.trackSamples[i];
      this.minimapTrack.push({ x: s.x, z: s.z });
      if (s.x < minX) minX = s.x;
      if (s.x > maxX) maxX = s.x;
      if (s.z < minZ) minZ = s.z;
      if (s.z > maxZ) maxZ = s.z;
    }
    this.minimapBounds = {
      minX: minX - 24,
      maxX: maxX + 24,
      minZ: minZ - 24,
      maxZ: maxZ + 24,
    };

    // 4. Construct terrain mesh with explicit triangulation matching barycentric sampler
    this.terrainMesh = this.buildTerrainMesh(maxAnisotropy);
    this.group.add(this.terrainMesh);

    // 5. Outer desert skirt plane so horizon blends cleanly into distant fog
    this.buildHorizonSkirt();

    // 6. Scatter instanced natural props, track stakes, checkpoint arches, and distant mesas
    this.buildCheckpointArches();
    this.buildTrackStakes();
    this.buildInstancedProps();
    this.buildDistantMesas();
  }

  private wrapDist(a: number, b: number): number {
    const d = Math.abs(a - b);
    return Math.min(d, 1 - d);
  }

  public getTrackSampleAtT(t: number): TrackSample {
    const n = this.trackSamples.length;
    const f = (((t % 1) + 1) % 1) * n;
    const i0 = Math.floor(f) % n;
    const i1 = (i0 + 1) % n;
    const k = f - Math.floor(f);
    const a = this.trackSamples[i0];
    const b = this.trackSamples[i1];
    return {
      x: a.x + (b.x - a.x) * k,
      z: a.z + (b.z - a.z) * k,
      y: a.y + (b.y - a.y) * k,
      tx: a.tx + (b.tx - a.tx) * k,
      tz: a.tz + (b.tz - a.tz) * k,
      rx: a.rx + (b.rx - a.rx) * k,
      rz: a.rz + (b.rz - a.rz) * k,
      s: a.s + (b.s - a.s) * k,
      bank: a.bank + (b.bank - a.bank) * k,
    };
  }

  public findClosestTrackSample(x: number, z: number): { sample: TrackSample; dist: number; signedOffset: number; t: number } {
    let bestDistSq = Infinity;
    let bestIdx = 0;
    const n = this.trackSamples.length;
    // Coarse stride then refine
    for (let i = 0; i < n; i += 4) {
      const s = this.trackSamples[i];
      const dx = x - s.x;
      const dz = z - s.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestIdx = i;
      }
    }
    const refineCenter = bestIdx;
    for (let o = -5; o <= 5; o++) {
      const i = (refineCenter + o + n) % n;
      const s = this.trackSamples[i];
      const dx = x - s.x;
      const dz = z - s.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestIdx = i;
      }
    }
    const s = this.trackSamples[bestIdx];
    const signedOffset = (x - s.x) * s.rx + (z - s.z) * s.rz;
    return {
      sample: s,
      dist: Math.sqrt(bestDistSq),
      signedOffset,
      t: bestIdx / n,
    };
  }

  private bakeHeightfield(): void {
    const nSamples = this.trackSamples.length;

    for (let iz = 0; iz <= this.segments; iz++) {
      const wz = -this.halfSize + iz * this.cellSize;
      for (let ix = 0; ix <= this.segments; ix++) {
        const wx = -this.halfSize + ix * this.cellSize;
        const idx = iz * this.stride + ix;

        // Closest track point for carving + banking
        let bestD2 = Infinity;
        let bestIdx = 0;
        for (let i = 0; i < nSamples; i += 3) {
          const ts = this.trackSamples[i];
          const dx = wx - ts.x;
          const dz = wz - ts.z;
          const d2 = dx * dx + dz * dz;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestIdx = i;
          }
        }
        // Local refinement
        for (let o = -3; o <= 3; o++) {
          const i = (bestIdx + o + nSamples) % nSamples;
          const ts = this.trackSamples[i];
          const dx = wx - ts.x;
          const dz = wz - ts.z;
          const d2 = dx * dx + dz * dz;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestIdx = i;
          }
        }
        const closest = this.trackSamples[bestIdx];
        const dist = Math.sqrt(bestD2);
        const signedRight = (wx - closest.x) * closest.rx + (wz - closest.z) * closest.rz;
        this.trackDistField[idx] = dist;

        // Base wind-swept dune fBm terrain
        const duneMacro = fbm(wx * 0.008 + 13.7, wz * 0.008 - 5.2, 4);
        const duneRidge = ridgedNoise(wx * 0.014 - 4.1, wz * 0.011 + 8.3);
        const duneMicro = (noise2(wx * 0.045, wz * 0.045) - 0.5) * 1.1;
        let h = duneMacro * 14.0 + duneRidge * 6.5 + duneMicro - 2.0;

        // Natural sandstone mesa plateaus in open infield and outer edges
        const infieldRock = fbm(wx * 0.013 + 41.2, wz * 0.013 - 19.4, 3);
        const mesaBoost = smoothstep(0.62, 0.78, infieldRock) * smoothstep(22, 42, dist);
        const terracedMesa = Math.floor(mesaBoost * 3.5) / 3.5 * 14.0 + mesaBoost * 4.0;
        h += terracedMesa;

        // Natural canyon ridge rim surrounding the 640m playable desert (no boxy walls!)
        const edgeDist = Math.max(Math.abs(wx), Math.abs(wz));
        const rimFactor = smoothstep(225, 315, edgeDist);
        const rimNoise = fbm(wx * 0.018 + 3.1, wz * 0.018 + 7.7, 3);
        h += rimFactor * (18.0 + rimNoise * 32.0);

        // Compute banked track target height
        const bankClamp = THREE.MathUtils.clamp(signedRight, -11, 11);
        const trackTargetY = closest.y + bankClamp * Math.sin(closest.bank) * 1.0;

        // Blend track surface smoothly into desert dunes
        const halfRoad = this.trackWidth * 0.5;
        const blend = smoothstep(halfRoad - 0.8, halfRoad + 14.5, dist);
        // Subtle raised dirt berms just outside the racing line for visual readability
        const bermPeak = Math.exp(-Math.pow((dist - (halfRoad + 3.2)) / 3.1, 2));
        const bermHeight = bermPeak * 0.95;

        // Subtle washboard surface variation on the dirt itself so suspension works visibly
        const trackTexture = (noise2(wx * 0.19, wz * 0.19) - 0.5) * 0.16;

        let finalY = THREE.MathUtils.lerp(trackTargetY + trackTexture, h, blend) + bermHeight * smoothstep(halfRoad - 0.5, halfRoad + 1.5, dist);

        // Keep starting grid pad ultra-clean
        const startPadDist = Math.hypot(wx - 0, wz - 85);
        if (startPadDist < 22) {
          const padBlend = 1 - smoothstep(10, 22, startPadDist);
          finalY = THREE.MathUtils.lerp(finalY, 1.4, padBlend);
        }

        this.heights[idx] = finalY;
        this.rockMask[idx] = Math.max(mesaBoost, rimFactor * 0.85);
      }
    }
  }

  /**
   * Exact barycentric triangle interpolation matching the rendered terrain BufferGeometry
   * index layout so tires NEVER sink or float even on steep banked dunes.
   */
  public getTerrainHeight(x: number, z: number): number {
    const fx = (x + this.halfSize) / this.cellSize;
    const fz = (z + this.halfSize) / this.cellSize;

    const ix = Math.max(0, Math.min(this.segments - 1, Math.floor(fx)));
    const iz = Math.max(0, Math.min(this.segments - 1, Math.floor(fz)));

    const tx = Math.max(0, Math.min(1, fx - ix));
    const tz = Math.max(0, Math.min(1, fz - iz));

    const h00 = this.heights[iz * this.stride + ix];
    const h10 = this.heights[iz * this.stride + ix + 1];
    const h01 = this.heights[(iz + 1) * this.stride + ix];
    const h11 = this.heights[(iz + 1) * this.stride + ix + 1];

    // Diagonal splits from (1,0) to (0,1): triangle A = (0,0)-(0,1)-(1,0), B = (1,0)-(0,1)-(1,1)
    if (tx + tz <= 1) {
      return h00 + (h10 - h00) * tx + (h01 - h00) * tz;
    } else {
      return h11 + (h01 - h11) * (1 - tx) + (h10 - h11) * (1 - tz);
    }
  }

  public getTerrainNormal(x: number, z: number, out = new THREE.Vector3()): THREE.Vector3 {
    const eps = 0.55;
    const hL = this.getTerrainHeight(x - eps, z);
    const hR = this.getTerrainHeight(x + eps, z);
    const hD = this.getTerrainHeight(x, z - eps);
    const hU = this.getTerrainHeight(x, z + eps);
    return out.set(hL - hR, 2 * eps, hD - hU).normalize();
  }

  public getTrackDistance(x: number, z: number): number {
    const fx = (x + this.halfSize) / this.cellSize;
    const fz = (z + this.halfSize) / this.cellSize;
    const ix = Math.max(0, Math.min(this.segments - 1, Math.floor(fx)));
    const iz = Math.max(0, Math.min(this.segments - 1, Math.floor(fz)));
    const tx = Math.max(0, Math.min(1, fx - ix));
    const tz = Math.max(0, Math.min(1, fz - iz));
    const d00 = this.trackDistField[iz * this.stride + ix];
    const d10 = this.trackDistField[iz * this.stride + ix + 1];
    const d01 = this.trackDistField[(iz + 1) * this.stride + ix];
    const d11 = this.trackDistField[(iz + 1) * this.stride + ix + 1];
    return (d00 * (1 - tx) + d10 * tx) * (1 - tz) + (d01 * (1 - tx) + d11 * tx) * tz;
  }

  public getSurfaceType(x: number, z: number): SurfaceType {
    const td = this.getTrackDistance(x, z);
    if (td <= this.trackWidth * 0.52) return SurfaceType.Dirt;
    const n = this.getTerrainNormal(x, z, _tmpNormal);
    if (n.y < 0.84) return SurfaceType.Rock;
    const fx = (x + this.halfSize) / this.cellSize;
    const fz = (z + this.halfSize) / this.cellSize;
    const ix = Math.max(0, Math.min(this.segments, Math.round(fx)));
    const iz = Math.max(0, Math.min(this.segments, Math.round(fz)));
    if (this.rockMask[iz * this.stride + ix] > 0.45) return SurfaceType.Rock;
    return SurfaceType.Sand;
  }

  private createDesertTextures(maxAnisotropy: number) {
    const size = 512;
    const albedoCanvas = document.createElement('canvas');
    albedoCanvas.width = size;
    albedoCanvas.height = size;
    const aCtx = albedoCanvas.getContext('2d')!;

    const roughCanvas = document.createElement('canvas');
    roughCanvas.width = size;
    roughCanvas.height = size;
    const rCtx = roughCanvas.getContext('2d')!;

    const normCanvas = document.createElement('canvas');
    normCanvas.width = size;
    normCanvas.height = size;
    const nCtx = normCanvas.getContext('2d')!;

    const aImg = aCtx.createImageData(size, size);
    const rImg = rCtx.createImageData(size, size);
    const nImg = nCtx.createImageData(size, size);
    const hBuf = new Float32Array(size * size);

    const rng = mulberry32(42);
    for (let y = 0; y < size; y++) {
      const v = (y / size) * Math.PI * 2;
      for (let x = 0; x < size; x++) {
        const u = (x / size) * Math.PI * 2;
        // Tileable wind-blown sand ripples + fine grit
        const ripple1 = Math.sin(u * 10 + Math.sin(v * 3) * 1.4 + Math.cos(u * 2 + v * 4) * 0.6);
        const ripple2 = Math.sin(u * 20 - v * 2 + Math.sin(v * 6) * 0.7) * 0.35;
        const grit = (rng() - 0.5) * 0.42;
        const pebble = rng() > 0.992 ? 0.55 : 0;

        const h = ripple1 * 0.35 + ripple2 * 0.25 + grit * 0.2 + pebble * 0.5;
        hBuf[y * size + x] = h;

        const shade = Math.max(0, Math.min(255, Math.round(218 + ripple1 * 16 + ripple2 * 8 + grit * 22 - pebble * 30)));
        const idx = (y * size + x) * 4;
        // Warm neutral grayscale base so vertex colors drive sand/dirt/rock palette
        aImg.data[idx] = shade;
        aImg.data[idx + 1] = Math.round(shade * 0.97);
        aImg.data[idx + 2] = Math.round(shade * 0.93);
        aImg.data[idx + 3] = 255;

        // Subtle roughness shimmer (sand grains glint faintly in sunset light)
        const rough = Math.max(150, Math.min(250, Math.round(212 - ripple1 * 14 - (pebble > 0 ? 40 : 0) + grit * 18)));
        rImg.data[idx] = rough;
        rImg.data[idx + 1] = rough;
        rImg.data[idx + 2] = rough;
        rImg.data[idx + 3] = 255;
      }
    }

    // Derive tangent-space normal map from seamless height buffer
    const strength = 2.6;
    for (let y = 0; y < size; y++) {
      const ym = (y - 1 + size) % size;
      const yp = (y + 1) % size;
      for (let x = 0; x < size; x++) {
        const xm = (x - 1 + size) % size;
        const xp = (x + 1) % size;
        const dx = (hBuf[y * size + xp] - hBuf[y * size + xm]) * strength;
        const dy = (hBuf[yp * size + x] - hBuf[ym * size + x]) * strength;
        const len = Math.hypot(dx, dy, 1);
        const idx = (y * size + x) * 4;
        nImg.data[idx] = Math.round(((-dx / len) * 0.5 + 0.5) * 255);
        nImg.data[idx + 1] = Math.round(((-dy / len) * 0.5 + 0.5) * 255);
        nImg.data[idx + 2] = Math.round(((1 / len) * 0.5 + 0.5) * 255);
        nImg.data[idx + 3] = 255;
      }
    }

    aCtx.putImageData(aImg, 0, 0);
    rCtx.putImageData(rImg, 0, 0);
    nCtx.putImageData(nImg, 0, 0);

    const albedoMap = new THREE.CanvasTexture(albedoCanvas);
    albedoMap.colorSpace = THREE.SRGBColorSpace;
    albedoMap.wrapS = albedoMap.wrapT = THREE.RepeatWrapping;
    albedoMap.repeat.set(48, 48);
    albedoMap.anisotropy = maxAnisotropy;

    const normalMap = new THREE.CanvasTexture(normCanvas);
    normalMap.wrapS = normalMap.wrapT = THREE.RepeatWrapping;
    normalMap.repeat.set(48, 48);
    normalMap.anisotropy = maxAnisotropy;

    const roughnessMap = new THREE.CanvasTexture(roughCanvas);
    roughnessMap.wrapS = roughnessMap.wrapT = THREE.RepeatWrapping;
    roughnessMap.repeat.set(48, 48);
    roughnessMap.anisotropy = maxAnisotropy;

    this.disposables.push(albedoMap, normalMap, roughnessMap);
    return { albedoMap, normalMap, roughnessMap };
  }

  private buildTerrainMesh(maxAnisotropy: number): THREE.Mesh {
    const vCount = this.stride * this.stride;
    const positions = new Float32Array(vCount * 3);
    const uvs = new Float32Array(vCount * 2);
    const colors = new Float32Array(vCount * 3);

    const cSand = new THREE.Color('#D9A86A');
    const cSandCrest = new THREE.Color('#E5BC84');
    const cDirt = new THREE.Color('#8A5437');
    const cDirtEdge = new THREE.Color('#A96F48');
    const cRock = new THREE.Color('#5E483C');
    const cRockDark = new THREE.Color('#47362D');
    const cScratch = new THREE.Color();

    for (let iz = 0; iz <= this.segments; iz++) {
      const wz = -this.halfSize + iz * this.cellSize;
      for (let ix = 0; ix <= this.segments; ix++) {
        const wx = -this.halfSize + ix * this.cellSize;
        const idx = iz * this.stride + ix;
        const y = this.heights[idx];

        positions[idx * 3] = wx;
        positions[idx * 3 + 1] = y;
        positions[idx * 3 + 2] = wz;

        uvs[idx * 2] = ix / this.segments;
        uvs[idx * 2 + 1] = iz / this.segments;
      }
    }

    // Explicit triangle indices matching getTerrainHeight diagonal split (1,0)-(0,1)
    const triIndices = new Uint32Array(this.segments * this.segments * 6);
    let ptr = 0;
    for (let iz = 0; iz < this.segments; iz++) {
      for (let ix = 0; ix < this.segments; ix++) {
        const a = iz * this.stride + ix;
        const b = a + 1;
        const c = (iz + 1) * this.stride + ix;
        const d = c + 1;
        // Triangle A: (0,0), (0,1), (1,0) -> CCW when viewed from +Y
        triIndices[ptr++] = a;
        triIndices[ptr++] = c;
        triIndices[ptr++] = b;
        // Triangle B: (1,0), (0,1), (1,1)
        triIndices[ptr++] = b;
        triIndices[ptr++] = c;
        triIndices[ptr++] = d;
      }
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setIndex(new THREE.BufferAttribute(triIndices, 1));
    geometry.computeVertexNormals();

    // Blend vertex colors by track distance, slope, altitude, and rock mask
    const normals = geometry.attributes.normal;
    const halfRoad = this.trackWidth * 0.5;
    for (let iz = 0; iz <= this.segments; iz++) {
      const wz = -this.halfSize + iz * this.cellSize;
      for (let ix = 0; ix <= this.segments; ix++) {
        const wx = -this.halfSize + ix * this.cellSize;
        const idx = iz * this.stride + ix;
        const y = this.heights[idx];
        const td = this.trackDistField[idx];
        const ny = normals.getY(idx);
        const rm = this.rockMask[idx];

        // Sand base modulated by elevation & noise
        const sandMix = smoothstep(2.0, 12.0, y);
        cScratch.copy(cSand).lerp(cSandCrest, sandMix * 0.55);

        // Rock outcrops on steep slopes or mesas (with subtle horizontal sandstone strata bands)
        const slopeRock = smoothstep(0.90, 0.72, ny);
        const rockAmount = Math.max(slopeRock, smoothstep(0.28, 0.65, rm));
        if (rockAmount > 0) {
          const strata = Math.sin(y * 1.35 + fbm(wx * 0.04, wz * 0.04, 2) * 3.0) * 0.5 + 0.5;
          const rockCol = cRock.clone().lerp(cRockDark, strata * 0.7);
          cScratch.lerp(rockCol, Math.min(1, rockAmount));
        }

        // Track surface: compacted reddish-brown rally dirt with subtle dual tire-rut darkening
        const dirtAmount = 1 - smoothstep(halfRoad - 1.2, halfRoad + 3.2, td);
        if (dirtAmount > 0) {
          const rutFactor = smoothstep(0.3, 0.85, Math.abs(Math.sin(td * 0.9)));
          const edgeBlend = smoothstep(halfRoad - 2.6, halfRoad + 0.8, td);
          const trackCol = cDirt.clone().lerp(cDirtEdge, edgeBlend * 0.65);
          trackCol.multiplyScalar(0.94 + rutFactor * 0.08);
          cScratch.lerp(trackCol, dirtAmount);
        }

        // Micro organic variation
        const nVar = (noise2(wx * 0.08, wz * 0.08) - 0.5) * 0.06;
        colors[idx * 3] = Math.max(0, Math.min(1, cScratch.r + nVar));
        colors[idx * 3 + 1] = Math.max(0, Math.min(1, cScratch.g + nVar));
        colors[idx * 3 + 2] = Math.max(0, Math.min(1, cScratch.b + nVar * 0.8));
      }
    }

    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    const { albedoMap, normalMap, roughnessMap } = this.createDesertTextures(maxAnisotropy);
    const material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      map: albedoMap,
      normalMap,
      normalScale: new THREE.Vector2(0.85, 0.85),
      roughnessMap,
      roughness: 0.94,
      metalness: 0.02,
    });

    const mesh = new THREE.Mesh(geometry, material);
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    this.disposables.push(geometry, material);
    return mesh;
  }

  private buildHorizonSkirt(): void {
    const geo = new THREE.RingGeometry(295, 1100, 64, 1);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshStandardMaterial({
      color: '#C79258',
      roughness: 0.98,
      metalness: 0.0,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.y = 6.5;
    mesh.receiveShadow = false;
    this.group.add(mesh);
    this.disposables.push(geo, mat);
  }

  private createBannerTexture(label: string, sublabel: string, isStartFinish: boolean): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 128;
    const ctx = canvas.getContext('2d')!;

    if (isStartFinish) {
      // Classic Baja motorsport checkerboard + crimson stripe
      ctx.fillStyle = '#F4EDE0';
      ctx.fillRect(0, 0, 512, 128);
      const sq = 16;
      for (let r = 0; r < 2; r++) {
        for (let c = 0; c < 32; c++) {
          if ((r + c) % 2 === 0) {
            ctx.fillStyle = '#1C1D21';
            ctx.fillRect(c * sq, r * sq, sq, sq);
            ctx.fillRect(c * sq, 128 - (r + 1) * sq, sq, sq);
          }
        }
      }
      ctx.fillStyle = '#B91C1C';
      ctx.fillRect(0, 34, 512, 60);
      ctx.fillStyle = '#F4EDE0';
      ctx.font = '700 38px "Chakra Petch", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, 256, 65);
    } else {
      ctx.fillStyle = '#202226';
      ctx.fillRect(0, 0, 512, 128);
      ctx.fillStyle = '#D4A037';
      ctx.fillRect(0, 0, 512, 10);
      ctx.fillRect(0, 118, 512, 10);
      ctx.fillStyle = '#F4EDE0';
      ctx.font = '700 40px "Chakra Petch", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, 256, 54);
      ctx.fillStyle = '#F59E0B';
      ctx.font = '600 20px "JetBrains Mono", monospace';
      ctx.fillText(sublabel, 256, 94);
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    this.disposables.push(tex);
    return tex;
  }

  private buildCheckpointArches(): void {
    const steelMat = new THREE.MeshStandardMaterial({
      color: '#2E3136',
      roughness: 0.55,
      metalness: 0.75,
    });
    const woodMat = new THREE.MeshStandardMaterial({
      color: '#6E4C32',
      roughness: 0.9,
      metalness: 0.05,
    });
    const crimsonAccent = new THREE.MeshStandardMaterial({
      color: '#B91C1C',
      roughness: 0.45,
      metalness: 0.25,
    });
    const pillarGeo = new THREE.CylinderGeometry(0.28, 0.34, 8.6, 8);
    const trussGeo = new THREE.BoxGeometry(1, 0.55, 0.55);
    const braceGeo = new THREE.BoxGeometry(0.18, 3.2, 0.18);
    const bannerGeo = new THREE.PlaneGeometry(1, 1.8);
    const poleGeo = new THREE.CylinderGeometry(0.06, 0.07, 3.6, 6);
    const flagGeo = new THREE.PlaneGeometry(2.2, 1.1, 8, 2);
    flagGeo.translate(1.1, 0, 0);

    this.disposables.push(steelMat, woodMat, crimsonAccent, pillarGeo, trussGeo, braceGeo, bannerGeo, poleGeo, flagGeo);

    for (const cp of this.checkpoints) {
      const arch = new THREE.Group();
      const isSF = cp.index === 0;
      const halfSpan = cp.width * 0.5;
      arch.position.set(cp.position.x, cp.position.y, cp.position.z);
      arch.rotation.y = cp.yaw;

      // Ground both pillars at actual terrain height so neither floats on banked slopes
      const leftWorldX = cp.position.x - cp.right.x * halfSpan;
      const leftWorldZ = cp.position.z - cp.right.z * halfSpan;
      const rightWorldX = cp.position.x + cp.right.x * halfSpan;
      const rightWorldZ = cp.position.z + cp.right.z * halfSpan;
      const leftBase = this.getTerrainHeight(leftWorldX, leftWorldZ) - cp.position.y;
      const rightBase = this.getTerrainHeight(rightWorldX, rightWorldZ) - cp.position.y;
      const archTopY = Math.max(leftBase, rightBase) + 7.2;

      const matPillar = isSF ? steelMat : woodMat;

      const leftPillar = new THREE.Mesh(pillarGeo, matPillar);
      leftPillar.scale.y = (archTopY - leftBase + 1.2) / 8.6;
      leftPillar.position.set(-halfSpan, leftBase + (archTopY - leftBase + 1.2) * 0.5 - 0.8, 0);
      leftPillar.castShadow = true;
      leftPillar.receiveShadow = true;
      arch.add(leftPillar);

      const rightPillar = new THREE.Mesh(pillarGeo, matPillar);
      rightPillar.scale.y = (archTopY - rightBase + 1.2) / 8.6;
      rightPillar.position.set(halfSpan, rightBase + (archTopY - rightBase + 1.2) * 0.5 - 0.8, 0);
      rightPillar.castShadow = true;
      rightPillar.receiveShadow = true;
      arch.add(rightPillar);

      // Diagonal gusset braces
      const braceL = new THREE.Mesh(braceGeo, isSF ? crimsonAccent : steelMat);
      braceL.position.set(-halfSpan + 0.9, archTopY - 1.1, 0);
      braceL.rotation.z = Math.PI * 0.25;
      arch.add(braceL);
      const braceR = new THREE.Mesh(braceGeo, isSF ? crimsonAccent : steelMat);
      braceR.position.set(halfSpan - 0.9, archTopY - 1.1, 0);
      braceR.rotation.z = -Math.PI * 0.25;
      arch.add(braceR);

      // Overhead crossbar
      const bar = new THREE.Mesh(trussGeo, steelMat);
      bar.scale.x = cp.width + 1.8;
      bar.position.set(0, archTopY, 0);
      bar.castShadow = true;
      arch.add(bar);

      // Double-sided banner
      const bannerTex = this.createBannerTexture(
        isSF ? 'START / FINISH' : `CHECKPOINT ${cp.index}`,
        isSF ? 'BAJA HORIZON LOOP' : `SECTOR ${cp.index} OF ${this.checkpoints.length - 1}`,
        isSF
      );
      const bannerMat = new THREE.MeshStandardMaterial({
        map: bannerTex,
        roughness: 0.6,
        metalness: 0.05,
        side: THREE.DoubleSide,
      });
      this.disposables.push(bannerMat);
      const banner = new THREE.Mesh(bannerGeo, bannerMat);
      banner.scale.x = cp.width - 1.6;
      banner.position.set(0, archTopY - 0.3, 0.34);
      arch.add(banner);
      const bannerBack = new THREE.Mesh(bannerGeo, bannerMat);
      bannerBack.scale.x = cp.width - 1.6;
      bannerBack.position.set(0, archTopY - 0.3, -0.34);
      bannerBack.rotation.y = Math.PI;
      arch.add(bannerBack);

      // Fluttering wind-animated flags atop each pillar
      const uTime = { value: 0 };
      this.flagUniforms.push({ uTime });
      const flagMat = new THREE.ShaderMaterial({
        uniforms: {
          uTime,
          uColor: { value: new THREE.Color(isSF ? '#B91C1C' : '#F59E0B') },
          uStripe: { value: new THREE.Color('#F4EDE0') },
          uPhase: { value: cp.index * 1.1 },
        },
        side: THREE.DoubleSide,
        vertexShader: `
          uniform float uTime;
          uniform float uPhase;
          varying vec2 vUv;
          void main() {
            vUv = uv;
            vec3 p = position;
            float wave = sin(p.x * 3.8 - uTime * 8.5 + uPhase) * 0.18 * vUv.x
                       + sin(p.x * 7.2 - uTime * 12.0 + uPhase * 2.0) * 0.06 * vUv.x;
            p.z += wave;
            p.y -= vUv.x * 0.08;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
          }
        `,
        fragmentShader: `
          uniform vec3 uColor;
          uniform vec3 uStripe;
          varying vec2 vUv;
          void main() {
            float band = step(0.38, vUv.y) * step(vUv.y, 0.62);
            vec3 col = mix(uColor, uStripe, band * 0.9);
            gl_FragColor = vec4(col, 1.0);
          }
        `,
      });
      this.disposables.push(flagMat);

      for (const side of [-1, 1]) {
        const pole = new THREE.Mesh(poleGeo, steelMat);
        pole.position.set(side * halfSpan, archTopY + 1.8, 0);
        arch.add(pole);
        const flag = new THREE.Mesh(flagGeo, flagMat);
        flag.position.set(side * halfSpan, archTopY + 2.8, 0);
        arch.add(flag);
      }

      // Checkered painted line decal across the dirt road on Start/Finish
      if (isSF) {
        const lineCanvas = document.createElement('canvas');
        lineCanvas.width = 256;
        lineCanvas.height = 32;
        const lctx = lineCanvas.getContext('2d')!;
        for (let r = 0; r < 2; r++) {
          for (let c = 0; c < 16; c++) {
            lctx.fillStyle = (r + c) % 2 === 0 ? '#F4EDE0' : '#26201D';
            lctx.fillRect(c * 16, r * 16, 16, 16);
          }
        }
        const lineTex = new THREE.CanvasTexture(lineCanvas);
        lineTex.colorSpace = THREE.SRGBColorSpace;
        const lineGeo = new THREE.PlaneGeometry(this.trackWidth - 1, 2.2);
        lineGeo.rotateX(-Math.PI / 2);
        const lineMat = new THREE.MeshStandardMaterial({
          map: lineTex,
          roughness: 0.9,
          transparent: true,
          opacity: 0.85,
          polygonOffset: true,
          polygonOffsetFactor: -2,
          polygonOffsetUnits: -2,
        });
        const lineMesh = new THREE.Mesh(lineGeo, lineMat);
        lineMesh.position.y = 0.08;
        arch.add(lineMesh);
        this.disposables.push(lineTex, lineGeo, lineMat);
      }

      this.group.add(arch);
    }
  }

  private buildTrackStakes(): void {
    const postGeo = new THREE.CylinderGeometry(0.08, 0.09, 1.5, 6);
    postGeo.translate(0, 0.75, 0);
    const postMat = new THREE.MeshStandardMaterial({ color: '#E8DFCF', roughness: 0.75, metalness: 0.1 });

    const capGeo = new THREE.BoxGeometry(0.24, 0.34, 0.08);
    capGeo.translate(0, 1.32, 0);
    const capMat = new THREE.MeshStandardMaterial({
      color: '#D9381E',
      emissive: '#6E1406',
      emissiveIntensity: 0.35,
      roughness: 0.35,
      metalness: 0.2,
    });

    const positions: Array<{ x: number; y: number; z: number; yaw: number }> = [];
    const stride = 8; // every ~24m around the circuit
    for (let i = 0; i < this.trackSamples.length; i += stride) {
      const s = this.trackSamples[i];
      const offset = this.trackWidth * 0.5 + 1.65;
      // Outer markers on both sides, slightly denser on sharper bends
      for (const side of [-1, 1]) {
        const px = s.x + s.rx * side * offset;
        const pz = s.z + s.rz * side * offset;
        const py = this.getTerrainHeight(px, pz) - 0.15;
        positions.push({ x: px, y: py, z: pz, yaw: Math.atan2(s.tx, s.tz) });
      }
    }

    const postInst = new THREE.InstancedMesh(postGeo, postMat, positions.length);
    const capInst = new THREE.InstancedMesh(capGeo, capMat, positions.length);
    const dummy = new THREE.Object3D();
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i];
      dummy.position.set(p.x, p.y, p.z);
      dummy.rotation.set(0, p.yaw, 0);
      dummy.scale.setScalar(1);
      dummy.updateMatrix();
      postInst.setMatrixAt(i, dummy.matrix);
      capInst.setMatrixAt(i, dummy.matrix);
    }
    postInst.instanceMatrix.needsUpdate = true;
    capInst.instanceMatrix.needsUpdate = true;
    postInst.computeBoundingSphere();
    capInst.computeBoundingSphere();
    postInst.castShadow = true;
    this.group.add(postInst, capInst);
    this.disposables.push(postGeo, postMat, capGeo, capMat);
  }

  private buildInstancedProps(): void {
    const rng = mulberry32(2026);
    const dummy = new THREE.Object3D();
    const color = new THREE.Color();

    // A) Weathered sandstone boulders (displaced dodecahedron for faceted desert rock silhouette)
    const rockGeo = new THREE.DodecahedronGeometry(1.0, 1);
    const rp = rockGeo.attributes.position;
    for (let i = 0; i < rp.count; i++) {
      const vx = rp.getX(i);
      const vy = rp.getY(i);
      const vz = rp.getZ(i);
      const n = 0.78 + noise2(vx * 2.1 + 3.4, vz * 2.1 - vy * 1.3) * 0.42;
      rp.setXYZ(i, vx * n, vy * (n * 0.72), vz * n);
    }
    rockGeo.computeVertexNormals();
    const rockMat = new THREE.MeshStandardMaterial({
      color: '#FFFFFF',
      roughness: 0.92,
      metalness: 0.03,
      flatShading: true,
    });
    const rockCount = 240;
    const rockInst = new THREE.InstancedMesh(rockGeo, rockMat, rockCount);
    let placed = 0;
    for (let attempt = 0; attempt < 1800 && placed < rockCount; attempt++) {
      const x = (rng() * 2 - 1) * 285;
      const z = (rng() * 2 - 1) * 285;
      const td = this.getTrackDistance(x, z);
      if (td < this.trackWidth * 0.7 + 4.5) continue;
      const y = this.getTerrainHeight(x, z);
      const s = 0.7 + Math.pow(rng(), 1.8) * 4.2;
      dummy.position.set(x, y + s * 0.16, z);
      dummy.rotation.set(rng() * 0.4, rng() * Math.PI * 2, rng() * 0.4);
      dummy.scale.set(s * (0.8 + rng() * 0.5), s * (0.55 + rng() * 0.55), s * (0.8 + rng() * 0.5));
      dummy.updateMatrix();
      rockInst.setMatrixAt(placed, dummy.matrix);
      const shade = 0.8 + rng() * 0.35;
      color.setRGB(0.45 * shade, 0.33 * shade, 0.25 * shade);
      rockInst.setColorAt(placed, color);
      placed++;
    }
    rockInst.count = placed;
    rockInst.instanceMatrix.needsUpdate = true;
    if (rockInst.instanceColor) rockInst.instanceColor.needsUpdate = true;
    rockInst.computeBoundingSphere();
    rockInst.castShadow = true;
    rockInst.receiveShadow = true;
    this.group.add(rockInst);
    this.disposables.push(rockGeo, rockMat);

    // B) Dry desert scrub brush (flattened clustered tufts)
    const scrubGeo = new THREE.IcosahedronGeometry(0.65, 0);
    scrubGeo.scale(1.35, 0.65, 1.25);
    scrubGeo.translate(0, 0.32, 0);
    const scrubMat = new THREE.MeshStandardMaterial({
      color: '#FFFFFF',
      roughness: 0.96,
      metalness: 0.0,
      flatShading: true,
    });
    const scrubCount = 340;
    const scrubInst = new THREE.InstancedMesh(scrubGeo, scrubMat, scrubCount);
    placed = 0;
    for (let attempt = 0; attempt < 2200 && placed < scrubCount; attempt++) {
      const x = (rng() * 2 - 1) * 265;
      const z = (rng() * 2 - 1) * 265;
      const td = this.getTrackDistance(x, z);
      if (td < this.trackWidth * 0.58 + 1.8) continue;
      const n = this.getTerrainNormal(x, z, _tmpNormal);
      if (n.y < 0.82) continue;
      const y = this.getTerrainHeight(x, z);
      const s = 0.65 + rng() * 1.1;
      dummy.position.set(x, y - 0.08, z);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.set(s * (0.8 + rng() * 0.45), s * (0.65 + rng() * 0.5), s * (0.8 + rng() * 0.45));
      dummy.updateMatrix();
      scrubInst.setMatrixAt(placed, dummy.matrix);
      const v = 0.78 + rng() * 0.38;
      color.setRGB(0.36 * v, 0.37 * v, 0.21 * v);
      scrubInst.setColorAt(placed, color);
      placed++;
    }
    scrubInst.count = placed;
    scrubInst.instanceMatrix.needsUpdate = true;
    if (scrubInst.instanceColor) scrubInst.instanceColor.needsUpdate = true;
    scrubInst.computeBoundingSphere();
    scrubInst.castShadow = false;
    scrubInst.receiveShadow = true;
    this.group.add(scrubInst);
    this.disposables.push(scrubGeo, scrubMat);

    // C) Joshua-tree-style desert silhouettes (trunk + two outstretched arms + spiky olive crown)
    const trunkGeo = new THREE.CylinderGeometry(0.14, 0.26, 4.2, 6);
    trunkGeo.translate(0, 2.1, 0);
    const armGeo = new THREE.CylinderGeometry(0.09, 0.14, 1.8, 5);
    armGeo.translate(0, 0.9, 0);
    armGeo.rotateZ(0.85);
    armGeo.translate(0, 2.2, 0);
    const arm2Geo = new THREE.CylinderGeometry(0.08, 0.13, 1.6, 5);
    arm2Geo.translate(0, 0.8, 0);
    arm2Geo.rotateZ(-0.75);
    arm2Geo.rotateY(0.9);
    arm2Geo.translate(0, 2.75, 0);

    const trunkMat = new THREE.MeshStandardMaterial({ color: '#4A392B', roughness: 0.96, metalness: 0.0 });
    const crownGeo = new THREE.DodecahedronGeometry(0.75, 0);
    crownGeo.scale(1.0, 0.65, 1.0);
    const crownMat = new THREE.MeshStandardMaterial({ color: '#4D5A31', roughness: 0.92, metalness: 0.0, flatShading: true });

    const treeCount = 78;
    const tInst = new THREE.InstancedMesh(trunkGeo, trunkMat, treeCount);
    const a1Inst = new THREE.InstancedMesh(armGeo, trunkMat, treeCount);
    const a2Inst = new THREE.InstancedMesh(arm2Geo, trunkMat, treeCount);
    const cTopInst = new THREE.InstancedMesh(crownGeo, crownMat, treeCount * 3);

    placed = 0;
    for (let attempt = 0; attempt < 1500 && placed < treeCount; attempt++) {
      const x = (rng() * 2 - 1) * 260;
      const z = (rng() * 2 - 1) * 260;
      const td = this.getTrackDistance(x, z);
      if (td < this.trackWidth * 0.72 + 5.5) continue;
      const n = this.getTerrainNormal(x, z, _tmpNormal);
      if (n.y < 0.86) continue;
      const y = this.getTerrainHeight(x, z);
      const s = 0.75 + rng() * 0.85;
      const yaw = rng() * Math.PI * 2;
      dummy.position.set(x, y - 0.15, z);
      dummy.rotation.set((rng() - 0.5) * 0.08, yaw, (rng() - 0.5) * 0.08);
      dummy.scale.setScalar(s);
      dummy.updateMatrix();
      tInst.setMatrixAt(placed, dummy.matrix);
      a1Inst.setMatrixAt(placed, dummy.matrix);
      a2Inst.setMatrixAt(placed, dummy.matrix);

      // Crown puffs anchored to trunk top and two arm tips in local space
      const localTips = [
        new THREE.Vector3(0, 4.3, 0),
        new THREE.Vector3(-1.35, 3.35, 0),
        new THREE.Vector3(0.68, 3.85, -0.82),
      ];
      const baseMat = dummy.matrix.clone();
      for (let k = 0; k < 3; k++) {
        const tip = localTips[k].applyMatrix4(baseMat);
        dummy.position.copy(tip);
        dummy.rotation.set(rng() * 0.6, rng() * Math.PI, rng() * 0.6);
        dummy.scale.setScalar(s * (k === 0 ? 1.0 : 0.78));
        dummy.updateMatrix();
        cTopInst.setMatrixAt(placed * 3 + k, dummy.matrix);
      }
      placed++;
    }
    tInst.count = a1Inst.count = a2Inst.count = placed;
    cTopInst.count = placed * 3;
    tInst.instanceMatrix.needsUpdate = true;
    a1Inst.instanceMatrix.needsUpdate = true;
    a2Inst.instanceMatrix.needsUpdate = true;
    cTopInst.instanceMatrix.needsUpdate = true;
    tInst.computeBoundingSphere();
    a1Inst.computeBoundingSphere();
    a2Inst.computeBoundingSphere();
    cTopInst.computeBoundingSphere();
    tInst.castShadow = true;
    cTopInst.castShadow = true;
    this.group.add(tInst, a1Inst, a2Inst, cTopInst);
    this.disposables.push(trunkGeo, armGeo, arm2Geo, trunkMat, crownGeo, crownMat);
  }

  private buildDistantMesas(): void {
    const rng = mulberry32(909);
    // Flat-topped canyon monoliths ringing the horizon for epic desert scale
    const mesaGeo = new THREE.CylinderGeometry(0.62, 1.0, 1.0, 7, 2);
    const mp = mesaGeo.attributes.position;
    for (let i = 0; i < mp.count; i++) {
      const x = mp.getX(i);
      const y = mp.getY(i);
      const z = mp.getZ(i);
      const ang = Math.atan2(z, x);
      const jag = 0.8 + Math.sin(ang * 3 + y * 4) * 0.14 + Math.cos(ang * 5) * 0.08;
      mp.setXYZ(i, x * jag, y, z * jag);
    }
    mesaGeo.translate(0, 0.5, 0);
    mesaGeo.computeVertexNormals();

    const mesaMat = new THREE.MeshStandardMaterial({
      color: '#FFFFFF',
      roughness: 0.95,
      metalness: 0.0,
      flatShading: true,
    });
    const mesaCount = 26;
    const inst = new THREE.InstancedMesh(mesaGeo, mesaMat, mesaCount);
    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    for (let i = 0; i < mesaCount; i++) {
      const ang = (i / mesaCount) * Math.PI * 2 + (rng() - 0.5) * 0.18;
      const dist = 340 + rng() * 190;
      const rx = 38 + rng() * 72;
      const ry = 36 + rng() * 68;
      const rz = 32 + rng() * 56;
      dummy.position.set(Math.cos(ang) * dist, -4, Math.sin(ang) * dist);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.set(rx, ry, rz);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
      const tint = 0.82 + rng() * 0.25;
      color.setRGB(0.54 * tint, 0.36 * tint, 0.25 * tint);
      inst.setColorAt(i, color);
    }
    inst.instanceMatrix.needsUpdate = true;
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
    inst.computeBoundingSphere();
    this.group.add(inst);
    this.disposables.push(mesaGeo, mesaMat);
  }

  public update(elapsedTime: number): void {
    for (let i = 0; i < this.flagUniforms.length; i++) {
      this.flagUniforms[i].uTime.value = elapsedTime;
    }
  }

  public dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}

const _tmpNormal = new THREE.Vector3();
