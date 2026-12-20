#!/usr/bin/env bash
# Run baidu/Unlimited-SVG with vLLM inside WSL (Ubuntu), following the model card's vLLM recipe.
#
#   bash vllm.sh setup    # once: installs uv, a Python 3.12 venv with the pinned vLLM, and
#                         # configures vLLM's DeepSeek-OCR processor for 2048 px, no crops
#   bash vllm.sh serve    # serves the model on 127.0.0.1:10000 (WSL forwards it to Windows)
#
# Then on Windows: python server.py --vllm http://127.0.0.1:10000
set -euo pipefail

VENV="${SVG_VLLM_VENV:-$HOME/.venv-svg-vllm}"
PORT="${SVG_VLLM_PORT:-10000}"

setup() {
  if ! command -v uv >/dev/null; then
    curl -LsSf https://astral.sh/uv/install.sh | sh
    export PATH="$HOME/.local/bin:$PATH"
  fi
  uv venv "$VENV" --python 3.12
  uv pip install --python "$VENV/bin/python" \
    vllm==0.33.0 torch==2.14.0 nvidia-cudnn-cu13==9.24.0.43 pillow==13.0.0
  "$VENV/bin/python" - <<'PY'
import re
import sysconfig
from pathlib import Path

path = Path(sysconfig.get_path("purelib")) / "vllm/transformers_utils/processors/deepseek_ocr.py"
source = path.read_text()
for name, value in {"BASE_SIZE": 2048, "IMAGE_SIZE": 2048, "CROP_MODE": False}.items():
    source, count = re.subn(rf"^{name} = .+$", f"{name} = {value}", source, flags=re.M)
    if count != 1:
        raise RuntimeError(f"Cannot configure {name}")
temporary = path.with_suffix(".py.tmp")
temporary.write_text(source)
temporary.replace(path)
print("Configured", path)
PY
  echo "Setup done. Start it with: bash vllm.sh serve"
}

serve() {
  local pyver cudnn
  pyver="$("$VENV/bin/python" -c 'import sys; print(f"{sys.version_info[0]}.{sys.version_info[1]}")')"
  cudnn="$VENV/lib/python$pyver/site-packages/nvidia/cudnn/lib"
  LD_LIBRARY_PATH="$cudnn${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
  CUDA_VISIBLE_DEVICES=0 VLLM_USE_V2_MODEL_RUNNER=0 TRITON_ALLOW_NON_CONSTEXPR_GLOBALS=1 \
    exec "$VENV/bin/vllm" serve baidu/Unlimited-SVG \
      --served-model-name Unlimited-SVG --trust-remote-code \
      --no-enable-prefix-caching --mm-processor-cache-gb 0 \
      --limit-mm-per-prompt '{"image":1}' --max-model-len 32768 --max-num-seqs 1 \
      --gpu-memory-utilization "${SVG_VLLM_GPU_UTIL:-0.8}" \
      --compilation-config '{"cudagraph_mode":"FULL_DECODE_ONLY","cudagraph_capture_sizes":[1,2,4,8]}' \
      --host 127.0.0.1 --port "$PORT"
}

case "${1:-}" in
  setup) setup ;;
  serve) serve ;;
  *) echo "usage: bash vllm.sh setup|serve" >&2; exit 2 ;;
esac
