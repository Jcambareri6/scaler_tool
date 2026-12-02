// Juez visual: lectura del veredicto (sin red) y miniaturas de candidatos
// reales (con red).   npx tsx scripts/tests/judge.test.ts
import assert from "node:assert/strict";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { candidateThumbnail, parseSceneVerdicts } from "../../src/director/visualJudge.js";
import { searchCommonsImages } from "../../src/lib/documentalSources.js";

// Solo cuenta un candidato que el juez vio; un codigo raro es "generico".
const r = parseSceneVerdicts({ veredictos: [{ i: 1, codigo: "raro", puntaje: 900 }, { i: 3, codigo: "ok" }] }, 3, new Set([0, 1]));
assert.equal(r.length, 1, "no vio el 3");
assert.equal(r[0]!.code, "generico");
assert.equal(r[0]!.puntaje, 100);
assert.equal(r[0]!.certeza, "no_se", "sin certeza es no se");
console.log("veredictos OK");

if (process.env.LIVE) {
  const dir = await mkdtemp(path.join(tmpdir(), "juez-"));
  const photos = await searchCommonsImages("Chernobyl nuclear power plant");
  const photo = photos.find((p) => (p.thumb_url ?? p.url).includes("upload.wikimedia.org")) ?? photos[0];
  assert.ok(photo, "commons sin resultados");
  const thumb = await candidateThumbnail(photo!, dir, "foto");
  assert.ok(thumb, "sin miniatura");
  console.log("miniatura foto", (await stat(thumb!)).size, "bytes", thumb);
}

// Vloggers y marcas de agua: el codigo descarta aunque el modelo los apruebe.
{
  const v = parseSceneVerdicts({ veredictos: [{ i: 1, codigo: "ok", puntaje: 95, certeza: "seguro", camara: true }, { i: 2, codigo: "ok", puntaje: 95, certeza: "seguro", marca: true }] }, 2, new Set([0, 1]));
  assert.deepEqual(v.map((x) => x.code), ["persona", "marca_agua"]);
  console.log("vloggers y marcas OK");
}
