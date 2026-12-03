# The order's figure

The turning figure beside the build sheet: one ES module on three.js, copied unchanged from the figure lab's study E
at commit `30440f5` (round 3 with its ghost level and deferred build, 3 December 2026). `ops/build-web.ts` builds it on its own as
`figure3d.<hash>.js`, and `web/figure3d.tsx` loads it once the page is idle and drives it from the order
(`web/figure.ts`).

To take a later round, copy the lab's `src/*.js` over these files and note its commit here. The app relies only on
the contract below; a round that keeps it needs nothing else changed. When a round changes what a seed draws, raise
`FIGURE_VERSION` in `src/figure/version.ts` and make it the only version in `FIGURE_VERSIONS`, so a build or a link
pinned to the earlier picture gets a new figure. Version 32 is round 3; round 2 to round 3 changed every seed's robot.

- `supported()`: whether the browser draws WebGL 2, asked without creating a renderer or logging.
- `mountRobot(canvas, { seed, state, calm, still, ghost, deferBuild })`: the figure, or null without WebGL 2. `calm`
  (the default) keeps its light at 60% and its turn slow; `still` draws one three-quarter view and runs no loop;
  `ghost` (0 to 1) draws every part not yet arrived in place as a faint silhouette, and a part arrives by gaining its
  light; `deferBuild` builds the parts in idle slices of a few milliseconds, each showing when ready. The controller's
  `ready` resolves once the figure is whole, its `pose(state)` eases toward a new state (with `still`, draws it once),
  and `dispose()` releases the loop, the observers, the GPU resources and the WebGL context.
- `state`: `torso`, `head`, `armL`, `armR`, `shoulderL`, `shoulderR`, `hips`, `legL`, `legR` from 0 (absent) to 1
  (seated), and `paid` 0 or 1 for the core. `seed` is 32 hex digits.
- Under `prefers-reduced-motion` the module holds the three-quarter view still.

## Credits

The figure was built with the cutaway method (MIT), which is built on whaleyxbt/claude-motion (MIT). The simplex noise
in `geo.js` is Stefan Gustavson's public-domain algorithm. three.js is MIT, © the three.js authors.
