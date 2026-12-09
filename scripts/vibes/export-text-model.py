"""
Export the text half of CLIP ViT-B/32 (LAION-2B, open_clip "laion2b_s34b_b79k") for the app's
plain TypeScript text encoder (src/lib/vibes/clip-text.ts), with int8 weights:

  vibe-data/clip-text-emb.bin   token embeddings (49,408 x 512)
  vibe-data/clip-text-net.bin   positional embedding, 12 transformer blocks, final norm, projection
  vibe-data/clip-bpe.txt.gz     the tokenizer's merges (from open_clip, MIT licence)

  pip install open_clip_torch torch
  python -I scripts/vibes/export-text-model.py path/to/open_clip_model.safetensors

The weights are downloaded once from Hugging Face (laion/CLIP-ViT-B-32-laion2B-s34B-b79K).
Re-export only when changing models; the artwork index (build-index.py) must use the same model.
"""
import os, shutil, sys
import numpy as np
import open_clip

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tensor_pack import write_pack  # noqa: E402

out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "vibe-data")
model, _, _ = open_clip.create_model_and_transforms("ViT-B-32", pretrained=sys.argv[1])
sd = {k: v.detach().float().numpy() for k, v in model.state_dict().items() if not k.startswith("visual")}
meta = {"model": "ViT-B-32 laion2b_s34b_b79k", "width": 512, "heads": 8, "layers": 12, "context": 77}

write_pack(os.path.join(out, "clip-text-emb.bin"), {"token_embedding": sd["token_embedding.weight"]}, meta, int8={"token_embedding"})

net = {"positional_embedding": sd["positional_embedding"]}
int8 = set()
for i in range(12):
    p = f"transformer.resblocks.{i}."
    for k in ["ln_1.weight", "ln_1.bias", "attn.in_proj_weight", "attn.in_proj_bias", "attn.out_proj.weight", "attn.out_proj.bias", "ln_2.weight", "ln_2.bias", "mlp.c_fc.weight", "mlp.c_fc.bias", "mlp.c_proj.weight", "mlp.c_proj.bias"]:
        name = f"{i}.{k}"
        net[name] = sd[p + k]
        if k.endswith("weight") and not k.startswith("ln"):
            int8.add(name)
net["ln_final.weight"] = sd["ln_final.weight"]
net["ln_final.bias"] = sd["ln_final.bias"]
# Stored as (out, in) like the other weights: the model computes x @ text_projection.
net["text_projection"] = sd["text_projection"].T.copy()
int8.add("text_projection")
write_pack(os.path.join(out, "clip-text-net.bin"), net, meta, int8=int8)

shutil.copy(os.path.join(os.path.dirname(open_clip.__file__), "bpe_simple_vocab_16e6.txt.gz"), os.path.join(out, "clip-bpe.txt.gz"))
print("ok", {f: os.path.getsize(os.path.join(out, f)) for f in os.listdir(out)})
