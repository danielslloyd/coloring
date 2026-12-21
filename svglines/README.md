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

1. **Simplify** (optional). See below. One of the simplifiers is **Unlimited-SVG** (off by default): a photo or other raster goes through [Unlimited-SVG](https://huggingface.co/baidu/Unlimited-SVG) on your own GPU, using the small local server in `server/` (see its README). The page checks `http://127.0.0.1:8790` and works the same online or locally. Its drawing is rendered and averaged in with the other checked simplifiers by weight. If the server isn't running, the other simplifiers (or the image itself) are used. A color SVG you drop in is used as-is. **Download color SVG** saves the intermediate.
2. **Regions** (`js/regions.js`, `js/methods.js`). **Group colors by** is a weighted vote. Each checked method labels every pixel: *Palette* (exact colors, nearest palette color in OKLab), *k-means color + position* (OKLab plus pixel position, so groups stay compact), *SLIC superpixels* (tidy, evenly sized regions), or *Felzenszwalb* (graph segmentation: small regions where there is detail, big ones where it is calm). **Groups** sets the count or scale. Two neighboring pixels end up in different groups only where methods holding at least **Boundary needs this share of the vote** of the total weight put a boundary between them. With one method checked it is used as-is. Tiny slivers fold into their neighbors, and neighboring regions closer than **Merge similar colors** become one.
3. **Lines from** is a weighted vote too: *Region borders*, *Borders the image agrees with* (drops borders that clustering invented inside smooth gradients), *Canny edges* (thin, connected, width from edge strength), or *XDoG ink drawing* (difference of Gaussians, the most ink-drawing-like). A line is kept where methods holding at least **Line needs this share of the vote** of the weight draw one within a couple of pixels, and it's drawn as the strongest of them. Defaults: SLIC alone for groups; region borders + XDoG at 60% for lines.
4. **Border widths.** Each border is drawn with a width that grows with the color contrast between its two regions, times the size of the smaller region. So big, high-contrast outlines come out bold and small, subtle details thin. The range defaults to 1.5–6 px at 800 px and can be set by hand.
5. That border drawing is fitted exactly like a line drawing, so Simplicity, the width modes and the error map all apply.

### Analysis, simplification and layers (`js/analysis.js`, `js/methods.js`, `js/detect.js`)

A color raster is first analyzed at 800 px:

- **Edges at three blur levels.** Edges that survive heavy blur are major outlines; edges that only show unblurred are texture.
- **Sharpness field.** Local high-frequency energy, which marks in-focus, detailed areas.
- **Faces and people** (red and blue boxes), found in the page with MediaPipe (WebAssembly, loaded from the CDN on first use; nothing leaves the browser). Small faces are also looked for in zoomed tiles. If the detector can't load, the rest still works.
- **Subject box** (yellow): the biggest person, else the biggest face grown to head and shoulders, else the area holding most of the sharp detail. Drag it, or its corners, then press **Start over with these settings**.

These combine into an **importance map** (**Show importance map** tints it, red high and blue low). With **Simplify unimportant areas first** on, the image is smoothed before clustering (the model, if it's on, gets the average of the other filters): strongly where importance is low, lightly on faces and the subject. Each checked filter runs and the results are averaged by weight: *guided* (smooth, fastest, on by default), *Kuwahara* (anisotropic, painterly patches that follow strokes), *mean shift* (pulls pixels to local color modes, flattest), *bilateral, iterated* (classic, predictable), and *Unlimited-SVG* (above). None checked means no simplification. Outlines and gradients stay; texture and noise go. There's no color reduction on purpose: posterizing turns gradients into jagged blobs, which made the model slower and less faithful.

The clusters (and the model's SVG, if used) are **scored against the original photo**: mean color error in OKLab (ΔE ×100, overall and inside the subject box; about 2 is barely visible, 10 clearly off) and **edge match**, the F1 score of the rendering's major edges against the photo's within 2 px. The status line shows both, and how much the simplification itself changed the input.

The **Original** panel's picker shows any stage: original, simplified, model SVG, clusters (each region in its mean color) or the border target. The **Fit** panel can be drawn **over** any of those, with an opacity slider, so the lines can always be checked against the real photo.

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
- `js/methods.js`: alternative stages: Kuwahara, mean shift and bilateral filters; k-means, SLIC and Felzenszwalb clustering; Canny and XDoG edges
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
