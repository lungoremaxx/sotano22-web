// Sincroniza merch.json con los productos VISIBLES (published) de Tienda Nube, tengan o no stock.
// Corre en GitHub Actions. Desde el 6/12/2026 no llama a la API de Tienda Nube directo: le pide la lista
// al Worker tablero-redes (Cloudflare), que es el único que habla con Tienda Nube. Tienda Nube exige
// registrar las IPs que usan su API, y las de GitHub Actions cambian todo el tiempo.
// El Worker devuelve el mismo formato de siempre: [{ name, image, url }], solo productos visibles con foto.
// Si falla, no toca merch.json y el job termina en error (GitHub manda mail).

import { readFile, writeFile } from "node:fs/promises";

const FUENTE = "https://tablero-redes.tinchotrejo7.workers.dev/merch.json";
const MERCH_PATH = new URL("../merch.json", import.meta.url);

async function main() {
  const res = await fetch(FUENTE, { headers: { "Cache-Control": "no-cache" }, cache: "no-store" });
  if (!res.ok) throw new Error(`El Worker respondió ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const items = await res.json();
  if (!Array.isArray(items)) throw new Error("Respuesta inesperada del Worker");

  const current = await readFile(MERCH_PATH, "utf8");
  const next = JSON.stringify(items, null, 2) + "\n";
  if (current === next) {
    console.log(`Merch sin cambios (${items.length} productos visibles).`);
    return;
  }
  console.log(`Merch actualizado: ${items.length} productos visibles -> ${items.map((i) => i.name).join(", ") || "(ninguno)"}`);
  await writeFile(MERCH_PATH, next, "utf8");
}

main().catch((err) => {
  console.error("Falló la sincronización del merch:", err.message);
  process.exit(1);
});
