// Export game images (res://… paths in the recovered Godot project) to build/assets/,
// which tools/upload-assets.sh uploads to R2 (served at /assets/<path>).
import { existsSync, mkdirSync, copyFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

export const ASSETS_DIR = "build/assets";

// Convert res://… to <dir>/<name>.webp at `size` px (SVGs are copied). Returns the
// site path (/assets/…), or null if the game has no such file.
export function exportImage(project, resPath, dir, name, size = 64) {
  if (typeof resPath !== "string" || !resPath.startsWith("res://")) return null;
  const file = join(project, resPath.slice("res://".length));
  if (!existsSync(file)) return null;
  mkdirSync(join(ASSETS_DIR, dir), { recursive: true });
  if (file.endsWith(".svg")) {
    copyFileSync(file, join(ASSETS_DIR, dir, `${name}.svg`));
    return `/assets/${dir}/${name}.svg`;
  }
  if (!/\.(png|jpe?g|webp)$/i.test(file)) return null;
  const out = join(ASSETS_DIR, dir, `${name}.webp`);
  if (!existsSync(out)) {
    execFileSync("magick", [file, "-resize", `${size}x${size}`, "-quality", "90", out]);
  }
  return `/assets/${dir}/${name}.webp`;
}
