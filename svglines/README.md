# SVGlines

Turns a line drawing (PNG, JPEG, WebP, GIF, BMP or SVG) into clean SVG strokes. Everything runs in the browser, and there is no build step: open `index.html` from any static server.

## How the fitter works

1. **Target.** The image is converted to "darkness", thresholded with Otsu, and cleaned of specks and pinholes. A soft version, which keeps antialiased edges, is the target the fit is scored against.
2. **First guess.** The ink is thinned to a 1px skeleton and traced into a graph of junctions and chains. Short spurs are pruned, each chain is fitted with cubic Béziers, and its width is estimated from the distance transform.
3. **Loss-driven refinement** (`js/fitter.js`). The model is a set of nodes (shared end points) and strokes (a cubic between two nodes, plus a width). Coverage is a soft rendering of the strokes with round caps, like SVG. The objective is a sum of weighted terms (see **Objective** below). Node positions, control points and widths are optimized with Adam: analytic gradients for the ink terms, finite differences for length and bend. The edge softness is annealed from blurry to sharp, so the strokes can find the lines from a distance first.
4. **Structural edits**, accepted only when they lower the whole objective:
   - **prune** curves that don't pay for themselves
   - **merge** two curves meeting at a point into one, keeping sharp corners as corners
   - **split** curves that still carry a lot of error
   - **add** curves for ink that nothing covers yet, joined to nearby geometry
   - **close gaps**: dangling ends within about one line width of a point snap to it, so touching lines stay connected for coloring later. With a loose-end cost, an end also moves onto a nearby point or makes a T-junction on a nearby curve when that saves more than the ink error it adds.
5. **Line widths.** In "Free" mode each curve fits its own width. "One" and "Two" modes fit one or two shared widths. Leave the boxes blank to let the loss choose them, or type exact widths.

## Objective

The fit minimizes the sum of seven terms, each with its own weight:

| Term | Amount | Weight |
|---|---|---|
| Missed ink | Σ (target − coverage)² where coverage is below the target | Missed ink |
| Extra ink | Σ (coverage − target)² where coverage is above the target | Extra ink |
| Per curve | number of cubics | Simplicity |
| Per point | number of nodes (end points and joins) | Per point |
| Loose ends | nodes with only one curve | Loose ends |
| Length | total curve length in pixels | Length |
| Bend | total turning along each curve, in radians | Bend |

On color images the ink terms are also weighted per pixel by the borders' loss weight. **Objective** offers presets: *Faithful* (ink plus Simplicity only, as before), *Clean* (fewer points, smoother and shorter lines) and *Coloring page* (a strong loose-end cost, for closed cells). **Advanced** has a slider per weight. A checkbox there picks what the Simplify/Detail brushes scale: every complexity term, or only the per-curve cost.

The table under the fit shows each term's amount, weight and cost. The Error panel can show both ink errors, missed or extra ink alone (times its weight), the loose ends, or what each curve is worth: the ink error its removal would add, minus what removing it saves (green earns its cost, red doesn't).

## Simplicity slider

The fit stays loaded in the worker. Dragging **Simplicity**, or changing the line-width or objective settings, re-fits from the closest result computed so far, at full sharpness. That usually takes well under a second, instead of starting over. Raising simplicity lets merges and prunes through, and lowering it lets splits and added curves back in. Each result is cached by its simplicity value, so going back and forth stays fast and consistent. **Fit from scratch** starts over from the source image.

## SVG import

When an SVG has stroked geometry, it's read straight into the model with no tracing:

- `path` (every command, including arcs and the shorthand forms), `line`, `polyline`, `polygon`, `rect` (rounded too), `circle` and `ellipse`
- transforms, the viewBox, CSS classes and inherited styles, all resolved by the browser
- stroke widths, scaled by the transform
- end points within half a pixel become shared nodes, so touching lines stay connected

The rasterized SVG becomes the target the loss is measured against, so the Simplicity slider and line-width modes work on imported drawings the same way. Filled shapes with no stroke can't become center lines directly. They're skipped when the SVG also has strokes; otherwise the whole SVG is traced as an image.

## Color images

Set **Image type** to **Color image** to draw lines on a photo or painting. There are two stages, each an ensemble of methods you weight, and every step's picture can be shown as a layer.

### 1. Importance: where detail matters (`js/analysis.js`, `js/detect.js`)

A heatmap from weighted parts (a 0.1 floor plus each part × its weight, capped at 1):

- **Sharpness (in focus):** local high-frequency energy, which marks in-focus, detailed areas.
- **Faces** and **People** (red and blue boxes), found in the page with MediaPipe (WebAssembly, loaded from the CDN on first use; nothing leaves the browser). Small faces are also looked for in zoomed tiles.
- **Subject box** (yellow): the biggest person, else the biggest face grown to head and shoulders, else the area holding most sharp detail. Drag it, or its corners.
- **Your brush:** the editor's **Simplify** (−1) and **Detail** (+1) marks.

Hover a part to see it over the image. Importance makes lines matter more in the loss, makes them bolder, and sets how strongly the simplify filters smooth (more where it's low).

### 2. Borders: where lines go (`js/borders.js`, `js/methods.js`, `js/regions.js`)

A list of method copies. **Add** a method, click its name for its settings, ⧉ to copy it with different settings, ✕ to remove it, and set its weight. Hovering a copy shows its trace in red. Each copy draws its own lines (its **trace**, 0..1 per pixel):

- Region methods label pixels and trace the borders between regions, each border as strong as the color contrast across it (differences under ~6 ΔE count for nothing): *Palette*, *k-means color + position*, *SLIC superpixels*, *Felzenszwalb*, the simplify filters *Guided*, *Kuwahara*, *Mean shift* and *Bilateral* (the image smoothed more where importance is low, then its flattened colors). *Only where the image has an edge* drops borders on a weak image gradient.
- Edge methods draw lines directly: *Canny*, *XDoG*, and *Multi-scale edges* (major outlines that survive heavy blur).

### 3. From traces to the fit (`js/target.js`, `js/fitter.js`)

All traces are added by weight on one canvas and blurred by **Line position tolerance**, so when methods put the same line a pixel or two apart, the line between them satisfies both. The ridge of that sum (above **Ignore traces fainter than**) is thinned to a centerline, and the target is that centerline drawn at a width from contrast × importance (between the thin and bold border widths). Thickness never comes from the traces, so there's no reason to stack strokes to fill a band.

**Line here** lines from the editor are added to the traces with the weight set by **Your "Line here" lines weigh**. Under **No line**, the traces are dropped, the target has no ink and ink costs 3 per pixel.

The fitter's loss weights each pixel: along a line, missing it costs the summed weight of the methods that drew it × **Loss weight per unit** × importance; extra ink where nothing was drawn costs 1. A line only a few, low-weight methods drew is cheap to leave out, so the fitter drops it when a stroke costs more (the Simplicity slider) than the line is worth.

### Layers

The **Layer** picker on the left and the **Fit over** picker show any step: the original, each importance part and the heatmap, each copy's trace and regions, all traces by weight, the loss weight and the fit target.

## Brush editor

The **Edit** panel below the results works on the current fit, with the original image faded underneath. Changes become the download and the starting point for later re-fits.

| Tool | Key | What it does |
|---|---|---|
| Draw | D | Freehand line, fitted to Béziers. Its ends snap onto nearby points or lines, so it can close shapes. |
| Move | M | Drag a point (its curves follow), or grab a curve anywhere to bend it. |
| Erase | E | Cuts away the parts of curves under the brush. Re-fits won't bring them back. |
| Make cell | C | Paint an area that should be one cell: curves mostly inside it are removed, and open ends in or next to it are joined to each other or to the nearest line. |
| Line here | L | Color images: draw where a border belongs. It joins the border traces and the drawing re-fits. |
| No line | N | Color images: paint where no border belongs. Curves there are cut away, traces there are dropped and ink there costs more. |
| Simplify | S | Paint where you want fewer, smoother curves. That area re-fits with 8× the simplicity cost. On color images it also lowers importance there. |
| Detail | A | Paint where you want more detail kept. That area re-fits with about 1/8 the cost. On color images it also raises importance there. |

Drawn and moved curves are **locked** (shown in purple): re-fits never move, merge or remove them. Undo and redo use Ctrl+Z and Ctrl+Shift+Z. "Clear marks" removes all painted marks. On color images the border and importance marks stay with the image when settings change and the fit starts over.

## Files

- `index.html`, `style.css`, `js/main.js`: the test page, with the original, the fit, an error map and an SVG download
- `js/worker.js`: runs the pipeline in a Web Worker
- `js/raster.js`: darkness, Otsu threshold, connected components, Euclidean distance transform
- `js/skeleton.js`: Zhang–Suen thinning and skeleton-to-graph tracing
- `js/bezier.js`: cubic helpers and Schneider-style curve fitting
- `js/fitter.js`: the model, soft renderer, gradients, optimizer and structural edits
- `js/regions.js`: color regions, merging, and the border drawing with contrast × size widths
- `js/analysis.js`: edge and sharpness maps, importance map, guided-filter simplification, scoring against the original
- `js/methods.js`: Kuwahara, mean shift and bilateral filters; k-means, SLIC and Felzenszwalb clustering; Canny and XDoG edges
- `js/borders.js`, `js/bordersui.js`: border method copies, their traces, and the list in the page
- `js/target.js`: traces to the fit target (centerline, widths, loss weights)
- `js/detect.js`: face and person detection with MediaPipe Tasks
- `js/svgimport.js`: SVG import (path parsing, arcs to cubics, shapes, transforms)
- `js/editor.js`, `editor.css`: the brush editor
- `js/svg.js`: SVG export, which joins curves into longer paths where they continue smoothly

## Roadmap

1. Model and raster-to-SVG fitter (done)
2. Global complexity slider that re-fits live, plus native SVG import into the same model (done)
3. Brush editor: draw or move lines, close off cells, simplify or add detail locally
4. Export as fill regions plus outlines for the coloring app (see `../svg-structure.md`)
