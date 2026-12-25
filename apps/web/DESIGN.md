# The planning board

WorkSphere looks like one physical object: a tray with a lane for each status, and enamel tiles that are the tasks. The sign-in page introduces it, the dashboard fills it with real tasks, and the task board lets people move them.

## Rules

- **A tile's colour always means a task status**, or the same good, waiting or stuck meaning. Use `--todo`, `--progress`, `--blocked`, `--review` and `--done`. A word always stands beside the colour.
- **One light, up and to the left.** Shadows fall down and to the right.
- **Four depths:** `.well` (fields, tracks), the page, `.plate` (panels), `.key` (anything pressed). Do not invent a fifth.
- **3D shows data or introduces the product.** It never decorates a form or a table.
- **Never draw a number the API did not send.** If something is missing or cut short, say so.
- No glass, glow or gradient backgrounds.

## Type

One family, Archivo, in two widths: normal for reading, wider (108 to 116%) for titles and figures.

## Motion

- Things you press answer in 120 ms. Things that travel take 220 to 500 ms and settle.
- Movement explains a change: a tile changes lane, a key slides to the new page.
- With reduced motion on, everything still works and nothing moves.
- `Tactile.tsx` is the only pointer listener for tilt, drift and tooltips. Add `.tilt`, `data-drift` or `data-tip` instead of writing another.

## The 3D board

`src/lib/board/scene.ts` draws only when something changes. `useBoardScene` leaves it out on small screens, with data saver on, without a graphics card, and when the first frames are slow. The flat version underneath must always be complete.

## Page objects

`art/objects.ts` models them from the same parts. Render them again with `node art/render.mjs` (add names for only some). They ship as small pictures in `public/art`.
