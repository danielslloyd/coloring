# Local Unlimited-SVG server

This server turns color images into color SVGs with [baidu/Unlimited-SVG](https://huggingface.co/baidu/Unlimited-SVG) (MIT license) on your own GPU. SVGlines calls it from the page when it's running. Without it, everything else still works online, and the "Color image" mode accepts color SVGs you make some other way.

## Setup (Windows, NVIDIA GPU)

1. Install 64-bit Python 3.11 or 3.12.
2. In this folder, run:
   ```
   python -m venv .venv
   .venv\Scripts\activate
   pip install torch torchvision --index-url https://download.pytorch.org/whl/cu128
   pip install -r requirements.txt
   ```
3. Start it with `python server.py`. The first run downloads the model (about 6 GB in BF16). The server is ready when it prints "Model ready" (about 10 s after the download).
4. Open SVGlines, set **Image type** to **Color image**, and drop in a picture.

The server listens only on `127.0.0.1:8790`, and only accepts browser requests from danielslloyd.github.io, lloyd.studio and localhost pages.

## Notes

- The page asks for a streamed reply, so the color SVG appears in the Original panel shape by shape while the model writes it. **Stop and use what's drawn** ends the generation and carries on with the shapes so far. Detailed paintings write their gradients first, so the first shapes can take 15 s or more.
- If the model starts repeating itself, the server cuts the repeats off and returns what came before, instead of running to the 30,000-token limit.

- RTX 50-series cards need the CUDA 12.8 (`cu128`) PyTorch wheels. The upstream project pins older PyTorch, which doesn't support these cards.
- Generation runs at roughly 35 to 40 tokens a second with plain Transformers (the model only supports eager attention). Measured on an RTX 5070 Ti 16 GB: a flat-color illustration 9 s, a simple logo 5 s, a detailed painting 9 to 10 minutes (about 650 shapes, 55 KB of SVG). For photos, a temperature of 0.5 to 0.8 avoids repetition loops.
- The model takes about 6.7 GB of VRAM when idle and up to about 14 GB during a long image; the server frees the extra after each image.
- On Linux you can also use the upstream vLLM setup, but this server uses plain Transformers.
