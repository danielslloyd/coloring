"""Local Unlimited-SVG server for SVGlines.

Turns a color image into a color SVG with baidu/Unlimited-SVG, running on your own GPU.
The SVGlines page (online or local) calls it at http://127.0.0.1:8790 when it is running.

    python server.py                 # loads the model, then serves on 127.0.0.1:8790
    python server.py --port 9000     # another port (set the same one in the page)

Endpoints
    GET  /health  -> {"ok": true, "ready": bool, "model": "..."}
    POST /svg     <- {"image": "data:image/png;base64,...", "temperature": 0, "stream": false}
                  -> {"svg": "<svg ...>...</svg>", "seconds": 12.3, "stopped": null}
                  With "stream": true the reply is newline-delimited JSON: {"partial": svg}
                  lines about every 1.5 s, then the final line. "stopped" is "loop" when a
                  repetition loop was cut off, "length" when the token limit was reached.
"""
import argparse
import base64
import io
import json
import re
import sys
import tempfile
import threading
import time
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from PIL import Image, ImageOps

MODEL_ID = "baidu/Unlimited-SVG"
CANVAS = 2048
PAD_COLOR = (127, 127, 127)
# Pages allowed to call this server from a browser.
ALLOWED_ORIGINS = re.compile(
    r"^(https://danielslloyd\.github\.io|https://lloyd\.studio|http://(localhost|127\.0\.0\.1)(:\d+)?)$"
)

state = {"model": None, "tokenizer": None, "error": None}
gpu_lock = threading.Lock()


def load_model():
    try:
        import torch
        from huggingface_hub import snapshot_download
        from safetensors import safe_open
        from safetensors.torch import load_file
        from transformers import AutoModel, AutoTokenizer

        if not torch.cuda.is_available():
            raise RuntimeError("PyTorch can't see a CUDA GPU (install the cu128 wheels, see README).")
        print(f"Loading {MODEL_ID} (first run downloads about 6 GB)...", flush=True)
        t0 = time.time()
        path = snapshot_download(MODEL_ID)
        tok = AutoTokenizer.from_pretrained(path, trust_remote_code=True)
        # The published shard has no safetensors metadata, which Transformers 4.46 can't load
        # lazily; like the official script, read the weights first and pass them in.
        options = {"low_cpu_mem_usage": True}
        weights = list(Path(path).glob("model*.safetensors"))
        if len(weights) == 1:
            with safe_open(weights[0], framework="pt", device="cpu") as shard:
                metadata = shard.metadata()
            if metadata is None:
                options = {"low_cpu_mem_usage": False, "state_dict": load_file(weights[0])}
        model = AutoModel.from_pretrained(
            path,
            trust_remote_code=True,
            use_safetensors=True,
            torch_dtype=torch.bfloat16,
            attn_implementation="eager",
            **options,
        ).eval().cuda()
        options.clear()
        state["model"], state["tokenizer"] = model, tok
        print(f"Model ready ({time.time() - t0:.0f} s).", flush=True)
    except Exception as e:  # keep serving /health so the page can show the problem
        state["error"] = f"{type(e).__name__}: {e}"
        print("Model failed to load:", state["error"], file=sys.stderr, flush=True)


def prepare(image):
    """Flatten alpha onto white and pad to the model's square canvas, like the official script.
    Returns the padded image, the content box (x0, y0, x1, y1) inside it and the image's own size."""
    image = ImageOps.exif_transpose(image)
    if image.mode in ("RGBA", "LA", "PA") or "transparency" in image.info:
        rgba = image.convert("RGBA")
        image = Image.new("RGB", rgba.size, (255, 255, 255))
        image.paste(rgba, mask=rgba.getchannel("A"))
    image = image.convert("RGB")
    w, h = image.size
    scale = min(CANVAS / w, CANVAS / h)
    nw, nh = round(w * scale), round(h * scale)
    x0, y0 = (CANVAS - nw) // 2, (CANVAS - nh) // 2
    padded = ImageOps.pad(image, (CANVAS, CANVAS), method=Image.Resampling.BICUBIC,
                          color=PAD_COLOR, centering=(0.5, 0.5))
    return padded, (x0, y0, x0 + nw, y0 + nh), (w, h)


class Job:
    """One image's generation: the text so far, and a flag that stops it."""

    def __init__(self):
        self.text = ""
        self.cancel = False
        self.stopped = None  # None, "loop", or "client"


def stream_tokens(padded, temperature, job):
    """Yield the model's text as it is written. Stops when job.cancel is set."""
    import queue

    import torch
    from transformers import StoppingCriteria, StoppingCriteriaList, TextIteratorStreamer

    model, tok = state["model"], state["tokenizer"]
    original = model.generate
    streamer = TextIteratorStreamer(tok, skip_prompt=True, skip_special_tokens=False, timeout=0.5)

    class Cancel(StoppingCriteria):
        def __call__(self, input_ids, scores, **kwargs):
            return job.cancel

    def patched(*args, **kwargs):
        kwargs.pop("temperature", None)
        kwargs.update(max_new_tokens=30000, no_repeat_ngram_size=0, repetition_penalty=1,
                      streamer=streamer, stopping_criteria=StoppingCriteriaList([Cancel()]))
        if temperature and temperature > 0:
            kwargs.update(do_sample=True, temperature=float(temperature))
        else:
            kwargs.update(do_sample=False)
        return original(*args, **kwargs)

    failure = []

    def run(path, tmp):
        try:
            with torch.inference_mode():
                model.infer(
                    tok, prompt="<image> SVG:", image_file=str(path), output_path=tmp,
                    base_size=CANVAS, image_size=CANVAS, crop_mode=False, eval_mode=True,
                )
        except Exception as e:
            failure.append(e)
            streamer.end()

    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "input.png"
        padded.save(path)
        model.generate = patched
        worker = threading.Thread(target=run, args=(path, tmp), daemon=True)
        try:
            worker.start()
            it = iter(streamer)
            while True:
                try:
                    yield next(it)
                except StopIteration:
                    break
                except queue.Empty:
                    if not worker.is_alive():
                        break
        finally:
            job.cancel = True  # if the caller stopped early, stop the GPU too
            worker.join()
            model.generate = original
            torch.cuda.empty_cache()  # give the VRAM back between images
    if failure:
        raise failure[0]


LOOP_TAIL = 400


def loop_start(text):
    """If the text ends in a repetition loop, return where to cut it (after the first copy)."""
    if len(text) < 6 * LOOP_TAIL:
        return None
    tail = text[-LOOP_TAIL:]
    first = text.find(tail)
    if first < 0 or first + LOOP_TAIL >= len(text) - LOOP_TAIL:
        return None
    if text.count(tail, first, len(text) - 1) >= 3:  # the same 400 characters, three times over
        return first + LOOP_TAIL
    return None


TAG = re.compile(r"<(/?)([A-Za-z][\w:.-]*)[^<>]*?(/?)>")


def close_partial(text):
    """Turn unfinished SVG text into a valid SVG: drop the half-written element, close the rest."""
    i = text.find("<svg")
    if i < 0:
        return None
    text = text[i:]
    done = text.find("</svg>")
    if done >= 0:
        return text[:done + 6]
    stack, keep = [], 0
    for m in TAG.finditer(text):
        closing, name, selfclose = m.group(1), m.group(2), m.group(3)
        if closing:
            if not stack or stack[-1] != name:
                break  # a closing tag that doesn't match: keep what came before it
            stack.pop()
        elif not selfclose:
            stack.append(name)
        keep = m.end()
        if not stack:
            break
    if not stack:
        return None
    return text[:keep] + "".join(f"</{n}>" for n in reversed(stack))


def valid_partial(text, tries=200):
    """close_partial, backing off one element at a time until the result parses."""
    for _ in range(tries):
        svg = close_partial(text)
        if not svg:
            return None
        try:
            ET.fromstring(svg)
            return svg
        except ET.ParseError:
            cut = text.rfind("<", 0, len(text) - 1)
            if cut <= 0:
                return None
            text = text[:cut]
    return None


def generate(padded, temperature, job=None, on_partial=None, every=1.5):
    """Run the model, calling on_partial(svg_text) with a valid partial SVG about every `every` s.
    A repetition loop is cut off and the SVG up to it is returned."""
    job = job or Job()
    last = time.time()
    for piece in stream_tokens(padded, temperature, job):
        job.text += piece
        if "</svg>" in job.text:
            job.cancel = True
            break
        cut = loop_start(job.text)
        if cut:
            job.text, job.stopped, job.cancel = job.text[:cut], "loop", True
            print("Stopped a repetition loop.", flush=True)
            break
        if on_partial and time.time() - last > every:
            last = time.time()
            partial = close_partial(job.text)
            if partial:
                on_partial(partial)  # raises if the browser went away
    svg = valid_partial(job.text)
    if not svg:
        raise ValueError("The model did not write an SVG (try again, or a temperature of 0.5 for photos).")
    if "</svg>" not in job.text and not job.stopped:
        job.stopped = "length"
    return svg


def crop_to_content(svg_text, box, size):
    """The model draws the padded 2048x2048 canvas; crop its viewBox back to the real image."""
    ET.register_namespace("", "http://www.w3.org/2000/svg")
    root = ET.fromstring(svg_text)
    vb = root.get("viewBox")
    if vb:
        vx, vy, vw, vh = [float(v) for v in re.split(r"[\s,]+", vb.strip())]
    else:
        num = lambda v: float(re.sub(r"[^\d.]+", "", v)) if v else CANVAS
        vx, vy, vw, vh = 0.0, 0.0, num(root.get("width")), num(root.get("height"))
    sx, sy = vw / CANVAS, vh / CANVAS
    x0, y0, x1, y1 = box
    root.set("viewBox", f"{vx + x0 * sx:g} {vy + y0 * sy:g} {(x1 - x0) * sx:g} {(y1 - y0) * sy:g}")
    # Report the source image's own pixel size, not the 2048 canvas's.
    root.set("width", str(size[0]))
    root.set("height", str(size[1]))
    return ET.tostring(root, encoding="unicode")


class Handler(BaseHTTPRequestHandler):
    def cors(self):
        origin = self.headers.get("Origin", "")
        if ALLOWED_ORIGINS.match(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            # Chrome asks before a public page may reach a local server.
            self.send_header("Access-Control-Allow-Private-Network", "true")

    def reply(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.end_headers()

    def do_GET(self):
        if self.path.rstrip("/") == "/health":
            return self.reply(200, {"ok": True, "ready": state["model"] is not None,
                                    "error": state["error"], "model": MODEL_ID})
        self.reply(404, {"error": "not found"})

    def do_POST(self):
        if self.path.rstrip("/") != "/svg":
            return self.reply(404, {"error": "not found"})
        if state["model"] is None:
            return self.reply(503, {"error": state["error"] or "Model is still loading."})
        try:
            req = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            data = req["image"].split(",", 1)[-1]
            image = Image.open(io.BytesIO(base64.b64decode(data)))
            padded, box, size = prepare(image)
        except Exception as e:
            return self.reply(400, {"error": f"{type(e).__name__}: {e}"})
        temperature = req.get("temperature", 0)
        if req.get("stream"):
            return self.stream_svg(padded, box, size, temperature)
        t0 = time.time()
        job = Job()
        try:
            with gpu_lock:  # one image at a time on the GPU
                svg = crop_to_content(generate(padded, temperature, job), box, size)
            self.done(size, svg, t0, job)
            self.reply(200, {"svg": svg, "seconds": round(time.time() - t0, 1), "stopped": job.stopped})
        except Exception as e:
            self.reply(500, {"error": f"{type(e).__name__}: {e}"})

    def stream_svg(self, padded, box, size, temperature):
        """Newline-delimited JSON: {"partial": svg, "seconds": s} lines while the model writes,
        then one {"svg": ..., "seconds": ..., "stopped": ...} or {"error": ...} line.
        Closing the connection stops the generation."""
        self.send_response(200)
        self.cors()
        self.send_header("Content-Type", "application/x-ndjson")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        t0 = time.time()
        job = Job()

        def send(obj):
            self.wfile.write((json.dumps(obj) + "\n").encode())
            self.wfile.flush()

        def on_partial(svg):
            try:
                send({"partial": crop_to_content(svg, box, size), "seconds": round(time.time() - t0, 1)})
            except ET.ParseError:
                pass  # not a parsable prefix yet; the next one will be
            except OSError:
                job.stopped = "client"
                raise

        try:
            with gpu_lock:
                svg = crop_to_content(generate(padded, temperature, job, on_partial), box, size)
            self.done(size, svg, t0, job)
            send({"svg": svg, "seconds": round(time.time() - t0, 1), "stopped": job.stopped})
        except OSError:
            print(f"Browser stopped waiting after {time.time() - t0:.0f} s; generation stopped.", flush=True)
        except Exception as e:
            try:
                send({"error": f"{type(e).__name__}: {e}"})
            except OSError:
                pass

    def done(self, size, svg, t0, job):
        note = f", stopped: {job.stopped}" if job.stopped else ""
        print(f"SVG for a {size[0]}x{size[1]} image in {time.time() - t0:.1f} s "
              f"({len(svg) // 1024} KB{note})", flush=True)

    def log_message(self, fmt, *args):
        print("%s - %s" % (self.address_string(), fmt % args), flush=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=8790)
    args = ap.parse_args()
    # Bind before loading the model. On Windows, SO_REUSEADDR lets a second server bind a port
    # that's already in use, so two copies of the model would load and share requests.
    ThreadingHTTPServer.allow_reuse_address = sys.platform != "win32"
    try:
        server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    except OSError:
        sys.exit(f"Port {args.port} is already in use. Is another server.py still running? "
                 f"Close it, or start this one with --port.")
    threading.Thread(target=load_model, daemon=True).start()
    print(f"SVGlines model server on http://127.0.0.1:{args.port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
