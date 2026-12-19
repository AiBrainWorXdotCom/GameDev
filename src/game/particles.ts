import * as THREE from 'three';
import { TrophyTruckPhysics } from './physics';
import { DesertTerrain, SURFACE_PROPS } from './terrain';

interface DustParticle {
  active: boolean;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  life: number;
  sizeStart: number;
  sizeEnd: number;
  rot: number;
  rotSpeed: number;
  color: THREE.Color;
}

const MAX_DUST = 420;
const MAX_AMBIENT_MOTES = 160;
const TRACK_SEGMENTS_PER_WHEEL = 90;

export class DesertParticleSystem {
  public readonly group = new THREE.Group();
  private readonly dustMesh: THREE.InstancedMesh;
  private readonly particles: DustParticle[] = [];
  private cursor = 0;

  // Ambient blowing desert dust motes for living sunlit atmosphere
  private readonly ambientMesh: THREE.InstancedMesh;
  private readonly ambientData: Array<{ x: number; y: number; z: number; s: number; spd: number; phase: number }> = [];

  // Fading tire-track ribbons (4 wheels)
  private readonly trackGeo: THREE.BufferGeometry;
  private readonly trackMesh: THREE.Mesh;
  private readonly trackPositions: Float32Array;
  private readonly trackAlphas: Float32Array;
  private readonly trackIndices: Uint32Array;
  private readonly trackHeads: [number, number, number, number] = [0, 0, 0, 0];
  private readonly prevTrackPts: Array<{ x: number; y: number; z: number; active: boolean }> = [
    { x: 0, y: 0, z: 0, active: false },
    { x: 0, y: 0, z: 0, active: false },
    { x: 0, y: 0, z: 0, active: false },
    { x: 0, y: 0, z: 0, active: false },
  ];
  private trackTickAccum = 0;

  private readonly _dummy = new THREE.Object3D();
  private readonly _color = new THREE.Color();
  private readonly _right = new THREE.Vector3();
  private disposables: Array<{ dispose: () => void }> = [];

  constructor() {
    // Soft low-poly puff geometry for sand rooster-tails (fast + painterly sunlit lighting!)
    const puffGeo = new THREE.IcosahedronGeometry(0.55, 1);
    const puffMat = new THREE.MeshStandardMaterial({
      color: '#FFFFFF',
      roughness: 1.0,
      metalness: 0.0,
      transparent: true,
      opacity: 0.56,
      depthWrite: false,
    });
    this.dustMesh = new THREE.InstancedMesh(puffGeo, puffMat, MAX_DUST);
    this.dustMesh.frustumCulled = false;
    this.dustMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    const zeroColor = new THREE.Color('#D8AA70');
    for (let i = 0; i < MAX_DUST; i++) {
      this.particles.push({
        active: false,
        x: 0,
        y: -100,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        age: 0,
        life: 1,
        sizeStart: 0.4,
        sizeEnd: 2.0,
        rot: 0,
        rotSpeed: 0,
        color: zeroColor.clone(),
      });
      this._dummy.scale.setScalar(0);
      this._dummy.updateMatrix();
      this.dustMesh.setMatrixAt(i, this._dummy.matrix);
      this.dustMesh.setColorAt(i, zeroColor);
    }
    this.group.add(this.dustMesh);

    // Ambient sunlit blowing sand motes drifting around the camera/truck
    const moteGeo = new THREE.PlaneGeometry(0.18, 0.06);
    const moteMat = new THREE.MeshBasicMaterial({
      color: '#F2CFA0',
      transparent: true,
      opacity: 0.42,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.ambientMesh = new THREE.InstancedMesh(moteGeo, moteMat, MAX_AMBIENT_MOTES);
    this.ambientMesh.frustumCulled = false;
    for (let i = 0; i < MAX_AMBIENT_MOTES; i++) {
      this.ambientData.push({
        x: (Math.random() - 0.5) * 44,
        y: Math.random() * 6.5,
        z: (Math.random() - 0.5) * 44,
        s: 0.5 + Math.random() * 1.4,
        spd: 3.5 + Math.random() * 5.5,
        phase: Math.random() * Math.PI * 2,
      });
    }
    this.group.add(this.ambientMesh);

    // Fading quad-ribbon tire tracks (4 wheels * TRACK_SEGMENTS_PER_WHEEL quads)
    const totalQuads = 4 * TRACK_SEGMENTS_PER_WHEEL;
    const vCount = totalQuads * 4;
    this.trackPositions = new Float32Array(vCount * 3);
    this.trackAlphas = new Float32Array(vCount);
    this.trackIndices = new Uint32Array(totalQuads * 6);
    for (let q = 0; q < totalQuads; q++) {
      const vi = q * 4;
      const ii = q * 6;
      this.trackIndices[ii] = vi;
      this.trackIndices[ii + 1] = vi + 1;
      this.trackIndices[ii + 2] = vi + 2;
      this.trackIndices[ii + 3] = vi + 1;
      this.trackIndices[ii + 4] = vi + 3;
      this.trackIndices[ii + 5] = vi + 2;
    }
    this.trackGeo = new THREE.BufferGeometry();
    this.trackGeo.setAttribute('position', new THREE.BufferAttribute(this.trackPositions, 3));
    this.trackGeo.setAttribute('aAlpha', new THREE.BufferAttribute(this.trackAlphas, 1));
    this.trackGeo.setIndex(new THREE.BufferAttribute(this.trackIndices, 1));

    const trackMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      side: THREE.DoubleSide,
      vertexShader: `
        attribute float aAlpha;
        varying float vAlpha;
        void main() {
          vAlpha = aAlpha;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        varying float vAlpha;
        void main() {
          if (vAlpha <= 0.01) discard;
          gl_FragColor = vec4(0.24, 0.14, 0.08, vAlpha * 0.42);
        }
      `,
    });
    this.trackMesh = new THREE.Mesh(this.trackGeo, trackMat);
    this.trackMesh.frustumCulled = false;
    this.group.add(this.trackMesh);

    this.disposables.push(puffGeo, puffMat, moteGeo, moteMat, this.trackGeo, trackMat);
  }

  private spawnDust(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    life: number,
    sizeStart: number,
    sizeEnd: number,
    colorHex: number
  ): void {
    const p = this.particles[this.cursor];
    this.cursor = (this.cursor + 1) % MAX_DUST;
    p.active = true;
    p.x = x;
    p.y = y;
    p.z = z;
    p.vx = vx;
    p.vy = vy;
    p.vz = vz;
    p.age = 0;
    p.life = life;
    p.sizeStart = sizeStart;
    p.sizeEnd = sizeEnd;
    p.rot = Math.random() * Math.PI * 2;
    p.rotSpeed = (Math.random() - 0.5) * 2.5;
    p.color.setHex(colorHex);
    const tint = 0.9 + Math.random() * 0.2;
    p.color.multiplyScalar(tint);
  }

  public emitLandingBurst(physics: TrophyTruckPhysics, intensity: number): void {
    const count = Math.floor(14 + intensity * 24);
    for (let i = 0; i < count; i++) {
      const ang = (i / count) * Math.PI * 2 + Math.random() * 0.3;
      const spd = 2.5 + Math.random() * (6 + intensity * 6);
      const px = physics.position.x + Math.cos(ang) * 1.4;
      const pz = physics.position.z + Math.sin(ang) * 1.8;
      this.spawnDust(
        px,
        physics.position.y - 0.65,
        pz,
        Math.cos(ang) * spd + physics.velocity.x * 0.25,
        1.2 + Math.random() * 2.4 * intensity,
        Math.sin(ang) * spd + physics.velocity.z * 0.25,
        0.95 + Math.random() * 0.65,
        0.65,
        3.1 + intensity * 1.8,
        0xd6a56e
      );
    }
  }

  public resetTracks(): void {
    this.trackAlphas.fill(0);
    (this.trackGeo.attributes.aAlpha as THREE.BufferAttribute).needsUpdate = true;
    for (const pt of this.prevTrackPts) pt.active = false;
  }

  public update(dt: number, elapsed: number, physics: TrophyTruckPhysics, terrain: DesertTerrain): void {
    // 1. Emit rooster-tail sand/dirt plumes scaled by wheel slip & speed
    for (let i = 0; i < 4; i++) {
      const w = physics.wheels[i];
      if (!w.grounded || physics.speed < 2.5) continue;
      const slipFactor = Math.max(w.slipIntensity, physics.speed * 0.018);
      const rearBoost = w.isFront ? 0.55 : 1.35;
      const emitProb = THREE.MathUtils.clamp(slipFactor * rearBoost * 0.72, 0, 1);

      if (Math.random() < emitProb * Math.min(2.2, dt * 60)) {
        const surfColor = SURFACE_PROPS[w.surface].dustColor;
        const speedLift = THREE.MathUtils.clamp(physics.speed * 0.08, 0.5, 3.2);
        this.spawnDust(
          w.worldContactPoint.x + (Math.random() - 0.5) * 0.35,
          w.worldContactPoint.y + 0.22,
          w.worldContactPoint.z + (Math.random() - 0.5) * 0.35,
          -physics.velocity.x * 0.12 + (Math.random() - 0.5) * 2.6 + 1.4, // mild desert crosswind
          speedLift + w.slipIntensity * 2.8 + Math.random() * 1.2,
          -physics.velocity.z * 0.12 + (Math.random() - 0.5) * 2.6,
          0.65 + Math.random() * 0.65 + w.slipIntensity * 0.35,
          0.38 + w.slipIntensity * 0.22,
          2.0 + w.slipIntensity * 1.8 + physics.speed * 0.04,
          surfColor
        );
      }
    }

    // 2. Step dust particles & update InstancedMesh transforms
    for (let i = 0; i < MAX_DUST; i++) {
      const p = this.particles[i];
      if (!p.active) continue;
      p.age += dt;
      if (p.age >= p.life) {
        p.active = false;
        this._dummy.position.set(0, -100, 0);
        this._dummy.scale.setScalar(0);
        this._dummy.updateMatrix();
        this.dustMesh.setMatrixAt(i, this._dummy.matrix);
        continue;
      }
      const t = p.age / p.life;
      p.vx *= Math.max(0, 1 - 1.6 * dt);
      p.vz *= Math.max(0, 1 - 1.6 * dt);
      p.vy -= 0.8 * dt; // very gentle settling
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      p.rot += p.rotSpeed * dt;

      // Shrink cleanly near end of life to fade visually without per-instance alpha shaders
      const envelope = t < 0.2 ? t / 0.2 : Math.pow(1 - (t - 0.2) / 0.8, 1.3);
      const size = THREE.MathUtils.lerp(p.sizeStart, p.sizeEnd, Math.sqrt(t)) * (0.35 + envelope * 0.65);

      this._dummy.position.set(p.x, p.y, p.z);
      this._dummy.rotation.set(p.rot * 0.6, p.rot, 0);
      this._dummy.scale.setScalar(size);
      this._dummy.updateMatrix();
      this.dustMesh.setMatrixAt(i, this._dummy.matrix);
      this._color.copy(p.color).multiplyScalar(0.85 + envelope * 0.22);
      this.dustMesh.setColorAt(i, this._color);
    }
    this.dustMesh.instanceMatrix.needsUpdate = true;
    if (this.dustMesh.instanceColor) this.dustMesh.instanceColor.needsUpdate = true;

    // 3. Ambient blowing wind dust motes orbiting player zone
    const cx = physics.position.x;
    const cy = physics.position.y;
    const cz = physics.position.z;
    for (let i = 0; i < MAX_AMBIENT_MOTES; i++) {
      const m = this.ambientData[i];
      m.x += m.spd * dt;
      m.z += m.spd * 0.35 * dt;
      if (m.x > 22) m.x -= 44;
      if (m.z > 22) m.z -= 44;
      const wx = cx + m.x;
      const wz = cz + m.z;
      const wy = Math.max(terrain.getTerrainHeight(wx, wz) + 0.35, cy - 1.2 + m.y + Math.sin(elapsed * 2 + m.phase) * 0.3);
      this._dummy.position.set(wx, wy, wz);
      this._dummy.rotation.set(0, -0.3 + m.phase * 0.1, 0);
      this._dummy.scale.setScalar(m.s);
      this._dummy.updateMatrix();
      this.ambientMesh.setMatrixAt(i, this._dummy.matrix);
    }
    this.ambientMesh.instanceMatrix.needsUpdate = true;

    // 4. Stamp fading tire-track ribbon segments every ~0.06s when moving
    this.trackTickAccum += dt;
    if (this.trackTickAccum >= 0.06) {
      this.trackTickAccum = 0;
      // Gently decay all existing tracks
      for (let i = 0; i < this.trackAlphas.length; i++) {
        this.trackAlphas[i] = Math.max(0, this.trackAlphas[i] - 0.014);
      }

      this._right.set(1, 0, 0).applyQuaternion(physics.quaternion);
      for (let wi = 0; wi < 4; wi++) {
        const w = physics.wheels[wi];
        const prev = this.prevTrackPts[wi];
        if (!w.grounded || physics.speed < 1.8) {
          prev.active = false;
          continue;
        }
        const nx = w.worldContactPoint.x;
        const ny = w.worldContactPoint.y + 0.065;
        const nz = w.worldContactPoint.z;
        if (prev.active) {
          const dist = Math.hypot(nx - prev.x, nz - prev.z);
          if (dist > 0.35 && dist < 8.0) {
            const halfW = 0.24;
            const q = wi * TRACK_SEGMENTS_PER_WHEEL + this.trackHeads[wi];
            this.trackHeads[wi] = (this.trackHeads[wi] + 1) % TRACK_SEGMENTS_PER_WHEEL;
            const vi = q * 4;
            const rx = this._right.x * halfW;
            const rz = this._right.z * halfW;

            this.trackPositions[vi * 3] = prev.x - rx;
            this.trackPositions[vi * 3 + 1] = prev.y;
            this.trackPositions[vi * 3 + 2] = prev.z - rz;

            this.trackPositions[(vi + 1) * 3] = prev.x + rx;
            this.trackPositions[(vi + 1) * 3 + 1] = prev.y;
            this.trackPositions[(vi + 1) * 3 + 2] = prev.z + rz;

            this.trackPositions[(vi + 2) * 3] = nx - rx;
            this.trackPositions[(vi + 2) * 3 + 1] = ny;
            this.trackPositions[(vi + 2) * 3 + 2] = nz - rz;

            this.trackPositions[(vi + 3) * 3] = nx + rx;
            this.trackPositions[(vi + 3) * 3 + 1] = ny;
            this.trackPositions[(vi + 3) * 3 + 2] = nz + rz;

            const intensity = THREE.MathUtils.clamp(0.45 + w.slipIntensity * 0.65, 0.35, 1.0);
            this.trackAlphas[vi] = intensity;
            this.trackAlphas[vi + 1] = intensity;
            this.trackAlphas[vi + 2] = intensity;
            this.trackAlphas[vi + 3] = intensity;
          }
        }
        prev.x = nx;
        prev.y = ny;
        prev.z = nz;
        prev.active = true;
      }
      (this.trackGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
      (this.trackGeo.attributes.aAlpha as THREE.BufferAttribute).needsUpdate = true;
    }
  }

  public dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}
