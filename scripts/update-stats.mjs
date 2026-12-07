// Actualiza stats.json con:
// - suscriptores de YouTube, via la Data API v3 (secret YOUTUBE_API_KEY)
// - seguidores de Instagram: primero desde tablero-redes (cuenta de TonoSound, token que no vence);
//   si no responde, con el token de la página de Sótano (secret META_PAGE_TOKEN), como antes.
// Si falla YouTube, el job termina en error (GitHub manda mail).
// Si falla Instagram solo se loguea, salvo que el número lleve más de
// IG_STALE_DAYS sin actualizarse: ahí el job falla una vez por semana (lunes)
// para avisar sin mandar un mail en cada corrida.

import { readFile, writeFile } from "node:fs/promises";

const YT_API_KEY = process.env.YOUTUBE_API_KEY;
const META_PAGE_TOKEN = process.env.META_PAGE_TOKEN;
const CHANNEL_ID = "UCP3niiaRzE22Ao80dEagvYw";
const FB_PAGE_ID = "1126812440523412";
const GRAPH_VERSION = "v26.0";
const IG_STALE_DAYS = 7;
const STATS_PATH = new URL("../stats.json", import.meta.url);

async function fetchYoutubeSubscribers() {
  if (!YT_API_KEY) throw new Error("Falta la variable de entorno YOUTUBE_API_KEY");

  const url = new URL("https://www.googleapis.com/youtube/v3/channels");
  url.searchParams.set("part", "statistics");
  url.searchParams.set("id", CHANNEL_ID);
  url.searchParams.set("key", YT_API_KEY);

  const res = await fetch(url);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`YouTube API channels respondió ${res.status}: ${body.slice(0, 300)}`);
  }
  const data = await res.json();
  const item = (data.items || [])[0];
  if (!item) throw new Error("El canal no devolvió estadísticas");
  if (item.statistics.hiddenSubscriberCount) {
    console.log("El canal tiene el conteo de suscriptores oculto.");
    return null;
  }
  return parseInt(item.statistics.subscriberCount, 10);
}

// Fuente principal: el tablero (tablero-redes) lee @sotano.22 desde la cuenta de TonoSound, con un token
// de usuario del sistema que no vence. Así la web no depende de ningún token de la página de Sótano.
const TABLERO_IG_URL = "https://tablero-redes.tinchotrejo7.workers.dev/sotano-instagram.json";
let instagramPorTablero = false;

async function fetchInstagramFollowers() {
  try {
    const res = await fetch(TABLERO_IG_URL);
    const d = await res.json();
    if (res.ok && typeof d.seguidores === "number") {
      instagramPorTablero = true;
      return d.seguidores;
    }
    console.log(`Tablero sin seguidores (${d.error || res.status}); pruebo con META_PAGE_TOKEN.`);
  } catch (err) {
    console.log(`Tablero no respondió (${err.message}); pruebo con META_PAGE_TOKEN.`);
  }
  return fetchInstagramFollowersConToken();
}

// Respaldo: token de la página (el de antes; Meta le corta el acceso a datos a los 90 días).
async function fetchInstagramFollowersConToken() {
  if (!META_PAGE_TOKEN) {
    console.log("Sin META_PAGE_TOKEN: se saltea Instagram.");
    return null;
  }

  const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/${FB_PAGE_ID}`);
  url.searchParams.set("fields", "instagram_business_account{username,followers_count}");

  const res = await fetch(url, { headers: { Authorization: `Bearer ${META_PAGE_TOKEN}` } });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Graph API respondió ${res.status}: ${body.slice(0, 300)}`);
  }
  const data = await res.json();
  const ig = data.instagram_business_account;
  if (!ig || typeof ig.followers_count !== "number") {
    throw new Error("La página no devolvió una cuenta de Instagram vinculada con followers_count");
  }
  return ig.followers_count;
}

async function main() {
  const stats = JSON.parse(await readFile(STATS_PATH, "utf8"));
  const sources = [
    ["youtube_subscribers", "Suscriptores YT", fetchYoutubeSubscribers],
    ["instagram_followers", "Seguidores IG", fetchInstagramFollowers],
  ];

  let changed = false;
  let failed = false;
  for (const [key, label, fetcher] of sources) {
    try {
      const value = await fetcher();
      if (value == null) continue;
      if (key === "instagram_followers") {
        const today = new Date().toISOString().slice(0, 10);
        if (stats.instagram_updated_at !== today) {
          stats.instagram_updated_at = today;
          changed = true;
        }
      }
      if (stats[key] === value) {
        console.log(`${label} sin cambios (${value}).`);
        continue;
      }
      console.log(`${label}: ${stats[key]} -> ${value}`);
      stats[key] = value;
      changed = true;
    } catch (err) {
      console.error(`Falló ${label}:`, err.message);
      if (key !== "instagram_followers") failed = true;
    }
  }

  if (instagramStaleAlert(stats.instagram_updated_at)) failed = true;
  if (instagramPorTablero) {
    // Ya no se depende del token de la página: no hay vencimiento que vigilar.
    if (stats.meta_token_vence !== undefined) {
      delete stats.meta_token_vence;
      changed = true;
    }
  } else if (META_PAGE_TOKEN) {
    const token = await metaTokenHealthy();
    if (!token.healthy) failed = true;
    // Fecha en que Meta corta el acceso a datos ("sin_limite" si no vence). La lee el tablero
    // (tablero-redes) para avisar por Telegram 14 días antes. Es solo una fecha, nada secreto.
    if (token.vence !== undefined && stats.meta_token_vence !== token.vence) {
      stats.meta_token_vence = token.vence;
      changed = true;
    }
  }
  if (changed) await writeFile(STATS_PATH, JSON.stringify(stats, null, 2) + "\n", "utf8");
  if (failed) process.exit(1);
}

function instagramStaleAlert(updatedAt) {
  if (!updatedAt) return false;
  const days = Math.floor((Date.now() - Date.parse(updatedAt)) / 86_400_000);
  if (days <= IG_STALE_DAYS) return false;
  const msg = `ATENCIÓN: seguidores de Instagram sin actualizar hace ${days} días (último OK: ${updatedAt}).`;
  const now = new Date();
  // GitHub demora los cron varias horas: se avisa en cualquier corrida del lunes (hora AR)
  const weeklyRun = process.env.GITHUB_EVENT_NAME !== "schedule" || new Date(now.getTime() - 3 * 3600e3).getUTCDay() === 1;
  if (!weeklyRun) {
    console.log(msg);
    return false;
  }
  console.error(msg);
  return true;
}

// Con token de usuario del sistema (ver "Renovar token Instagram") el acceso no vence.
// Con token de pagina comun, Meta corta el acceso a datos a los 90 dias
// (data_access_expires_at). Avisamos con tiempo haciendo fallar el job, asi
// GitHub manda mail. Se renueva con el script "Renovar token Instagram" (fuera del repo).
const EXPIRY_WARNING_DAYS = 21;

async function metaTokenHealthy() {
  try {
    const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/debug_token`);
    url.searchParams.set("input_token", META_PAGE_TOKEN);
    const res = await fetch(url, { headers: { Authorization: `Bearer ${META_PAGE_TOKEN}` } });
    const { data } = await res.json();
    if (!data) return { healthy: true };
    const expiresAt = data.data_access_expires_at;
    if (!expiresAt) {
      console.log("Token de Meta: acceso a datos sin límite.");
      return { healthy: true, vence: "sin_limite" };
    }
    const vence = new Date(expiresAt * 1000).toISOString().slice(0, 10);
    const daysLeft = Math.floor((expiresAt * 1000 - Date.now()) / 86_400_000);
    if (daysLeft > EXPIRY_WARNING_DAYS) {
      console.log(`Token de Meta: acceso a datos por ${daysLeft} días más.`);
      return { healthy: true, vence };
    }
    console.error(
      `ATENCIÓN: el acceso a datos del token de Meta vence en ${daysLeft} días ` +
        `(${new Date(expiresAt * 1000).toLocaleDateString("es-AR")}). Renovar META_PAGE_TOKEN.`
    );
    return { healthy: false, vence };
  } catch (err) {
    console.error("No se pudo verificar el vencimiento del token de Meta:", err.message);
    return { healthy: true };
  }
}

main().catch((err) => {
  console.error("Falló el update de stats:", err);
  process.exit(1);
});
