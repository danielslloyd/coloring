"""Local Unlimited-SVG server for SVGlines.

Turns a color image into a color SVG with baidu/Unlimited-SVG, running on your own GPU.
The SVGlines page (online or local) calls it at http://127.0.0.1:8790 when it is running.

    python server.py                 # loads the model, then serves on 127.0.0.1:8790
    python server.py --port 9000     # another port (set the same one in the page)
    python server.py --vllm http://127.0.0.1:10000
                                     # use a vLLM server (e.g. in WSL, see README) instead of
                                     # loading the model here; several times faster

Endpoints
    GET  /health  -> {"ok": true, "ready": bool, "model": "..."}
    POST /svg     <- {"image": "data:image/png;base64,...", "temperature": 0}
                  -> {"svg": "<svg ...>...</svg>", "seconds": 12.3}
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
import urllib.error
import urllib.request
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

state = {"model": None, "tokenizer": None, "error": None, "vllm": None}
VLLM_MODEL = "Unlimited-SVG"  # vLLM's --served-model-name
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


def generate(padded, temperature):
    import torch

    model, tok = state["model"], state["tokenizer"]
    original = model.generate

    def patched(*args, **kwargs):
        kwargs.pop("temperature", None)
        kwargs.update(max_new_tokens=30000, no_repeat_ngram_size=0, repetition_penalty=1)
        if temperature and temperature > 0:
            kwargs.update(do_sample=True, temperature=float(temperature))
        else:
            kwargs.update(do_sample=False)
        return original(*args, **kwargs)

    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "input.png"
        padded.save(path)
        model.generate = patched
        try:
            with torch.inference_mode():
                raw = model.infer(
                    tok, prompt="<image> SVG:", image_file=str(path), output_path=tmp,
                    base_size=CANVAS, image_size=CANVAS, crop_mode=False, eval_mode=True,
                )
        finally:
            model.generate = original
            torch.cuda.empty_cache()  # give the VRAM back between images
    m = re.search(r"<svg\b.*?</svg>", raw or "", re.DOTALL)
    if not m:
        raise ValueError("The model did not finish an SVG (try again, or a temperature of 0.5 for photos).")
    return m.group(0)


def vllm_status():
    """(ready, error) for the vLLM backend."""
    try:
        with urllib.request.urlopen(state["vllm"] + "/v1/models", timeout=1) as r:
            names = [m["id"] for m in json.loads(r.read()).get("data", [])]
        if VLLM_MODEL in names:
            return True, None
        return False, f"vLLM at {state['vllm']} serves {names}, not {VLLM_MODEL}"
    except Exception:
        return False, f"vLLM isn't answering at {state['vllm']} (still starting, or not running)"


def generate_vllm(padded, temperature):
    """Same request as the official infer_vllm.py, over vLLM's OpenAI-compatible API."""
    buf = io.BytesIO()
    padded.save(buf, format="PNG")
    url = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
    body = json.dumps({
        "model": VLLM_MODEL,
        "messages": [{"role": "user", "content": [
            {"type": "image_url", "image_url": {"url": url}},
            {"type": "text", "text": "<image> SVG:"},
        ]}],
        "temperature": float(temperature or 0), "top_p": 1, "top_k": 0,
        "repetition_penalty": 1, "max_tokens": 30000,
    }).encode()
    req = urllib.request.Request(state["vllm"] + "/v1/chat/completions", body,
                                 {"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=3600) as r:
            raw = json.loads(r.read())["choices"][0]["message"]["content"]
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"vLLM said {e.code}: {e.read()[:300].decode(errors='replace')}")
    m = re.search(r"<svg\b.*?</svg>", raw or "", re.DOTALL)
    if not m:
        raise ValueError("The model did not finish an SVG (try again, or a temperature of 0.5 for photos).")
    return m.group(0)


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
            if state["vllm"]:
                ready, error = vllm_status()
                return self.reply(200, {"ok": True, "ready": ready, "error": error,
                                        "model": MODEL_ID, "backend": "vllm"})
            return self.reply(200, {"ok": True, "ready": state["model"] is not None,
                                    "error": state["error"], "model": MODEL_ID,
                                    "backend": "transformers"})
        self.reply(404, {"error": "not found"})

    def do_POST(self):
        if self.path.rstrip("/") != "/svg":
            return self.reply(404, {"error": "not found"})
        if state["vllm"]:
            ready, error = vllm_status()
            if not ready:
                return self.reply(503, {"error": error})
        elif state["model"] is None:
            return self.reply(503, {"error": state["error"] or "Model is still loading."})
        try:
            req = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            data = req["image"].split(",", 1)[-1]
            image = Image.open(io.BytesIO(base64.b64decode(data)))
            padded, box, size = prepare(image)
            t0 = time.time()
            with gpu_lock:  # one image at a time on the GPU
                gen = generate_vllm if state["vllm"] else generate
                svg = gen(padded, req.get("temperature", 0))
            svg = crop_to_content(svg, box, size)
            print(f"SVG for a {size[0]}x{size[1]} image in {time.time() - t0:.1f} s ({len(svg) // 1024} KB)", flush=True)
            self.reply(200, {"svg": svg, "seconds": round(time.time() - t0, 1)})
        except Exception as e:
            self.reply(500, {"error": f"{type(e).__name__}: {e}"})

    def log_message(self, fmt, *args):
        print("%s - %s" % (self.address_string(), fmt % args), flush=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=8790)
    ap.add_argument("--vllm", metavar="URL",
                    help="use a running vLLM server at URL instead of loading the model here")
    args = ap.parse_args()
    if args.vllm:
        state["vllm"] = args.vllm.rstrip("/")
        print(f"Using vLLM at {state['vllm']}", flush=True)
    else:
        threading.Thread(target=load_model, daemon=True).start()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"SVGlines model server on http://127.0.0.1:{args.port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
