# SVGlines

Turns a line drawing (PNG, JPEG, WebP, GIF, BMP or SVG) into clean SVG strokes. Everything runs in the browser, and there is no build step: open `index.html` from any static server.

## How the fitter works

1. **Target.** The image is converted to "darkness", thresholded with Otsu, and cleaned of specks and pinholes. A soft version, which keeps antialiased edges, is the target the fit is scored against.
2. **First guess.** The ink is thinned to a 1px skeleton and traced into a graph of junctions and chains. Short spurs are pruned, each chain is fitted with cubic Béziers, and its width is estimated from the distance transform.
3. **Loss-driven refinement** (`js/fitter.js`). The model is a set of nodes (shared end points) and strokes (a cubic between two nodes, plus a width). The loss is the sum over all pixels of `(coverage − target)²`, where coverage is a soft rendering of the strokes with round caps, like SVG. Node positions, control points and widths are optimized with Adam using analytic gradients. The edge softness is annealed from blurry to sharp, so the strokes can find the lines from a distance first.
4. **Structural edits**, accepted only when they lower `loss + simplicity × curveCount`:
   - **prune** curves that don't pay for themselves
   - **merge** two curves meeting at a point into one, keeping sharp corners as corners
   - **split** curves that still carry a lot of error
   - **add** curves for ink that nothing covers yet, joined to nearby geometry
   - **close gaps**: dangling ends within about one line width of a point snap to it, so touching lines stay connected for coloring later
5. **Line widths.** In "Free" mode each curve fits its own width. "One" and "Two" modes fit one or two shared widths. Leave the boxes blank to let the loss choose them, or type exact widths.

## Simplicity slider

The fit stays loaded in the worker. Dragging **Simplicity**, or changing the line-width settings, re-fits from the closest result computed so far, at full sharpness. That usually takes well under a second, instead of starting over. Raising simplicity lets merges and prunes through, and lowering it lets splits and added curves back in. Each result is cached by its simplicity value, so going back and forth stays fast and consistent. **Fit from scratch** starts over from the source image.

## SVG import

When an SVG has stroked geometry, it's read straight into the model with no tracing:

- `path` (every command, including arcs and the shorthand forms), `line`, `polyline`, `polygon`, `rect` (rounded too), `circle` and `ellipse`
- transforms, the viewBox, CSS classes and inherited styles, all resolved by the browser
- stroke widths, scaled by the transform
- end points within half a pixel become shared nodes, so touching lines stay connected

The rasterized SVG becomes the target the loss is measured against, so the Simplicity slider and line-width modes work on imported drawings the same way. Filled shapes with no stroke can't become center lines directly. They're skipped when the SVG also has strokes; otherwise the whole SVG is traced as an image.

## Color images

Set **Image type** to **Color image** to draw lines on the borders between colors:

1. **Color SVG.** A photo or other raster goes through [Unlimited-SVG](https://huggingface.co/baidu/Unlimited-SVG) on your own GPU, using the small local server in `server/` (see its README). The page checks `http://127.0.0.1:8790` and works the same online or locally. If the server isn't running, the image's own colors are used directly, which works well for flat-color art. A color SVG you drop in is used as-is. **Download color SVG** saves the intermediate.
2. **Regions** (`js/regions.js`). Each pixel is labeled with a palette color in OKLab. Tiny slivers fold into their neighbors, and neighboring regions closer than **Merge similar colors** become one.
3. **Border widths.** Each border is drawn with a width that grows with the color contrast between its two regions, times the size of the smaller region. So big, high-contrast outlines come out bold and small, subtle details thin. The range defaults to 1.5–6 px at 800 px and can be set by hand.
4. That border drawing is fitted exactly like a line drawing, so Simplicity, the width modes and the error map all apply.

### Before and after the model (`js/analysis.js`, `js/detect.js`)

When a raster goes to the local model, the page first analyzes it at 800 px:

- **Edges at three blur levels.** Edges that survive heavy blur are major outlines; edges that only show unblurred are texture.
- **Sharpness field.** Local high-frequency energy, which marks in-focus, detailed areas.
- **Faces and people** (red and blue boxes), found in the page with MediaPipe (WebAssembly, loaded from the CDN on first use; nothing leaves the browser). Small faces are also looked for in zoomed tiles. If the detector can't load, the rest still works.
- **Subject box** (yellow): the biggest person, else the biggest face grown to head and shoulders, else the area holding most of the sharp detail. Drag it, or its corners, then press **Run model again**.

These combine into an **importance map** (**Show importance map** tints it, red high and blue low). With **Simplify unimportant areas first** on, the image sent to the model is smoothed with an edge-preserving (guided) filter: strongly where importance is low, lightly on faces and the subject. Outlines and gradients stay; texture and noise go. There's no color reduction on purpose: posterizing turns gradients into jagged blobs, which made the model slower and less faithful.

After the model answers, its SVG is rendered and **scored against the original photo**: mean color error in OKLab (ΔE ×100, overall and inside the subject box; about 2 is barely visible, 10 clearly off) and **edge match**, the F1 score of the rendering's major edges against the photo's within 2 px. The status line shows both, and how much the simplification itself changed the input.

## Brush editor

The **Edit** panel below the results works on the current fit, with the original image faded underneath. Changes become the download and the starting point for later re-fits.

| Tool | Key | What it does |
|---|---|---|
| Draw | D | Freehand line, fitted to Béziers. Its ends snap onto nearby points or lines, so it can close shapes. |
| Move | M | Drag a point (its curves follow), or grab a curve anywhere to bend it. |
| Erase | E | Cuts away the parts of curves under the brush. Re-fits won't bring them back. |
| Make cell | C | Paint an area that should be one cell: curves mostly inside it are removed, and open ends in or next to it are joined to each other or to the nearest line. |
| Simplify | S | Paint where you want fewer, smoother curves. That area re-fits with 8× the simplicity cost. |
| Detail | A | Paint where you want more detail kept. That area re-fits with about 1/8 the cost. |

Drawn and moved curves are **locked** (shown in purple): re-fits never move, merge or remove them. Undo and redo use Ctrl+Z and Ctrl+Shift+Z. "Clear marks" removes painted simplify, detail and erase areas.

## Files

- `index.html`, `style.css`, `js/main.js`: the test page, with the original, the fit, an error map and an SVG download
- `js/worker.js`: runs the pipeline in a Web Worker
- `js/raster.js`: darkness, Otsu threshold, connected components, Euclidean distance transform
- `js/skeleton.js`: Zhang–Suen thinning and skeleton-to-graph tracing
- `js/bezier.js`: cubic helpers and Schneider-style curve fitting
- `js/fitter.js`: the model, soft renderer, gradients, optimizer and structural edits
- `js/regions.js`: color regions, merging, and the border drawing with contrast × size widths
- `js/analysis.js`: edge and sharpness maps, importance map, guided-filter simplification, scoring against the original
- `js/detect.js`: face and person detection with MediaPipe Tasks
- `server/`: optional local Unlimited-SVG server (Python, NVIDIA GPU)
- `js/svgimport.js`: SVG import (path parsing, arcs to cubics, shapes, transforms)
- `js/editor.js`, `editor.css`: the brush editor
- `js/svg.js`: SVG export, which joins curves into longer paths where they continue smoothly

## Roadmap

1. Model and raster-to-SVG fitter (done)
2. Global complexity slider that re-fits live, plus native SVG import into the same model (done)
3. Brush editor: draw or move lines, close off cells, simplify or add detail locally
4. Export as fill regions plus outlines for the coloring app (see `../svg-structure.md`)
