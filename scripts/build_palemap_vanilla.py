"""Average top-texture colour of every vanilla block, for the Pale Side map's blocks that were never colour-sampled.

    python scripts/build_palemap_vanilla.py <minecraft-client.jar>

Reads blockstates -> models -> textures from the client jar and writes data/palemap/vanilla-colours.json
({"minecraft:stone": "7d7d7d", ...}). Biome-tinted blocks come out as their untinted (grey) texture; the map build
only falls back to this file for blocks it has no in-game sample of. Needs Pillow.
"""
import io
import json
import sys
import zipfile
from pathlib import Path

from PIL import Image

OUT = Path(__file__).resolve().parent.parent / "data" / "palemap" / "vanilla-colours.json"
# Which texture of a model faces up, most specific first.
TOP_KEYS = ["top", "up", "end", "all", "texture", "cross", "plant", "crop", "flowerbed", "layer0", "pattern", "particle", "side", "front"]
# Blocks drawn by code rather than a model: give them the colour of what they are made of.
LOOKALIKE = [("_bed", "_wool"), ("_wall_banner", "_wool"), ("_banner", "_wool")]


def strip(name: str) -> str:
    return name.split(":", 1)[-1]


class Jar:
    def __init__(self, path: str):
        self.zip = zipfile.ZipFile(path)
        self.names = set(self.zip.namelist())
        self.models: dict[str, dict] = {}

    def json(self, path: str):
        return json.loads(self.zip.read(path)) if path in self.names else None

    def textures(self, model: str, depth: int = 0) -> dict[str, str]:
        """A model's texture variables with its parents' filled in underneath."""
        model = strip(model)
        if model in self.models:
            return self.models[model]
        data = self.json(f"assets/minecraft/models/{model}.json") or {}
        merged: dict[str, str] = {}
        if "parent" in data and depth < 12:
            merged.update(self.textures(data["parent"], depth + 1))
        merged.update(data.get("textures", {}))
        self.models[model] = merged
        return merged

    def top_texture(self, block: str) -> str | None:
        state = self.json(f"assets/minecraft/blockstates/{block}.json")
        if not state:
            return None
        if "variants" in state:
            first = next(iter(state["variants"].values()))
        else:
            first = state["multipart"][0]["apply"]
        if isinstance(first, list):
            first = first[0]
        textures = self.textures(first["model"])
        for key in TOP_KEYS + sorted(textures):
            value = textures.get(key)
            for _ in range(8):  # "#side" refers to another variable
                if not (isinstance(value, str) and value.startswith("#")):
                    break
                value = textures.get(value[1:])
            if isinstance(value, str):
                return strip(value)
        return None

    def colour(self, texture: str) -> str | None:
        path = f"assets/minecraft/textures/{texture}.png"
        if path not in self.names:
            return None
        image = Image.open(io.BytesIO(self.zip.read(path))).convert("RGBA")
        side = min(image.size)  # animated textures stack their frames vertically
        r = g = b = weight = 0
        pixels = image.crop((0, 0, side, side)).tobytes()
        for i in range(0, len(pixels), 4):
            alpha = pixels[i + 3]
            r += pixels[i] * alpha
            g += pixels[i + 1] * alpha
            b += pixels[i + 2] * alpha
            weight += alpha
        if not weight:
            return None
        return f"{round(r / weight):02x}{round(g / weight):02x}{round(b / weight):02x}"


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    jar = Jar(sys.argv[1])
    prefix = "assets/minecraft/blockstates/"
    blocks = sorted(n[len(prefix):-5] for n in jar.names if n.startswith(prefix) and n.endswith(".json"))
    out: dict[str, str] = {}
    missing = []
    for block in blocks:
        texture = jar.top_texture(block)
        colour = jar.colour(texture) if texture else None
        if colour:
            out[f"minecraft:{block}"] = colour
        else:
            missing.append(block)
    for block in list(missing):
        for suffix, stand_in in LOOKALIKE:
            source = f"minecraft:{block[: -len(suffix)]}{stand_in}"
            if block.endswith(suffix) and source in out:
                out[f"minecraft:{block}"] = out[source]
                missing.remove(block)
                break
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(dict(sorted(out.items())), indent=0) + "\n", encoding="utf-8")
    print(f"{len(out)} of {len(blocks)} blocks -> {OUT}")
    if missing:
        print("no texture found for:", ", ".join(missing))


if __name__ == "__main__":
    main()
