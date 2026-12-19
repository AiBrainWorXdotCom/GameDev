import * as THREE from 'three';
import { TrophyTruckPhysics } from './physics';

interface WheelRig {
  knuckleGroup: THREE.Group; // steers on Y
  spinGroup: THREE.Group; // spins on X
  armMesh: THREE.Mesh; // lower control arm pivot
  shockMesh: THREE.Mesh; // coilover shock strut
  armPivotLocal: THREE.Vector3;
  shockTopLocal: THREE.Vector3;
  isLeft: boolean;
}

export class TrophyTruckVisual {
  public readonly root = new THREE.Group();
  public readonly chassisGroup = new THREE.Group();
  public readonly contactShadow: THREE.Mesh;
  private readonly wheelRigs: WheelRig[] = [];
  private readonly brakeLightMats: THREE.MeshStandardMaterial[] = [];
  private readonly hoodCamAnchor = new THREE.Object3D();
  private disposables: Array<{ dispose: () => void }> = [];

  // Pre-allocated math helpers
  private readonly _tmpA = new THREE.Vector3();
  private readonly _tmpB = new THREE.Vector3();
  private readonly _tmpDir = new THREE.Vector3();
  private readonly _upY = new THREE.Vector3(0, 1, 0);
  private readonly _tmpEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly _tmpInvQuat = new THREE.Quaternion();

  constructor(physics: TrophyTruckPhysics) {
    this.root.add(this.chassisGroup);

    // Classic Baja livery palette (cream, crimson, brushed gold, gunmetal cage)
    const creamPaint = new THREE.MeshPhysicalMaterial({
      color: '#F4EDE0',
      roughness: 0.28,
      metalness: 0.08,
      clearcoat: 0.78,
      clearcoatRoughness: 0.16,
    });
    const crimsonPaint = new THREE.MeshPhysicalMaterial({
      color: '#B91C1C',
      roughness: 0.26,
      metalness: 0.18,
      clearcoat: 0.85,
      clearcoatRoughness: 0.14,
    });
    const goldAccent = new THREE.MeshStandardMaterial({
      color: '#D4A037',
      roughness: 0.28,
      metalness: 0.88,
    });
    const gunmetalCage = new THREE.MeshStandardMaterial({
      color: '#2A2E33',
      roughness: 0.56,
      metalness: 0.78,
    });
    const matteSkid = new THREE.MeshStandardMaterial({
      color: '#8D939B',
      roughness: 0.44,
      metalness: 0.82,
    });
    const tireRubber = new THREE.MeshStandardMaterial({
      color: '#1A1B1E',
      roughness: 0.92,
      metalness: 0.04,
    });
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: '#121820',
      roughness: 0.06,
      metalness: 0.1,
      clearcoat: 1.0,
      transparent: true,
      opacity: 0.84,
    });
    const headlightMat = new THREE.MeshStandardMaterial({
      color: '#FFFBEB',
      emissive: '#FFF3C4',
      emissiveIntensity: 3.4,
      roughness: 0.1,
      toneMapped: false,
    });
    const amberFogMat = new THREE.MeshStandardMaterial({
      color: '#F59E0B',
      emissive: '#F59E0B',
      emissiveIntensity: 2.6,
      roughness: 0.12,
      toneMapped: false,
    });
    const brakeMat = new THREE.MeshStandardMaterial({
      color: '#7F1D1D',
      emissive: '#EF4444',
      emissiveIntensity: 1.1,
      roughness: 0.2,
      toneMapped: false,
    });
    this.brakeLightMats.push(brakeMat);

    // Procedural Baja #17 door number plate texture
    const doorTex = this.createNumberPlateTexture('17', 'BAJA');
    const doorPlateMat = new THREE.MeshStandardMaterial({
      map: doorTex,
      roughness: 0.34,
      metalness: 0.05,
    });

    this.disposables.push(
      creamPaint,
      crimsonPaint,
      goldAccent,
      gunmetalCage,
      matteSkid,
      tireRubber,
      glassMat,
      headlightMat,
      amberFogMat,
      brakeMat,
      doorTex,
      doorPlateMat
    );

    // ─── 1. Underbody Frame Rail & Front/Rear Aluminum Skid Plates ───
    const frameGeo = new THREE.BoxGeometry(1.38, 0.30, 4.42);
    const frame = new THREE.Mesh(frameGeo, gunmetalCage);
    frame.position.set(0, 0.05, 0.02);
    frame.castShadow = true;
    frame.receiveShadow = true;
    this.chassisGroup.add(frame);

    const skidFrontGeo = new THREE.BoxGeometry(1.18, 0.1, 0.92);
    const skidFront = new THREE.Mesh(skidFrontGeo, matteSkid);
    skidFront.position.set(0, 0.06, -2.18);
    skidFront.rotation.x = 0.56;
    skidFront.castShadow = true;
    this.chassisGroup.add(skidFront);

    // Tubular front bull bar bumper
    const bumperCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.98, 0.30, -2.26),
      new THREE.Vector3(-0.74, 0.32, -2.52),
      new THREE.Vector3(0, 0.34, -2.60),
      new THREE.Vector3(0.74, 0.32, -2.52),
      new THREE.Vector3(0.98, 0.30, -2.26),
    ]);
    const bumperGeo = new THREE.TubeGeometry(bumperCurve, 16, 0.048, 8, false);
    const bumper = new THREE.Mesh(bumperGeo, gunmetalCage);
    bumper.castShadow = true;
    this.chassisGroup.add(bumper);

    // ─── 2. Sculpted Main Body, Wide Flared Baja Fenders & Racing Stripes ───
    const lowerBodyGeo = new THREE.BoxGeometry(1.92, 0.58, 4.56);
    const lowerBody = new THREE.Mesh(lowerBodyGeo, creamPaint);
    lowerBody.position.set(0, 0.44, 0.02);
    lowerBody.castShadow = true;
    lowerBody.receiveShadow = true;
    this.chassisGroup.add(lowerBody);

    // Hood sloped cowl
    const hoodGeo = new THREE.BoxGeometry(1.78, 0.18, 1.56);
    const hood = new THREE.Mesh(hoodGeo, creamPaint);
    hood.position.set(0, 0.74, -1.48);
    hood.rotation.x = 0.08;
    hood.castShadow = true;
    this.chassisGroup.add(hood);

    // Crimson racing hood/roof stripe + twin gold pinstripes
    const stripeGeo = new THREE.BoxGeometry(0.62, 0.03, 1.54);
    const hoodStripe = new THREE.Mesh(stripeGeo, crimsonPaint);
    hoodStripe.position.set(0, 0.835, -1.48);
    hoodStripe.rotation.x = 0.08;
    this.chassisGroup.add(hoodStripe);

    const goldLineGeo = new THREE.BoxGeometry(0.06, 0.034, 1.54);
    for (const s of [-0.36, 0.36]) {
      const gl = new THREE.Mesh(goldLineGeo, goldAccent);
      gl.position.set(s, 0.836, -1.48);
      gl.rotation.x = 0.08;
      this.chassisGroup.add(gl);
    }

    // Hood intake scoop
    const scoopGeo = new THREE.BoxGeometry(0.56, 0.12, 0.62);
    const scoop = new THREE.Mesh(scoopGeo, gunmetalCage);
    scoop.position.set(0, 0.88, -1.36);
    scoop.castShadow = true;
    this.chassisGroup.add(scoop);

    // Crimson side rockers
    const rockerGeo = new THREE.BoxGeometry(0.09, 0.22, 4.18);
    for (const s of [-0.96, 0.96]) {
      const rocker = new THREE.Mesh(rockerGeo, crimsonPaint);
      rocker.position.set(s, 0.28, 0.02);
      this.chassisGroup.add(rocker);
    }

    // Gold lower beltline stripe
    const beltGeo = new THREE.BoxGeometry(0.06, 0.07, 4.24);
    for (const s of [-0.965, 0.965]) {
      const belt = new THREE.Mesh(beltGeo, goldAccent);
      belt.position.set(s, 0.41, 0.02);
      this.chassisGroup.add(belt);
    }

    // Number plates on both doors
    const plateGeo = new THREE.PlaneGeometry(0.92, 0.42);
    const plateL = new THREE.Mesh(plateGeo, doorPlateMat);
    plateL.position.set(-0.975, 0.56, -0.18);
    plateL.rotation.y = -Math.PI / 2;
    this.chassisGroup.add(plateL);
    const plateR = new THREE.Mesh(plateGeo, doorPlateMat);
    plateR.position.set(0.975, 0.56, -0.18);
    plateR.rotation.y = Math.PI / 2;
    this.chassisGroup.add(plateR);

    // 4 Wide Trophy-Truck Flared Wheel Arches
    const flareShape = new THREE.Shape();
    flareShape.moveTo(-0.74, -0.05);
    flareShape.quadraticCurveTo(-0.62, 0.34, 0, 0.36);
    flareShape.quadraticCurveTo(0.62, 0.34, 0.74, -0.05);
    flareShape.lineTo(0.56, -0.05);
    flareShape.quadraticCurveTo(0.46, 0.22, 0, 0.24);
    flareShape.quadraticCurveTo(-0.46, 0.22, -0.56, -0.05);
    flareShape.closePath();
    const flareGeo = new THREE.ExtrudeGeometry(flareShape, {
      depth: 0.28,
      bevelEnabled: true,
      bevelSize: 0.025,
      bevelThickness: 0.025,
      bevelSegments: 2,
    });
    flareGeo.rotateY(Math.PI / 2);
    flareGeo.center();

    const flareCoords: Array<[number, number, number]> = [
      [-1.08, 0.62, -1.58],
      [1.08, 0.62, -1.58],
      [-1.10, 0.64, 1.58],
      [1.10, 0.64, 1.58],
    ];
    for (const [fx, fy, fz] of flareCoords) {
      const flare = new THREE.Mesh(flareGeo, crimsonPaint);
      flare.position.set(fx, fy, fz);
      flare.castShadow = true;
      this.chassisGroup.add(flare);
    }

    // ─── 3. Cab Greenhouse, Windshield & Roof Panel ───
    const cabShape = new THREE.Shape();
    cabShape.moveTo(-0.98, 0);
    cabShape.lineTo(-0.48, 0.68);
    cabShape.lineTo(0.76, 0.68);
    cabShape.lineTo(0.92, 0);
    cabShape.closePath();
    const cabGeo = new THREE.ExtrudeGeometry(cabShape, {
      depth: 1.54,
      bevelEnabled: true,
      bevelSize: 0.04,
      bevelThickness: 0.04,
      bevelSegments: 2,
    });
    cabGeo.rotateY(-Math.PI / 2);
    cabGeo.center();
    const cab = new THREE.Mesh(cabGeo, glassMat);
    cab.position.set(0, 1.03, -0.18);
    cab.castShadow = true;
    this.chassisGroup.add(cab);

    // Cream + crimson roof cap
    const roofGeo = new THREE.BoxGeometry(1.52, 0.08, 1.24);
    const roof = new THREE.Mesh(roofGeo, creamPaint);
    roof.position.set(0, 1.40, -0.02);
    roof.castShadow = true;
    this.chassisGroup.add(roof);
    const roofStripe = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.09, 1.26), crimsonPaint);
    roofStripe.position.set(0, 1.405, -0.02);
    this.chassisGroup.add(roofStripe);

    // ─── 4. External Tubular Roll Cage & Bed Rack ───
    const addTube = (pts: THREE.Vector3[], radius = 0.038, mat = gunmetalCage) => {
      const curve = new THREE.CatmullRomCurve3(pts);
      const geo = new THREE.TubeGeometry(curve, 12, radius, 7, false);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = true;
      this.chassisGroup.add(mesh);
      this.disposables.push(geo);
    };

    for (const s of [-0.78, 0.78]) {
      // A-pillar through roof rail down rear diagonal bed bar
      addTube([
        new THREE.Vector3(s, 0.72, -1.04),
        new THREE.Vector3(s * 0.96, 1.41, -0.58),
        new THREE.Vector3(s * 0.96, 1.41, 0.56),
        new THREE.Vector3(s, 0.78, 2.08),
      ]);
      // Side bed rail
      addTube([
        new THREE.Vector3(s, 0.76, 0.62),
        new THREE.Vector3(s, 0.76, 2.15),
      ], 0.032);
    }
    // Crossbars
    addTube([new THREE.Vector3(-0.76, 1.41, -0.54), new THREE.Vector3(0.76, 1.41, -0.54)], 0.036);
    addTube([new THREE.Vector3(-0.76, 1.41, 0.54), new THREE.Vector3(0.76, 1.41, 0.54)], 0.036);
    addTube([new THREE.Vector3(-0.78, 0.88, 1.88), new THREE.Vector3(0.78, 0.88, 1.88)], 0.034);
    addTube([new THREE.Vector3(-0.72, 1.18, 1.16), new THREE.Vector3(0.72, 1.18, 1.16)], 0.032);

    // Dual Angled Rear Spare Tires in Bed Rack (Signature Trophy Truck Silhouette!)
    const spareTireGeo = new THREE.CylinderGeometry(0.45, 0.45, 0.34, 18);
    spareTireGeo.rotateZ(Math.PI / 2);
    const spareRimGeo = new THREE.CylinderGeometry(0.24, 0.24, 0.36, 12);
    spareRimGeo.rotateZ(Math.PI / 2);
    for (const sx of [-0.28, 0.28]) {
      const spareGrp = new THREE.Group();
      const sTire = new THREE.Mesh(spareTireGeo, tireRubber);
      const sRim = new THREE.Mesh(spareRimGeo, goldAccent);
      spareGrp.add(sTire, sRim);
      spareGrp.position.set(sx, 0.88, 1.38);
      spareGrp.rotation.x = 0.52;
      spareGrp.castShadow = true;
      this.chassisGroup.add(spareGrp);
    }

    // Rear Roof Spoiler / Bed Tailgate Wing
    const wingGeo = new THREE.BoxGeometry(1.88, 0.07, 0.36);
    const wing = new THREE.Mesh(wingGeo, crimsonPaint);
    wing.position.set(0, 1.04, 2.22);
    wing.rotation.x = 0.14;
    wing.castShadow = true;
    this.chassisGroup.add(wing);
    for (const s of [-0.72, 0.72]) {
      const endPlate = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.26, 0.46), goldAccent);
      endPlate.position.set(s, 0.98, 2.20);
      this.chassisGroup.add(endPlate);
    }

    // ─── 5. Lights: Roof LED Bar, Twin Headlights, Amber Fog Lights, Emissive Brake Lights ───
    const barHousing = new THREE.Mesh(new THREE.BoxGeometry(1.36, 0.12, 0.14), gunmetalCage);
    barHousing.position.set(0, 1.49, -0.58);
    this.chassisGroup.add(barHousing);
    const ledStrip = new THREE.Mesh(new THREE.BoxGeometry(1.26, 0.075, 0.04), headlightMat);
    ledStrip.position.set(0, 1.49, -0.65);
    this.chassisGroup.add(ledStrip);

    // Front headlights
    const headGeo = new THREE.BoxGeometry(0.32, 0.14, 0.06);
    for (const s of [-0.66, 0.66]) {
      const hl = new THREE.Mesh(headGeo, headlightMat);
      hl.position.set(s, 0.56, -2.28);
      this.chassisGroup.add(hl);
    }
    // Lower amber Baja fog pods on bull bar
    const fogGeo = new THREE.CylinderGeometry(0.085, 0.085, 0.09, 10);
    fogGeo.rotateX(Math.PI / 2);
    for (const s of [-0.34, 0, 0.34]) {
      const pod = new THREE.Mesh(fogGeo, amberFogMat);
      pod.position.set(s, 0.42, -2.56);
      this.chassisGroup.add(pod);
    }

    // Rear tail/brake light bar (flares bright red when braking!)
    const tailGeo = new THREE.BoxGeometry(0.42, 0.14, 0.06);
    for (const s of [-0.68, 0.68]) {
      const tl = new THREE.Mesh(tailGeo, brakeMat);
      tl.position.set(s, 0.58, 2.30);
      this.chassisGroup.add(tl);
    }
    const chmsl = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.055, 0.05), brakeMat);
    chmsl.position.set(0, 1.38, 0.60);
    this.chassisGroup.add(chmsl);

    // Dual side exhaust tips
    const exGeo = new THREE.CylinderGeometry(0.06, 0.07, 0.48, 8);
    exGeo.rotateZ(Math.PI / 2);
    for (const s of [-0.96, 0.96]) {
      const ex = new THREE.Mesh(exGeo, matteSkid);
      ex.position.set(s, 0.22, 0.88);
      this.chassisGroup.add(ex);
    }

    // Hood camera anchor
    this.hoodCamAnchor.position.set(0, 1.18, -1.05);
    this.chassisGroup.add(this.hoodCamAnchor);

    // ─── 6. Articulated 4-Wheel Assemblies + Lower A-Arms + Coilover Shocks ───
    const tireGeo = new THREE.CylinderGeometry(physics.wheelRadius, physics.wheelRadius, 0.44, 24);
    tireGeo.rotateZ(Math.PI / 2);
    // Add chunky knobby tread blocks around circumference
    const treadGeo = new THREE.BoxGeometry(0.46, 0.055, 0.10);
    const rimGeo = new THREE.CylinderGeometry(0.27, 0.27, 0.46, 14);
    rimGeo.rotateZ(Math.PI / 2);
    const beadlockGeo = new THREE.TorusGeometry(0.255, 0.025, 8, 18);
    beadlockGeo.rotateY(Math.PI / 2);
    const hubGeo = new THREE.CylinderGeometry(0.11, 0.12, 0.49, 8);
    hubGeo.rotateZ(Math.PI / 2);

    const armGeo = new THREE.BoxGeometry(1, 0.075, 0.16);
    const shockGeo = new THREE.CylinderGeometry(0.045, 0.045, 1, 8);
    const springMat = new THREE.MeshStandardMaterial({
      color: '#B91C1C',
      roughness: 0.35,
      metalness: 0.45,
    });

    this.disposables.push(
      frameGeo,
      skidFrontGeo,
      bumperGeo,
      lowerBodyGeo,
      hoodGeo,
      stripeGeo,
      goldLineGeo,
      scoopGeo,
      rockerGeo,
      beltGeo,
      plateGeo,
      flareGeo,
      cabGeo,
      roofGeo,
      wingGeo,
      spareTireGeo,
      spareRimGeo,
      headGeo,
      fogGeo,
      tailGeo,
      exGeo,
      tireGeo,
      treadGeo,
      rimGeo,
      beadlockGeo,
      hubGeo,
      armGeo,
      shockGeo,
      springMat
    );

    for (let i = 0; i < 4; i++) {
      const w = physics.wheels[i];
      const knuckleGroup = new THREE.Group();
      const spinGroup = new THREE.Group();
      knuckleGroup.add(spinGroup);

      const tire = new THREE.Mesh(tireGeo, tireRubber);
      tire.castShadow = true;
      tire.receiveShadow = true;
      spinGroup.add(tire);

      // 16 chunky off-road lugs so wheel spin is super readable
      for (let t = 0; t < 16; t++) {
        const ang = (t / 16) * Math.PI * 2;
        const lug = new THREE.Mesh(treadGeo, tireRubber);
        lug.position.set(0, Math.sin(ang) * (physics.wheelRadius - 0.01), Math.cos(ang) * (physics.wheelRadius - 0.01));
        lug.rotation.x = -ang;
        spinGroup.add(lug);
      }

      const rim = new THREE.Mesh(rimGeo, gunmetalCage);
      spinGroup.add(rim);

      const sideSign = w.isLeft ? -1 : 1;
      const beadlock = new THREE.Mesh(beadlockGeo, goldAccent);
      beadlock.position.x = sideSign * 0.22;
      spinGroup.add(beadlock);

      // Two spoke bars on wheel face for unmistakable spin speed cue
      const spoke = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.44, 0.08), goldAccent);
      spoke.position.x = sideSign * 0.225;
      spinGroup.add(spoke);
      const spoke2 = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.08, 0.44), goldAccent);
      spoke2.position.x = sideSign * 0.225;
      spinGroup.add(spoke2);

      const hub = new THREE.Mesh(hubGeo, matteSkid);
      spinGroup.add(hub);

      // Lower A-arm control arm & red coilover shock strut attached to chassis
      const armMesh = new THREE.Mesh(armGeo, gunmetalCage);
      this.chassisGroup.add(armMesh);
      const shockMesh = new THREE.Mesh(shockGeo, springMat);
      this.chassisGroup.add(shockMesh);

      this.root.add(knuckleGroup);

      this.wheelRigs.push({
        knuckleGroup,
        spinGroup,
        armMesh,
        shockMesh,
        armPivotLocal: new THREE.Vector3(sideSign * 0.36, -0.02, w.hardpointLocal.z),
        shockTopLocal: new THREE.Vector3(sideSign * 0.62, 0.52, w.hardpointLocal.z),
        isLeft: w.isLeft,
      });
    }

    // ─── 7. Grounded Radial Contact Shadow Plane ───
    const shadowTex = this.createContactShadowTexture();
    const shadowGeo = new THREE.PlaneGeometry(3.4, 5.8);
    shadowGeo.rotateX(-Math.PI / 2);
    const shadowMat = new THREE.MeshBasicMaterial({
      map: shadowTex,
      transparent: true,
      opacity: 0.55,
      depthWrite: false,
    });
    this.contactShadow = new THREE.Mesh(shadowGeo, shadowMat);
    this.disposables.push(shadowTex, shadowGeo, shadowMat);
  }

  private createNumberPlateTexture(num: string, sub: string): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 128;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#F4EDE0';
    ctx.fillRect(0, 0, 256, 128);
    ctx.strokeStyle = '#B91C1C';
    ctx.lineWidth = 8;
    ctx.strokeRect(4, 4, 248, 120);
    ctx.fillStyle = '#D4A037';
    ctx.fillRect(8, 8, 240, 26);
    ctx.fillStyle = '#141518';
    ctx.font = '700 18px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(sub, 128, 27);
    ctx.font = '800 72px "Chakra Petch", sans-serif';
    ctx.fillText(num, 128, 100);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private createContactShadowTexture(): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 256;
    const ctx = c.getContext('2d')!;
    const grad = ctx.createRadialGradient(64, 128, 14, 64, 128, 108);
    grad.addColorStop(0, 'rgba(15, 10, 6, 0.92)');
    grad.addColorStop(0.55, 'rgba(15, 10, 6, 0.45)');
    grad.addColorStop(1, 'rgba(15, 10, 6, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 128, 256);
    return new THREE.CanvasTexture(c);
  }

  public getHoodCameraWorldPosition(out: THREE.Vector3): THREE.Vector3 {
    this.chassisGroup.updateMatrixWorld(true);
    return this.hoodCamAnchor.getWorldPosition(out);
  }

  public syncFromPhysics(physics: TrophyTruckPhysics, isBraking: boolean, groundHeightBelow: number): void {
    // Sync chassis transform
    this.chassisGroup.position.copy(physics.position);
    this.chassisGroup.quaternion.copy(physics.quaternion);

    // Flare brake lights strongly on brake or handbrake
    const targetEmissive = isBraking ? 4.8 : 0.85;
    for (const m of this.brakeLightMats) {
      m.emissiveIntensity = targetEmissive;
    }

    // Update contact shadow right on the terrain below the truck
    const clearance = Math.max(0, physics.position.y - groundHeightBelow - 0.9);
    const fade = THREE.MathUtils.clamp(1 - clearance / 5.5, 0.08, 1);
    this._tmpEuler.setFromQuaternion(physics.quaternion, 'YXZ');
    this.contactShadow.position.set(physics.position.x, groundHeightBelow + 0.09, physics.position.z);
    this.contactShadow.rotation.set(0, this._tmpEuler.y, 0);
    this.contactShadow.scale.setScalar(1 + clearance * 0.14);
    (this.contactShadow.material as THREE.MeshBasicMaterial).opacity = 0.56 * fade;

    // Update articulated wheel knuckles, spin, control arms & coilover shocks
    const chassisInvQuat = this._tmpInvQuat.copy(physics.quaternion).invert();

    for (let i = 0; i < 4; i++) {
      const w = physics.wheels[i];
      const rig = this.wheelRigs[i];

      // World wheel center
      rig.knuckleGroup.position.copy(w.worldWheelCenter);
      rig.knuckleGroup.quaternion.copy(physics.quaternion);
      rig.knuckleGroup.rotateY(w.steerAngle);

      rig.spinGroup.rotation.x = -w.spinAngle;

      // Wheel center in chassis local space to orient A-arm and shock absorber
      this._tmpA.copy(w.worldWheelCenter).sub(physics.position).applyQuaternion(chassisInvQuat);

      // Lower A-arm connects armPivotLocal -> wheel hub inner edge
      this._tmpB.copy(this._tmpA);
      this._tmpB.x += rig.isLeft ? 0.22 : -0.22;
      const armCenter = this._tmpDir.copy(rig.armPivotLocal).add(this._tmpB).multiplyScalar(0.5);
      const armLen = rig.armPivotLocal.distanceTo(this._tmpB);
      rig.armMesh.position.copy(armCenter);
      rig.armMesh.scale.set(armLen, 1, 1);
      const dx = this._tmpB.x - rig.armPivotLocal.x;
      const dy = this._tmpB.y - rig.armPivotLocal.y;
      rig.armMesh.rotation.set(0, 0, Math.atan2(dy, dx));

      // Coilover shock strut connects shockTopLocal -> mid-arm point
      const shockBot = this._tmpB.lerp(rig.armPivotLocal, 0.35);
      const shockLen = rig.shockTopLocal.distanceTo(shockBot);
      rig.shockMesh.position.copy(rig.shockTopLocal).add(shockBot).multiplyScalar(0.5);
      rig.shockMesh.scale.set(1, shockLen, 1);
      const sDir = this._tmpA.copy(shockBot).sub(rig.shockTopLocal).normalize();
      rig.shockMesh.quaternion.setFromUnitVectors(this._upY, sDir);
    }
  }

  public dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}

/**
 * Lightweight translucent ghost truck silhouette replaying the player's best lap.
 */
export class GhostTruckVisual {
  public readonly group = new THREE.Group();
  private disposables: Array<{ dispose: () => void }> = [];

  constructor() {
    const ghostMat = new THREE.MeshBasicMaterial({
      color: '#38BDF8',
      transparent: true,
      opacity: 0.24,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const edgeMat = new THREE.LineBasicMaterial({
      color: '#7DD3FC',
      transparent: true,
      opacity: 0.55,
    });

    const bodyGeo = new THREE.BoxGeometry(1.94, 0.62, 4.55);
    const body = new THREE.Mesh(bodyGeo, ghostMat);
    body.position.set(0, 0.44, 0);
    const bodyEdge = new THREE.LineSegments(new THREE.EdgesGeometry(bodyGeo), edgeMat);
    body.add(bodyEdge);

    const cabGeo = new THREE.BoxGeometry(1.56, 0.64, 1.85);
    const cab = new THREE.Mesh(cabGeo, ghostMat);
    cab.position.set(0, 1.05, -0.18);
    const cabEdge = new THREE.LineSegments(new THREE.EdgesGeometry(cabGeo), edgeMat);
    cab.add(cabEdge);

    const wheelGeo = new THREE.CylinderGeometry(0.49, 0.49, 0.42, 12);
    wheelGeo.rotateZ(Math.PI / 2);
    const wheelPos: Array<[number, number, number]> = [
      [-1.08, -0.15, -1.58],
      [1.08, -0.15, -1.58],
      [-1.10, -0.15, 1.58],
      [1.10, -0.15, 1.58],
    ];
    for (const [wx, wy, wz] of wheelPos) {
      const wm = new THREE.Mesh(wheelGeo, ghostMat);
      wm.position.set(wx, wy, wz);
      this.group.add(wm);
    }

    this.group.add(body, cab);
    this.group.visible = false;
    this.disposables.push(ghostMat, edgeMat, bodyGeo, cabGeo, wheelGeo);
  }

  public dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}
