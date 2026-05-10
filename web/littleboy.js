// Little Boy – JavaScript port of the Unity chain-reaction simulation.
// Original Unity sources live in ../Assets/Scripts. This applet keeps the
// same physical idea but replaces Unity's collider/rigidbody pipeline with a
// lightweight, deterministic per-frame simulation on top of three.js.

import * as THREE from 'three';

// --- Simulation parameters (mirroring the Unity scene defaults) ---------
const PARAMS = {
  atomSize: 0.08,          // atom diameter (Unity localScale)
  atomDist: 0.3,           // spacing between atoms inside the cylinders
  neutronPathLength: 3.0,  // length of an emitted neutron beam
  projectile: { outer: 1, inner: 0, length: 4 },
  target:     { outer: 2, inner: 1, length: 4 },
  // gun geometry: projectile starts behind the target, then slides along +z
  projectileStartZ: -8,
  projectileFireZ:  -0.001, // stop position: projectile annulus fills target bore
  projectileSpeed:  6,      // units / second once fired
  initiator: { rings: 3, perRing: 18 },
  // decay slider mapping (matches GameController.SetScaledDecayProb)
  decayMin: 0.001, decayMax: 0.1,
};

const GameState = Object.freeze({
  Initialize: 0, WaitForStart: 1, Running: 2, ShowScore: 3,
});

// --- three.js scene -----------------------------------------------------
const stage = document.getElementById('stage');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(window.devicePixelRatio);
renderer.setSize(stage.clientWidth, stage.clientHeight);
stage.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x101418);
scene.fog = new THREE.Fog(0x101418, 25, 60);

const camera = new THREE.PerspectiveCamera(45,
  stage.clientWidth / stage.clientHeight, 0.1, 200);

const cameraRig = new THREE.Object3D();
scene.add(cameraRig);
cameraRig.add(camera);
camera.position.set(0, 4, 14);
camera.lookAt(0, 0, 0);

scene.add(new THREE.AmbientLight(0xffffff, 0.5));
const keyLight = new THREE.DirectionalLight(0xffffff, 0.9);
keyLight.position.set(8, 12, 6);
scene.add(keyLight);

// --- Mouse rotation + wheel zoom ---------------------------------------
let dragging = false, lastX = 0, lastY = 0;
let yaw = 0, pitch = -0.15, dist = 14;
function applyCamera() {
  const cx = Math.cos(pitch) * Math.sin(yaw);
  const cy = Math.sin(pitch);
  const cz = Math.cos(pitch) * Math.cos(yaw);
  camera.position.set(cx * dist, cy * dist + 4, cz * dist);
  camera.lookAt(0, 0, 0);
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
  dist = Math.max(6, Math.min(40, dist + e.deltaY * 0.01));
  applyCamera();
  e.preventDefault();
}, { passive: false });

window.addEventListener('resize', () => {
  renderer.setSize(stage.clientWidth, stage.clientHeight);
  camera.aspect = stage.clientWidth / stage.clientHeight;
  camera.updateProjectionMatrix();
});

// --- Geometry helpers ---------------------------------------------------
// Atoms are rendered with a single InstancedMesh per group (projectile,
// target). Each atom carries world-space position and an "alive" flag; the
// instanceMatrix encodes both position and a scale of 0 when destroyed.

function buildAtomPositions(cyl) {
  const positions = [];
  const { outer, inner, length } = cyl;
  const dist = PARAMS.atomDist;
  for (let z = -length / 2; z <= length / 2 + 1e-6; z += dist) {
    for (let y = -outer; y <= outer + 1e-6; y += dist) {
      for (let x = -outer; x <= outer + 1e-6; x += dist) {
        const r = Math.hypot(x, y);
        if (r > outer || r < inner) continue;
        // Unity orientation: cylinders lie along the world z axis. We map
        // the local (x,z,y) layout from CylinderSpawn.cs to scene (x,y,z).
        positions.push(new THREE.Vector3(x, y, z));
      }
    }
  }
  return positions;
}

// Atom group: instanced spheres + per-instance alive bookkeeping
function makeAtomGroup(positions, color) {
  const geom = new THREE.SphereGeometry(PARAMS.atomSize / 2, 8, 6);
  const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.4, metalness: 0.1 });
  const mesh = new THREE.InstancedMesh(geom, mat, positions.length);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

  const tmp = new THREE.Matrix4();
  const alive = new Uint8Array(positions.length);
  const worldPos = positions.map(p => p.clone()); // updated when group moves

  for (let i = 0; i < positions.length; i++) {
    alive[i] = 1;
    tmp.makeTranslation(positions[i].x, positions[i].y, positions[i].z);
    mesh.setMatrixAt(i, tmp);
  }
  mesh.instanceMatrix.needsUpdate = true;

  return { mesh, positions, worldPos, alive, count: positions.length };
}

// --- Cylinder shells (visualization of the casing) ----------------------
function addCasing(cyl, opts) {
  const { outer, inner, length } = cyl;
  // Outer shell, see-through
  const outerGeom = new THREE.CylinderGeometry(outer, outer, length, 48, 1, true);
  const outerMat = new THREE.MeshStandardMaterial({
    color: opts.color, transparent: true, opacity: 0.08, side: THREE.DoubleSide });
  const outerMesh = new THREE.Mesh(outerGeom, outerMat);
  outerMesh.rotation.x = Math.PI / 2;
  if (inner > 0) {
    const innerGeom = new THREE.CylinderGeometry(inner, inner, length, 48, 1, true);
    const innerMat = outerMat.clone();
    const innerMesh = new THREE.Mesh(innerGeom, innerMat);
    innerMesh.rotation.x = Math.PI / 2;
    outerMesh.add(innerMesh);
    innerMesh.position.set(0, 0, 0);
  }
  return outerMesh;
}

// --- Build target and projectile ----------------------------------------
const targetGroup = new THREE.Group();
const projectileGroup = new THREE.Group();
scene.add(targetGroup);
scene.add(projectileGroup);

const targetAtoms = makeAtomGroup(
  buildAtomPositions(PARAMS.target), 0xff5544);
targetGroup.add(targetAtoms.mesh);
targetGroup.add(addCasing(PARAMS.target, { color: 0x888888 }));

const projectileAtoms = makeAtomGroup(
  buildAtomPositions(PARAMS.projectile), 0x44aaff);
projectileGroup.add(projectileAtoms.mesh);
projectileGroup.add(addCasing(PARAMS.projectile, { color: 0x888888 }));

// Gun barrel hint
const barrelGeom = new THREE.CylinderGeometry(PARAMS.target.outer * 1.05,
  PARAMS.target.outer * 1.05, 18, 24, 1, true);
const barrelMat = new THREE.MeshStandardMaterial({
  color: 0x444444, transparent: true, opacity: 0.18, side: THREE.DoubleSide });
const barrel = new THREE.Mesh(barrelGeom, barrelMat);
barrel.rotation.x = Math.PI / 2;
barrel.position.z = -3;
scene.add(barrel);

// --- Initiators (positioned around the target, "projectile_aware") ------
const initiators = [];
const initiatorOffsets = [
  new THREE.Vector3( 1.5, 0,  PARAMS.target.length / 2 - 0.2),
  new THREE.Vector3(-1.5, 0,  PARAMS.target.length / 2 - 0.2),
  new THREE.Vector3( 0,  1.5, PARAMS.target.length / 2 - 0.2),
  new THREE.Vector3( 0, -1.5, PARAMS.target.length / 2 - 0.2),
];
for (const off of initiatorOffsets) {
  const dot = new THREE.Mesh(
    new THREE.SphereGeometry(0.12, 12, 10),
    new THREE.MeshStandardMaterial({ color: 0xffcc33, emissive: 0x553300 }));
  dot.position.copy(off);
  scene.add(dot);
  initiators.push({ mesh: dot, position: off.clone() });
}

// --- Neutron beam visualization (transient line segments) ---------------
const beamGroup = new THREE.Group();
scene.add(beamGroup);
const activeBeams = []; // {line, dieAt}
const beamMat = new THREE.LineBasicMaterial({
  color: 0xffffff, transparent: true, opacity: 0.9 });

function spawnBeamVisual(from, to, ttl = 0.12) {
  const geom = new THREE.BufferGeometry().setFromPoints([from.clone(), to.clone()]);
  const line = new THREE.Line(geom, beamMat.clone());
  beamGroup.add(line);
  activeBeams.push({ line, dieAt: performance.now() / 1000 + ttl });
}

function updateBeams() {
  const now = performance.now() / 1000;
  for (let i = activeBeams.length - 1; i >= 0; i--) {
    const b = activeBeams[i];
    const left = b.dieAt - now;
    if (left <= 0) {
      beamGroup.remove(b.line);
      b.line.geometry.dispose();
      b.line.material.dispose();
      activeBeams.splice(i, 1);
    } else {
      b.line.material.opacity = Math.min(1, left * 8);
    }
  }
}

// --- Spatial grid for fast neutron-vs-atom queries ----------------------
class AtomIndex {
  constructor(cellSize) {
    this.cellSize = cellSize;
    this.cells = new Map(); // key "ix,iy,iz" -> array of { group, idx }
  }
  key(ix, iy, iz) { return `${ix},${iy},${iz}`; }
  add(group) {
    const cs = this.cellSize;
    for (let i = 0; i < group.count; i++) {
      if (!group.alive[i]) continue;
      const p = group.worldPos[i];
      const k = this.key(Math.floor(p.x / cs), Math.floor(p.y / cs), Math.floor(p.z / cs));
      let bucket = this.cells.get(k);
      if (!bucket) { bucket = []; this.cells.set(k, bucket); }
      bucket.push({ group, idx: i });
    }
  }
  // Iterate cells that a segment passes through (3D DDA).
  *segmentCells(p0, p1) {
    const cs = this.cellSize;
    let x = Math.floor(p0.x / cs), y = Math.floor(p0.y / cs), z = Math.floor(p0.z / cs);
    const xEnd = Math.floor(p1.x / cs), yEnd = Math.floor(p1.y / cs), zEnd = Math.floor(p1.z / cs);
    const dx = p1.x - p0.x, dy = p1.y - p0.y, dz = p1.z - p0.z;
    const stepX = dx > 0 ? 1 : -1, stepY = dy > 0 ? 1 : -1, stepZ = dz > 0 ? 1 : -1;
    const nextBoundary = (v, step, cs) => (step > 0 ? (Math.floor(v / cs) + 1) * cs : Math.floor(v / cs) * cs);
    let tMaxX = dx !== 0 ? (nextBoundary(p0.x, stepX, cs) - p0.x) / dx : Infinity;
    let tMaxY = dy !== 0 ? (nextBoundary(p0.y, stepY, cs) - p0.y) / dy : Infinity;
    let tMaxZ = dz !== 0 ? (nextBoundary(p0.z, stepZ, cs) - p0.z) / dz : Infinity;
    const tDeltaX = dx !== 0 ? Math.abs(cs / dx) : Infinity;
    const tDeltaY = dy !== 0 ? Math.abs(cs / dy) : Infinity;
    const tDeltaZ = dz !== 0 ? Math.abs(cs / dz) : Infinity;
    yield this.key(x, y, z);
    let safety = 256;
    while (safety-- > 0) {
      if (x === xEnd && y === yEnd && z === zEnd) return;
      if (tMaxX < tMaxY && tMaxX < tMaxZ) { x += stepX; tMaxX += tDeltaX; }
      else if (tMaxY < tMaxZ)             { y += stepY; tMaxY += tDeltaY; }
      else                                 { z += stepZ; tMaxZ += tDeltaZ; }
      yield this.key(x, y, z);
    }
  }
}

// Segment-vs-sphere test (with sphere radius = atom radius)
function segmentHitsSphere(p0, p1, center, radius) {
  const dx = p1.x - p0.x, dy = p1.y - p0.y, dz = p1.z - p0.z;
  const fx = p0.x - center.x, fy = p0.y - center.y, fz = p0.z - center.z;
  const a = dx * dx + dy * dy + dz * dz;
  const b = 2 * (fx * dx + fy * dy + fz * dz);
  const c = fx * fx + fy * fy + fz * fz - radius * radius;
  const disc = b * b - 4 * a * c;
  if (disc < 0) return false;
  const sq = Math.sqrt(disc);
  const t1 = (-b - sq) / (2 * a);
  const t2 = (-b + sq) / (2 * a);
  return (t1 >= 0 && t1 <= 1) || (t2 >= 0 && t2 <= 1) || (t1 < 0 && t2 > 1);
}

// --- Simulation state ---------------------------------------------------
const game = {
  state: GameState.Initialize,
  decayProbability: 0,
  totalAtoms: 0,
  aliveCount: 0,
  pendingDecays: [], // atoms scheduled to decay this frame
  // Each {group, idx, when} – emitted as a neutron at `when` seconds.
  endRequested: false, endRequestedAt: 0,
  projectileFiring: false,
  // Visual collision hitbox radius for neutron beams vs atoms. Slightly
  // wider than the atom itself so a chain reaction is plausible.
  hitRadius: PARAMS.atomSize * 0.7,
  initiatorsEnabled: true,
};

function setDecayFromSlider(perc01) {
  // mirror GameController.SetScaledDecayProb
  if (perc01 < 0.2) {
    game.decayProbability = 0;
  } else {
    const axisMin = Math.log10(PARAMS.decayMin);
    const axisMax = Math.log10(PARAMS.decayMax);
    const ds = (axisMax - axisMin) / 100;
    game.decayProbability = Math.pow(10, axisMin + perc01 * 100 * ds);
  }
  document.getElementById('decayLabel').textContent =
    `${game.decayProbability.toFixed(4)} %/s`;
}

function resetSimulation() {
  // Restore all atoms
  const groups = [targetAtoms, projectileAtoms];
  const tmp = new THREE.Matrix4();
  for (const g of groups) {
    for (let i = 0; i < g.count; i++) {
      g.alive[i] = 1;
      tmp.makeTranslation(g.positions[i].x, g.positions[i].y, g.positions[i].z);
      g.mesh.setMatrixAt(i, tmp);
    }
    g.mesh.instanceMatrix.needsUpdate = true;
  }
  game.totalAtoms = targetAtoms.count + projectileAtoms.count;
  game.aliveCount = game.totalAtoms;
  game.pendingDecays.length = 0;
  game.endRequested = false;
  game.projectileFiring = false;
  projectileGroup.position.set(0, 0, PARAMS.projectileStartZ);
  // Recompute world positions for the projectile group's atoms
  refreshWorldPos(projectileAtoms, projectileGroup);
  refreshWorldPos(targetAtoms, targetGroup);
  document.getElementById('result').textContent = '';
  document.getElementById('status').textContent = '';
  document.getElementById('fireBtn').disabled = false;
  game.state = GameState.WaitForStart;
}

function refreshWorldPos(group, parent) {
  parent.updateMatrixWorld(true);
  for (let i = 0; i < group.count; i++) {
    group.worldPos[i].copy(group.positions[i]).applyMatrix4(parent.matrixWorld);
  }
}

function fire() {
  if (game.state !== GameState.WaitForStart) return;
  game.state = GameState.Running;
  game.projectileFiring = true;
  document.getElementById('fireBtn').disabled = true;
}

function killAtom(group, idx) {
  if (!group.alive[idx]) return;
  group.alive[idx] = 0;
  game.aliveCount--;
  // collapse the instance to scale 0 so it disappears
  const m = new THREE.Matrix4().makeScale(0, 0, 0);
  group.mesh.setMatrixAt(idx, m);
  group.mesh.instanceMatrix.needsUpdate = true;
}

function emitNeutronsFrom(p) {
  // Two random neutron beams, replicating AtomController.Start()
  for (let i = 0; i < 2; i++) {
    const dir = randomUnitVector();
    const end = p.clone().addScaledVector(dir, PARAMS.neutronPathLength);
    spawnBeamVisual(p, end);
    testBeamHits(p, end);
  }
}

function randomUnitVector() {
  const u = Math.random() * 2 - 1;
  const t = Math.random() * Math.PI * 2;
  const s = Math.sqrt(1 - u * u);
  return new THREE.Vector3(Math.cos(t) * s, Math.sin(t) * s, u);
}

function testBeamHits(p0, p1) {
  if (!grid) return;
  const seen = new Set();
  for (const cellKey of grid.segmentCells(p0, p1)) {
    // also probe immediate neighbors so we don't miss spheres straddling cells
    const [ix, iy, iz] = cellKey.split(',').map(Number);
    for (let dx = -1; dx <= 1; dx++)
    for (let dy = -1; dy <= 1; dy++)
    for (let dz = -1; dz <= 1; dz++) {
      const k = `${ix + dx},${iy + dy},${iz + dz}`;
      const bucket = grid.cells.get(k);
      if (!bucket) continue;
      for (const ref of bucket) {
        const refKey = ref.group === targetAtoms ? `t${ref.idx}` : `p${ref.idx}`;
        if (seen.has(refKey)) continue;
        seen.add(refKey);
        if (!ref.group.alive[ref.idx]) continue;
        if (segmentHitsSphere(p0, p1, ref.group.worldPos[ref.idx], game.hitRadius)) {
          // schedule decay this frame
          game.pendingDecays.push(ref);
        }
      }
    }
  }
}

let grid = null;
function rebuildGrid() {
  grid = new AtomIndex(0.6);
  refreshWorldPos(projectileAtoms, projectileGroup);
  refreshWorldPos(targetAtoms, targetGroup);
  grid.add(targetAtoms);
  grid.add(projectileAtoms);
}

function fireInitiators() {
  if (!game.initiatorsEnabled) return;
  for (const init of initiators) {
    const origin = init.position.clone();
    const { rings, perRing } = PARAMS.initiator;
    const dAlpha = 90 / (rings + 1);
    const dBeta = 360 / perRing;
    for (let n = 0; n < rings; n++) {
      const alpha = (90 - (n + 1) * dAlpha) * Math.PI / 180;
      for (let i = 0; i < perRing; i++) {
        const beta = i * dBeta * Math.PI / 180;
        const dir = new THREE.Vector3(
          Math.cos(alpha) * Math.cos(beta),
          Math.cos(alpha) * Math.sin(beta),
          Math.sin(alpha));
        // Aim broadly toward the centre line so beams sweep through the target
        if (origin.x > 0) dir.x = -Math.abs(dir.x);
        if (origin.x < 0) dir.x =  Math.abs(dir.x);
        if (origin.y > 0) dir.y = -Math.abs(dir.y);
        if (origin.y < 0) dir.y =  Math.abs(dir.y);
        const end = origin.clone().addScaledVector(dir, PARAMS.neutronPathLength);
        spawnBeamVisual(origin, end, 0.2);
        testBeamHits(origin, end);
      }
    }
  }
}

function showScore() {
  const decayed = game.totalAtoms - game.aliveCount;
  const pct = (decayed / game.totalAtoms) * 100;
  const el = document.getElementById('result');
  if (pct < 30) el.textContent = 'Bomb failed to detonate!';
  else if (pct < 60) el.textContent = 'Bomb fizzled out!';
  else el.textContent = 'Uncontrolled Chain Reaction!';
}

// --- Main loop ----------------------------------------------------------
let lastT = performance.now() / 1000;
function tick() {
  const now = performance.now() / 1000;
  let dt = now - lastT;
  lastT = now;
  if (dt > 0.1) dt = 0.1;

  if (game.state === GameState.Running) {
    // Move projectile
    if (game.projectileFiring) {
      projectileGroup.position.z += PARAMS.projectileSpeed * dt;
      if (projectileGroup.position.z >= PARAMS.projectileFireZ) {
        projectileGroup.position.z = PARAMS.projectileFireZ;
        game.projectileFiring = false;
        rebuildGrid();
        fireInitiators();
        // Schedule end check: simulation ends 1s after impact (matches Unity)
        game.endRequested = true;
        game.endRequestedAt = now;
      }
    } else {
      rebuildGrid();
    }

    // Spontaneous decay
    if (game.decayProbability > 0) {
      const survive = Math.pow(1 - game.decayProbability, dt);
      const decayChance = 1 - survive;
      for (const g of [targetAtoms, projectileAtoms]) {
        for (let i = 0; i < g.count; i++) {
          if (!g.alive[i]) continue;
          if (Math.random() < decayChance) {
            game.pendingDecays.push({ group: g, idx: i });
          }
        }
      }
    }

    // Resolve pending decays. Each decaying atom emits 2 neutrons that may
    // immediately mark more atoms as pending (BFS-style chain reaction in
    // this same frame, but capped to avoid runaway loops).
    let safety = 50000;
    while (game.pendingDecays.length && safety-- > 0) {
      const { group, idx } = game.pendingDecays.shift();
      if (!group.alive[idx]) continue;
      const p = group.worldPos[idx].clone();
      killAtom(group, idx);
      emitNeutronsFrom(p);
    }

    // Update status text
    const decayed = game.totalAtoms - game.aliveCount;
    const pct = (decayed / game.totalAtoms) * 100;
    document.getElementById('status').textContent =
      `Decayed atoms: ${decayed} of ${game.totalAtoms} (${pct.toFixed(1)} %)`;

    if (game.endRequested && (now - game.endRequestedAt) > 1.2) {
      game.endRequested = false;
      showScore();
      game.state = GameState.ShowScore;
    }
  }

  updateBeams();
  renderer.render(scene, camera);
  requestAnimationFrame(tick);
}

// --- UI wiring ----------------------------------------------------------
const slider = document.getElementById('decaySlider');
slider.addEventListener('input', () => setDecayFromSlider(slider.value / 100));
setDecayFromSlider(slider.value / 100);

document.getElementById('initiatorsEnabled').addEventListener('change', e => {
  game.initiatorsEnabled = e.target.checked;
  for (const init of initiators) init.mesh.visible = e.target.checked;
});

document.getElementById('fireBtn').addEventListener('click', fire);
document.getElementById('resetBtn').addEventListener('click', resetSimulation);

resetSimulation();
requestAnimationFrame(tick);
