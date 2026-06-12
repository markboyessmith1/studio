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

/* ------------------------------ Shared state ------------------------------ */

export async function loadStudioState() {
  const { data, error } = await supabase.from("studio_state").select("data").eq("id", 1).maybeSingle();
  if (error) throw new Error(error.message);
  return data?.data || null;
}

export async function saveStudioState(state) {
  const { error } = await supabase
    .from("studio_state")
    .upsert({ id: 1, data: state, updated_at: new Date().toISOString() });
  if (error) throw new Error(error.message);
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
  const { error } = await supabase.from("episodes").upsert({
    id: rec.id,
    title: rec.title,
    logline: rec.logline,
    saved_at: rec.savedAt,
    duration: rec.duration,
    size_mb: rec.sizeMB,
    updated_at: new Date().toISOString(),
  });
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
  const { data, error } = await supabase
    .from("episodes")
    .select("id, title, logline, saved_at, duration, size_mb")
    .order("saved_at", { ascending: false });
  if (error) throw new Error(error.message);
  return (data || []).map((r) => ({
    id: r.id,
    title: r.title,
    logline: r.logline,
    savedAt: r.saved_at,
    duration: r.duration,
    sizeMB: r.size_mb,
  }));
}

/* ---------------------------------- Auth ---------------------------------- */

export async function signOut() {
  await supabase.auth.signOut();
}
