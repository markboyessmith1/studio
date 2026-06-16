import { createClient } from "@supabase/supabase-js";

/* ----------------------------- Supabase layer ------------------------------
   When VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY are set the app runs in
   hosted mode: login required, shared studio state in Postgres, episode
   records (JSON + base64 audio stems) in a Storage bucket. When they're
   absent everything falls back to the original local IndexedDB behaviour. */

const url = import.meta.env?.VITE_SUPABASE_URL || "";
const anonKey = import.meta.env?.VITE_SUPABASE_ANON_KEY || "";

export const supabase = url && anonKey ? createClient(url, anonKey) : null;
export const remoteEnabled = !!supabase;

const BUCKET = "episodes";

/* Base64 <-> ArrayBuffer (same encoding as the .studio.json export format) */
function bytesToB64(buf) {
  const u8 = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8.buffer;
}

/* ------------------------------ Row mappers ------------------------------- */

function rowToCharacter(r) {
  return {
    id: r.id,
    name: r.name,
    persona: r.persona,
    quirks: r.quirks,
    relationships: r.relationships,
    voiceId: r.voice_id,
    settings: {
      stability: r.stability,
      similarity_boost: r.similarity_boost,
      style: r.style,
    },
    auditionSides: r.audition_sides,
    portraitPrompt: r.portrait_prompt,
    portraitKey: r.portrait_key,
  };
}

function characterToRow(c, i) {
  return {
    id: c.id,
    name: c.name ?? null,
    persona: c.persona ?? null,
    quirks: c.quirks ?? null,
    relationships: c.relationships ?? null,
    voice_id: c.voiceId ?? null,
    stability: c.settings?.stability ?? null,
    similarity_boost: c.settings?.similarity_boost ?? null,
    style: c.settings?.style ?? null,
    audition_sides: c.auditionSides ?? null,
    portrait_prompt: c.portraitPrompt ?? null,
    portrait_key: c.portraitKey ?? null,
    sort_order: i,
    updated_at: new Date().toISOString(),
  };
}

function rowToLocation(r) {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    ambience: r.ambience,
    signatureSounds: r.signature_sounds,
    soundstage: r.soundstage ?? undefined,
  };
}

function locationToRow(l, i) {
  return {
    id: l.id,
    name: l.name ?? null,
    description: l.description ?? null,
    ambience: l.ambience ?? null,
    signature_sounds: l.signatureSounds ?? null,
    soundstage: l.soundstage ?? null,
    sort_order: i,
    updated_at: new Date().toISOString(),
  };
}

/* ------------------------------ Shared state ------------------------------
   world, settings, and seed live in studio_state (single row).
   cast → characters table, locations → locations table,
   episode history → episode_history table. */

export async function loadStudioState() {
  const [stateRes, charsRes, locsRes, histRes] = await Promise.all([
    supabase.from("studio_state").select("data").eq("id", 1).maybeSingle(),
    supabase.from("characters").select("*").order("sort_order"),
    supabase.from("locations").select("*").order("sort_order"),
    supabase.from("episode_history").select("*").order("episode_number"),
  ]);
  if (stateRes.error) throw new Error(stateRes.error.message);
  if (charsRes.error) throw new Error(charsRes.error.message);
  if (locsRes.error) throw new Error(locsRes.error.message);
  if (histRes.error) throw new Error(histRes.error.message);
  const base = stateRes.data?.data || {};
  return {
    world: base.world || null,
    settings: base.settings || null,
    seed: base.seed ?? "",
    workspace: base.workspace || null,
    cast: (charsRes.data || []).map(rowToCharacter),
    locations: (locsRes.data || []).map(rowToLocation),
    history: (histRes.data || []).map((r) => ({ title: r.title, summary: r.summary })),
  };
}

async function replaceAll(table, pkCol, rows) {
  const { error: delErr } = await supabase.from(table).delete().gte(pkCol, "");
  if (delErr) throw new Error(delErr.message);
  if (rows.length === 0) return;
  const { error: insErr } = await supabase.from(table).insert(rows);
  if (insErr) throw new Error(insErr.message);
}

async function replaceAllInt(table, pkCol, rows) {
  const { error: delErr } = await supabase.from(table).delete().gte(pkCol, 0);
  if (delErr) throw new Error(delErr.message);
  if (rows.length === 0) return;
  const { error: insErr } = await supabase.from(table).insert(rows);
  if (insErr) throw new Error(insErr.message);
}

export async function saveStudioState(state) {
  const historyRows = (state.history || []).map((h, i) => ({
    episode_number: i + 1,
    title: h.title,
    summary: h.summary,
    updated_at: new Date().toISOString(),
  }));
  await Promise.all([
    supabase.from("studio_state").upsert({
      id: 1,
      // workspace is no longer a singleton — each episode is its own record.
      data: { world: state.world, settings: state.settings, seed: state.seed },
      updated_at: new Date().toISOString(),
    }).then(({ error }) => { if (error) throw new Error(error.message); }),
    replaceAll("characters", "id", (state.cast || []).map(characterToRow)),
    replaceAll("locations", "id", (state.locations || []).map(locationToRow)),
    replaceAllInt("episode_history", "episode_number", historyRows),
  ]);
}

/* ----------------------------- Episode library ----------------------------
   Metadata row in the `episodes` table (for fast library listing); the full
   record — script, manifests, mix edits and audio stems — as one JSON object
   in the `episodes` Storage bucket. */

export async function dbEpisodePut(rec) {
  const payload = {
    ...rec,
    assetBytes: Object.fromEntries(Object.entries(rec.assetBytes || {}).map(([k, v]) => [k, bytesToB64(v)])),
    __format: "the-studio-episode",
    __v: 1,
  };
  const blob = new Blob([JSON.stringify(payload)], { type: "application/json" });
  const { error: upErr } = await supabase.storage
    .from(BUCKET)
    .upload(`${rec.id}.json`, blob, { upsert: true, contentType: "application/json" });
  if (upErr) throw new Error(upErr.message);
  // `archived` is optional: if the column hasn't been added to the episodes table,
  // retry the upsert without it (the flag still rides along in the bucket JSON).
  const baseRow = {
    id: rec.id,
    title: rec.title,
    logline: rec.logline,
    saved_at: rec.savedAt,
    duration: rec.duration,
    size_mb: rec.sizeMB,
    updated_at: new Date().toISOString(),
  };
  let { error } = await supabase.from("episodes").upsert({ ...baseRow, archived: !!rec.archived });
  if (error && /archived/i.test(error.message || "")) {
    ({ error } = await supabase.from("episodes").upsert(baseRow));
  }
  if (error) throw new Error(error.message);
}

export async function dbEpisodeGet(id) {
  const { data, error } = await supabase.storage.from(BUCKET).download(`${id}.json`);
  if (error) throw new Error(error.message);
  const j = JSON.parse(await data.text());
  j.assetBytes = Object.fromEntries(Object.entries(j.assetBytes || {}).map(([k, v]) => [k, b64ToBytes(v)]));
  delete j.__format;
  delete j.__v;
  return j;
}

export async function dbEpisodeDelete(id) {
  const { error: rmErr } = await supabase.storage.from(BUCKET).remove([`${id}.json`]);
  if (rmErr) throw new Error(rmErr.message);
  const { error } = await supabase.from("episodes").delete().eq("id", id);
  if (error) throw new Error(error.message);
}

export async function dbEpisodeAll() {
  // Try selecting `archived`; if the column doesn't exist yet, fall back without it.
  let { data, error } = await supabase
    .from("episodes")
    .select("id, title, logline, saved_at, duration, size_mb, archived")
    .order("saved_at", { ascending: false });
  if (error && /archived/i.test(error.message || "")) {
    ({ data, error } = await supabase
      .from("episodes")
      .select("id, title, logline, saved_at, duration, size_mb")
      .order("saved_at", { ascending: false }));
  }
  if (error) throw new Error(error.message);
  return (data || []).map((r) => ({
    id: r.id,
    title: r.title,
    logline: r.logline,
    savedAt: r.saved_at,
    duration: r.duration,
    sizeMB: r.size_mb,
    archived: !!r.archived,
  }));
}

/* --------------------------- Soundstage audio -----------------------------
   One JSON object per location in the `soundstages` bucket: the location's
   generated sound bank bytes keyed by content-hash sig. The soundstage
   *config* (sounds, moods, room, listener) lives in studio_state. */

const STAGE_BUCKET = "soundstages";

export async function dbSoundstagePut(locationId, rec) {
  const payload = {
    id: locationId,
    assetBytes: Object.fromEntries(Object.entries(rec.assetBytes || {}).map(([k, v]) => [k, bytesToB64(v)])),
    __format: "the-studio-soundstage",
    __v: 1,
  };
  const blob = new Blob([JSON.stringify(payload)], { type: "application/json" });
  const { error } = await supabase.storage
    .from(STAGE_BUCKET)
    .upload(`${locationId}.json`, blob, { upsert: true, contentType: "application/json" });
  if (error) throw new Error(error.message);
}

export async function dbSoundstageGet(locationId) {
  const { data, error } = await supabase.storage.from(STAGE_BUCKET).download(`${locationId}.json`);
  if (error) return null; // no record yet — not an error
  const j = JSON.parse(await data.text());
  j.assetBytes = Object.fromEntries(Object.entries(j.assetBytes || {}).map(([k, v]) => [k, b64ToBytes(v)]));
  return { id: j.id, assetBytes: j.assetBytes };
}

export async function dbSoundstageDelete(locationId) {
  const { error } = await supabase.storage.from(STAGE_BUCKET).remove([`${locationId}.json`]);
  if (error) throw new Error(error.message);
}

/* ------------------------------ Cast portraits -----------------------------
   One PNG per character in the `portraits` bucket, keyed by the character's
   stable portrait key (not its id, which changes when the name is edited). */

const PORTRAIT_BUCKET = "portraits";

export async function dbPortraitPut(portraitKey, bytes) {
  const blob = new Blob([bytes], { type: "image/png" });
  const { error } = await supabase.storage
    .from(PORTRAIT_BUCKET)
    .upload(`${portraitKey}.png`, blob, { upsert: true, contentType: "image/png" });
  if (error) throw new Error(error.message);
}

export async function dbPortraitGet(portraitKey) {
  const { data, error } = await supabase.storage.from(PORTRAIT_BUCKET).download(`${portraitKey}.png`);
  if (error) return null; // no portrait yet — not an error
  return await data.arrayBuffer();
}

export async function dbPortraitDelete(portraitKey) {
  const { error } = await supabase.storage.from(PORTRAIT_BUCKET).remove([`${portraitKey}.png`]);
  if (error) throw new Error(error.message);
}

/* ------------------------------ Audio clip library -------------------------
   One MP3 file per unique ElevenLabs clip in the `audio_clips` bucket, keyed
   by the same content-hash (soundSig / dialogueSig) used in the app. A
   matching row in `audio_library` holds generation metadata for browsing. */

const CLIP_BUCKET = "audio_clips";

export async function dbAudioClipPut(id, audioBytes, meta) {
  const blob = new Blob([audioBytes], { type: "audio/mpeg" });
  const { error: uploadError } = await supabase.storage
    .from(CLIP_BUCKET)
    .upload(`${id}.mp3`, blob, { upsert: true, contentType: "audio/mpeg" });
  if (uploadError) throw new Error(uploadError.message);
  const { error: dbError } = await supabase.from("audio_library").upsert({
    id,
    type: meta.type,
    prompt: meta.prompt ?? null,
    text: meta.text ?? null,
    voice_id: meta.voiceId ?? null,
    model: meta.model ?? null,
    duration_seconds: meta.durationSeconds ?? null,
    label: meta.label ?? null,
    storage_path: `${id}.mp3`,
  });
  if (dbError) throw new Error(dbError.message);
}

export async function dbAudioClipGet(id) {
  const { data, error } = await supabase.storage.from(CLIP_BUCKET).download(`${id}.mp3`);
  if (error) return null; // miss — not an error
  return data.arrayBuffer();
}

/* ---------------------------------- Auth ---------------------------------- */

export async function signOut() {
  await supabase.auth.signOut();
}
