// Un tramo quieto (foto de archivo dentro de un video) sale como FOTO; uno con
// movimiento, como clip. Repeticiones entre fuentes. (Sin red.)
//   npx tsx --require dotenv/config scripts/tests/fotoArchivo.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanSegment } from "../../src/lib/youtubeSource.js";
import { mezclarCandidatos } from "../../src/pipeline/escenas.js";
import type { VisualCandidate } from "../../src/lib/documentalSources.js";

const ff = createRequire(import.meta.url)("ffmpeg-static") as string;
const dir = mkdtempSync(path.join(tmpdir(), "foto-"));
try {
  // 12 s de una sola foto (lo que hacen los videos de fotos de 1943).
  const quieto = path.join(dir, "quieto.mp4");
  spawnSync(ff, ["-y", "-f", "lavfi", "-i", "color=c=0x806040:s=640x360:d=12", "-vf", "drawbox=x=100:y=80:w=300:h=180:color=white:t=fill,drawbox=x=150:y=120:w=80:h=60:color=black:t=fill", "-c:v", "libx264", "-pix_fmt", "yuv420p", quieto]);
  const foto = await cleanSegment(quieto, 5, path.join(dir, "out1.mp4"));
  assert.match(foto, /\.jpg$/, "un tramo quieto sale como foto");
  assert.ok(statSync(foto).size > 1500);
  // 12 s con movimiento: clip.
  const mov = path.join(dir, "mov.mp4");
  spawnSync(ff, ["-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:d=12:r=25", "-c:v", "libx264", "-pix_fmt", "yuv420p", mov]);
  const clip = await cleanSegment(mov, 5, path.join(dir, "out2.mp4"));
  assert.match(clip, /\.mp4$/, "con movimiento sale como clip");
  console.log("foto de archivo OK");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// La misma foto que llega por dos fuentes (Commons y Wikipedia) entra una vez.
const c = (provider: string, id: string, url: string): VisualCandidate => ({ provider, external_id: id, type: "IMAGE", url, license: "CC0", source_page: "", query: "q" });
const misma = "https://upload.wikimedia.org/x/Paricutin_30_613.jpg";
const mix = mezclarCandidatos({ commons: [c("commons", "1286408", misma)], wikipedia: [c("wikipedia", "1286408", misma), c("wikipedia", "2", "https://u/otra.jpg")] }, { especificidad: "especifica", tipoPreferido: "imagen" });
assert.equal(mix.filter((x) => x.url === misma).length, 1, "la misma foto una sola vez");
console.log("repeticion entre fuentes OK");
process.exit(0);
