#!/usr/bin/env python3
"""Writes shaders/CanvasShaderRD.fragment.glsl: the engine's canvas fragment shader with
theme.glsl added. Run it again when the game moves to another Godot version.

    patch-shader.py <dumped CanvasShaderRD.fragment.glsl>

The dump comes from the mod host engine (MODHOST_SHADER_DUMP=<dir>, see run.sh); it is
in build/modhost/shader-dump for the engine the game ships now. Fails loudly if the
engine's shader no longer has the three places this changes."""
import pathlib
import sys

here = pathlib.Path(__file__).parent
source = pathlib.Path(sys.argv[1]).read_text()
theme = (here / "theme.glsl").read_text()


def once(text, old, new):
    if text.count(old) != 1:
        sys.exit(f"expected exactly one {old!r} in the engine's shader, found {text.count(old)}")
    return text.replace(old, new)


# 1. the functions, before main()
source = once(source, "void main() {\n\tvec4 color = color_interp;",
              theme + "\nvoid main() {\n\tbool modhost_code_colour = true; // MODHOST: text (msdf, lcd) is\n\tvec4 color = color_interp;")
# 2. remember whether the texture carried any colour of its own
source = once(source, "\t\tcolor *= texture(sampler2D(color_texture, texture_sampler), uv);",
              "\t\t// MODHOST\n\t\tvec4 modhost_texel = texture(sampler2D(color_texture, texture_sampler), uv);\n"
              "\t\tmodhost_code_colour = min(modhost_texel.r, min(modhost_texel.g, modhost_texel.b)) >= 0.995;\n"
              "\t\tcolor *= modhost_texel;")
# 3. the remap, on the finished colour
source = once(source, "\tfrag_color = color;\n}",
              "\t// MODHOST\n#ifdef USE_NINEPATCH\n\tcolor = modhost_theme(color, modhost_code_colour, true);\n#else\n"
              "\tcolor = modhost_theme(color, modhost_code_colour, false);\n#endif\n\n\tfrag_color = color;\n}")
out = here / "shaders" / "CanvasShaderRD.fragment.glsl"
out.parent.mkdir(exist_ok=True)
out.write_text(source)
print(f"wrote {out}")
