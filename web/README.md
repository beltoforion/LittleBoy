# Little Boy – JavaScript Applet

A browser port of the Unity simulation that lives in the repository root.
It reproduces the same physical idea — a hollow uranium target plus a
solid projectile slug, with spontaneous and neutron-induced fission — on
top of [three.js](https://threejs.org/), without any physics engine.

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
  second, on a logarithmic scale from 0.001 %/s to 0.1 %/s. Below 20 %
  on the slider the rate is forced to zero (matching the Unity logic in
  `GameController.SetScaledDecayProb`).
- **Initiators** checkbox – enable / disable the four polonium-beryllium
  initiator sources around the target.
- **Fire** – launch the projectile down the gun barrel into the target.
- **Reset** – rebuild both cylinders and rearm the simulation.
- Drag the canvas to rotate; mouse wheel to zoom.

## Outcome

After impact the result is rated by the fraction of atoms that have
decayed within ~1 second of impact:

- `< 30 %` – Bomb failed to detonate
- `< 60 %` – Bomb fizzled out
- otherwise – Uncontrolled chain reaction
