# The planning board

WorkSphere looks like one physical object: a tray with a lane for each status, and enamel tiles that are the tasks. The sign-in page introduces it, the dashboard fills it with real tasks, and the task board lets people move them.

## Rules

- **A tile's colour always means a task status**, or the same good, waiting or stuck meaning. Draw it with `<Tile tone="…">`, which adds the status mark. A word stands near it too, so colour never carries a status alone.
- **One light, up and to the left.** Shadows fall down and to the right.
- **Four depths:** `.well` (fields, tracks), the page, `.plate` (panels), `.key` (anything pressed). Do not invent a fifth.
- **3D shows data or introduces the product.** It never decorates a form or a table.
- **Never draw a number the API did not send.** If something is missing or cut short, say so.
- No glass, glow or gradient backgrounds.

## Colour: Midnight and Daylight

All values live in `src/app/globals.css`. Components use the names, never a hex value.

| Name                    | Job                                            | Midnight                        | Daylight                        |
| ----------------------- | ---------------------------------------------- | ------------------------------- | ------------------------------- |
| `canvas`, `sunken`      | Page, fields and tracks                        | `#121216`, `#151519`            | `#e5e3e9`, `#efedf1`            |
| `surface`, `key-face`   | Panels, buttons                                | `#1d1d23`, `#2b2b34`            | `#fbfaf8`, `#ffffff`            |
| `ink`, `ink-2`, `ink-3` | Text, in three strengths                       | `#f4f0e8`, `#c9c4bb`, `#a5a09a` | `#1b1a21`, `#47444f`, `#5e5b67` |
| `accent`                | Lavender: main button, selected, focus, unread | `#b9addf`                       | `#5b4b96`                       |
| `info`                  | Cobalt: links and information                  | `#93b1f7`                       | `#2a4fa8`                       |
| `ok`, `warn`, `bad`     | Message text, each with a `-soft` ground       | `#7fcfae`, `#dcbc7c`, `#f09aa0` | `#1c6650`, `#745010`, `#a02c3b` |

| Status      | Mark    | Midnight  | Daylight  |
| ----------- | ------- | --------- | --------- |
| To do       | Ring    | `#7d7e8b` | `#4f505c` |
| In progress | Chevron | `#466fe5` | `#385ac0` |
| Blocked     | Cross   | `#c0444c` | `#921424` |
| In review   | Eye     | `#f2ca81` | `#9a6825` |
| Done        | Tick    | `#59c09a` | `#258d72` |

- Midnight is the default and is written into the HTML. Someone who chose Daylight keeps it (`src/lib/theme.ts`), and the root layout applies it before the first paint.
- `.midnight` keeps an area dark in both themes: the navigation, the board and the sign-in scene.
- Text needs 4.5:1, and tiles, marks and field edges need 3:1. `tests/palette.test.ts` fails if a value drops below that.
- The five statuses were chosen to stay apart for red-blind and green-blind people. Check that again before changing one.
- `src/lib/board/parts.ts` repeats the Midnight status colours for the 3D board, because WebGL cannot read CSS. Change both, then run `node art/render.mjs`.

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
