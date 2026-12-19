import * as THREE from 'three';
import { DesertTerrain, SURFACE_PROPS } from './terrain';
import { InputState, SurfaceType, TuningConfig, WheelTelemetry } from './types';

export interface WheelSimState {
  name: 'FL' | 'FR' | 'RL' | 'RR';
  isFront: boolean;
  isLeft: boolean;
  /** Suspension hardpoint in chassis local space */
  hardpointLocal: THREE.Vector3;
  /** Current suspension extension length from hardpoint to wheel center */
  currentLength: number;
  /** 0 = fully extended (droop), 1 = fully compressed (bump stop) */
  compression: number;
  prevCompression: number;
  /** Whether downward ray hits ground */
  grounded: boolean;
  surface: SurfaceType;
  worldContactPoint: THREE.Vector3;
  worldContactNormal: THREE.Vector3;
  worldWheelCenter: THREE.Vector3;
  steerAngle: number;
  spinAngle: number;
  angularVelocity: number; // rad/s
  slipRatio: number;
  slipAngle: number;
  slipIntensity: number;
  suspensionForce: number;
  /** Lateral tire force magnitude for effects */
  lateralForce: number;
  longitudinalForce: number;
  bottomedOut: boolean;
}

export interface PhysicsCallbacks {
  onUpshift?: (intensity: number) => void;
  onImpact?: (intensity: number) => void;
}

export class TrophyTruckPhysics {
  public static readonly FIXED_DT = 1 / 120;
  public static readonly MAX_FRAME_DT = 0.05;

  // Vehicle physical dimensions (Trophy Truck proportions)
  public readonly mass = 1850; // kg
  public readonly gravity = 9.81;
  public readonly wheelRadius = 0.50;
  public readonly restLength = 0.66;
  public readonly minLength = 0.14; // max compression travel = 0.52m
  public readonly maxLength = 0.78; // slight droop past rest
  public readonly baseSpringK = 54000; // N/m per corner
  public readonly baseBumpC = 5400; // N·s/m
  public readonly baseReboundC = 7200; // N·s/m
  public readonly antiRollK = 19500; // N/m

  // Diagonal inertia tensor in vehicle local space (Ixx pitch, Iyy yaw, Izz roll)
  private readonly invInertia = new THREE.Vector3(1 / 2850, 1 / 3450, 1 / 1380);

  // Drivetrain specs
  public readonly idleRpm = 950;
  public readonly maxRpm = 7400;
  public readonly redlineRpm = 6850;
  private readonly gearRatios: Record<number, number> = {
    [-1]: -3.05,
    [0]: 0,
    [1]: 3.18,
    [2]: 2.08,
    [3]: 1.48,
    [4]: 1.12,
    [5]: 0.85,
  };
  private readonly finalDrive = 4.15;
  private readonly wheelInertia = 2.6; // kg·m²

  // World-space rigid body state
  public readonly position = new THREE.Vector3();
  public readonly velocity = new THREE.Vector3();
  public readonly quaternion = new THREE.Quaternion();
  public readonly angularVelocity = new THREE.Vector3(); // world space

  // Engine & transmission state
  public rpm = 1050;
  public gear = 1;
  public shiftCooldown = 0;
  public turboBoost = 0; // 0..1
  public airborne = false;
  public airTime = 0;
  public smoothSteer = 0;
  public smoothThrottle = 0;
  public smoothBrake = 0;
  public forwardSpeed = 0; // m/s signed along chassis -Z
  public speed = 0; // m/s magnitude
  public lastImpactStrength = 0;
  public wrongWay = false;

  public readonly wheels: [WheelSimState, WheelSimState, WheelSimState, WheelSimState];
  private callbacks: PhysicsCallbacks;
  private prevGroundedCount = 4;
  private impactCooldown = 0;

  // Reusable module-level temporaries (zero GC in 120 Hz step loop)
  private readonly _forceAccum = new THREE.Vector3();
  private readonly _torqueAccum = new THREE.Vector3();
  private readonly _chassisUp = new THREE.Vector3();
  private readonly _chassisRight = new THREE.Vector3();
  private readonly _chassisFwd = new THREE.Vector3();
  private readonly _r = new THREE.Vector3();
  private readonly _hpWorld = new THREE.Vector3();
  private readonly _wheelVel = new THREE.Vector3();
  private readonly _cross = new THREE.Vector3();
  private readonly _wheelFwd = new THREE.Vector3();
  private readonly _wheelRight = new THREE.Vector3();
  private readonly _tireForce = new THREE.Vector3();
  private readonly _suspForce = new THREE.Vector3();
  private readonly _invQuat = new THREE.Quaternion();
  private readonly _dq = new THREE.Quaternion();
  private readonly _localAngVel = new THREE.Vector3();
  private readonly _localTorque = new THREE.Vector3();
  private readonly _worldAngAcc = new THREE.Vector3();
  private readonly _normal = new THREE.Vector3();
  private readonly _upVec = new THREE.Vector3(0, 1, 0);

  constructor(callbacks: PhysicsCallbacks = {}) {
    this.callbacks = callbacks;

    const makeWheel = (
      name: 'FL' | 'FR' | 'RL' | 'RR',
      x: number,
      y: number,
      z: number,
      isFront: boolean,
      isLeft: boolean
    ): WheelSimState => ({
      name,
      isFront,
      isLeft,
      hardpointLocal: new THREE.Vector3(x, y, z),
      currentLength: this.restLength,
      compression: 0.25,
      prevCompression: 0.25,
      grounded: true,
      surface: SurfaceType.Dirt,
      worldContactPoint: new THREE.Vector3(),
      worldContactNormal: new THREE.Vector3(0, 1, 0),
      worldWheelCenter: new THREE.Vector3(),
      steerAngle: 0,
      spinAngle: 0,
      angularVelocity: 0,
      slipRatio: 0,
      slipAngle: 0,
      slipIntensity: 0,
      suspensionForce: 0,
      lateralForce: 0,
      longitudinalForce: 0,
      bottomedOut: false,
    });

    // Wide Baja stance: track 2.16m, wheelbase 3.16m
    this.wheels = [
      makeWheel('FL', -1.08, 0.14, -1.58, true, true),
      makeWheel('FR', 1.08, 0.14, -1.58, true, false),
      makeWheel('RL', -1.10, 0.14, 1.58, false, true),
      makeWheel('RR', 1.10, 0.14, 1.58, false, false),
    ];
  }

  public setPositionOnTrack(terrain: DesertTerrain, x: number, z: number, tx: number, tz: number): void {
    const groundY = terrain.getTerrainHeight(x, z);
    const yaw = Math.atan2(-tx, -tz); // local -Z points along (tx, tz)
    this.position.set(x, groundY + 1.08, z);
    this.velocity.set(0, 0, 0);
    this.angularVelocity.set(0, 0, 0);
    this.quaternion.setFromAxisAngle(this._upVec, yaw);
    this.gear = 1;
    this.rpm = this.idleRpm;
    this.shiftCooldown = 0;
    this.turboBoost = 0;
    this.airTime = 0;
    this.airborne = false;
    this.smoothSteer = 0;
    this.smoothThrottle = 0;
    this.smoothBrake = 0;
    this.forwardSpeed = 0;
    this.speed = 0;
    this.wrongWay = false;
    for (const w of this.wheels) {
      w.currentLength = this.restLength;
      w.compression = 0.25;
      w.prevCompression = 0.25;
      w.angularVelocity = 0;
      w.slipRatio = 0;
      w.slipAngle = 0;
      w.slipIntensity = 0;
      w.steerAngle = 0;
      w.bottomedOut = false;
      w.suspensionForce = 0;
    }
    this.updateWheelWorldPositions(terrain);
  }

  public resetUprightOnNearestTrack(terrain: DesertTerrain): void {
    const closest = terrain.findClosestTrackSample(this.position.x, this.position.z);
    this.setPositionOnTrack(terrain, closest.sample.x, closest.sample.z, closest.sample.tx, closest.sample.tz);
  }

  private evaluateEngineTorque(rpm: number): number {
    // Punchy twin-turbo Baja V8 curve peaking at 740 Nm around 4400 RPM
    const r = Math.max(this.idleRpm, Math.min(this.maxRpm, rpm));
    const peakRpm = 4400;
    const peakTorque = 740;
    let torque: number;
    if (r < peakRpm) {
      const k = (r - this.idleRpm) / (peakRpm - this.idleRpm);
      torque = 440 + (peakTorque - 440) * Math.sin(k * Math.PI * 0.5);
    } else {
      const k = (r - peakRpm) / (this.maxRpm - peakRpm);
      torque = peakTorque * (1 - 0.24 * k * k);
    }
    // Soft rev limiter cutoff near maxRpm
    if (r > this.maxRpm - 180) {
      torque *= Math.max(0, (this.maxRpm - r) / 180);
    }
    return torque;
  }

  private pacejkaLateral(slipAngleRad: number, peakMu: number): number {
    // Balanced Pacejka-inspired curve (smooth peak + progressive breakaway for rally drifts)
    const B = 6.2;
    const C = 1.48;
    const E = -0.35;
    const x = B * slipAngleRad;
    return Math.sin(C * Math.atan(x - E * (x - Math.atan(x)))) * peakMu;
  }

  private pacejkaLongitudinal(slipRatio: number, peakMu: number): number {
    const B = 8.4;
    const C = 1.55;
    const E = -0.25;
    const x = B * slipRatio;
    return Math.sin(C * Math.atan(x - E * (x - Math.atan(x)))) * peakMu;
  }

  private updateWheelWorldPositions(terrain: DesertTerrain): void {
    this._chassisUp.set(0, 1, 0).applyQuaternion(this.quaternion);
    for (const w of this.wheels) {
      this._hpWorld.copy(w.hardpointLocal).applyQuaternion(this.quaternion).add(this.position);
      const groundY = terrain.getTerrainHeight(this._hpWorld.x, this._hpWorld.z);
      w.worldContactPoint.set(this._hpWorld.x, groundY, this._hpWorld.z);
      terrain.getTerrainNormal(this._hpWorld.x, this._hpWorld.z, w.worldContactNormal);
      w.worldWheelCenter.copy(this._hpWorld).addScaledVector(this._chassisUp, -w.currentLength);
    }
  }

  public step(dt: number, input: InputState, terrain: DesertTerrain, tuning: TuningConfig): void {
    this.impactCooldown = Math.max(0, this.impactCooldown - dt);
    this.shiftCooldown = Math.max(0, this.shiftCooldown - dt);
    this.lastImpactStrength = Math.max(0, this.lastImpactStrength - dt * 3.5);

    // Smooth input filtering for weighty steering feel
    this.smoothThrottle = THREE.MathUtils.damp(this.smoothThrottle, input.throttle, 14, dt);
    this.smoothBrake = THREE.MathUtils.damp(this.smoothBrake, input.brake, 16, dt);
    const steerRate = Math.abs(input.steer) > Math.abs(this.smoothSteer) ? 9.5 : 13.0;
    this.smoothSteer = THREE.MathUtils.damp(this.smoothSteer, input.steer, steerRate, dt);

    // Chassis orthonormal basis
    this._chassisRight.set(1, 0, 0).applyQuaternion(this.quaternion);
    this._chassisUp.set(0, 1, 0).applyQuaternion(this.quaternion);
    this._chassisFwd.set(0, 0, -1).applyQuaternion(this.quaternion);

    this.forwardSpeed = this.velocity.dot(this._chassisFwd);
    this.speed = this.velocity.length();

    // Speed-sensitive steering lock (wide at low speed for hairpins, composed at 110 mph)
    const speedFactor = THREE.MathUtils.clamp(Math.abs(this.forwardSpeed) / 38, 0, 1);
    const maxSteer = THREE.MathUtils.lerp(0.56, 0.24, speedFactor);
    const steerAngle = -this.smoothSteer * maxSteer; // negative yaw around +Y turns left? Wait: steer=+1 means right => negative Y rotation

    // Determine reverse vs forward braking intent
    let driveThrottle = this.smoothThrottle;
    let serviceBrake = this.smoothBrake;
    const isMovingFwd = this.forwardSpeed > 1.2;
    const isMovingRev = this.forwardSpeed < -1.2;

    if (!tuning.manualTransmission) {
      if (this.smoothBrake > 0.15 && !isMovingFwd && this.smoothThrottle < 0.1) {
        // Automatic reverse shift
        if (this.gear >= 0 && this.forwardSpeed < 0.8) {
          this.gear = -1;
        }
        driveThrottle = this.smoothBrake;
        serviceBrake = 0;
      } else if (this.smoothThrottle > 0.15 && isMovingRev) {
        serviceBrake = this.smoothThrottle;
        driveThrottle = 0;
      } else if (this.gear === -1 && this.smoothThrottle > 0.15 && !isMovingRev) {
        this.gear = 1;
      }
    }

    // Manual shifting requests
    if (input.shiftUpRequested && this.gear < 5 && this.shiftCooldown <= 0) {
      this.gear = this.gear === 0 ? 1 : this.gear + 1;
      if (this.gear > 1) {
        this.shiftCooldown = 0.18;
        this.callbacks.onUpshift?.(Math.min(1, 0.4 + this.turboBoost * 0.6));
      }
      input.shiftUpRequested = false;
    }
    if (input.shiftDownRequested && this.gear > -1 && this.shiftCooldown <= 0) {
      this.gear -= 1;
      this.shiftCooldown = 0.15;
      input.shiftDownRequested = false;
    }

    // Automatic shifting logic
    if (!tuning.manualTransmission && this.shiftCooldown <= 0 && this.gear >= 1) {
      if (this.rpm > this.redlineRpm && this.gear < 5 && Math.abs(this.forwardSpeed) > 6) {
        this.gear += 1;
        this.shiftCooldown = 0.24;
        this.callbacks.onUpshift?.(Math.min(1, 0.35 + this.turboBoost * 0.65));
      } else if (this.rpm < 2650 && this.gear > 1) {
        this.gear -= 1;
        this.shiftCooldown = 0.22;
      }
    }

    // Average driven wheel speed for engine RPM coupling
    const awdBias = THREE.MathUtils.clamp(tuning.awdBias, 0, 0.6);
    const rearBias = 1 - awdBias;
    const frontAvgOmega = (this.wheels[0].angularVelocity + this.wheels[1].angularVelocity) * 0.5;
    const rearAvgOmega = (this.wheels[2].angularVelocity + this.wheels[3].angularVelocity) * 0.5;
    const drivenOmega = frontAvgOmega * awdBias + rearAvgOmega * rearBias;

    const gearRatio = this.gearRatios[this.gear] ?? 0;
    const totalRatio = gearRatio * this.finalDrive;

    const targetWheelRpm = Math.abs(drivenOmega) * Math.abs(totalRatio) * (60 / (Math.PI * 2));
    const freeRevRpm = this.idleRpm + driveThrottle * (this.maxRpm - this.idleRpm);
    if (this.gear === 0 || this.shiftCooldown > 0.08) {
      this.rpm = THREE.MathUtils.damp(this.rpm, freeRevRpm * (this.shiftCooldown > 0 ? 0.85 : 1), 6.5, dt);
    } else {
      const clutchRpm = Math.max(this.idleRpm, targetWheelRpm + driveThrottle * 380);
      this.rpm = THREE.MathUtils.damp(this.rpm, Math.min(this.maxRpm, clutchRpm), 12.0, dt);
    }

    // Turbo boost builds under load at mid-high RPM
    const boostTarget = driveThrottle * THREE.MathUtils.clamp((this.rpm - 2200) / 3600, 0, 1);
    this.turboBoost = THREE.MathUtils.damp(this.turboBoost, boostTarget, 3.8, dt);

    // Engine drive torque cut slightly during upshift
    const shiftCut = this.shiftCooldown > 0.06 ? 0.2 : 1.0;
    const engineTorque = this.evaluateEngineTorque(this.rpm) * driveThrottle * shiftCut * (1 + this.turboBoost * 0.14);
    const wheelDriveTorqueTotal = engineTorque * totalRatio * 0.88;

    // Reset force & torque accumulators + gravity
    this._forceAccum.set(0, -this.mass * this.gravity, 0);
    this._torqueAccum.set(0, 0, 0);

    // Aerodynamic drag & mild desert downforce
    const speedSq = this.velocity.lengthSq();
    if (speedSq > 0.01) {
      const dragMag = 0.72 * speedSq; // tuned Cd*A*0.5*rho for ~128 mph top speed
      this._forceAccum.addScaledVector(this.velocity, -dragMag / this.speed);
      const downforce = Math.min(5800, 0.92 * speedSq);
      this._forceAccum.addScaledVector(this._chassisUp, -downforce);
    }

    // Per-wheel downward raycast suspension + compression sampling
    const springK = this.baseSpringK * tuning.springStiffness;
    const bumpC = this.baseBumpC * tuning.damping;
    const reboundC = this.baseReboundC * tuning.damping;
    const gripScale = tuning.tireGrip;
    const handbrakeOn = input.handbrake > 0.1;

    let groundedCount = 0;
    let maxImpactThisStep = 0;

    for (let i = 0; i < 4; i++) {
      const w = this.wheels[i];
      w.prevCompression = w.compression;
      w.steerAngle = w.isFront ? steerAngle : 0;
      w.bottomedOut = false;

      // Hardpoint in world space
      this._hpWorld.copy(w.hardpointLocal).applyQuaternion(this.quaternion).add(this.position);

      // Raycast straight down along world -Y to exact barycentric heightfield
      const groundY = terrain.getTerrainHeight(this._hpWorld.x, this._hpWorld.z);
      terrain.getTerrainNormal(this._hpWorld.x, this._hpWorld.z, this._normal);
      const heightAboveGround = this._hpWorld.y - groundY;

      // Project vertical clearance along chassis up to account for extreme body roll/pitch
      const rayDotUp = Math.max(0.45, this._chassisUp.y);
      const rayDist = heightAboveGround / rayDotUp;
      const wheelBottomReach = this.maxLength + this.wheelRadius;

      if (rayDist <= wheelBottomReach) {
        w.grounded = true;
        groundedCount++;
        w.surface = terrain.getSurfaceType(this._hpWorld.x, this._hpWorld.z);
        w.worldContactPoint.set(this._hpWorld.x, groundY, this._hpWorld.z);
        w.worldContactNormal.copy(this._normal);

        const targetLen = THREE.MathUtils.clamp(rayDist - this.wheelRadius, this.minLength, this.maxLength);
        w.currentLength = targetLen;
        w.compression = THREE.MathUtils.clamp(
          (this.restLength - targetLen) / (this.restLength - this.minLength),
          0,
          1.25
        );
        w.worldWheelCenter.copy(this._hpWorld).addScaledVector(this._chassisUp, -targetLen);
      } else {
        w.grounded = false;
        w.currentLength = THREE.MathUtils.damp(w.currentLength, this.maxLength, 11, dt);
        w.compression = THREE.MathUtils.damp(w.compression, 0, 12, dt);
        w.suspensionForce = 0;
        w.slipRatio = 0;
        w.slipAngle = 0;
        w.slipIntensity = 0;
        w.lateralForce = 0;
        w.longitudinalForce = 0;
        w.worldWheelCenter.copy(this._hpWorld).addScaledVector(this._chassisUp, -w.currentLength);
      }
    }

    // Track airborne state & trigger landing thud
    if (groundedCount === 0) {
      this.airTime += dt;
      this.airborne = this.airTime > 0.16;
    } else {
      if (this.prevGroundedCount === 0 && this.airTime > 0.2) {
        const impact = THREE.MathUtils.clamp(Math.abs(this.velocity.y) / 14, 0.25, 1.0);
        maxImpactThisStep = Math.max(maxImpactThisStep, impact);
      }
      this.airTime = 0;
      this.airborne = false;
    }
    this.prevGroundedCount = groundedCount;

    // Anti-roll bar force differences (front pair 0-1, rear pair 2-3)
    const frontRollDiff = this.wheels[0].compression - this.wheels[1].compression;
    const rearRollDiff = this.wheels[2].compression - this.wheels[3].compression;
    const arbForces = [
      frontRollDiff * this.antiRollK,
      -frontRollDiff * this.antiRollK,
      rearRollDiff * this.antiRollK,
      -rearRollDiff * this.antiRollK,
    ];

    // Second pass: suspension forces + Pacejka friction-circle tire forces
    for (let i = 0; i < 4; i++) {
      const w = this.wheels[i];
      if (!w.grounded) {
        // Free-spin air wheels under throttle or brake
        const share = w.isFront ? awdBias * 0.5 : rearBias * 0.5;
        if (handbrakeOn && !w.isFront) {
          w.angularVelocity = 0;
        } else {
          w.angularVelocity += (wheelDriveTorqueTotal * share) / (this.wheelInertia * 2.2) * dt;
          if (serviceBrake > 0.1) w.angularVelocity *= Math.max(0, 1 - serviceBrake * 12 * dt);
          w.angularVelocity *= Math.max(0, 1 - 0.8 * dt);
        }
        w.spinAngle += w.angularVelocity * dt;
        continue;
      }

      // Hardpoint offset from CG
      this._r.copy(w.worldContactPoint).sub(this.position);

      // Spring + asymmetric bump/rebound damping
      const springTravel = this.restLength - w.currentLength; // positive in compression
      const compVel = (w.compression - w.prevCompression) * (this.restLength - this.minLength) / dt;
      const damperC = compVel >= 0 ? bumpC : reboundC;
      let fSusp = springTravel * springK + compVel * damperC + arbForces[i];

      // Progressive hydraulic bump stop clamping when near bottom-out
      if (w.compression > 0.88) {
        w.bottomedOut = true;
        const stopDepth = w.compression - 0.88;
        fSusp += stopDepth * springK * 1.45;
        if (compVel > 2.2) {
          maxImpactThisStep = Math.max(maxImpactThisStep, THREE.MathUtils.clamp(compVel / 8.5, 0.2, 1.0));
        }
      }

      fSusp = Math.max(0, Math.min(48000, fSusp));
      w.suspensionForce = fSusp;

      // Apply suspension force along blended terrain normal & chassis up for crisp crest handling
      this._suspForce.copy(w.worldContactNormal).lerp(this._chassisUp, 0.35).normalize().multiplyScalar(fSusp);
      this._forceAccum.add(this._suspForce);
      this._cross.crossVectors(this._r, this._suspForce);
      this._torqueAccum.add(this._cross);

      // Contact patch velocity: v_patch = v_cg + omega x r
      this._cross.crossVectors(this.angularVelocity, this._r);
      this._wheelVel.copy(this.velocity).add(this._cross);

      // Compute wheel forward & right tangent directions aligned with terrain normal
      const cosS = Math.cos(w.steerAngle);
      const sinS = Math.sin(w.steerAngle);
      // Local wheel heading rotated around chassis up
      this._wheelFwd.set(-sinS, 0, -cosS).applyQuaternion(this.quaternion);
      // Project onto ground tangent plane
      this._wheelFwd.addScaledVector(w.worldContactNormal, -this._wheelFwd.dot(w.worldContactNormal)).normalize();
      this._wheelRight.crossVectors(this._wheelFwd, w.worldContactNormal).normalize();

      const vLong = this._wheelVel.dot(this._wheelFwd);
      const vLat = this._wheelVel.dot(this._wheelRight);

      // Update wheel rotational velocity from drivetrain + brakes + ground reaction
      const share = w.isFront ? awdBias * 0.5 : rearBias * 0.5;
      const driveTorque = wheelDriveTorqueTotal * share;
      const brakeTorque = serviceBrake * (w.isFront ? 5400 : 3800);

      // Surface grip & rolling resistance
      const surfProps = SURFACE_PROPS[w.surface];
      const muBase = surfProps.grip * gripScale * (handbrakeOn && !w.isFront ? 0.58 : 1.0);

      // Slip angle & slip ratio
      const absLong = Math.max(Math.abs(vLong), 1.8);
      const slipAngle = -Math.atan2(vLat, absLong);

      const wheelLinearSpeed = w.angularVelocity * this.wheelRadius;
      const denom = Math.max(Math.abs(vLong), Math.abs(wheelLinearSpeed), 2.5);
      let slipRatio = (wheelLinearSpeed - vLong) / denom;
      slipRatio = THREE.MathUtils.clamp(slipRatio, -1.5, 1.5);

      if (handbrakeOn && !w.isFront) {
        w.angularVelocity = 0;
        slipRatio = vLong > 0.5 ? -1.0 : vLong < -0.5 ? 1.0 : 0;
      }

      // Compute normalized Pacejka forces then enforce the friction circle!
      const rawLong = this.pacejkaLongitudinal(slipRatio, muBase);
      const rawLat = this.pacejkaLateral(slipAngle, muBase * 1.18);
      const normMag = Math.hypot(rawLong, rawLat);
      let finalMuLong = rawLong;
      let finalMuLat = rawLat;
      if (normMag > muBase * 1.18) {
        const s = (muBase * 1.18) / normMag;
        finalMuLong *= s;
        finalMuLat *= s;
      }

      let fLong = finalMuLong * fSusp;
      let fLat = finalMuLat * fSusp;

      // Extra smooth low-speed grip damping so the truck stops cleanly without jitter
      if (Math.abs(vLong) < 1.2 && Math.abs(driveTorque) < 40) {
        fLong += -vLong * 2600;
      }
      if (Math.abs(vLat) < 0.8 && this.speed < 2.0) {
        fLat += -vLat * 2400;
      }

      // Rolling resistance opposite motion
      const fRoll = -Math.sign(vLong) * Math.min(Math.abs(vLong) * 900, fSusp * surfProps.rollingResistance);
      fLong += fRoll;

      // Clamp forces to keep simulation unconditionally stable
      const maxTireF = fSusp * 1.65 + 4500;
      fLong = THREE.MathUtils.clamp(fLong, -maxTireF, maxTireF);
      fLat = THREE.MathUtils.clamp(fLat, -maxTireF, maxTireF);

      w.longitudinalForce = fLong;
      w.lateralForce = fLat;
      w.slipRatio = slipRatio;
      w.slipAngle = slipAngle;
      w.slipIntensity = THREE.MathUtils.clamp(
        Math.hypot(Math.abs(slipRatio) * 1.15, Math.abs(slipAngle) * 1.45),
        0,
        1.5
      );

      // Apply tire force at slightly raised effective point to reduce unrealistically high rollover torque
      this._tireForce.copy(this._wheelFwd).multiplyScalar(fLong).addScaledVector(this._wheelRight, fLat);
      this._forceAccum.add(this._tireForce);
      // Scale pitch/roll torque arm to 0.58 for exciting weight transfer without twitchy flips
      this._r.y *= 0.58;
      this._cross.crossVectors(this._r, this._tireForce);
      this._torqueAccum.add(this._cross);

      // Wheel spin angular acceleration (net drivetrain - tire road reaction - brakes)
      if (!(handbrakeOn && !w.isFront)) {
        const roadReactionTorque = fLong * this.wheelRadius;
        const brakeSign = Math.abs(w.angularVelocity) > 0.2 ? Math.sign(w.angularVelocity) : 0;
        const netTorque = driveTorque - roadReactionTorque - brakeSign * brakeTorque;
        w.angularVelocity += (netTorque / this.wheelInertia) * dt;

        // Center differential viscous lock coupling between front and rear axles
        if (awdBias > 0.05) {
          const avg = (frontAvgOmega + rearAvgOmega) * 0.5;
          w.angularVelocity += (avg - w.angularVelocity) * Math.min(1, 3.8 * dt);
        }

        // Prevent brake oscillation around zero speed
        if (serviceBrake > 0.25 && Math.abs(vLong) < 1.2 && Math.abs(driveTorque) < 50) {
          w.angularVelocity *= 0.7;
        }
        w.angularVelocity = THREE.MathUtils.clamp(w.angularVelocity, -145, 145);
      }

      w.spinAngle += w.angularVelocity * dt;
    }

    // Balanced rally sim-arcade stability assist (gentle yaw damping & rollover safety)
    this._invQuat.copy(this.quaternion).invert();
    this._localAngVel.copy(this.angularVelocity).applyQuaternion(this._invQuat);

    if (groundedCount >= 2) {
      // Gentle yaw damping prevents unrecoverable high-speed spinouts while allowing full drifts
      const yawDamp = handbrakeOn ? 0.5 : 2.1;
      this._localTorque.set(0, -this._localAngVel.y * 2400 * yawDamp, 0);
      // Mild roll/pitch damping
      this._localTorque.x -= this._localAngVel.x * 1600;
      this._localTorque.z -= this._localAngVel.z * 2100;
      this._localTorque.applyQuaternion(this.quaternion);
      this._torqueAccum.add(this._localTorque);
    } else if (groundedCount === 0 && Math.abs(this.smoothSteer) > 0.05) {
      // Subtle mid-air nose correction feels awesome over dune tabletops
      this._localTorque.set(0, -this.smoothSteer * 1900, 0).applyQuaternion(this.quaternion);
      this._torqueAccum.add(this._localTorque);
    }

    // Self-righting anti-flip torque only when dangerously tilted (> 62 degrees)
    if (this._chassisUp.y < 0.45) {
      this._cross.crossVectors(this._chassisUp, this._upVec);
      this._torqueAccum.addScaledVector(this._cross, 42000);
    }

    // Semi-implicit Euler integration
    this.velocity.addScaledVector(this._forceAccum, dt / this.mass);
    this.position.addScaledVector(this.velocity, dt);

    // Prevent chassis belly from ever tunneling beneath exact terrain height
    const minBellyY = terrain.getTerrainHeight(this.position.x, this.position.z) + 0.58;
    if (this.position.y < minBellyY) {
      this.position.y = minBellyY;
      if (this.velocity.y < -1.5) {
        maxImpactThisStep = Math.max(maxImpactThisStep, THREE.MathUtils.clamp(-this.velocity.y / 12, 0.3, 1.0));
        this.velocity.y *= -0.18;
      } else if (this.velocity.y < 0) {
        this.velocity.y = 0;
      }
    }

    // Soft natural perimeter bounce inside canyon rim (radius ~275m)
    const maxCoord = 278;
    if (Math.abs(this.position.x) > maxCoord) {
      this.position.x = Math.sign(this.position.x) * maxCoord;
      this.velocity.x *= -0.35;
    }
    if (Math.abs(this.position.z) > maxCoord) {
      this.position.z = Math.sign(this.position.z) * maxCoord;
      this.velocity.z *= -0.35;
    }

    // Integrate angular velocity in local principal axes
    this._localTorque.copy(this._torqueAccum).applyQuaternion(this._invQuat);
    this._localTorque.multiply(this.invInertia);
    this._worldAngAcc.copy(this._localTorque).applyQuaternion(this.quaternion);
    this.angularVelocity.addScaledVector(this._worldAngAcc, dt);
    // Slight universal angular drag
    this.angularVelocity.multiplyScalar(Math.max(0, 1 - 0.35 * dt));

    // Integrate orientation quaternion: q' = q + 0.5 * dt * omega * q
    this._dq.set(this.angularVelocity.x, this.angularVelocity.y, this.angularVelocity.z, 0);
    this._dq.multiply(this.quaternion);
    this.quaternion.x += 0.5 * dt * this._dq.x;
    this.quaternion.y += 0.5 * dt * this._dq.y;
    this.quaternion.z += 0.5 * dt * this._dq.z;
    this.quaternion.w += 0.5 * dt * this._dq.w;
    this.quaternion.normalize();

    // Wrong-way detection relative to nearest circuit tangent
    const closest = terrain.findClosestTrackSample(this.position.x, this.position.z);
    const dotDir = this._chassisFwd.x * closest.sample.tx + this._chassisFwd.z * closest.sample.tz;
    this.wrongWay = this.speed > 3.5 && dotDir < -0.55;

    // Fire bottom-out / landing impact callback
    if (maxImpactThisStep > 0.2 && this.impactCooldown <= 0) {
      this.lastImpactStrength = maxImpactThisStep;
      this.impactCooldown = 0.22;
      this.callbacks.onImpact?.(maxImpactThisStep);
    }
  }

  public getWheelTelemetry(): [WheelTelemetry, WheelTelemetry, WheelTelemetry, WheelTelemetry] {
    return [
      this.toWheelTelemetry(this.wheels[0]),
      this.toWheelTelemetry(this.wheels[1]),
      this.toWheelTelemetry(this.wheels[2]),
      this.toWheelTelemetry(this.wheels[3]),
    ];
  }

  private toWheelTelemetry(w: WheelSimState): WheelTelemetry {
    return {
      name: w.name,
      compression: THREE.MathUtils.clamp(w.compression, 0, 1),
      grounded: w.grounded,
      surface: w.surface,
      slipRatio: w.slipRatio,
      slipAngle: w.slipAngle,
      slipIntensity: THREE.MathUtils.clamp(w.slipIntensity, 0, 1),
    };
  }
}
