# Local Unlimited-SVG server

This server turns color images into color SVGs with [baidu/Unlimited-SVG](https://huggingface.co/baidu/Unlimited-SVG) (MIT license) on your own GPU. SVGlines calls it from the page when it's running. Without it, everything else still works online, and the "Color image" mode accepts color SVGs you make some other way.

## Setup (Windows, NVIDIA GPU)

1. Install Python 3.12.
2. In this folder, run:
   ```
   python -m venv .venv
   .venv\Scripts\activate
   pip install torch torchvision --index-url https://download.pytorch.org/whl/cu128
   pip install -r requirements.txt
   ```
3. Start it with `python server.py`. The first run downloads the model (about 6 GB in BF16). The server is ready when it prints "Model ready."
4. Open SVGlines, set **Image type** to **Color image**, and drop in a picture.

The server listens only on `127.0.0.1:8790`, and only accepts browser requests from danielslloyd.github.io, lloyd.studio and localhost pages.

## Notes

- RTX 50-series cards need the CUDA 12.8 (`cu128`) PyTorch wheels. The upstream project pins older PyTorch, which doesn't support these cards.
- Each image takes about 5 to 60 s depending on detail, and complex images produce more than 10k tokens. For photos, a temperature of 0.5 to 0.8 avoids repetition loops.
- On Linux you can also use the upstream vLLM setup, but this server uses plain Transformers.
