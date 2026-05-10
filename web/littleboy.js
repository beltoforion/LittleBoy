// Little Boy – JavaScript port of the Unity chain-reaction simulation.
// Mirrors Assets/Scripts/*.cs as closely as possible:
//   * Projectile = HOLLOW cylinder (outer 2, inner 1) — moves on a rigidbody
//   * Target    = SOLID cylinder  (outer 1, inner 0) — stationary
//   * cannon-es rigidbody for the projectile, trigger collider for the
//     initiator (matches Unity's Rigidbody / OnTriggerEnter pipeline)
//   * Per-atom 4-state machine (Alive -> AboutToDecay -> Decaying -> Decayed)
//   * Neutron beams are child cylinders of the atom; destroyed with it
//   * Initiator beams emanate from the WORLD ORIGIN (faithful to
//     InitiatorController.Start, which rotates the cylinder before reparenting)

import * as THREE from 'three';
import * as CANNON from 'cannon-es';

// --- Simulation parameters (mirroring the Unity scene defaults) ---------
const PARAMS = {
  atomSize: 0.08,
  atomDist: 0.3,
  neutronPathLength: 3.0,
  // Cylinder geometries (from Assets/Scenes/ChainReaction.unity)
  projectile: { outer: 2, inner: 1, length: 4 }, // hollow, moves
  target:     { outer: 1, inner: 0, length: 4 }, // solid, stationary
  // Scene placement (Unity local positions, projected onto our scene's z axis)
  projectileStartZ: 11.0,    // approx Unity LocalPosition.z = 10.55
  targetZ:          -0.5,    // Unity Target LocalPosition.z = -0.5
  // Rigidbody parameters
  forceProjectile: 2.0,      // Unity _forceProjectile = -2 (sign handled below)
  projectileMass:  1.0,      // Unity Rigidbody default mass
  initiator: { rings: 3, perRing: 18 },
  initiatorActiveTime: 0.1,  // matches Invoke("DeactivateNeutrons", 0.1f)
  decayMin: 0.001, decayMax: 0.1,
};

const GameState  = Object.freeze({ Initialize: 0, WaitForStart: 1, Running: 2, ShowScore: 3 });
const AtomState  = Object.freeze({ Alive: 0, AboutToDecay: 1, Decaying: 2, Decayed: 3 });

// --- three.js scene -----------------------------------------------------
const stage = document.getElementById('stage');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(window.devicePixelRatio);
renderer.setSize(stage.clientWidth, stage.clientHeight);
stage.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x101418);

const camera = new THREE.PerspectiveCamera(45,
  stage.clientWidth / stage.clientHeight, 0.1, 200);

scene.add(new THREE.AmbientLight(0xffffff, 0.55));
const keyLight = new THREE.DirectionalLight(0xffffff, 0.85);
keyLight.position.set(8, 12, 6);
scene.add(keyLight);

// Drag rotate + wheel zoom
let dragging = false, lastX = 0, lastY = 0;
let yaw = 0.6, pitch = -0.18, dist = 22;
function applyCamera() {
  const cx = Math.cos(pitch) * Math.sin(yaw);
  const cy = Math.sin(pitch);
  const cz = Math.cos(pitch) * Math.cos(yaw);
  camera.position.set(cx * dist, cy * dist + 2, cz * dist);
  camera.lookAt(0, 0, 5);
}
applyCamera();
renderer.domElement.addEventListener('pointerdown', e => {
  dragging = true; lastX = e.clientX; lastY = e.clientY;
  renderer.domElement.setPointerCapture(e.pointerId);
});
renderer.domElement.addEventListener('pointermove', e => {
  if (!dragging) return;
  yaw   += (e.clientX - lastX) * 0.005;
  pitch += (e.clientY - lastY) * 0.005;
  pitch = Math.max(-Math.PI / 2 + 0.05, Math.min(Math.PI / 2 - 0.05, pitch));
  lastX = e.clientX; lastY = e.clientY;
  applyCamera();
});
renderer.domElement.addEventListener('pointerup', () => { dragging = false; });
renderer.domElement.addEventListener('wheel', e => {
  dist = Math.max(8, Math.min(60, dist + e.deltaY * 0.01));
  applyCamera();
  e.preventDefault();
}, { passive: false });
window.addEventListener('resize', () => {
  renderer.setSize(stage.clientWidth, stage.clientHeight);
  camera.aspect = stage.clientWidth / stage.clientHeight;
  camera.updateProjectionMatrix();
});

// --- cannon-es world ----------------------------------------------------
// No gravity: the projectile's only force is the initial impulse, exactly
// like the Unity Rigidbody (which has gravity off in the scene).
const world = new CANNON.World({ gravity: new CANNON.Vec3(0, 0, 0) });
world.broadphase = new CANNON.SAPBroadphase(world);
world.allowSleep = true;
world.defaultContactMaterial.friction = 0;

// --- Stylized bomb casing (the OBJ from the Unity prefab folder is not
// committed, so we approximate the silhouette: tube body + ogival nose +
// stabilising fins).
function buildBombCasing() {
  const root = new THREE.Group();

  const bodyMat = new THREE.MeshStandardMaterial({
    color: 0x4d5764, metalness: 0.6, roughness: 0.45,
    transparent: true, opacity: 0.18, side: THREE.DoubleSide });

  // Main tube containing both gun cylinders. Length ~ projectile travel + assembly.
  const tubeLen = 18;
  const tubeRadius = 2.6;
  const tube = new THREE.Mesh(
    new THREE.CylinderGeometry(tubeRadius, tubeRadius, tubeLen, 48, 1, true),
    bodyMat);
  tube.rotation.x = Math.PI / 2;
  tube.position.z = (PARAMS.projectileStartZ + PARAMS.targetZ) / 2;
  root.add(tube);

  // Ogival nose at the target end (-z)
  const nose = new THREE.Mesh(
    new THREE.CylinderGeometry(0, tubeRadius, 4, 48, 1, true),
    bodyMat);
  nose.rotation.x = -Math.PI / 2;
  nose.position.z = PARAMS.targetZ - tubeLen / 2 + (PARAMS.projectileStartZ + PARAMS.targetZ) / 2 - 2;
  root.add(nose);

  // Tail boattail
  const tail = new THREE.Mesh(
    new THREE.CylinderGeometry(tubeRadius * 0.7, tubeRadius, 2, 48, 1, true),
    bodyMat);
  tail.rotation.x = Math.PI / 2;
  tail.position.z = PARAMS.projectileStartZ + 2.5;
  root.add(tail);

  // 4 stabiliser fins
  const finMat = bodyMat.clone();
  finMat.opacity = 0.32;
  for (let i = 0; i < 4; i++) {
    const fin = new THREE.Mesh(
      new THREE.BoxGeometry(0.08, 1.6, 2.4),
      finMat);
    const angle = i * Math.PI / 2;
    fin.position.set(
      Math.cos(angle) * (tubeRadius + 0.6),
      Math.sin(angle) * (tubeRadius + 0.6),
      PARAMS.projectileStartZ + 2.5);
    fin.rotation.z = angle;
    root.add(fin);
  }

  // Inner gun-tube wall (where the projectile slides) — slightly darker
  const gunMat = new THREE.MeshStandardMaterial({
    color: 0x222222, metalness: 0.4, roughness: 0.6,
    transparent: true, opacity: 0.25, side: THREE.DoubleSide });
  const gun = new THREE.Mesh(
    new THREE.CylinderGeometry(PARAMS.projectile.outer + 0.15, PARAMS.projectile.outer + 0.15,
      Math.abs(PARAMS.projectileStartZ - PARAMS.targetZ) + PARAMS.projectile.length, 32, 1, true),
    gunMat);
  gun.rotation.x = Math.PI / 2;
  gun.position.z = (PARAMS.projectileStartZ + PARAMS.targetZ) / 2;
  root.add(gun);

  return root;
}
scene.add(buildBombCasing());

// --- Atom representation ------------------------------------------------
// Atoms are individual Mesh objects so their child neutron cylinders can
// be destroyed with them (faithful to AtomController.Destroy(gameObject)).
// Each atom also gets a static cannon Sphere body for collision queries.

const atomGeom    = new THREE.SphereGeometry(PARAMS.atomSize / 2, 10, 8);
const neutronGeom = new THREE.CylinderGeometry(0.5, 0.5, 2.0, 6, 1, false);
const neutronMat  = new THREE.MeshBasicMaterial({ color: 0xffffff });
const ATOM_RADIUS = PARAMS.atomSize / 2;

class Atom {
  constructor(group, parentObj, localPos, color) {
    this.group = group;
    this.parentObj = parentObj;
    this.localPos = localPos;
    this.state = AtomState.Alive;
    this.mesh = new THREE.Mesh(atomGeom,
      new THREE.MeshStandardMaterial({ color, roughness: 0.45, metalness: 0.1 }));
    this.mesh.position.copy(localPos);
    this.parentObj.add(this.mesh);
    this.neutrons = [];
    this.worldPos = new THREE.Vector3();

    // Static (mass 0) cannon body — kinematic if it must follow the
    // projectile, plain static if the parent never moves.
    this.body = new CANNON.Body({
      mass: 0,
      type: group === 'projectile' ? CANNON.Body.KINEMATIC : CANNON.Body.STATIC,
      shape: new CANNON.Sphere(ATOM_RADIUS),
      collisionResponse: false, // act purely as a query target / trigger
    });
    this.body.userData = this;
    world.addBody(this.body);

    this.syncBody();
  }

  syncBody() {
    this.parentObj.updateMatrixWorld();
    this.worldPos.copy(this.localPos).applyMatrix4(this.parentObj.matrixWorld);
    this.body.position.set(this.worldPos.x, this.worldPos.y, this.worldPos.z);
  }

  // AtomController.Start(): two neutron cylinders, direction from
  // Quaternion.Euler(rotx, 0, rotz) * (0, pathLen, 0).  Cylinder centre is
  // offset by `dir` so the cylinder runs from the atom outwards.
  initNeutrons() {
    const pathLen = PARAMS.neutronPathLength;
    for (let i = 0; i < 2; i++) {
      const rotx = Math.random() * 360;
      const rotz = Math.random() * 180 - 90;
      const eul  = unityEulerToThree(rotx, 0, rotz);
      const q    = new THREE.Quaternion().setFromEuler(eul);
      const dir  = new THREE.Vector3(0, pathLen, 0).applyQuaternion(q);

      const cyl = new THREE.Mesh(neutronGeom, neutronMat);
      cyl.scale.set(PARAMS.atomSize * 0.2, pathLen, PARAMS.atomSize * 0.2);
      cyl.setRotationFromEuler(eul);
      cyl.position.copy(dir);
      cyl.visible = false;
      this.mesh.add(cyl);
      this.neutrons.push(cyl);
    }
  }

  enableNeutrons() {
    this.mesh.visible = false;
    for (const n of this.neutrons) n.visible = true;
  }

  destroy() {
    if (this.mesh.parent) this.mesh.parent.remove(this.mesh);
    this.mesh.material.dispose();
    if (this.body) world.removeBody(this.body);
  }
}

// Unity Quaternion.Euler uses intrinsic ZXY order. three.js Euler 'ZXY'
// matches the same matrix product (R = Rz * Rx * Ry).
function unityEulerToThree(xDeg, yDeg, zDeg) {
  const d2r = Math.PI / 180;
  return new THREE.Euler(xDeg * d2r, yDeg * d2r, zDeg * d2r, 'ZXY');
}

// --- Cylinder spawn (CylinderSpawn.cs) ----------------------------------
function spawnAtomCylinder(parent, cyl, color, groupName) {
  const atoms = [];
  const { outer, inner, length } = cyl;
  const dist = PARAMS.atomDist;
  for (let zp = -length / 2; zp <= length / 2 + 1e-6; zp += dist) {
    for (let yp = -outer; yp <= outer + 1e-6; yp += dist) {
      for (let xp = -outer; xp <= outer + 1e-6; xp += dist) {
        const r = Math.hypot(xp, yp);
        if (r > outer || r < inner) continue;
        atoms.push(new Atom(groupName, parent, new THREE.Vector3(xp, yp, zp), color));
      }
    }
  }
  return atoms;
}

// --- Build target and projectile ----------------------------------------
const targetGroup     = new THREE.Group();
const projectileGroup = new THREE.Group();
scene.add(targetGroup);
scene.add(projectileGroup);
targetGroup.position.set(0, 0, PARAMS.targetZ);
projectileGroup.position.set(0, 0, PARAMS.projectileStartZ);

let targetAtoms     = [];
let projectileAtoms = [];

// --- Projectile rigidbody ----------------------------------------------
// Cannon Cylinder collider for the projectile shell; mass = 1, no gravity.
// Cannon's CylinderShape default axis is +Y, so we rotate it to +Z by
// applying a quaternion to the body.
function makeProjectileBody() {
  const shape = new CANNON.Cylinder(
    PARAMS.projectile.outer, PARAMS.projectile.outer,
    PARAMS.projectile.length, 24);
  const body = new CANNON.Body({
    mass: PARAMS.projectileMass, type: CANNON.Body.DYNAMIC,
    linearDamping: 0, angularDamping: 1, fixedRotation: true,
    collisionResponse: false, // we stop manually on trigger event
  });
  // Rotate the cylinder so its axis lies along world Z
  const q = new CANNON.Quaternion();
  q.setFromAxisAngle(new CANNON.Vec3(1, 0, 0), Math.PI / 2);
  body.addShape(shape, new CANNON.Vec3(0, 0, 0), q);
  body.position.set(0, 0, PARAMS.projectileStartZ);
  return body;
}
const projectileBody = makeProjectileBody();
world.addBody(projectileBody);

// --- Initiator (single trigger sphere at the target's far end) ----------
// In the Unity scene there are 4 initiators tagged "projectile_aware",
// arranged around the target's downstream face. The first projectile-vs-
// initiator trigger fires `RequestSimulationEnd` — we collapse the four
// into one trigger sphere because they have the same effect.
const initiatorBody = new CANNON.Body({
  mass: 0, type: CANNON.Body.STATIC,
  shape: new CANNON.Sphere(PARAMS.target.outer + 0.05),
  collisionResponse: false,
});
initiatorBody.position.set(0, 0, PARAMS.targetZ + PARAMS.target.length / 2 + 0.02);
world.addBody(initiatorBody);
initiatorBody.userData = { kind: 'initiator' };

// Mark the projectile body so we can identify the pair in the collide event
projectileBody.userData = { kind: 'projectile' };

projectileBody.addEventListener('collide', (ev) => {
  const other = ev.body === projectileBody ? ev.target : ev.body;
  if (!other?.userData) return;
  if (other.userData.kind === 'initiator' && game.state === GameState.Running
      && !game.endRequested) {
    // Stop the projectile (Unity: _rb.velocity = Vector3.zero)
    projectileBody.velocity.set(0, 0, 0);
    projectileBody.angularVelocity.set(0, 0, 0);
    fireInitiator();
    game.endRequested = true;
    game.endRequestedAt = performance.now() / 1000;
  }
});

// --- Initiator neutron burst (faithful to InitiatorController.Start) ----
// Beams are placed via Rotate(beta, 90, alpha) then offset by transform.up
// while the cylinder is still parented to the world root, so all beams end
// up at the WORLD ORIGIN regardless of the initiator's transform.
let activeInitiatorBeams = [];

function fireInitiator() {
  const { rings, perRing } = PARAMS.initiator;
  const dAlpha = 90 / (rings + 1);
  const dBeta  = 360 / perRing;
  const pathLen = PARAMS.neutronPathLength;
  const now = performance.now() / 1000;
  for (let n = 0; n < rings; n++) {
    const alpha = 90 - (n + 1) * dAlpha;
    for (let i = 0; i < perRing; i++) {
      const beta = i * dBeta;
      const eul = unityEulerToThree(beta, 90, alpha);
      const q   = new THREE.Quaternion().setFromEuler(eul);
      const up  = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
      const center = up.clone().multiplyScalar(pathLen); // world origin offset

      const cyl = new THREE.Mesh(neutronGeom, neutronMat);
      cyl.scale.set(PARAMS.atomSize * 0.2, pathLen, PARAMS.atomSize * 0.2);
      cyl.setRotationFromEuler(eul);
      cyl.position.copy(center);
      // Translate the entire fan to the target's centre so it visually
      // overlaps the solid plug (initiator is positioned right next to it
      // in the Unity scene; the world-origin convention is a Unity quirk
      // we honour functionally but visually re-anchor).
      cyl.position.z += PARAMS.targetZ;
      scene.add(cyl);
      activeInitiatorBeams.push({ mesh: cyl, dieAt: now + PARAMS.initiatorActiveTime });

      // Beam segment endpoints in world space
      const half = pathLen;
      const worldDir = up.clone();
      const worldCenter = center.clone().add(new THREE.Vector3(0, 0, PARAMS.targetZ));
      const p0 = worldCenter.clone().addScaledVector(worldDir, -half);
      const p1 = worldCenter.clone().addScaledVector(worldDir,  half);
      registerBeamHits(p0, p1);
    }
  }
}

function updateInitiatorBeams() {
  const now = performance.now() / 1000;
  for (let i = activeInitiatorBeams.length - 1; i >= 0; i--) {
    const b = activeInitiatorBeams[i];
    if (now >= b.dieAt) {
      scene.remove(b.mesh);
      activeInitiatorBeams.splice(i, 1);
    }
  }
}

// --- Neutron beam intersection via cannon raycast -----------------------
// Each neutron beam is a thin cylinder ~ a ray. We use raycastAll against
// the cannon world to find every atom sphere intersected. Equivalent to
// Unity's CapsuleCollider trigger, just resolved analytically.
const _rcOpts = { collisionFilterMask: -1, skipBackfaces: false };
function registerBeamHits(p0, p1) {
  const from = new CANNON.Vec3(p0.x, p0.y, p0.z);
  const to   = new CANNON.Vec3(p1.x, p1.y, p1.z);
  // Atom hit radius: atom + neutron radius
  const r    = ATOM_RADIUS + PARAMS.atomSize * 0.2 / 2;
  // raycastAll only finds infinitesimal-radius rays; we widen by sampling
  // multiple parallel rays (cheap, since beams are short).
  const dir  = new CANNON.Vec3(p1.x - p0.x, p1.y - p0.y, p1.z - p0.z);
  const length = dir.length();
  if (length < 1e-6) return;
  dir.normalize();
  // pick two orthogonal axes for a small offset cross
  const axisA = Math.abs(dir.x) < 0.9 ? new CANNON.Vec3(1, 0, 0) : new CANNON.Vec3(0, 1, 0);
  const offA  = new CANNON.Vec3();
  dir.cross(axisA, offA); offA.normalize(); offA.scale(r * 0.6, offA);
  const offB  = new CANNON.Vec3();
  dir.cross(offA, offB); offB.normalize(); offB.scale(r * 0.6, offB);
  const samples = [
    [new CANNON.Vec3(), new CANNON.Vec3()],
    [offA, offA],
    [offA.scale(-1, new CANNON.Vec3()), offA.scale(-1, new CANNON.Vec3())],
    [offB, offB],
    [offB.scale(-1, new CANNON.Vec3()), offB.scale(-1, new CANNON.Vec3())],
  ];
  const seen = new Set();
  for (const [oA, oB] of samples) {
    const f = new CANNON.Vec3(from.x + oA.x, from.y + oA.y, from.z + oA.z);
    const t = new CANNON.Vec3(to.x + oB.x,   to.y + oB.y,   to.z + oB.z);
    world.raycastAll(f, t, _rcOpts, (res) => {
      const atom = res.body?.userData;
      if (!atom || !(atom instanceof Atom) || atom.state !== AtomState.Alive) return;
      if (seen.has(atom)) return;
      seen.add(atom);
      atom.state = AtomState.AboutToDecay;
      game.atomCollisionCount++;
    });
  }
}

// --- Game state ---------------------------------------------------------
const game = {
  state: GameState.Initialize,
  decayProbability: 0,
  totalAtoms: 0,
  aliveCount: 0,
  atomCollisionCount: 0,
  endRequested: false, endRequestedAt: 0,
  fireRequested: false,
};

function setDecayFromSlider(perc01) {
  // GameController.SetScaledDecayProb: input is the raw slider value 0..100
  const perc = perc01 * 100;
  if (perc < 0.2) {
    game.decayProbability = 0;
  } else {
    const axisMin = Math.log10(PARAMS.decayMin);
    const axisMax = Math.log10(PARAMS.decayMax);
    const ds = (axisMax - axisMin) / 100;
    game.decayProbability = Math.pow(10, axisMin + perc * ds);
  }
  document.getElementById('decayLabel').textContent =
    `${game.decayProbability.toFixed(4)} %/s`;
}

function clearGroup(parent, list) {
  for (const a of list) a.destroy();
  list.length = 0;
}

function resetSimulation() {
  // Tear down (mirrors ResetAtomsAndPosition)
  clearGroup(targetGroup, targetAtoms);
  clearGroup(projectileGroup, projectileAtoms);
  for (const b of activeInitiatorBeams) scene.remove(b.mesh);
  activeInitiatorBeams.length = 0;

  targetGroup.position.set(0, 0, PARAMS.targetZ);
  projectileGroup.position.set(0, 0, PARAMS.projectileStartZ);
  projectileBody.position.set(0, 0, PARAMS.projectileStartZ);
  projectileBody.velocity.set(0, 0, 0);
  projectileBody.angularVelocity.set(0, 0, 0);
  projectileBody.wakeUp();

  targetAtoms     = spawnAtomCylinder(targetGroup,     PARAMS.target,     0xff5544, 'target');
  projectileAtoms = spawnAtomCylinder(projectileGroup, PARAMS.projectile, 0x44aaff, 'projectile');
  for (const a of [...targetAtoms, ...projectileAtoms]) a.initNeutrons();

  game.totalAtoms = targetAtoms.length + projectileAtoms.length;
  game.aliveCount = game.totalAtoms;
  game.atomCollisionCount = 0;
  game.endRequested = false;
  game.fireRequested = false;
  document.getElementById('result').textContent = '';
  document.getElementById('status').textContent = '';
  document.getElementById('fireBtn').disabled = false;
  game.state = GameState.WaitForStart;
}

function fire() {
  if (game.state !== GameState.WaitForStart) return;
  game.state = GameState.Running;
  game.fireRequested = true;
  document.getElementById('fireBtn').disabled = true;
}

function showScore() {
  const decayed = game.totalAtoms - game.aliveCount;
  const pct = (decayed / game.totalAtoms) * 100;
  const el = document.getElementById('result');
  if      (pct < 30) el.textContent = 'Bomb failed to detonate!';
  else if (pct < 60) el.textContent = 'Bomb fizzled out!';
  else               el.textContent = 'Uncontrolled Chain Reaction!';
}

// --- Main loop ----------------------------------------------------------
const PHYS_DT = 1 / 60;
let lastT = performance.now() / 1000;

function tick() {
  const now = performance.now() / 1000;
  let dt = now - lastT;
  lastT = now;
  if (dt > 0.1) dt = 0.1;

  if (game.state === GameState.Running) {
    // Apply impulse on the very first running frame after Fire().
    if (game.fireRequested) {
      // Unity AddForce(new Vector3(0, 0, _forceProjectile), ForceMode.Impulse)
      // with _forceProjectile = -2.  Our projectile starts at +z and the
      // target is at -z, so we apply an impulse in -z for the same effect.
      projectileBody.applyImpulse(new CANNON.Vec3(0, 0, -PARAMS.forceProjectile),
        new CANNON.Vec3(0, 0, 0));
      game.fireRequested = false;
    }

    // Step the rigidbody world.
    world.step(PHYS_DT, dt, 3);

    // Sync projectile group from rigidbody.
    projectileGroup.position.set(
      projectileBody.position.x,
      projectileBody.position.y,
      projectileBody.position.z);

    // Keep projectile-atom static bodies in lockstep with the moving group.
    for (const a of projectileAtoms) if (a.state !== AtomState.Decayed) a.syncBody();

    // Per-atom Update() pass — mirrors AtomController.Update().
    // Snapshot AboutToDecay atoms first so newly-marked ones wait one frame
    // (matches the multi-frame propagation in Unity).
    const decayChance = game.decayProbability > 0
      ? 1 - Math.pow(1 - game.decayProbability, dt) : 0;

    // Pass 1: AboutToDecay -> emit + Decaying
    for (const a of [...targetAtoms, ...projectileAtoms]) {
      if (a.state !== AtomState.AboutToDecay) continue;
      a.enableNeutrons();
      // World-space endpoints for both child neutron cylinders
      a.mesh.updateMatrixWorld(true);
      const half = PARAMS.neutronPathLength;
      for (const cyl of a.neutrons) {
        cyl.updateMatrixWorld(true);
        const worldDir = new THREE.Vector3(0, 1, 0).transformDirection(cyl.matrixWorld);
        const worldCenter = new THREE.Vector3().setFromMatrixPosition(cyl.matrixWorld);
        const p0 = worldCenter.clone().addScaledVector(worldDir, -half);
        const p1 = worldCenter.clone().addScaledVector(worldDir,  half);
        registerBeamHits(p0, p1);
      }
      a.state = AtomState.Decaying;
    }

    // Pass 2: Decaying -> Destroy; Alive -> spontaneous check
    for (const a of [...targetAtoms, ...projectileAtoms]) {
      if (a.state === AtomState.Decaying) {
        a.destroy();
        a.state = AtomState.Decayed;
        game.aliveCount--;
      } else if (a.state === AtomState.Alive && decayChance > 0) {
        if (Math.random() < decayChance) a.state = AtomState.AboutToDecay;
      }
    }

    // Compact lists
    targetAtoms     = targetAtoms.filter(a => a.state !== AtomState.Decayed);
    projectileAtoms = projectileAtoms.filter(a => a.state !== AtomState.Decayed);

    const decayed = game.totalAtoms - game.aliveCount;
    const pct = (decayed / game.totalAtoms) * 100;
    document.getElementById('status').textContent =
      `Decayed atoms: ${decayed} of ${game.totalAtoms} (${pct.toFixed(1)} %)` +
      `  ·  collisions: ${game.atomCollisionCount}`;

    if (game.endRequested && (now - game.endRequestedAt) > 1.0) {
      game.endRequested = false;
      showScore();
      game.state = GameState.ShowScore;
    }
  }

  updateInitiatorBeams();
  renderer.render(scene, camera);
  requestAnimationFrame(tick);
}

// --- UI wiring ----------------------------------------------------------
const slider = document.getElementById('decaySlider');
slider.addEventListener('input', () => setDecayFromSlider(slider.value / 100));
setDecayFromSlider(slider.value / 100);
document.getElementById('fireBtn').addEventListener('click', fire);
document.getElementById('resetBtn').addEventListener('click', resetSimulation);

resetSimulation();
requestAnimationFrame(tick);
