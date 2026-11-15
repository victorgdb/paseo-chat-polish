import type { RpcInput } from "@getpaseo/plugin";
import { readFileSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import type sharpType from "sharp";
import type { readImage } from "../shared/image";

// Paseo evaluates the server bundle from a string, so import.meta.url is empty there and a bare require resolves
// from Paseo's own folder. This plugin's folder is the one Paseo records for it in $PASEO_HOME/config.json.
function pluginRequire() {
  try {
    return createRequire(import.meta.url);
  } catch {
    const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
    const { plugins } = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { plugins: Record<string, { path?: string }> };
    const mine = Object.values(plugins).find(({ path }) => {
      try {
        return path && JSON.parse(readFileSync(join(path, "package.json"), "utf8")).name === "paseo-chat-polish";
      } catch {
        return false;
      }
    });
    if (!mine?.path) throw new Error("Chat Polish is not in Paseo's plugin config");
    return createRequire(join(mine.path, "package.json"));
  }
}

// Loaded on first use, so an unloadable sharp only costs thumbnails. In the macOS app it can't load its native
// binary (signed by another team) and falls back to its WebAssembly build.
let sharp: typeof sharpType | null | undefined;
function loadSharp() {
  if (sharp === undefined) {
    try {
      sharp = pluginRequire()("sharp") as typeof sharpType;
    } catch (error) {
      console.error("[chat-polish] sharp unavailable, thumbnails send the original image", error);
      sharp = null;
    }
  }
  return sharp;
}

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
const MAX_BYTES = 12 * 1024 * 1024;

// Image signatures: an image name on a text file (a .env renamed or linked as logo.png) is not served.
const SIGNATURES: ReadonlyArray<(head: Buffer) => boolean> = [
  (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  (b) => b.subarray(0, 4).toString("latin1") === "GIF8",
  (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
];

// Only image files are served: this RPC must not become a general file reader for the client. Agent-written pages name these paths and
// can post the inlined data anywhere, so a symlink (a repo's logo.png -> ~/.ssh/id_rsa) or a non-image is refused.
export async function readImageFile({ path, variant = "original" }: RpcInput<typeof readImage>) {
  const file = path.startsWith("file://") ? fileURLToPath(path) : path;
  const mime = MIME[extname(file).toLowerCase()];
  if (!mime) throw new Error(`Not an image: ${file}`);
  if ((await lstat(file)).isSymbolicLink()) throw new Error(`Not a plain image file: ${file}`);
  const handle = await open(file, "r");
  let data: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`Not a plain image file: ${file}`);
    if (info.size > MAX_BYTES) throw new Error(`Image larger than ${MAX_BYTES / 1024 / 1024} MB: ${file}`);
    data = await handle.readFile();
  } finally {
    await handle.close();
  }
  if (!SIGNATURES.some((matches) => matches(data))) throw new Error(`Not an image: ${file}`);
  const sharp = variant === "thumbnail" ? loadSharp() : null;
  if (sharp) {
    // Twice the largest tile size (Extra large, 480 × 300), without decoding unbounded pixel counts or sending the original.
    const preview = await sharp(data, { limitInputPixels: 40_000_000 })
      .rotate()
      .resize({ width: 960, height: 600, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 75 })
      .toBuffer();
    return { dataUrl: `data:image/webp;base64,${preview.toString("base64")}` };
  }
  return { dataUrl: `data:${mime};base64,${data.toString("base64")}` };
}
