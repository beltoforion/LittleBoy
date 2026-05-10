# Little Boy – JavaScript Applet

A browser port of the Unity simulation that lives in the repository root.
It reproduces the original gun-type assembly faithfully:

- a **hollow** uranium projectile (outer 2, inner 1) that slides down the
  gun barrel as a `cannon-es` rigidbody driven by an impulse, and
- a **solid** stationary target plug (outer 1, inner 0).

Atom decay follows the original four-state machine
(`Alive → AboutToDecay → Decaying → Decayed`) over multiple frames; each
decaying atom emits two neutron cylinders (children of the atom, destroyed
together with it). Neutron-vs-atom intersections are resolved through
`world.raycastAll` against the cannon sphere bodies, which is functionally
equivalent to the Unity capsule-collider triggers but cheap enough to scale
to ~2000 atoms.

The `Atomic bomb.OBJ` model from the Unity prefab folder is *not*
committed to the repository (only its `.meta`), so the bomb shell is
approximated with a stylized casing built from three.js primitives
(tube body + ogival nose + tail fins).

## Run it

It is a static page; just open it in a modern browser. Because the file
uses ES modules with an import map you need to serve it over HTTP, e.g.:

```sh
cd web
python3 -m http.server 8000
# then visit http://localhost:8000/
```

## Controls

- **Spontaneous fission** slider – probability of a random decay per
  second, on a logarithmic scale from 0.001 %/s to 0.1 %/s. Below 0.2 on
  the slider the rate is forced to zero (matching the Unity logic in
  `GameController.SetScaledDecayProb`).
- **Fire** – apply the impulse to the projectile rigidbody.
- **Reset** – rebuild both cylinders and rearm the simulation.
- Drag the canvas to rotate; mouse wheel to zoom.

## Outcome

After impact the result is rated by the fraction of atoms that have
decayed within ~1 second of impact:

- `< 30 %` – Bomb failed to detonate
- `< 60 %` – Bomb fizzled out
- otherwise – Uncontrolled chain reaction
