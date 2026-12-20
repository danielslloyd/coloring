# SVGlines

Turns a raster line drawing (PNG, JPEG, WebP, GIF, BMP, or an SVG, which is rasterized for now) into clean SVG strokes. Everything runs in the browser, and there is no build step: open `index.html` from any static server.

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

## Files

- `index.html`, `style.css`, `js/main.js`: the test page, with the original, the fit, an error map and an SVG download
- `js/worker.js`: runs the pipeline in a Web Worker
- `js/raster.js`: darkness, Otsu threshold, connected components, Euclidean distance transform
- `js/skeleton.js`: Zhang–Suen thinning and skeleton-to-graph tracing
- `js/bezier.js`: cubic helpers and Schneider-style curve fitting
- `js/fitter.js`: the model, soft renderer, gradients, optimizer and structural edits
- `js/svg.js`: SVG export, which joins curves into longer paths where they continue smoothly

## Roadmap

1. Model and raster-to-SVG fitter (this step)
2. Global complexity slider that re-fits live, plus native SVG import into the same model
3. Brush editor: draw or move lines, close off cells, simplify or add detail locally
4. Export as fill regions plus outlines for the coloring app (see `../svg-structure.md`)
