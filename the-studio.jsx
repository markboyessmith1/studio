import React, { useState, useRef, useEffect } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import { ResonanceAudio } from "resonance-audio";
import {
  remoteEnabled,
  dbAudioClipPut,
  dbAudioClipGet,
  dbEpisodePut,
  dbEpisodeGet,
  dbEpisodeDelete,
  dbEpisodeAll,
  dbSoundstagePut,
  dbSoundstageGet,
  dbSoundstageDelete,
  loadStudioState,
  saveStudioState,
  dbPortraitPut,
  dbPortraitGet,
  dbPortraitDelete,
  signOut,
} from "./src/supabase.js";
import WorldContextEditor from "./src/WorldContextEditor.jsx";

/* ============================================================================
   THE STUDIO — a self-generating fictional podcast engine
   Pipeline: Writers' Room → Director → Producer (Anthropic) → Foley + Mix
   ========================================================================== */

/* ----------------------------- Anthropic layer ---------------------------- */

// __USE_PROXY__ is injected as `true` by Vite (see vite.config.js define).
// In a claude.ai artifact context it is undefined, so typeof returns "undefined"
// and we fall back to the direct URL.
const IS_LOCAL = typeof __USE_PROXY__ !== "undefined" && __USE_PROXY__; // eslint-disable-line no-undef
const ANTHROPIC_URL = IS_LOCAL
  ? "/api/anthropic/v1/messages"
  : "https://api.anthropic.com/v1/messages";

// Vite replaces import.meta.env.VITE_* with the literal value from .env at
// serve/build time. Read once at module level so the replacement is unambiguous.
const ENV_ANTHROPIC_KEY = import.meta.env?.VITE_ANTHROPIC_API_KEY || "";
const ENV_EL_KEY = import.meta.env?.VITE_ELEVENLABS_API_KEY || "";
const ENV_OPENAI_KEY = import.meta.env?.VITE_OPENAI_API_KEY || "";

async function callClaude({ system, user, model = "claude-opus-4-8", maxTokens = 16000, adaptive = true, apiKey = "" }) {
  const body = {
    model,
    max_tokens: maxTokens,
    system,
    messages: [{ role: "user", content: user }],
  };
  if (adaptive) body.thinking = { type: "adaptive" };
  // When running locally the request goes to Vite's dev proxy (/api/anthropic)
  // which forwards it server-side — no CORS issue, no special browser header.
  // In a claude.ai artifact the direct URL is used with no key required.
  const headers = {
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
    "anthropic-dangerous-direct-browser-access": "true",
  };
  if (apiKey) headers["x-api-key"] = apiKey;
  const res = await fetch(ANTHROPIC_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Anthropic API ${res.status}: ${detail.slice(0, 300)}`);
  }
  const data = await res.json();
  if (data.stop_reason === "refusal") throw new Error("The model declined this request.");
  return (data.content || [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
}

function stripFences(raw) {
  let t = (raw || "").trim();
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) t = fenced[1].trim();
  const first = t.indexOf("{");
  const last = t.lastIndexOf("}");
  if (first !== -1 && last > first) t = t.slice(first, last + 1);
  return t;
}

async function callClaudeJSON({ system, user, validate, onNote, maxTokens = 16000, apiKey = "" }) {
  const attempt = async (suffix) => {
    const raw = await callClaude({ system, user: user + (suffix || ""), maxTokens, apiKey });
    let parsed;
    try {
      parsed = JSON.parse(stripFences(raw));
    } catch (e) {
      throw new Error(`malformed JSON (${e.message})`);
    }
    const err = validate(parsed);
    if (err) throw new Error(`schema violation: ${err}`);
    return parsed;
  };
  try {
    return await attempt();
  } catch (e) {
    onNote && onNote(`First pass rejected (${e.message}) — retrying with corrections…`);
    const correction =
      `\n\nIMPORTANT — your previous attempt failed validation with this error: "${e.message}". ` +
      `Respond again with ONLY a single valid raw JSON object matching the required schema exactly. ` +
      `No markdown fences, no preamble, no commentary.`;
    return await attempt(correction);
  }
}

/* ----------------------------- System prompts ----------------------------- */

const WRITER_SYSTEM = `You are the Writers' Room of a serialized fictional audio drama. You receive a world bible, character dossiers, a location library, summaries of prior episodes, and an optional episode seed.

Write a complete episode script. Respond with STRICT JSON ONLY — a single JSON object, no markdown fences, no preamble, no commentary.

Rules:
- 3 to 5 scenes. Every scene's "location" MUST be one of the provided location ids. Every line's "character" MUST be one of the provided character ids.
- Total spoken dialogue across the whole episode: 1,400–1,600 words (about 10 minutes at conversational pace). Assign a "word_budget" to each scene and respect it; the budgets must sum to roughly 1,500.
- Episode arc: cold open → development → button or cliffhanger. Honor character voices, quirks, and relationships. When episode history is provided, weave in callbacks and continuity.
- "text" contains ONLY the words the character speaks. Stage directions go in "direction".

JSON shape:
{
  "title": "Ep. N — Episode Title",
  "logline": "one sentence",
  "scenes": [
    {
      "id": "scene-1",
      "location": "<location id>",
      "characters": ["<character id>"],
      "word_budget": 380,
      "lines": [
        { "character": "<character id>", "text": "spoken words only", "direction": "brief stage direction" }
      ]
    }
  ]
}`;

const DIRECTOR_SYSTEM = `You are the Director of a fictional audio drama. You receive the Writers' Room script as JSON. Return the SAME structure enriched with performance direction. Respond with STRICT JSON ONLY — no markdown fences, no preamble.

For EVERY line, add:
- "delivery_note": emotional register, pacing, and subtext (e.g. "she's lying and almost enjoying it").
- "voice_settings": { "stability": 0–1 (lower = more emotive and erratic), "similarity_boost": 0–1 (usually 0.7–0.9), "style": 0–1 (higher = more expressive) } — concrete values mapped from your direction.
- "pause_after_ms": 150–1500. Default 350; lengthen for dramatic beats.

You may insert bracketed audio tags directly into "text" where they will land — [whispers], [sighs], [laughing], [shouting], [pause] — sparingly, at most one or two per line and only where they earn their place. You may trim or punch up lines for performability, but preserve the plot, the scene structure, and the 1,400–1,600 total word count. Keep "title", "logline", scene ids, locations, and "direction" fields intact.`;

const PRODUCER_SYSTEM = `You are the Producer of a fictional audio drama. You receive the directed script as JSON. Output the final EPISODE MANIFEST — the master JSON an audio engine will execute directly. Respond with STRICT JSON ONLY — no markdown fences, no preamble.

JSON shape:
{
  "title": "...",
  "logline": "...",
  "intro_sting": { "prompt": "short distinctive musical title sting for the show, 3-5 seconds", "duration_s": 4, "volume": 0.8 },
  "outro_sting": { "prompt": "closing musical outro sting, gentle resolve", "duration_s": 5, "volume": 0.8 },
  "scenes": [
    {
      "id": "scene-1",
      "location": "<location id>",
      "transition_in": { "type": "hard_cut", "duration_ms": 1500 },
      "ambience": { "prompt": "continuous loopable background texture", "volume": 0.25 },
      "sfx": [
        { "prompt": "one concrete sound event", "anchor": { "type": "before_line", "line": 0 }, "duration_s": 2, "volume": 0.7 }
      ],
      "lines": [
        { "character": "<character id>", "text": "...", "delivery_note": "...", "voice_settings": { "stability": 0.35, "similarity_boost": 0.8, "style": 0.6 }, "pause_after_ms": 400 }
      ]
    }
  ]
}

Rules:
- Keep ALL dialogue lines from the directed script, in order, with their text, voice_settings, delivery_note, and pause_after_ms.
- Decide scene order and transitions: "transition_in.type" is "crossfade" or "hard_cut" ("hard_cut" for the first scene). Choose for drama.
- Each scene gets an "ambience" bed: a continuous, loopable background texture (murmuring crowd, rain, wind, machinery hum) — NO melodies, NO one-shot events. volume 0.15–0.35.
- Each scene gets 2–4 "sfx" cues. Each prompt describes ONE concrete sound event. "anchor.line" is a 0-based index into that scene's lines; "anchor.type" is "before_line", "under_line", or "after_line". duration_s 1–6, volume 0.3–0.9.
- Write the intro and outro sting prompts to fit the show's tone.`;

const MIXER_SYSTEM = `You are the Mix Engineer of a fictional audio drama. You receive the producer's episode manifest plus the location library. Return the SAME manifest enriched with a mix design for every scene. Respond with STRICT JSON ONLY — no markdown fences, no preamble.

For EVERY scene, add two fields:

"acoustics" — the room treatment applied to voices and foley in that location, derived from the location's physical description:
{
  "space": "one-line description of the acoustic character",
  "reverb": { "decay_s": 0.2-6, "wet": 0-0.5, "predelay_ms": 5-80, "tone": "bright" | "warm" | "dark" },
  "echo": { "delay_ms": 80-1200, "feedback": 0-0.5, "wet": 0-0.35 } or null,
  "filter": { "type": "lowpass" | "highpass", "frequency": <Hz> } or null
}
Guidance: a small soft-furnished room ≈ decay 0.3s / wet 0.08; a wood tavern ≈ 0.7s / 0.12; a stone hall or lighthouse stairwell ≈ 2-3s / 0.25; outdoors ≈ 0.4s / wet ≤ 0.06. "echo" is a distinct repeating slapback — use it ONLY where the space earns it (tower interiors, canyons, empty halls), else null. "filter" is for special color (lowpass ~3000 Hz for muffled/behind-a-door, highpass ~300 Hz for thin tinny spaces), else null. Bigger/harder spaces → longer decay, more wet, darker tone.

"soundbeds" — 1 to 2 ADDITIONAL continuous background layers that run under the whole scene alongside the existing ambience bed, deepening the location (a weather layer, distant machinery, far-off surf or crowd). Each: { "prompt": "continuous loopable background texture — NO melodies, NO one-shot events", "volume": 0.08-0.22 }. Keep them subtle and spectrally distinct from the main ambience — the voice always sits on top.

Preserve EVERYTHING else exactly as received: title, logline, stings, scene order, transitions, ambience, sfx, and every dialogue line with its text, voice_settings, delivery_note and pause_after_ms.`;

const MIX_SPECIALIST_SYSTEM = `You are the Mix Specialist of a fictional audio drama — the last set of ears on the cut. You receive a CLIP SHEET: every audio clip on the timeline with its key, type, start time, duration, dialogue text and the pause after each line. The current cut was machine-laid and feels robotic: lines fire one after another with uniform gaps, everything sits dead-center, every level is flat. Your job is to make it sound like people in a real space.

Respond with STRICT JSON ONLY — no markdown fences, no preamble:
{
  "summary": "1-2 sentences on your approach",
  "pauses": [ { "scene": 0, "line": 2, "pause_after_ms": 180 } ],
  "clips": { "<exact-clip-key>": { "dt": -0.3, "gain": 0.95, "pan": -0.35, "dist": 0.1 } }
}

Craft rules:
- PACING ("pauses"): vary the gap after each line with the rhythm of the conversation — rapid-fire exchanges and interruptions 80–200ms, normal turn-taking 250–450ms, beats where something lands 700–1500ms. Never leave a long string of identical gaps. Reading the text tells you which is which.
- OVERLAP ("dt", seconds, applied to the clip's start): real conversation overlaps. Where a line reads as an interruption, an eager reply, or talking-over, pull it forward with a small negative dt (-0.15 to -0.6) so it begins under the tail of the previous line. Use this on a minority of lines — where the writing earns it. Positive dt delays a clip. SFX may be nudged so they sit musically against the dialogue rather than mechanically before/after it.
- STAGING ("pan", -1 left … 1 right): place each character at a consistent, modest stereo position within a scene (±0.15 to ±0.45) so the listener can feel where people stand; keep positions stable across the scene unless someone plausibly moves. Pan SFX to where the sound would occur relative to the characters. Leave ambience beds and stings centered unless asked.
- LEVELS ("gain", multiplier, and "dist" 0–1 distance fade): keep dialogue intelligible (gain 0.85–1.15). Tame SFX that would fight the voice (0.6–0.9). Use small "dist" (0.1–0.3) for lines delivered away from the listener — entrances, exits, calls from another room — when the text implies it.
- Only include clips and pauses you actually change. Use the EXACT clip keys from the sheet. Do not mute anything unless the notes ask for it.
- If the editor gives notes, their intent overrides these defaults.`;

const STAGE_MATERIAL_LIST =
  "transparent, acoustic-ceiling-tiles, brick-bare, brick-painted, concrete-block-coarse, concrete-block-painted, curtain-heavy, fiber-glass-insulation, glass-thin, glass-thick, grass, linoleum-on-concrete, marble, metal, parquet-on-concrete, plaster-rough, plaster-smooth, plywood-panel, polished-concrete-or-tile, sheet-rock, water-or-ice-surface, wood-ceiling, wood-panel, uniform";

const SOUNDSTAGE_DESIGNER_SYSTEM = `You are the Soundstage Designer of a fictional audio drama. You receive one location (name, description, ambience prompt, signature sounds). Design its standing 3D sound environment: a bank of sounds positioned on a 2D stage around a central listener, plus the acoustic room. Respond with STRICT JSON ONLY — no markdown fences, no preamble.

JSON shape:
{
  "room": { "dimensions": { "width": 8, "height": 3.2, "depth": 10 }, "materials": { "left": "wood-panel", "right": "wood-panel", "front": "brick-bare", "back": "wood-panel", "down": "parquet-on-concrete", "up": "wood-ceiling" } },
  "acoustics": { "reverb": 0.4, "reflections": 0.3, "decay": 1.0 },
  "loop_seconds": 18,
  "sounds": [
    { "label": "peat fire", "prompt": "continuous peat fire crackle, low and steady", "duration_s": 12, "kind": "loop" },
    { "label": "door slam", "prompt": "heavy wooden door slamming shut once", "duration_s": 2, "kind": "oneshot" }
  ],
  "moods": [
    { "name": "Busy evening", "placements": { "0": { "x": 0.4, "y": -0.3, "gain": 0.7, "offset": 0, "every": null } } }
  ]
}

Rules:
- 4 to 8 sounds, drawn from the description, ambience prompt and signature sounds. Most are "loop": a continuous loopable background texture — NO melodies, NO one-shot events — duration_s 8–22. One or two may be "oneshot": ONE concrete sound event, duration_s 1–6.
- "loop_seconds" (12–30) is the master cycle the stage loops over.
- "moods": 2 or 3, e.g. "Busy evening" vs "Dead of night". Every mood reuses the SAME sound bank — placement keys are sound indexes as strings — but places, levels or omits sounds differently. Omit a sound from a mood's placements to silence it there. The first mood is the default.
- Placements: "x" -1 (left) to 1 (right), "y" -1 (behind the listener) to 1 (far in front); the listener sits at the centre. "gain" 0.1–1 — keep distant layers low so the stage has depth. "offset" (seconds into the cycle) staggers entries; "every" (seconds) retriggers a oneshot periodically, or null for once per cycle.
- Room dimensions are meters and should fit the described space. Every material must come from: ${STAGE_MATERIAL_LIST}.
- "acoustics" shapes the reverb ON TOP of size & materials: "reverb" 0–1 is the wet tail level, "reflections" 0–1 is the early discrete echoes, "decay" 0.3–2 multiplies the tail length. Default to restraint — most interiors want reverb ~0.3–0.5, reflections ~0.2–0.35, decay ~0.8–1.2. Only a genuinely cavernous, hard-surfaced space (stone hall, cathedral, empty warehouse) should push reflections above 0.5 or decay above 1.4; small, soft or outdoor spaces stay low. High "reflections" is what makes a room sound harshly echoey, so reach for it sparingly.`;

const STAGE_DIRECTOR_SYSTEM = `You are the Stage Director of a location soundstage in a fictional audio drama. You receive a STAGE SHEET — the room, listener position, loop length and every sound in the bank with its current placement in the active mood — plus the editor's notes. Adjust the stage to honor the notes. Respond with STRICT JSON ONLY — no markdown fences, no preamble:
{
  "summary": "1-2 sentences on what you changed",
  "room": { "dimensions": { "width": 8, "height": 3.2, "depth": 10 }, "materials": { "left": "...", "right": "...", "front": "...", "back": "...", "down": "...", "up": "..." } },
  "acoustics": { "reverb": 0.4, "reflections": 0.3, "decay": 1.0 },
  "listener": { "x": 0, "y": 0 },
  "loop_seconds": 20,
  "placements": { "<sound-id>": { "x": -0.5, "y": 0.2, "gain": 0.6, "muted": false, "offset": 4, "every": null } },
  "sounds_add": [ { "label": "...", "prompt": "...", "duration_s": 8, "kind": "loop" } ],
  "sounds_remove": [ "<sound-id>" ]
}

Every field except "summary" is optional — include ONLY what you change. "acoustics" controls reverb on top of the room: "reverb" 0–1 = wet tail level, "reflections" 0–1 = early echoes (raise to make a space echoey, lower to dry it out), "decay" 0.3–2 = tail length. If a note says the room is too echoey, lower "reflections" (and maybe "decay"); if it should feel bigger or more live, raise them. Placement keys are the EXACT sound ids from the sheet; partial placement patches are fine (e.g. only "gain"). Coordinates: "x" -1 left … 1 right, "y" -1 behind … 1 far in front of the listener (default centre). Materials must come from: ${STAGE_MATERIAL_LIST}. New sounds follow the bank rules — "loop" = continuous loopable texture (NO melodies, NO one-shot events) 8–22s, "oneshot" = ONE concrete event 1–6s. Removing or re-prompting a sound affects every mood that uses it; placements affect only the active mood. If the notes describe a feel rather than specific moves, use your craft — but change only what the notes justify.`;

const AUDITION_WRITER_SYSTEM = `You are the Casting Director of a fictional audio drama. You receive the show's world bible and one character's dossier. Write that character's AUDITION SIDES — a short self-contained monologue an auditioning voice reads so producers can judge whether it fits the role. Respond with STRICT JSON ONLY — no markdown fences, no preamble:
{ "sides": "the monologue text" }

Rules:
- 2 to 4 sentences, 160–320 characters total. Spoken words only — no stage directions, no scene headers, no character-name prefix.
- It must be unmistakably THIS character: lean into their persona, speech quirks and relationships, and ground it in the world's tone and history.
- Cover some emotional range — a shift in register mid-monologue tells you more about a voice than one flat note.
- You may include at most two bracketed audio tags where they earn their place — [whispers], [sighs], [laughing], [pause].`;

const PORTRAIT_PROMPT_SYSTEM = `You are the Stills Photographer of a fictional audio drama, briefing an image model. You receive the show's world bible and one character's dossier. Compose ONE prompt for a photorealistic character portrait. Respond with STRICT JSON ONLY — no markdown fences, no preamble:
{ "prompt": "the image prompt" }

Rules:
- 40–120 words describing a photorealistic portrait photograph: the character's apparent age, build, face, expression, hair, clothing and one or two telling props or details inferred from their dossier.
- Set them in the world: setting, light, weather, palette and mood must match the show's tone and bible (period, climate, atmosphere).
- Anchor photorealism with camera language (e.g. "85mm portrait lens, shallow depth of field, available light"). No text, no watermarks, no illustration or cartoon styles.`;

/* ------------------------------- Validators ------------------------------- */

function validateScript(j) {
  if (!j || typeof j !== "object") return "not an object";
  if (typeof j.title !== "string") return "missing title";
  if (!Array.isArray(j.scenes) || j.scenes.length < 1) return "scenes must be a non-empty array";
  for (const [i, s] of j.scenes.entries()) {
    if (typeof s.location !== "string") return `scene ${i} missing location`;
    if (!Array.isArray(s.lines) || s.lines.length < 1) return `scene ${i} has no lines`;
    for (const [li, ln] of s.lines.entries()) {
      if (typeof ln.character !== "string" || typeof ln.text !== "string")
        return `scene ${i} line ${li} missing character/text`;
    }
  }
  return null;
}

function validateDirected(j) {
  const base = validateScript(j);
  if (base) return base;
  for (const [i, s] of j.scenes.entries()) {
    for (const [li, ln] of s.lines.entries()) {
      const vs = ln.voice_settings;
      if (!vs || typeof vs.stability !== "number") return `scene ${i} line ${li} missing voice_settings.stability`;
    }
  }
  return null;
}

function validateManifest(j) {
  const base = validateDirected(j);
  if (base) return base;
  for (const [i, s] of j.scenes.entries()) {
    if (!s.ambience || typeof s.ambience.prompt !== "string") return `scene ${i} missing ambience.prompt`;
    if (s.sfx && !Array.isArray(s.sfx)) return `scene ${i} sfx must be an array`;
    for (const [k, fx] of (s.sfx || []).entries()) {
      if (typeof fx.prompt !== "string") return `scene ${i} sfx ${k} missing prompt`;
      if (!fx.anchor || typeof fx.anchor.type !== "string") return `scene ${i} sfx ${k} missing anchor`;
    }
  }
  return null;
}

function validateMixed(j) {
  const base = validateManifest(j);
  if (base) return base;
  for (const [i, s] of j.scenes.entries()) {
    const rv = s.acoustics?.reverb;
    if (!rv || typeof rv.decay_s !== "number" || typeof rv.wet !== "number")
      return `scene ${i} missing acoustics.reverb with numeric decay_s and wet`;
    if (s.soundbeds && !Array.isArray(s.soundbeds)) return `scene ${i} soundbeds must be an array`;
    for (const [k, b] of (s.soundbeds || []).entries()) {
      if (typeof b.prompt !== "string") return `scene ${i} soundbed ${k} missing prompt`;
    }
  }
  return null;
}

function validateSoundstageDesign(j) {
  if (!j || typeof j !== "object") return "not an object";
  const d = j.room?.dimensions;
  if (!d || [d.width, d.height, d.depth].some((v) => typeof v !== "number"))
    return "room.dimensions must have numeric width/height/depth";
  if (!Array.isArray(j.sounds) || j.sounds.length < 1) return "sounds must be a non-empty array";
  for (const [i, s] of j.sounds.entries()) {
    if (typeof s.prompt !== "string" || !s.prompt.trim()) return `sound ${i} missing prompt`;
    if (typeof s.duration_s !== "number") return `sound ${i} missing numeric duration_s`;
  }
  if (!Array.isArray(j.moods) || j.moods.length < 1) return "moods must be a non-empty array";
  for (const [i, m] of j.moods.entries()) {
    if (typeof m.name !== "string") return `mood ${i} missing name`;
    if (!m.placements || typeof m.placements !== "object") return `mood ${i} missing placements`;
    for (const [k, p] of Object.entries(m.placements)) {
      if (typeof p?.x !== "number" || typeof p?.y !== "number") return `mood ${i} placement ${k} missing numeric x/y`;
    }
  }
  return null;
}

function validateStageAdjust(j) {
  if (!j || typeof j !== "object") return "not an object";
  if (j.placements && typeof j.placements !== "object") return "placements must be an object";
  if (j.sounds_add && !Array.isArray(j.sounds_add)) return "sounds_add must be an array";
  if (j.sounds_remove && !Array.isArray(j.sounds_remove)) return "sounds_remove must be an array";
  const changed =
    j.room || j.listener || j.loop_seconds != null ||
    Object.keys(j.placements || {}).length > 0 || j.sounds_add?.length || j.sounds_remove?.length;
  if (!changed) return "no changes returned — include at least one adjustment";
  return null;
}

function validateAuditionSides(j) {
  if (!j || typeof j !== "object") return "not an object";
  if (typeof j.sides !== "string" || j.sides.trim().length < 20) return "sides must be a non-trivial string";
  return null;
}

function validatePortraitPrompt(j) {
  if (!j || typeof j !== "object") return "not an object";
  if (typeof j.prompt !== "string" || j.prompt.trim().length < 40) return "prompt must be a non-trivial string";
  return null;
}

/* ----------------------------- ElevenLabs layer ---------------------------- */

const EL_BASE = "https://api.elevenlabs.io/v1";

async function elBytes(url, apiKey, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "xi-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`ElevenLabs ${res.status}: ${detail.slice(0, 200)}`);
  }
  return await res.arrayBuffer();
}

const ttsBytes = (key, voiceId, text, voiceSettings, modelId) =>
  elBytes(`${EL_BASE}/text-to-speech/${voiceId}`, key, {
    text,
    model_id: modelId,
    voice_settings: voiceSettings,
  });

const soundBytes = (key, prompt, durationSeconds) =>
  elBytes(`${EL_BASE}/sound-generation`, key, {
    text: prompt,
    duration_seconds: Math.min(22, Math.max(0.5, durationSeconds)),
  });

async function fetchVoices(key) {
  const res = await fetch(`${EL_BASE}/voices`, { headers: { "xi-api-key": key } });
  if (!res.ok) throw new Error(`ElevenLabs ${res.status}`);
  const data = await res.json();
  return (data.voices || []).map((v) => ({ id: v.voice_id, name: v.name, category: v.category }));
}

/* ------------------------------ OpenAI images ------------------------------ */
// Character portraits via gpt-image-1. Same proxy split as Anthropic: Vite's
// dev proxy locally, the direct URL in production builds.

const OPENAI_IMAGE_URL = IS_LOCAL
  ? "/api/openai/v1/images/generations"
  : "https://api.openai.com/v1/images/generations";

async function imageBytes(apiKey, prompt) {
  const res = await fetch(OPENAI_IMAGE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model: "gpt-image-1", prompt, size: "1024x1024", quality: "medium" }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`OpenAI ${res.status}: ${detail.slice(0, 300)}`);
  }
  const data = await res.json();
  const b64 = data.data?.[0]?.b64_json;
  if (!b64) throw new Error("OpenAI returned no image data.");
  return b64ToBytes(b64);
}

async function withRetry(fn) {
  try {
    return await fn();
  } catch (e) {
    await new Promise((r) => setTimeout(r, 1200));
    return await fn();
  }
}

async function runPool(tasks, limit) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (next < tasks.length) {
      const idx = next++;
      await tasks[idx]();
    }
  });
  await Promise.all(workers);
}

/* ------------------------------- Audio engine ------------------------------ */

function buildTimeline(manifest, assets, edits) {
  const placements = { dialogue: [], sfx: [], stings: [], ambience: [] };
  const lineTimings = [];
  const sceneMarkers = [];
  let t = 0;

  // The Mix Room's per-clip overrides (time nudge, gain, pan, distance, mute)
  // are applied on top of the computed auto-layout. The nudge moves the clip
  // without re-flowing the lines after it.
  const applyOv = (p, key) => {
    p.key = key;
    p.pan = 0;
    const o = edits?.clips?.[key];
    if (!o) return p;
    p.start = Math.max(0, p.start + (o.dt || 0));
    const dist = Math.min(1, Math.max(0, o.dist || 0));
    p.volume = o.muted ? 0 : p.volume * (o.gain ?? 1) * (1 - 0.6 * dist);
    p.pan = Math.min(1, Math.max(-1, o.pan || 0));
    p.muted = !!o.muted;
    return p;
  };

  if (assets.intro) {
    placements.stings.push(applyOv({ buffer: assets.intro, start: 0, volume: manifest.intro_sting?.volume ?? 0.8 }, "sting-intro"));
    t = assets.intro.duration + 0.4;
  }

  let prevBeds = null; // all bed-layer placements of the previous scene (crossfade together)

  manifest.scenes.forEach((scene, si) => {
    const trans = scene.transition_in || { type: si === 0 ? "hard_cut" : "crossfade", duration_ms: 1200 };
    const fade = Math.max(0.2, (trans.duration_ms ?? 1200) / 1000);
    const sceneStart = si === 0 ? t : t + 0.35;
    const duckWindows = []; // shared by every bed layer in this scene

    // The scene's bed group: primary ambience + the mix engineer's extra soundbed layers.
    const bedSpecs = [];
    const ambBuf = assets.ambience.get(si) || null;
    if (ambBuf) bedSpecs.push({ key: `amb-${si}`, buffer: ambBuf, volume: Math.min(0.6, Math.max(0.05, scene.ambience?.volume ?? 0.25)) });
    (scene.soundbeds || []).forEach((b, bi) => {
      const buf = assets.beds.get(`${si}-${bi}`);
      if (buf) bedSpecs.push({ key: `bed-${si}-${bi}`, buffer: buf, volume: Math.min(0.4, Math.max(0.04, b.volume ?? 0.15)) });
    });

    let beds = null;
    if (trans.type === "crossfade" && prevBeds && bedSpecs.length) {
      for (const p of prevBeds) {
        p.end = sceneStart + fade;
        p.fadeOut = fade;
      }
      beds = bedSpecs.map((b) => applyOv({ buffer: b.buffer, start: sceneStart, fadeIn: fade, volume: b.volume, duckWindows }, b.key));
      t = sceneStart + Math.max(fade * 0.7, 0.6);
    } else {
      if (prevBeds) for (const p of prevBeds) p.fadeOut = Math.min(p.fadeOut ?? 0.3, 0.3);
      if (bedSpecs.length)
        beds = bedSpecs.map((b) => applyOv({ buffer: b.buffer, start: sceneStart, fadeIn: 0.08, volume: b.volume, duckWindows }, b.key));
      t = sceneStart + (si === 0 ? 0.9 : 0.5); // room-tone beat after a hard cut
    }

    sceneMarkers.push({ start: sceneStart, location: scene.location, index: si, id: scene.id });

    const sfxAt = (type, lineIdx) =>
      (scene.sfx || [])
        .map((s, i) => ({ s, i }))
        .filter(({ s }) => s.anchor?.type === type && (s.anchor.line ?? 0) === lineIdx);

    (scene.lines || []).forEach((line, li) => {
      for (const { s, i } of sfxAt("before_line", li)) {
        const buf = assets.sfx.get(`${si}-${i}`);
        if (buf) {
          placements.sfx.push(applyOv({ buffer: buf, start: t, volume: s.volume ?? 0.7, sceneIndex: si }, `sfx-${si}-${i}`));
          t += Math.min(buf.duration * 0.8, 2.2);
        }
      }
      const dbuf = assets.dialogue.get(`${si}-${li}`);
      const start = t;
      const end = start + (dbuf ? dbuf.duration : 0);
      let pl = null;
      if (dbuf) {
        pl = applyOv({ buffer: dbuf, start, volume: 1, sceneIndex: si }, `dlg-${si}-${li}`);
        placements.dialogue.push(pl);
        if (beds && !pl.muted) duckWindows.push([pl.start, pl.start + dbuf.duration]);
      }
      lineTimings.push({
        sceneIndex: si,
        lineIndex: li,
        start: pl ? pl.start : start,
        end: pl ? pl.start + dbuf.duration : end,
        character: line.character,
        text: line.text,
        note: line.delivery_note || line.direction || null,
        missing: !dbuf,
      });
      for (const { s, i } of sfxAt("under_line", li)) {
        const buf = assets.sfx.get(`${si}-${i}`);
        if (buf) placements.sfx.push(applyOv({ buffer: buf, start, volume: s.volume ?? 0.5, sceneIndex: si }, `sfx-${si}-${i}`));
      }
      t = end + (line.pause_after_ms ?? 350) / 1000;
      for (const { s, i } of sfxAt("after_line", li)) {
        const buf = assets.sfx.get(`${si}-${i}`);
        if (buf) {
          placements.sfx.push(applyOv({ buffer: buf, start: t + 0.1, volume: s.volume ?? 0.7, sceneIndex: si }, `sfx-${si}-${i}`));
          t += Math.min(buf.duration * 0.5, 1.4);
        }
      }
    });

    t += 0.7; // scene tail
    if (beds) {
      for (const p of beds) {
        p.end = t;
        p.fadeOut = 0.5;
        placements.ambience.push(p);
      }
      prevBeds = beds;
    } else {
      prevBeds = null;
    }
  });

  if (prevBeds) {
    for (const p of prevBeds) {
      p.end = t + 1.2;
      p.fadeOut = 1.4;
    }
    t += 1.2;
  }

  if (assets.outro) {
    const start = t + 0.4;
    placements.stings.push(applyOv({ buffer: assets.outro, start, volume: manifest.outro_sting?.volume ?? 0.8 }, "sting-outro"));
    t = start + assets.outro.duration;
  }

  return {
    placements,
    lineTimings,
    sceneMarkers,
    duration: t + 0.5,
    sceneAcoustics: manifest.scenes.map((s) => s.acoustics || null),
  };
}

const clampNum = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v) || 0));

// Synthesized impulse response: exponentially decaying filtered noise. "tone"
// sets the one-pole lowpass coefficient — darker rooms swallow highs faster.
function makeImpulse(ctx, decayS, tone, predelayMs) {
  const rate = ctx.sampleRate;
  const pre = Math.floor((clampNum(predelayMs ?? 10, 0, 120) / 1000) * rate);
  const len = Math.floor(clampNum(decayS, 0.2, 6) * rate);
  const buf = ctx.createBuffer(2, pre + len, rate);
  const damp = tone === "dark" ? 0.2 : tone === "bright" ? 0.85 : 0.45;
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    let lp = 0;
    for (let i = 0; i < len; i++) {
      lp += damp * (Math.random() * 2 - 1 - lp);
      d[pre + i] = lp * Math.pow(1 - i / len, 2.4);
    }
  }
  return buf;
}

// Per-scene voice/foley bus: optional color filter, then a dry path plus
// parallel convolution reverb and feedback-delay echo sends into the master.
function makeSceneBus(ctx, master, ac) {
  if (!ac) return null;
  const input = ctx.createGain();
  let head = input;
  const flt = ac.filter;
  if (flt && (flt.type === "lowpass" || flt.type === "highpass") && flt.frequency) {
    const f = ctx.createBiquadFilter();
    f.type = flt.type;
    f.frequency.value = clampNum(flt.frequency, 80, 12000);
    head.connect(f);
    head = f;
  }
  head.connect(master); // dry
  const rev = ac.reverb;
  if (rev && clampNum(rev.wet, 0, 0.6) > 0.01) {
    const conv = ctx.createConvolver();
    conv.buffer = makeImpulse(ctx, rev.decay_s, rev.tone, rev.predelay_ms);
    const wet = ctx.createGain();
    wet.gain.value = clampNum(rev.wet, 0, 0.6);
    head.connect(conv);
    conv.connect(wet);
    wet.connect(master);
  }
  const echo = ac.echo;
  if (echo && clampNum(echo.wet, 0, 0.4) > 0.01) {
    const dly = ctx.createDelay(2);
    dly.delayTime.value = clampNum(echo.delay_ms ?? 300, 60, 1500) / 1000;
    const fb = ctx.createGain();
    fb.gain.value = clampNum(echo.feedback ?? 0.25, 0, 0.55);
    const wet = ctx.createGain();
    wet.gain.value = clampNum(echo.wet, 0, 0.4);
    head.connect(dly);
    dly.connect(fb);
    fb.connect(dly);
    dly.connect(wet);
    wet.connect(master);
  }
  return input;
}

async function renderMix(timeline) {
  const sampleRate = 44100;
  const ctx = new OfflineAudioContext(2, Math.ceil(timeline.duration * sampleRate), sampleRate);
  const master = ctx.createGain();
  master.gain.value = 0.92;
  master.connect(ctx.destination);

  const buses = (timeline.sceneAcoustics || []).map((ac) => makeSceneBus(ctx, master, ac));

  const playOnce = ({ buffer, start, volume, sceneIndex, pan }) => {
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const g = ctx.createGain();
    g.gain.value = volume;
    src.connect(g);
    let tail = g;
    if (pan) {
      const pn = ctx.createStereoPanner();
      pn.pan.value = clampNum(pan, -1, 1);
      g.connect(pn);
      tail = pn;
    }
    tail.connect(sceneIndex != null && buses[sceneIndex] ? buses[sceneIndex] : master);
    src.start(Math.max(0, start));
  };

  timeline.placements.dialogue.forEach(playOnce);
  timeline.placements.sfx.forEach(playOnce);
  timeline.placements.stings.forEach(playOnce);

  const DUCK = 0.63; // ≈ -4 dB while dialogue plays
  for (const a of timeline.placements.ambience) {
    const src = ctx.createBufferSource();
    src.buffer = a.buffer;
    src.loop = true;
    const g = ctx.createGain();
    const v = a.volume;
    g.gain.setValueAtTime(0.0001, a.start);
    g.gain.linearRampToValueAtTime(v, a.start + (a.fadeIn ?? 0.08));
    for (const [ws, we] of a.duckWindows) {
      const rampStart = Math.max(a.start + (a.fadeIn ?? 0.08), ws - 0.15);
      const duckAt = Math.max(rampStart + 0.01, ws - 0.02);
      g.gain.setValueAtTime(v, rampStart);
      g.gain.linearRampToValueAtTime(v * DUCK, duckAt);
      g.gain.setValueAtTime(v * DUCK, we);
      g.gain.linearRampToValueAtTime(v, we + 0.25);
    }
    const fo = a.fadeOut ?? 0.5;
    const foStart = Math.max(a.start + 0.1, a.end - fo);
    g.gain.setValueAtTime(v, foStart);
    g.gain.linearRampToValueAtTime(0.0001, a.end);
    src.connect(g);
    let tail = g;
    if (a.pan) {
      const pn = ctx.createStereoPanner();
      pn.pan.value = clampNum(a.pan, -1, 1);
      g.connect(pn);
      tail = pn;
    }
    tail.connect(master);
    src.start(a.start);
    src.stop(a.end + 0.05);
  }

  return await ctx.startRendering();
}

function audioBufferToWavBlob(buffer) {
  const numCh = buffer.numberOfChannels;
  const length = buffer.length;
  const sampleRate = buffer.sampleRate;
  const bytesPerSample = 2;
  const dataSize = length * numCh * bytesPerSample;
  const out = new ArrayBuffer(44 + dataSize);
  const view = new DataView(out);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numCh, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numCh * bytesPerSample, true);
  view.setUint16(32, numCh * bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);

  const channels = [];
  for (let c = 0; c < numCh; c++) channels.push(buffer.getChannelData(c));
  let offset = 44;
  for (let i = 0; i < length; i++) {
    for (let c = 0; c < numCh; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
  }
  return new Blob([out], { type: "audio/wav" });
}

/* -------------------- Local persistence (IndexedDB) ------------------------ */

const DB_NAME = "the-studio-db";
const DB_STORE = "episodes";
const DB_STATE_STORE = "state";
const DB_STAGE_STORE = "soundstage_audio";
const DB_PORTRAIT_STORE = "portrait_images";
const DB_AUDIO_CLIP_STORE = "audio_clips";

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 5);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(DB_STORE)) req.result.createObjectStore(DB_STORE, { keyPath: "id" });
      if (!req.result.objectStoreNames.contains(DB_STATE_STORE)) req.result.createObjectStore(DB_STATE_STORE, { keyPath: "id" });
      if (!req.result.objectStoreNames.contains(DB_STAGE_STORE)) req.result.createObjectStore(DB_STAGE_STORE, { keyPath: "id" });
      if (!req.result.objectStoreNames.contains(DB_PORTRAIT_STORE)) req.result.createObjectStore(DB_PORTRAIT_STORE, { keyPath: "id" });
      if (!req.result.objectStoreNames.contains(DB_AUDIO_CLIP_STORE)) req.result.createObjectStore(DB_AUDIO_CLIP_STORE, { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbTx(mode, fn, store = DB_STORE) {
  return idbOpen().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(store, mode);
        const req = fn(tx.objectStore(store));
        tx.oncomplete = () => {
          db.close();
          resolve(req ? req.result : undefined);
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error);
        };
      })
  );
}

const idbPut = (rec) => idbTx("readwrite", (s) => s.put(rec));
const idbDelete = (id) => idbTx("readwrite", (s) => s.delete(id));
const idbGet = (id) => idbTx("readonly", (s) => s.get(id));
const idbAll = () => idbTx("readonly", (s) => s.getAll());

// Hosted mode (Supabase configured) stores episodes remotely so the whole
// team shares one library; otherwise the original local IndexedDB is used.
const storePut = (rec) => (remoteEnabled ? dbEpisodePut(rec) : idbPut(rec));
const storeGet = (id) => (remoteEnabled ? dbEpisodeGet(id) : idbGet(id));
const storeDelete = (id) => (remoteEnabled ? dbEpisodeDelete(id) : idbDelete(id));
const storeAll = () => (remoteEnabled ? dbEpisodeAll() : idbAll());

// Studio state (world / cast / locations / seed / settings / history) follows
// the same split: shared Supabase row when hosted, local IndexedDB otherwise.
const idbStateGet = () => idbTx("readonly", (s) => s.get(1), DB_STATE_STORE).then((r) => r?.data || null);
const idbStatePut = (data) => idbTx("readwrite", (s) => s.put({ id: 1, data }), DB_STATE_STORE);
const stateLoad = () => (remoteEnabled ? loadStudioState() : idbStateGet());
const stateSave = (data) => (remoteEnabled ? saveStudioState(data) : idbStatePut(data));

// Location soundstage audio banks: bytes only (the config rides in studio
// state). One record per location, same hosted/local split as episodes.
const idbStagePut = (locationId, rec) => idbTx("readwrite", (s) => s.put({ id: locationId, assetBytes: rec.assetBytes || {} }), DB_STAGE_STORE);
const idbStageGet = (locationId) => idbTx("readonly", (s) => s.get(locationId), DB_STAGE_STORE).then((r) => r || null);
const idbStageDelete = (locationId) => idbTx("readwrite", (s) => s.delete(locationId), DB_STAGE_STORE);
const stageAudioPut = (locationId, rec) => (remoteEnabled ? dbSoundstagePut(locationId, rec) : idbStagePut(locationId, rec));
const stageAudioGet = (locationId) => (remoteEnabled ? dbSoundstageGet(locationId) : idbStageGet(locationId));
const stageAudioDelete = (locationId) => (remoteEnabled ? dbSoundstageDelete(locationId) : idbStageDelete(locationId)).catch(() => {});

// Cast portraits: PNG bytes only (the prompt rides in studio state). Keyed by
// the character's stable portraitKey, same hosted/local split as soundstages.
const idbPortraitPut = (key, bytes) => idbTx("readwrite", (s) => s.put({ id: key, bytes }), DB_PORTRAIT_STORE);
const idbPortraitGet = (key) => idbTx("readonly", (s) => s.get(key), DB_PORTRAIT_STORE).then((r) => r?.bytes || null);
const idbPortraitDelete = (key) => idbTx("readwrite", (s) => s.delete(key), DB_PORTRAIT_STORE);
const portraitPut = (key, bytes) => (remoteEnabled ? dbPortraitPut(key, bytes) : idbPortraitPut(key, bytes));
const portraitGet = (key) => (remoteEnabled ? dbPortraitGet(key) : idbPortraitGet(key));
const portraitDelete = (key) => (remoteEnabled ? dbPortraitDelete(key) : idbPortraitDelete(key)).catch(() => {});

// Audio clip library: content-addressed MP3 store shared across all users.
const idbAudioClipPut = (id, bytes) =>
  idbTx("readwrite", (s) => s.put({ id, bytes }), DB_AUDIO_CLIP_STORE);
const idbAudioClipGet = (id) =>
  idbTx("readonly", (s) => s.get(id), DB_AUDIO_CLIP_STORE).then((r) => r?.bytes || null);
const audioClipStore = (id, bytes, meta) =>
  remoteEnabled ? dbAudioClipPut(id, bytes, meta) : idbAudioClipPut(id, bytes);
const audioClipLoad = (id) =>
  remoteEnabled ? dbAudioClipGet(id) : idbAudioClipGet(id);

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

/* --------------------------- Content-hash asset keys ----------------------- */
// Audio assets are cached by a hash of everything that determines their sound,
// so an edit-and-reflow only regenerates (and re-bills) what actually changed.

function hashKey(obj) {
  const s = JSON.stringify(obj);
  let h1 = 5381,
    h2 = 52711;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = (h1 * 33 + c) | 0;
    h2 = (h2 * 31 + c) | 0;
  }
  return (h1 >>> 0).toString(36) + "-" + (h2 >>> 0).toString(36);
}

function dialogueSig(cast, line, model) {
  const ch = resolveCharacter(cast, line.character);
  const vs = { ...(ch?.settings || {}), ...(line.voice_settings || {}) };
  return hashKey({ k: "dlg", voice: ch?.voiceId || "?", model, text: line.text, vs });
}

const soundSig = (prompt, duration) => hashKey({ k: "snd", prompt, duration });

/* ------------------------------ Soundstage core ----------------------------
   A location's soundstage: a bank of generated sounds placed on a 2D plane
   around a listener, spatialized through Google's open-source Resonance Audio
   Web SDK (ambisonic room model). The same doc drives the live preview
   (AudioContext) and the offline bake to a seam-free stereo loop that episode
   scenes use as their ambience bed — no ElevenLabs spend per episode. */

const RESONANCE_MATERIALS = [
  "transparent", "acoustic-ceiling-tiles", "brick-bare", "brick-painted",
  "concrete-block-coarse", "concrete-block-painted", "curtain-heavy",
  "fiber-glass-insulation", "glass-thin", "glass-thick", "grass",
  "linoleum-on-concrete", "marble", "metal", "parquet-on-concrete",
  "plaster-rough", "plaster-smooth", "plywood-panel",
  "polished-concrete-or-tile", "sheet-rock", "water-or-ice-surface",
  "wood-ceiling", "wood-panel", "uniform",
];
const stageMat = (m) => (RESONANCE_MATERIALS.includes(m) ? m : "uniform");

const WALLS = ["left", "right", "front", "back", "down", "up"];

// Reverb levers layered on top of Resonance's material/dimension room model.
// The raw model sends every source through full-gain early reflections (the
// harsh discrete echoes you hear in big/hard rooms) plus a faint late tail.
// Exposing the tail level, the early-reflection level (pulled well back by
// default — this is the main "echoey" culprit) and a decay multiplier turns a
// boomy room into a controllable space without abandoning the SDK's acoustics.
const REVERB_LATE_MAX = 0.03; // late-tail output gain at reverb = 1 (SDK default tail gain is 0.01)
const DEFAULT_ACOUSTICS = { reverb: 0.4, reflections: 0.3, decay: 1 };
const stageAcoustics = (doc) => {
  const a = doc.acoustics || {};
  return {
    reverb: clampNum(a.reverb ?? DEFAULT_ACOUSTICS.reverb, 0, 1),
    reflections: clampNum(a.reflections ?? DEFAULT_ACOUSTICS.reflections, 0, 1),
    decay: clampNum(a.decay ?? DEFAULT_ACOUSTICS.decay, 0.2, 2),
  };
};
const clampAcoustics = (a) => stageAcoustics({ acoustics: a || {} });

function ensureSoundstage(loc) {
  if (loc.soundstage) return loc.soundstage;
  return {
    room: {
      dimensions: { width: 8, height: 3, depth: 8 },
      materials: Object.fromEntries(WALLS.map((w) => [w, "uniform"])),
    },
    acoustics: { ...DEFAULT_ACOUSTICS },
    listener: { x: 0, y: 0 },
    loopSeconds: 16,
    sounds: [],
    moods: [{ id: "mood-1", name: "Default", placements: {} }],
    selectedMood: "mood-1",
  };
}

const stageSoundSig = (s) => soundSig(s.prompt, s.duration);
const stageMood = (doc) => doc.moods.find((m) => m.id === doc.selectedMood) || doc.moods[0];

// Content hash of everything that shapes the baked loop — unchanged
// soundstages never re-bake (or re-persist) across episodes.
function stageBakeSig(doc) {
  const mood = stageMood(doc);
  return hashKey({
    k: "stage",
    room: doc.room,
    acoustics: stageAcoustics(doc),
    listener: doc.listener,
    loop: doc.loopSeconds,
    placements: mood?.placements || {},
    sounds: (doc.sounds || []).map((s) => ({ id: s.id, sig: stageSoundSig(s), kind: s.kind })),
  });
}

// Plane coords (-1..1, +y = far in front of the listener) → Resonance world
// meters. The 0.46 keeps every source inside the room shell; ear height 1.5m.
function stageWorldPos(room, p) {
  const d = room.dimensions;
  return [
    clampNum(p.x, -1, 1) * d.width * 0.46,
    Math.min(1.5, d.height * 0.45),
    -clampNum(p.y, -1, 1) * d.depth * 0.46,
  ];
}

function applyStageRoom(scene, doc) {
  const d = doc.room.dimensions;
  const m = doc.room.materials || {};
  const ac = stageAcoustics(doc);
  // setRoomProperties recomputes the material-derived RT60 tail and hands it to
  // late.setDurations; wrap that once so our decay multiplier scales the tail
  // length before Resonance bakes the reverb impulse response.
  const late = scene._room?.late;
  if (late && !late.__decayHooked) {
    late.__decayHooked = true;
    const orig = late.setDurations.bind(late);
    late.setDurations = (durations) => orig(durations.map((x) => x * (late.__decayScale ?? 1)));
  }
  if (late) late.__decayScale = ac.decay;
  scene.setRoomProperties(
    { width: clampNum(d.width, 1, 100), height: clampNum(d.height, 1, 50), depth: clampNum(d.depth, 1, 100) },
    Object.fromEntries(WALLS.map((w) => [w, stageMat(m[w])]))
  );
  // Tail level and early-reflection level — the two knobs that actually tame
  // the echo. Early reflections default to full gain in the SDK; holding them
  // back is what stops small rooms sounding like cathedrals.
  if (scene._room?.late?.output) scene._room.late.output.gain.value = REVERB_LATE_MAX * ac.reverb;
  if (scene._room?.early?.output) scene._room.early.output.gain.value = ac.reflections;
  const lp = stageWorldPos(doc.room, doc.listener || { x: 0, y: 0 });
  scene.setListenerPosition(lp[0], lp[1], lp[2]);
}

// Resonance loads its HRIR filters asynchronously inside the constructor and
// only then connects the listener graph — rendering before that yields
// silence. Poll the renderer's ready flag (embedded base64 HRIRs, no network).
function resonanceReady(scene) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const poll = () => {
      const r = scene._listener?._renderer;
      if (r?._isRendererReady || Date.now() - t0 > 4000) resolve();
      else setTimeout(poll, 25);
    };
    poll();
  });
}

// Offline-render the selected mood to one stereo loop. One-shots whose tails
// cross the loop end are also scheduled wrapped to the head so the loop is
// seam-free. Returns null when no placed sound has audio yet.
async function bakeSoundstageLoop(doc, resolveBuffer) {
  const mood = stageMood(doc);
  if (!mood) return null;
  const seconds = clampNum(doc.loopSeconds ?? 16, 4, 60);
  const rate = 44100;
  const ctx = new OfflineAudioContext(2, Math.ceil(seconds * rate), rate);
  const scene = new ResonanceAudio(ctx, { ambisonicOrder: 1 });
  scene.output.connect(ctx.destination);
  applyStageRoom(scene, doc);

  let placed = 0;
  for (const snd of doc.sounds || []) {
    const pl = mood.placements?.[snd.id];
    if (!pl || pl.muted) continue;
    const buffer = resolveBuffer(stageSoundSig(snd));
    if (!buffer) continue;
    placed++;
    const src = scene.createSource();
    const wp = stageWorldPos(doc.room, pl);
    src.setPosition(wp[0], wp[1], wp[2]);
    const g = ctx.createGain();
    g.gain.value = clampNum(pl.gain ?? 0.8, 0, 2);
    g.connect(src.input);
    if (snd.kind === "oneshot") {
      const playAt = (t) => {
        const bs = ctx.createBufferSource();
        bs.buffer = buffer;
        bs.connect(g);
        if (t < 0) bs.start(0, -t);
        else bs.start(t);
      };
      const every = pl.every > 0.25 ? pl.every : null;
      const first = clampNum(pl.offset ?? 0, 0, seconds);
      const starts = [];
      if (every) for (let t = first % every; t < seconds; t += every) starts.push(t);
      else starts.push(first);
      for (const t of starts) {
        playAt(t);
        if (t + buffer.duration > seconds) playAt(t - seconds);
      }
    } else {
      const bs = ctx.createBufferSource();
      bs.buffer = buffer;
      bs.loop = true;
      bs.connect(g);
      bs.start(0, (pl.offset || 0) % Math.max(0.01, buffer.duration));
    }
  }
  if (!placed) return null;
  await resonanceReady(scene);
  return await ctx.startRendering();
}

// Live audition engine — a plain closure so dragging dots repositions sources
// without React re-mounting audio nodes. Positional/level/room changes apply
// in place; structural changes (sounds, offsets, loop length, mood) rebuild.
function createStagePreview() {
  let ctx = null;
  let scene = null;
  let nodes = new Map(); // soundId -> { resSrc, gain, bufSrcs: [] }
  let shots = []; // oneshot scheduler specs
  let shotTimer = null;
  let cycleStart = 0;
  let structKey = "";
  let playing = false;

  const structOf = (doc) => {
    const mood = stageMood(doc);
    return JSON.stringify({
      mood: mood?.id,
      loop: doc.loopSeconds,
      sounds: (doc.sounds || []).map((s) => {
        const pl = mood?.placements?.[s.id];
        return pl ? [s.id, stageSoundSig(s), s.kind, pl.offset || 0, pl.every || 0] : null;
      }),
    });
  };

  const teardown = () => {
    clearInterval(shotTimer);
    shotTimer = null;
    for (const n of nodes.values()) for (const bs of n.bufSrcs) { try { bs.stop(); } catch (e) {} }
    nodes = new Map();
    shots = [];
    scene = null;
  };

  const build = (doc, resolveBuffer) => {
    teardown();
    const seconds = clampNum(doc.loopSeconds ?? 16, 4, 60);
    scene = new ResonanceAudio(ctx, { ambisonicOrder: 1 });
    scene.output.connect(ctx.destination);
    applyStageRoom(scene, doc);
    structKey = structOf(doc);
    const mood = stageMood(doc);
    cycleStart = ctx.currentTime + 0.05;
    for (const snd of doc.sounds || []) {
      const pl = mood?.placements?.[snd.id];
      if (!pl) continue;
      const buffer = resolveBuffer(stageSoundSig(snd));
      if (!buffer) continue;
      const src = scene.createSource();
      const wp = stageWorldPos(doc.room, pl);
      src.setPosition(wp[0], wp[1], wp[2]);
      const g = ctx.createGain();
      g.gain.value = pl.muted ? 0 : clampNum(pl.gain ?? 0.8, 0, 2);
      g.connect(src.input);
      const node = { resSrc: src, gain: g, bufSrcs: [] };
      nodes.set(snd.id, node);
      if (snd.kind === "oneshot") {
        const every = pl.every > 0.25 ? pl.every : null;
        const first = clampNum(pl.offset ?? 0, 0, seconds);
        shots.push({ node, buffer, next: cycleStart + (every ? first % every : first), step: every || seconds });
      } else {
        const bs = ctx.createBufferSource();
        bs.buffer = buffer;
        bs.loop = true;
        bs.connect(g);
        bs.start(cycleStart, (pl.offset || 0) % Math.max(0.01, buffer.duration));
        node.bufSrcs.push(bs);
      }
    }
    if (shots.length) {
      const tick = () => {
        const horizon = ctx.currentTime + 0.6;
        for (const sh of shots) {
          while (sh.next < horizon) {
            const bs = ctx.createBufferSource();
            bs.buffer = sh.buffer;
            bs.connect(sh.node.gain);
            bs.start(Math.max(sh.next, ctx.currentTime));
            sh.node.bufSrcs.push(bs);
            if (sh.node.bufSrcs.length > 8) sh.node.bufSrcs.shift();
            sh.next += sh.step;
          }
        }
      };
      tick();
      shotTimer = setInterval(tick, 200);
    }
  };

  return {
    get playing() {
      return playing;
    },
    start(doc, resolveBuffer) {
      if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
      if (ctx.state === "suspended") ctx.resume();
      build(doc, resolveBuffer);
      playing = true;
    },
    update(doc, resolveBuffer) {
      if (!playing || !scene) return;
      if (structOf(doc) !== structKey) {
        build(doc, resolveBuffer);
        return;
      }
      applyStageRoom(scene, doc);
      const mood = stageMood(doc);
      for (const [id, node] of nodes) {
        const pl = mood?.placements?.[id];
        if (!pl) continue;
        const wp = stageWorldPos(doc.room, pl);
        node.resSrc.setPosition(wp[0], wp[1], wp[2]);
        node.gain.gain.value = pl.muted ? 0 : clampNum(pl.gain ?? 0.8, 0, 2);
      }
    },
    stop() {
      teardown();
      playing = false;
    },
    dispose() {
      teardown();
      playing = false;
      if (ctx) ctx.close().catch(() => {});
      ctx = null;
    },
  };
}

/* ------------------------------ Preloaded data ----------------------------- */

const DEFAULT_WORLD = {
  showTitle: "",
  context: ``,
};

// Older saved worlds split the brief into `tone` + `bible`. Fold them into the
// single `context` markdown field the World page now edits, preserving headings
// so nothing is lost. New-shape worlds (with `context`) pass through untouched.
function migrateWorld(w) {
  if (!w) return { ...DEFAULT_WORLD };
  if (typeof w.context === "string") {
    return { showTitle: w.showTitle || "", context: w.context };
  }
  const parts = [];
  if ((w.tone || "").trim()) parts.push(`## Tone & genre\n\n${w.tone.trim()}`);
  if ((w.bible || "").trim()) parts.push(`## World bible\n\n${w.bible.trim()}`);
  return { showTitle: w.showTitle || "", context: parts.join("\n\n") };
}

const DEFAULT_CAST = [];

const DEFAULT_LOCATIONS = [];

const EL_MODELS = [
  { id: "eleven_multilingual_v2", label: "Multilingual v2 (recommended)" },
  { id: "eleven_turbo_v2_5", label: "Turbo v2.5 (faster, cheaper)" },
  { id: "eleven_v3", label: "v3 (alpha — best audio-tag support)" },
];

const STAGE_DEFS = [
  { key: "writers", label: "Writers' Room", sub: "plot, dialogue, episode arc" },
  { key: "director", label: "Director's Notes", sub: "delivery, subtext, voice parameters" },
  { key: "producer", label: "Producer's Cut", sub: "transitions, ambience, foley manifest" },
  { key: "mixer", label: "The Mix Engineer", sub: "room acoustics, echo & soundbed layers" },
  { key: "foley", label: "Foley Stage", sub: "voices, beds & effects via ElevenLabs" },
  { key: "mix", label: "Final Mix", sub: "offline render, acoustics, ducking, crossfades" },
];

const STAGE_ORDER = STAGE_DEFS.map((s) => s.key);

/* --------------------------------- Helpers -------------------------------- */

const fmtTime = (s) => {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2, "0")}`;
};

const slugify = (s) =>
  (s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "char";

function resolveCharacter(cast, name) {
  const n = (name || "").toLowerCase().trim();
  return (
    cast.find((c) => c.id.toLowerCase() === n) ||
    cast.find((c) => c.name.toLowerCase() === n) ||
    cast.find((c) => n.includes(c.id.toLowerCase()) || c.name.toLowerCase().includes(n)) ||
    null
  );
}

function manifestCharCount(manifest) {
  let chars = 0;
  for (const s of manifest.scenes || []) for (const ln of s.lines || []) chars += (ln.text || "").length;
  return chars;
}

function wordCount(j) {
  let w = 0;
  for (const s of j.scenes || []) for (const ln of s.lines || []) w += (ln.text || "").split(/\s+/).filter(Boolean).length;
  return w;
}

const renderTaggedText = (text) =>
  (text || "").split(/(\[[^\]]+\])/g).map((part, i) =>
    part.startsWith("[") && part.endsWith("]") ? (
      <em key={i} className="text-amber-700 not-italic font-medium">{part}</em>
    ) : (
      <span key={i}>{part}</span>
    )
  );

/* ------------------------------ UI primitives ------------------------------ */

// Bumped once per completed studio-state autosave; SavedFlash instances watch
// it so each edited control can confirm its own save.
const SaveTickContext = React.createContext(0);

/* Wraps a form control. Marks itself dirty when the user edits anything inside
   it, then flashes a green check (bottom-right) when the next autosave lands —
   per-control confirmation that the edit reached the database. `tick` defaults
   to the shared studio-state save counter; pass one explicitly for controls on
   a different save path (e.g. the Mix Room's episode autosave). */
function SavedFlash({ tick, pointer = false, className = "", children }) {
  const ctxTick = React.useContext(SaveTickContext);
  const saveTick = tick ?? ctxTick;
  const [flash, setFlash] = useState(false);
  const dirtyRef = useRef(false);
  const lastTickRef = useRef(saveTick);
  useEffect(() => {
    if (saveTick === lastTickRef.current) return;
    lastTickRef.current = saveTick;
    if (!dirtyRef.current) return;
    dirtyRef.current = false;
    setFlash(true);
    const t = setTimeout(() => setFlash(false), 1400);
    return () => clearTimeout(t);
  }, [saveTick]);
  const mark = () => (dirtyRef.current = true);
  return (
    <div className={"relative " + className} onInput={mark} onChange={mark} onPointerDown={pointer ? mark : undefined}>
      {children}
      <span
        className={
          "pointer-events-none absolute bottom-1.5 right-1.5 z-10 w-4 h-4 rounded-full bg-emerald-500 text-white flex items-center justify-center shadow transition-all duration-300 " +
          (flash ? "opacity-100 scale-100" : "opacity-0 scale-50")
        }
        style={{ fontSize: 10 }}
      >
        ✓
      </span>
    </div>
  );
}

function Field({ label, children, hint, flash = true }) {
  return (
    <div className="mb-5">
      <div className="text-xs font-semibold uppercase tracking-widest text-stone-500 mb-1.5">{label}</div>
      {flash ? <SavedFlash>{children}</SavedFlash> : children}
      {hint && <div className="text-xs text-stone-400 mt-1">{hint}</div>}
    </div>
  );
}

const inputCls =
  "w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm text-stone-800 focus:outline-none focus:ring-2 focus:ring-amber-500 focus:border-amber-500";

function Slider({ label, value, onChange }) {
  return (
    <div className="flex items-center gap-3">
      <span className="text-xs text-stone-500 w-28 shrink-0">{label}</span>
      <input
        type="range"
        min="0"
        max="1"
        step="0.05"
        value={value}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        className="flex-1 accent-amber-600"
      />
      <span className="text-xs font-mono text-stone-600 w-8 text-right">{value.toFixed(2)}</span>
    </div>
  );
}

function SectionTitle({ kicker, title, action }) {
  return (
    <div className="flex items-end justify-between mb-6">
      <div>
        <div className="text-xs font-semibold uppercase tracking-widest text-amber-700 mb-1">{kicker}</div>
        <h2 className="font-serif text-3xl text-stone-900 tracking-tight">{title}</h2>
      </div>
      {action}
    </div>
  );
}

// Standard scrolling page body: a centered, padded column that scrolls within
// the (non-scrolling) main area. Tab pages opt out of this — they fill the
// height and scroll inside their active panel instead.
function ScrollPane({ children }) {
  return (
    <div className="flex-1 min-h-0 overflow-y-auto">
      <div className="max-w-3xl mx-auto px-10 py-12">{children}</div>
    </div>
  );
}

/* ------------------------------- Tabs (shadcn) ----------------------------- */
// Modeled on the shadcn/ui · Radix Tabs API (Tabs / TabsList / TabsTrigger /
// TabsContent, controlled via value/onValueChange, ARIA tab roles) but
// implemented inline — this file must stay dependency-free for the claude.ai
// artifact context.

const TabsContext = React.createContext({ value: null, onValueChange: () => {} });

function Tabs({ value, onValueChange, className = "", children }) {
  return (
    <TabsContext.Provider value={{ value, onValueChange }}>
      {/* Tab pages fill the main area as a two-row grid: the tab bar pins to
          the top (auto) row, the active panel takes the remaining row and
          scrolls. */}
      <div className={"flex-1 min-h-0 grid grid-rows-[auto_minmax(0,1fr)] gap-y-20 " + className}>{children}</div>
    </TabsContext.Provider>
  );
}

function TabsList({ className = "", children }) {
  return (
    <div role="tablist" className={"inline-flex items-center justify-center gap-1 rounded-lg bg-stone-100 p-1 " + className}>
      {children}
    </div>
  );
}

function TabsTrigger({ value, disabled = false, children }) {
  const ctx = React.useContext(TabsContext);
  const active = ctx.value === value;
  return (
    <button
      role="tab"
      aria-selected={active}
      disabled={disabled}
      onClick={() => ctx.onValueChange(value)}
      className={
        "px-4 py-1.5 rounded-md text-sm font-medium whitespace-nowrap transition-colors " +
        (active
          ? "bg-white text-stone-900 shadow-sm"
          : disabled
          ? "text-stone-300 cursor-not-allowed"
          : "text-stone-500 hover:text-stone-800")
      }
    >
      {children}
    </button>
  );
}

function TabsContent({ value, className = "", children }) {
  const ctx = React.useContext(TabsContext);
  if (ctx.value !== value) return null;
  // The panel is the scrolling grid row; content stays in a centered, padded
  // column to match the rest of the app.
  return (
    <div role="tabpanel" className={"min-h-0 overflow-y-auto " + className}>
      <div className="max-w-3xl mx-auto px-10 pb-12">{children}</div>
    </div>
  );
}

/* ----------------------- Secondary navigation (lists) ---------------------- */
// Vercel-style 320px collection panel: search + create pinned on top, the
// list scrolls independently of the main content.

function ListPanel({ search, onSearch, searchPlaceholder = "Search…", action, children }) {
  return (
    <aside className="w-80 shrink-0 border-r border-stone-200 bg-white flex flex-col min-h-0">
      <div className="p-3 border-b border-stone-100 flex items-center gap-2">
        <input
          value={search}
          onChange={(e) => onSearch(e.target.value)}
          placeholder={searchPlaceholder}
          className="flex-1 min-w-0 rounded-lg border border-stone-200 bg-stone-50 px-3 py-2 text-sm text-stone-700 focus:outline-none focus:ring-2 focus:ring-amber-500 focus:border-amber-500 focus:bg-white"
        />
        {action}
      </div>
      <div className="flex-1 overflow-y-auto p-2">{children}</div>
    </aside>
  );
}

function ListItem({ active, onClick, title, subtitle, meta }) {
  return (
    <button
      onClick={onClick}
      className={
        "w-full text-left rounded-lg px-3 py-2.5 mb-1 transition-colors " +
        (active ? "bg-stone-200" : "hover:bg-stone-100")
      }
    >
      <div className="flex items-baseline gap-2">
        <span className={"flex-1 truncate text-sm font-medium " + (active ? "text-stone-900" : "text-stone-800")}>
          {title}
        </span>
        {meta && <span className="shrink-0 text-xs text-stone-400">{meta}</span>}
      </div>
      {subtitle && (
        <div className={"text-xs truncate mt-0.5 " + (active ? "text-stone-500" : "text-stone-400")}>{subtitle}</div>
      )}
    </button>
  );
}

function ListGroupLabel({ children }) {
  return (
    <div className="px-3 pt-3 pb-1.5 text-xs font-semibold uppercase tracking-widest text-stone-400">{children}</div>
  );
}

function ListEmpty({ children }) {
  return <div className="px-3 py-8 text-center text-sm text-stone-400">{children}</div>;
}

const createBtnCls =
  "shrink-0 px-3 py-2 rounded-lg bg-stone-900 text-amber-50 text-sm font-medium hover:bg-amber-700 transition-colors";

/* ------------------------------- Script view ------------------------------- */

function ScriptView({ script }) {
  if (!script)
    return (
      <div className="rounded-xl border border-dashed border-stone-300 bg-white p-16 text-center text-stone-400">
        No script yet — run the Writing Room and the latest draft will appear here.
      </div>
    );
  return (
    <div>
      <SectionTitle kicker="Current draft" title={script.title || "Untitled episode"} />
      {script.logline && <p className="text-stone-500 italic mb-6 -mt-3">{script.logline}</p>}
      <div className="rounded-xl border border-stone-200 bg-white p-6 shadow-sm">
        {(script.scenes || []).map((sc, si) => (
          <div key={si} className={si > 0 ? "mt-8" : ""}>
            <div className="pb-2 mb-3 text-xs font-semibold uppercase tracking-widest text-amber-700 border-b border-stone-100">
              Scene {si + 1} · {sc.location}
            </div>
            <div className="space-y-3">
              {(sc.lines || []).map((ln, li) => (
                <div key={li}>
                  <div className="flex items-baseline gap-2">
                    <span className="text-xs font-bold uppercase tracking-wide text-stone-500 w-20 shrink-0">
                      {ln.character}
                    </span>
                    <span className="flex-1 text-sm leading-relaxed text-stone-700">{renderTaggedText(ln.text)}</span>
                  </div>
                  {(ln.delivery_note || ln.direction) && (
                    <div className="text-xs italic text-amber-800 ml-20 mt-0.5">✎ {ln.delivery_note || ln.direction}</div>
                  )}
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ------------------------------ Episode player ----------------------------- */

function Transcript({ episode, seekRef, time }) {
  const active = episode.lineTimings.findIndex((lt) => time >= lt.start && time < lt.end + 0.15);
  const activeRef = useRef(null);
  useEffect(() => {
    if (activeRef.current) activeRef.current.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [active]);
  return (
    <div className="space-y-1">
      {episode.lineTimings.map((lt, i) => {
        const isActive = i === active;
        const sceneFirst = i === 0 || episode.lineTimings[i - 1].sceneIndex !== lt.sceneIndex;
        return (
          <React.Fragment key={i}>
            {sceneFirst && (
              <div className="pt-5 pb-2 text-xs font-semibold uppercase tracking-widest text-amber-700">
                Scene {lt.sceneIndex + 1} · {episode.manifest.scenes[lt.sceneIndex]?.location}
              </div>
            )}
            <div
              ref={isActive ? activeRef : null}
              onClick={() => seekRef.current && seekRef.current(lt.start)}
              className={
                "group rounded-lg px-3 py-2 cursor-pointer transition-colors " +
                (isActive ? "bg-amber-100" : "hover:bg-stone-100") +
                (lt.missing ? " opacity-50" : "")
              }
            >
              <div className="flex items-baseline gap-2">
                <span className="text-xs font-bold uppercase tracking-wide text-stone-500 w-20 shrink-0">
                  {lt.character}
                </span>
                <span className={"text-sm leading-relaxed " + (isActive ? "text-stone-900" : "text-stone-700")}>
                  {renderTaggedText(lt.text)}
                  {lt.missing && <span className="text-amber-700 text-xs ml-2">(audio skipped)</span>}
                </span>
              </div>
              {lt.note && (
                <div className="hidden group-hover:block text-xs italic text-amber-800 mt-1 ml-20">
                  ✎ {lt.note}
                </div>
              )}
            </div>
          </React.Fragment>
        );
      })}
    </div>
  );
}

function EpisodeView({ episode, onRetrySkipped, onSave, saveNote }) {
  const seekRef = useRef(null);
  const [time, setTime] = useState(0);

  return (
    <div>
      <SectionTitle
        kicker="Now playing"
        title={episode.manifest.title}
        action={
          onSave && (
            <div className="flex items-center gap-3">
              {saveNote && <span className="text-xs text-stone-400 max-w-56 text-right">{saveNote}</span>}
              <button
                onClick={onSave}
                className="px-4 py-2 rounded-lg bg-stone-900 text-amber-50 text-sm font-medium hover:bg-amber-700 transition-colors"
              >
                ⊞ Save to library
              </button>
            </div>
          )
        }
      />
      <p className="text-stone-500 italic mb-6 -mt-3">{episode.manifest.logline}</p>

      {episode.skipped.length > 0 && (
        <div className="mb-5 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 flex items-center gap-4">
          <span className="flex-1">
            <span className="font-semibold">{episode.skipped.length} asset(s) skipped after retry:</span>{" "}
            {episode.skipped.join(" · ")}
          </span>
          {onRetrySkipped && (
            <button
              onClick={onRetrySkipped}
              className="shrink-0 px-3 py-1.5 rounded-lg border border-amber-400 text-xs font-semibold text-amber-900 hover:bg-amber-100 transition-colors"
            >
              ↻ Retry skipped &amp; remix
            </button>
          )}
        </div>
      )}

      <div className="rounded-xl border border-stone-200 bg-white p-6 shadow-sm mb-8">
        <PlayerWithClock episode={episode} seekRef={seekRef} onTime={setTime} />
      </div>

      <div className="rounded-xl border border-stone-200 bg-white p-6 shadow-sm">
        <div className="text-xs font-semibold uppercase tracking-widest text-stone-500 mb-3">
          Transcript <span className="normal-case font-normal text-stone-400">— hover a line for the director's note, click to seek</span>
        </div>
        <Transcript episode={episode} seekRef={seekRef} time={time} />
      </div>
    </div>
  );
}

function PlayerWithClock({ episode, seekRef, onTime }) {
  // Wraps EpisodePlayer to expose its clock to the transcript.
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const ctxRef = useRef(null);
  const srcRef = useRef(null);
  const offsetRef = useRef(0);
  const startedAtRef = useRef(0);
  const rafRef = useRef(null);
  const duration = episode.buffer.duration;

  const ensureCtx = () => {
    if (!ctxRef.current) ctxRef.current = new (window.AudioContext || window.webkitAudioContext)();
    return ctxRef.current;
  };
  const stopSource = () => {
    if (srcRef.current) {
      try { srcRef.current.stop(); } catch (e) {}
      srcRef.current = null;
    }
  };

  useEffect(() => {
    seekRef.current = (t) => seek(t);
    return () => {
      stopSource();
      cancelAnimationFrame(rafRef.current);
      if (ctxRef.current) ctxRef.current.close().catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const update = (t) => {
    setTime(t);
    onTime(t);
  };

  const tick = () => {
    const ctx = ctxRef.current;
    if (ctx && srcRef.current) {
      const t = Math.min(duration, ctx.currentTime - startedAtRef.current);
      update(t);
      if (t >= duration) {
        stopSource();
        setPlaying(false);
        offsetRef.current = 0;
        update(0);
        return;
      }
      rafRef.current = requestAnimationFrame(tick);
    }
  };

  const playFrom = (offset) => {
    const ctx = ensureCtx();
    if (ctx.state === "suspended") ctx.resume();
    stopSource();
    const src = ctx.createBufferSource();
    src.buffer = episode.buffer;
    src.connect(ctx.destination);
    src.start(0, Math.max(0, Math.min(offset, duration - 0.01)));
    srcRef.current = src;
    startedAtRef.current = ctx.currentTime - offset;
    offsetRef.current = offset;
    setPlaying(true);
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(tick);
  };

  const pause = () => {
    const ctx = ctxRef.current;
    if (ctx && srcRef.current) offsetRef.current = ctx.currentTime - startedAtRef.current;
    stopSource();
    setPlaying(false);
    cancelAnimationFrame(rafRef.current);
  };

  const seek = (t) => {
    offsetRef.current = t;
    update(t);
    if (playing) playFrom(t);
  };

  const download = () => {
    const url = URL.createObjectURL(episode.wavBlob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(episode.manifest.title || "episode").replace(/[^a-z0-9]+/gi, "-")}.wav`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  return (
    <div>
      <div className="flex items-center gap-4 mb-3">
        <button
          onClick={() => (playing ? pause() : playFrom(offsetRef.current))}
          className="w-14 h-14 rounded-full bg-stone-900 text-amber-50 flex items-center justify-center text-xl hover:bg-amber-700 transition-colors shadow"
        >
          {playing ? "❚❚" : "▶"}
        </button>
        <div className="text-sm font-mono text-stone-600">
          {fmtTime(time)} <span className="text-stone-400">/ {fmtTime(duration)}</span>
        </div>
        <div className="flex-1" />
        <button
          onClick={download}
          className="px-4 py-2 rounded-lg border border-stone-300 text-sm font-medium text-stone-700 hover:border-amber-600 hover:text-amber-700 transition-colors"
        >
          ↓ Download WAV
        </button>
      </div>
      <div className="relative h-10">
        <input
          type="range"
          min="0"
          max={duration}
          step="0.05"
          value={time}
          onChange={(e) => seek(parseFloat(e.target.value))}
          className="absolute inset-x-0 top-3 w-full accent-amber-600"
        />
        {episode.sceneMarkers.map((m) => (
          <div
            key={m.index}
            className="absolute top-0 flex flex-col items-center"
            style={{ left: `${(m.start / duration) * 100}%` }}
            title={`Scene ${m.index + 1} — ${m.location}`}
          >
            <div className="w-px h-3 bg-amber-700" />
            <div className="text-amber-700 font-mono" style={{ fontSize: 9 }}>{m.index + 1}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* --------------------------- Stage edit & reflow --------------------------- */

function StageEditPanel({ roleLabel, artifact, validator, busy, onRevise, onReflow, onCommit }) {
  const [note, setNote] = useState("");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [err, setErr] = useState("");
  if (!artifact) return null;
  return (
    <div className="border-t border-stone-100 bg-stone-50/70 px-5 py-3 rounded-b-xl">
      <div className="flex gap-2 items-center">
        <input
          className="flex-1 rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs text-stone-700 focus:outline-none focus:ring-1 focus:ring-amber-500"
          placeholder={`Notes to the ${roleLabel}… e.g. "make scene 2 tenser" / "add a storm rolling in"`}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
        <button
          disabled={busy || !note.trim()}
          onClick={() => {
            onRevise(note.trim());
            setNote("");
          }}
          className={
            "shrink-0 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors " +
            (busy || !note.trim() ? "bg-stone-100 text-stone-300" : "bg-amber-700 text-amber-50 hover:bg-amber-800")
          }
        >
          ✎ Apply &amp; reflow
        </button>
        <button
          disabled={busy}
          onClick={onReflow}
          className="shrink-0 px-3 py-1.5 rounded-lg border border-stone-300 text-xs font-semibold text-stone-600 hover:border-amber-600 hover:text-amber-700 transition-colors"
        >
          ↻ Reflow downstream
        </button>
        <button
          disabled={busy}
          onClick={() => {
            setEditing(!editing);
            setDraft(JSON.stringify(artifact, null, 2));
            setErr("");
          }}
          className="shrink-0 px-3 py-1.5 rounded-lg border border-stone-300 text-xs font-mono text-stone-600 hover:border-amber-600 hover:text-amber-700 transition-colors"
        >
          {editing ? "× close" : "{…} edit"}
        </button>
      </div>
      {editing && (
        <div className="mt-2">
          <textarea
            className="w-full h-64 rounded-lg border border-stone-200 bg-white p-3 font-mono text-stone-700 focus:outline-none focus:ring-1 focus:ring-amber-500"
            style={{ fontSize: 11 }}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            spellCheck={false}
          />
          {err && <div className="text-xs text-red-600 mt-1">{err}</div>}
          <button
            onClick={() => {
              try {
                const parsed = JSON.parse(draft);
                const v = validator(parsed);
                if (v) throw new Error(`schema violation: ${v}`);
                onCommit(parsed);
                setEditing(false);
                setErr("");
              } catch (e) {
                setErr(e.message);
              }
            }}
            className="mt-1 px-3 py-1.5 rounded-lg bg-stone-900 text-amber-50 text-xs font-semibold hover:bg-amber-700 transition-colors"
          >
            Apply edit
          </button>
        </div>
      )}
    </div>
  );
}

/* --------------------------------- Mix Room -------------------------------- */

const CLIP_HUES = [32, 200, 335, 160, 265, 50];

function collectClips(tl, manifest) {
  const out = [];
  const push = (p, extra) =>
    out.push({ key: p.key, start: p.start, pan: p.pan || 0, muted: !!p.muted, sceneIndex: p.sceneIndex ?? null, ...extra });
  for (const p of tl.placements.stings)
    push(p, { kind: "sting", dur: p.buffer.duration, label: p.key === "sting-intro" ? "Intro sting" : "Outro sting" });
  for (const p of tl.placements.dialogue) {
    const [, si, li] = p.key.split("-");
    const ln = manifest.scenes[+si]?.lines?.[+li];
    push(p, {
      kind: "dialogue",
      dur: p.buffer.duration,
      character: ln?.character || "?",
      label: (ln?.text || "").replace(/\[[^\]]+\]/g, "").trim().slice(0, 36),
    });
  }
  for (const p of tl.placements.sfx) {
    const [, si, i] = p.key.split("-");
    push(p, { kind: "sfx", dur: p.buffer.duration, label: (manifest.scenes[+si]?.sfx?.[+i]?.prompt || "sfx").slice(0, 36) });
  }
  for (const p of tl.placements.ambience) {
    const parts = p.key.split("-");
    const si = +parts[1];
    const isAmb = parts[0] === "amb";
    push(p, {
      kind: isAmb ? "amb" : "bed",
      sceneIndex: si,
      layer: isAmb ? 0 : +parts[2],
      dur: Math.max(0.5, (p.end ?? p.start + 1) - p.start),
      label: ((isAmb ? manifest.scenes[si]?.ambience?.prompt : manifest.scenes[si]?.soundbeds?.[+parts[2]]?.prompt) || "ambience").slice(0, 36),
    });
  }
  return out;
}

function SpatialPad({ pan = 0, dist = 0, onChange }) {
  const ref = useRef(null);
  const handle = (e) => {
    const r = ref.current.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const y = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
    onChange({ pan: +(x * 2 - 1).toFixed(2), dist: +(1 - y).toFixed(2) });
  };
  const down = (e) => {
    e.preventDefault();
    handle(e);
    const mv = (ev) => handle(ev);
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  };
  return (
    <div
      ref={ref}
      onPointerDown={down}
      className="relative w-44 h-44 rounded-lg border border-stone-300 bg-gradient-to-b from-stone-100 to-white cursor-crosshair select-none shrink-0"
    >
      <div className="absolute inset-x-0 top-1 text-center text-stone-300" style={{ fontSize: 9 }}>
        far
      </div>
      <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-px h-full bg-stone-200" />
      <div className="absolute left-0 top-1/2 w-full h-px bg-stone-200" />
      <div className="absolute inset-x-0 bottom-1 text-center text-stone-400" style={{ fontSize: 9 }}>
        ▲ listener
      </div>
      <div
        className="absolute w-3.5 h-3.5 rounded-full bg-amber-600 ring-2 ring-amber-200 shadow -translate-x-1/2 -translate-y-1/2"
        style={{ left: `${((pan + 1) / 2) * 100}%`, top: `${(1 - dist) * 100}%` }}
      />
    </div>
  );
}

function MixRoom({ episode, mixEdits, setMixEdits, onRerender, remixing, dirty, onSpecialist, specBusy, specNote }) {
  const manifest = episode.mixedManifest;
  const [pps, setPps] = useState(14);
  const [selKey, setSelKey] = useState(null);
  const [editorNotes, setEditorNotes] = useState("");

  const tl = React.useMemo(
    () => buildTimeline(manifest, episode.assets, mixEdits),
    [manifest, episode.assets, mixEdits]
  );
  const clips = React.useMemo(() => collectClips(tl, manifest), [tl, manifest]);

  const characters = [...new Set(clips.filter((c) => c.kind === "dialogue").map((c) => c.character))];
  const maxBeds = Math.max(0, ...manifest.scenes.map((s) => (s.soundbeds || []).length));
  const lanes = [
    { id: "sting", label: "Stings" },
    ...characters.map((c) => ({ id: `ch-${c}`, label: c })),
    { id: "sfx", label: "SFX" },
    { id: "amb", label: "Ambience" },
    ...Array.from({ length: maxBeds }, (_, i) => ({ id: `bed-${i}`, label: `Bed ${i + 1}` })),
  ];
  const laneIdx = (c) =>
    lanes.findIndex((l) =>
      c.kind === "sting"
        ? l.id === "sting"
        : c.kind === "dialogue"
        ? l.id === `ch-${c.character}`
        : c.kind === "sfx"
        ? l.id === "sfx"
        : c.kind === "amb"
        ? l.id === "amb"
        : l.id === `bed-${c.layer}`
    );
  const clipHue = (c) =>
    c.kind === "sting" ? 45 : c.kind === "dialogue" ? CLIP_HUES[characters.indexOf(c.character) % CLIP_HUES.length] : c.kind === "sfx" ? 0 : 120;

  const ROW = 38;
  const RULER = 26;
  const W = Math.max(640, tl.duration * pps + 80);

  /* clip drag = horizontal time nudge */
  const beginDrag = (e, clip) => {
    e.preventDefault();
    setSelKey(clip.key);
    const x0 = e.clientX;
    const dt0 = mixEdits.clips?.[clip.key]?.dt || 0;
    const move = (ev) => {
      const dt = +(dt0 + (ev.clientX - x0) / pps).toFixed(2);
      setMixEdits((prev) => ({ ...prev, clips: { ...prev.clips, [clip.key]: { ...(prev.clips[clip.key] || {}), dt } } }));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  /* preview playback with playhead */
  const [playing, setPlaying] = useState(false);
  const [ptime, setPtime] = useState(0);
  const pctxRef = useRef(null);
  const psrcRef = useRef(null);
  const poffRef = useRef(0);
  const pstartRef = useRef(0);
  const rafRef = useRef(null);
  const stopPrev = () => {
    if (psrcRef.current) {
      try {
        psrcRef.current.stop();
      } catch (e) {}
      psrcRef.current = null;
    }
    cancelAnimationFrame(rafRef.current);
  };
  useEffect(
    () => () => {
      stopPrev();
      if (pctxRef.current) pctxRef.current.close().catch(() => {});
    },
    []
  );
  useEffect(() => {
    stopPrev();
    setPlaying(false);
    setPtime(0);
    poffRef.current = 0;
  }, [episode.buffer]);
  const ptick = () => {
    const ctx = pctxRef.current;
    if (ctx && psrcRef.current) {
      const t = ctx.currentTime - pstartRef.current;
      if (t >= episode.buffer.duration) {
        stopPrev();
        setPlaying(false);
        poffRef.current = 0;
        setPtime(0);
        return;
      }
      setPtime(t);
      rafRef.current = requestAnimationFrame(ptick);
    }
  };
  const startPrev = () => {
    if (!pctxRef.current) pctxRef.current = new (window.AudioContext || window.webkitAudioContext)();
    const ctx = pctxRef.current;
    if (ctx.state === "suspended") ctx.resume();
    stopPrev();
    const src = ctx.createBufferSource();
    src.buffer = episode.buffer;
    src.connect(ctx.destination);
    src.start(0, Math.max(0, Math.min(poffRef.current, episode.buffer.duration - 0.01)));
    psrcRef.current = src;
    pstartRef.current = ctx.currentTime - poffRef.current;
    setPlaying(true);
    rafRef.current = requestAnimationFrame(ptick);
  };
  const togglePrev = () => {
    if (playing) {
      const ctx = pctxRef.current;
      if (ctx && psrcRef.current) poffRef.current = ctx.currentTime - pstartRef.current;
      stopPrev();
      setPlaying(false);
    } else startPrev();
  };
  const seekPrev = (t) => {
    poffRef.current = Math.max(0, Math.min(t, episode.buffer.duration - 0.01));
    setPtime(poffRef.current);
    if (psrcRef.current) startPrev();
  };

  const sel = clips.find((c) => c.key === selKey) || null;
  const selOv = (sel && mixEdits.clips[sel.key]) || {};
  const setOv = (patch) =>
    sel &&
    setMixEdits((prev) => ({ ...prev, clips: { ...prev.clips, [sel.key]: { ...(prev.clips[sel.key] || {}), ...patch } } }));
  const resetClip = () =>
    sel &&
    setMixEdits((prev) => {
      const c = { ...prev.clips };
      delete c[sel.key];
      return { ...prev, clips: c };
    });
  const editCount = Object.keys(mixEdits.clips || {}).length;

  return (
    <div>
      <SectionTitle kicker="Spatial mix" title="Mix Room" />

      {/* transport */}
      <div className="rounded-xl border border-stone-200 bg-white p-4 shadow-sm mb-4 flex items-center gap-4">
        <button
          onClick={togglePrev}
          className="w-11 h-11 rounded-full bg-stone-900 text-amber-50 flex items-center justify-center hover:bg-amber-700 transition-colors shadow"
        >
          {playing ? "❚❚" : "▶"}
        </button>
        <div className="text-sm font-mono text-stone-600">
          {fmtTime(ptime)} <span className="text-stone-400">/ {fmtTime(episode.buffer.duration)}</span>
        </div>
        {dirty && (
          <span className="text-xs px-2 py-1 rounded-full bg-amber-100 text-amber-800 font-medium">
            edits pending — re-render to hear them
          </span>
        )}
        <div className="flex-1" />
        <div className="flex items-center gap-2 text-xs text-stone-400">
          zoom
          <input
            type="range"
            min="5"
            max="40"
            step="1"
            value={pps}
            onChange={(e) => setPps(parseInt(e.target.value))}
            className="w-28 accent-amber-600"
          />
        </div>
        <button
          onClick={() => setMixEdits({ clips: {} })}
          disabled={editCount === 0}
          className={
            "px-3 py-2 rounded-lg border text-xs font-semibold transition-colors " +
            (editCount === 0 ? "border-stone-200 text-stone-300" : "border-stone-300 text-stone-600 hover:border-red-400 hover:text-red-600")
          }
        >
          Reset all ({editCount})
        </button>
        <button
          onClick={onRerender}
          disabled={remixing}
          className={
            "px-4 py-2 rounded-lg text-sm font-semibold transition-colors " +
            (remixing ? "bg-stone-200 text-stone-400" : "bg-amber-700 text-amber-50 hover:bg-amber-800")
          }
        >
          {remixing ? "Rendering…" : "⟳ Re-render mix"}
        </button>
      </div>

      {/* mix specialist — AI pacing & staging notes */}
      <div className="rounded-xl border border-stone-200 bg-white p-4 shadow-sm mb-4">
        <div className="text-xs font-semibold uppercase tracking-widest text-stone-500 mb-2">
          Mix Specialist{" "}
          <span className="normal-case font-normal text-stone-400">
            — pacing, overlap, stereo staging &amp; levels, applied as free local re-render
          </span>
        </div>
        <div className="flex gap-2 items-center">
          <input
            className="flex-1 rounded-lg border border-stone-200 bg-white px-3 py-2 text-xs text-stone-700 focus:outline-none focus:ring-1 focus:ring-amber-500"
            placeholder='Editor notes… e.g. "scene 2 drags — tighten it", "Marla should sit slightly left", "let Elias interrupt her in the argument"'
            value={editorNotes}
            onChange={(e) => setEditorNotes(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && editorNotes.trim() && !specBusy && !remixing) {
                onSpecialist(editorNotes.trim());
                setEditorNotes("");
              }
            }}
          />
          <button
            disabled={specBusy || remixing || !editorNotes.trim()}
            onClick={() => {
              onSpecialist(editorNotes.trim());
              setEditorNotes("");
            }}
            className={
              "shrink-0 px-4 py-2 rounded-lg text-xs font-semibold transition-colors " +
              (specBusy || remixing || !editorNotes.trim()
                ? "bg-stone-100 text-stone-300"
                : "bg-amber-700 text-amber-50 hover:bg-amber-800")
            }
          >
            ✎ Apply notes
          </button>
          <button
            disabled={specBusy || remixing}
            onClick={() => onSpecialist("")}
            title="No notes — the specialist applies natural pacing, conversational overlap, stereo staging and level balance across the whole cut"
            className={
              "shrink-0 px-4 py-2 rounded-lg border text-xs font-semibold transition-colors " +
              (specBusy || remixing
                ? "border-stone-200 text-stone-300"
                : "border-amber-600 text-amber-700 hover:bg-amber-50")
            }
          >
            {specBusy ? "Mixing…" : "✦ Auto-mix pass"}
          </button>
        </div>
        {specNote && (
          <div className={"text-xs mt-2 " + (specBusy ? "text-amber-700 animate-pulse" : "text-stone-500 italic")}>
            {specNote}
          </div>
        )}
      </div>

      {/* timeline */}
      <div className="rounded-xl border border-stone-200 bg-white shadow-sm mb-4 flex overflow-hidden">
        <div className="shrink-0 border-r border-stone-100 bg-stone-50" style={{ width: 96 }}>
          <div style={{ height: RULER }} className="border-b border-stone-100" />
          {lanes.map((l) => (
            <div
              key={l.id}
              style={{ height: ROW }}
              className="flex items-center px-3 text-xs font-medium text-stone-500 border-b border-stone-50 truncate"
            >
              {l.label}
            </div>
          ))}
        </div>
        <div className="flex-1 overflow-x-auto">
          <div className="relative" style={{ width: W, height: RULER + lanes.length * ROW }}>
            {/* ruler */}
            <div
              className="absolute top-0 left-0 right-0 border-b border-stone-100 cursor-pointer"
              style={{ height: RULER }}
              onPointerDown={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                seekPrev((e.clientX - r.left) / pps);
              }}
            >
              {Array.from({ length: Math.ceil(tl.duration / 10) + 1 }, (_, i) => (
                <div key={i} className="absolute top-0 bottom-0" style={{ left: i * 10 * pps }}>
                  <div className="w-px h-2 bg-stone-300" />
                  <div className="text-stone-400 font-mono ml-1" style={{ fontSize: 9 }}>
                    {fmtTime(i * 10)}
                  </div>
                </div>
              ))}
            </div>
            {/* lane stripes & scene markers */}
            {lanes.map((l, i) => (
              <div
                key={l.id}
                className={"absolute left-0 right-0 border-b border-stone-50 " + (i % 2 ? "bg-stone-50/50" : "")}
                style={{ top: RULER + i * ROW, height: ROW }}
              />
            ))}
            {tl.sceneMarkers.map((m) => (
              <div key={m.index} className="absolute bottom-0 border-l border-dashed border-amber-300" style={{ left: m.start * pps, top: 0 }}>
                <div className="text-amber-700 font-mono bg-amber-50 px-1 rounded-br" style={{ fontSize: 9 }}>
                  S{m.index + 1} {m.location}
                </div>
              </div>
            ))}
            {/* clips */}
            {clips.map((c) => {
              const li = laneIdx(c);
              if (li < 0) return null;
              const edited = !!mixEdits.clips[c.key];
              const isSel = c.key === selKey;
              return (
                <div
                  key={c.key + c.start.toFixed(2)}
                  onPointerDown={(e) => beginDrag(e, c)}
                  title={c.label}
                  className={
                    "absolute rounded-md px-1.5 overflow-hidden cursor-grab select-none border text-white " +
                    (isSel ? "ring-2 ring-amber-500 z-10 " : "") +
                    (c.muted ? "opacity-30 " : "")
                  }
                  style={{
                    left: c.start * pps,
                    top: RULER + li * ROW + 5,
                    width: Math.max(10, c.dur * pps),
                    height: ROW - 10,
                    background: `hsl(${clipHue(c)}, ${c.kind === "amb" || c.kind === "bed" ? 25 : 45}%, ${c.kind === "dialogue" ? 38 : 55}%)`,
                    borderColor: edited ? "#f59e0b" : "transparent",
                    fontSize: 9,
                    lineHeight: `${ROW - 12}px`,
                    whiteSpace: "nowrap",
                  }}
                >
                  {c.pan !== 0 && <span className="opacity-80">{c.pan < 0 ? "◀" : "▶"} </span>}
                  {c.label}
                </div>
              );
            })}
            {/* playhead */}
            <div className="absolute top-0 bottom-0 w-px bg-red-500 z-20 pointer-events-none" style={{ left: ptime * pps }} />
          </div>
        </div>
      </div>

      {/* inspector */}
      <div className="rounded-xl border border-stone-200 bg-white p-5 shadow-sm">
        {!sel ? (
          <div className="text-sm text-stone-400">
            Select a clip to position it in space. Drag clips horizontally to nudge their timing — the pipeline keeps the
            underlying sequence, your nudges are layered on top.
          </div>
        ) : (
          <div className="flex gap-6 items-start">
            <SpatialPad pan={selOv.pan ?? sel.pan} dist={selOv.dist ?? 0} onChange={(p) => setOv(p)} />
            <div className="flex-1 min-w-0">
              <div className="flex items-baseline gap-3 mb-3">
                <span className="font-serif text-lg text-stone-900 truncate">{sel.label}</span>
                <span className="text-xs font-mono text-stone-400">
                  {sel.kind} · starts {fmtTime(sel.start)}
                  {selOv.dt ? ` · nudged ${selOv.dt > 0 ? "+" : ""}${selOv.dt.toFixed(2)}s` : ""}
                </span>
              </div>
              <div className="space-y-2 max-w-md">
                <div className="flex items-center gap-3">
                  <span className="text-xs text-stone-500 w-28 shrink-0">Volume</span>
                  <input
                    type="range"
                    min="0"
                    max="2"
                    step="0.05"
                    value={selOv.gain ?? 1}
                    onChange={(e) => setOv({ gain: parseFloat(e.target.value) })}
                    className="flex-1 accent-amber-600"
                  />
                  <span className="text-xs font-mono text-stone-600 w-8 text-right">{(selOv.gain ?? 1).toFixed(2)}×</span>
                </div>
                <div className="flex items-center gap-3">
                  <span className="text-xs text-stone-500 w-28 shrink-0">Pan</span>
                  <input
                    type="range"
                    min="-1"
                    max="1"
                    step="0.05"
                    value={selOv.pan ?? 0}
                    onChange={(e) => setOv({ pan: parseFloat(e.target.value) })}
                    className="flex-1 accent-amber-600"
                  />
                  <span className="text-xs font-mono text-stone-600 w-8 text-right">{(selOv.pan ?? 0).toFixed(2)}</span>
                </div>
              </div>
              <div className="flex gap-2 mt-4">
                <button
                  onClick={() => setOv({ muted: !selOv.muted })}
                  className={
                    "px-3 py-1.5 rounded-lg border text-xs font-semibold transition-colors " +
                    (selOv.muted ? "border-red-400 text-red-600 bg-red-50" : "border-stone-300 text-stone-600 hover:border-stone-400")
                  }
                >
                  {selOv.muted ? "Unmute" : "Mute"}
                </button>
                <button
                  onClick={resetClip}
                  className="px-3 py-1.5 rounded-lg border border-stone-300 text-xs font-semibold text-stone-600 hover:border-red-400 hover:text-red-600 transition-colors"
                >
                  Reset clip
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/* ------------------------------- Soundstage UI ----------------------------- */

const mintSoundId = () => `snd-${Math.random().toString(36).slice(2, 8)}`;

function stageClampPlacement(p, prev) {
  const base = prev || { x: 0, y: 0.3, gain: 0.8, muted: false, offset: 0, every: null };
  return {
    x: clampNum(p.x ?? base.x, -1, 1),
    y: clampNum(p.y ?? base.y, -1, 1),
    gain: clampNum(p.gain ?? base.gain, 0, 1.5),
    muted: p.muted != null ? !!p.muted : base.muted,
    offset: clampNum(p.offset ?? base.offset, 0, 60),
    every: p.every !== undefined ? (p.every > 0.25 ? clampNum(p.every, 0.25, 60) : null) : base.every,
  };
}

function stageClampSound(s) {
  return {
    id: mintSoundId(),
    label: ((s.label || s.prompt || "sound") + "").slice(0, 48),
    prompt: (s.prompt + "").trim(),
    duration: clampNum(s.duration_s ?? s.duration ?? 8, 1, 22),
    kind: s.kind === "oneshot" ? "oneshot" : "loop",
  };
}

// Turn the Soundstage Designer's JSON (placements keyed by sound index) into
// a soundstage doc with minted ids.
function applyStageDesign(design) {
  const sounds = (design.sounds || []).slice(0, 12).map(stageClampSound);
  const moods = (design.moods || []).slice(0, 6).map((m, i) => ({
    id: `mood-${i + 1}`,
    name: ((m.name || `Mood ${i + 1}`) + "").slice(0, 32),
    placements: Object.fromEntries(
      Object.entries(m.placements || {})
        .filter(([k]) => sounds[+k])
        .map(([k, p]) => [sounds[+k].id, stageClampPlacement(p)])
    ),
  }));
  if (!moods.length) moods.push({ id: "mood-1", name: "Default", placements: {} });
  const dim = design.room?.dimensions || {};
  const mats = design.room?.materials || {};
  return {
    room: {
      dimensions: {
        width: clampNum(dim.width ?? 8, 1, 100),
        height: clampNum(dim.height ?? 3, 1, 50),
        depth: clampNum(dim.depth ?? 8, 1, 100),
      },
      materials: Object.fromEntries(WALLS.map((w) => [w, stageMat(mats[w])])),
    },
    acoustics: clampAcoustics(design.acoustics),
    listener: { x: 0, y: 0 },
    loopSeconds: clampNum(design.loop_seconds ?? 16, 4, 60),
    sounds,
    moods,
    selectedMood: moods[0].id,
  };
}

// Apply the Stage Director's deltas to the doc (placements hit the selected
// mood only). Returns the new doc plus any newly added sounds (they still
// need generation).
function applyStageAdjust(doc, plan) {
  const next = JSON.parse(JSON.stringify(doc));
  if (plan.room?.dimensions) {
    const d = plan.room.dimensions;
    next.room.dimensions = {
      width: clampNum(d.width ?? next.room.dimensions.width, 1, 100),
      height: clampNum(d.height ?? next.room.dimensions.height, 1, 50),
      depth: clampNum(d.depth ?? next.room.dimensions.depth, 1, 100),
    };
  }
  if (plan.room?.materials)
    next.room.materials = Object.fromEntries(
      WALLS.map((w) => [w, stageMat(plan.room.materials[w] ?? next.room.materials?.[w])])
    );
  if (plan.listener)
    next.listener = {
      x: clampNum(plan.listener.x ?? next.listener?.x ?? 0, -1, 1),
      y: clampNum(plan.listener.y ?? next.listener?.y ?? 0, -1, 1),
    };
  if (plan.acoustics) next.acoustics = clampAcoustics({ ...stageAcoustics(next), ...plan.acoustics });
  if (plan.loop_seconds != null) next.loopSeconds = clampNum(plan.loop_seconds, 4, 60);
  const mood = next.moods.find((m) => m.id === next.selectedMood) || next.moods[0];
  for (const [id, p] of Object.entries(plan.placements || {})) {
    if (!p || typeof p !== "object" || !next.sounds.some((s) => s.id === id)) continue;
    mood.placements[id] = stageClampPlacement(p, mood.placements[id]);
  }
  for (const id of plan.sounds_remove || []) {
    next.sounds = next.sounds.filter((s) => s.id !== id);
    for (const m of next.moods) delete m.placements[id];
  }
  const added = [];
  for (const s of plan.sounds_add || []) {
    if (typeof s?.prompt !== "string" || !s.prompt.trim()) continue;
    const snd = stageClampSound(s);
    next.sounds.push(snd);
    mood.placements[snd.id] = stageClampPlacement({});
    added.push(snd);
  }
  return { doc: next, added };
}

// The Stage Director's view of the current stage — analog of buildClipSheet.
function buildStageSheet(doc) {
  const mood = stageMood(doc);
  const d = doc.room.dimensions;
  const m = doc.room.materials || {};
  const ac = stageAcoustics(doc);
  const lines = [
    `ROOM: ${d.width}m wide × ${d.depth}m deep × ${d.height}m high · materials: ${WALLS.map((w) => `${w}=${stageMat(m[w])}`).join(" ")}`,
    `ACOUSTICS: reverb ${ac.reverb} (tail wash level) · reflections ${ac.reflections} (early echoes — high = echoey) · decay ${ac.decay}× (tail length)`,
    `LISTENER: x ${doc.listener?.x ?? 0} y ${doc.listener?.y ?? 0}`,
    `LOOP: ${doc.loopSeconds}s · ACTIVE MOOD: "${mood?.name || "?"}"${doc.moods.length > 1 ? ` (other moods: ${doc.moods.filter((x) => x !== mood).map((x) => x.name).join(", ")})` : ""}`,
    "SOUNDS:",
  ];
  for (const s of doc.sounds || []) {
    const pl = mood?.placements?.[s.id];
    let row = `${s.id} | ${s.kind} | "${s.label}" | ${s.duration}s | prompt: ${s.prompt}`;
    row += pl
      ? ` | x ${pl.x} y ${pl.y} gain ${pl.gain}${pl.muted ? " MUTED" : ""} offset ${pl.offset || 0}s${pl.every ? ` every ${pl.every}s` : ""}`
      : " | NOT PLACED in this mood";
    lines.push(row);
  }
  return lines.join("\n");
}

const stageHue = (doc, id) => CLIP_HUES[Math.max(0, (doc.sounds || []).findIndex((s) => s.id === id)) % CLIP_HUES.length];

/* The 2D plane: every placed sound is a draggable dot, the listener a
   draggable marker defaulting to the centre. Generalizes SpatialPad. */
function StagePlane({ doc, selId, onSelect, onPatchPlacement, onMoveListener }) {
  const ref = useRef(null);
  const mood = stageMood(doc);
  const d = doc.room.dimensions;
  const toPlane = (e) => {
    const r = ref.current.getBoundingClientRect();
    return {
      x: +(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * 2 - 1).toFixed(2),
      y: +((1 - Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))) * 2 - 1).toFixed(2),
    };
  };
  const drag = (e, apply) => {
    e.preventDefault();
    e.stopPropagation();
    apply(toPlane(e));
    const mv = (ev) => apply(toPlane(ev));
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  };
  const lis = doc.listener || { x: 0, y: 0 };
  return (
    <div
      ref={ref}
      className="relative w-full h-full rounded-xl border border-stone-300 bg-gradient-to-b from-stone-100 to-white select-none overflow-hidden"
    >
      <div className="absolute inset-x-0 top-1.5 text-center text-stone-300" style={{ fontSize: 9 }}>
        far
      </div>
      <div className="absolute inset-x-0 bottom-1.5 text-center text-stone-300" style={{ fontSize: 9 }}>
        behind the listener
      </div>
      <div className="absolute left-1/2 top-0 bottom-0 w-px bg-stone-200" />
      <div className="absolute top-1/2 left-0 right-0 h-px bg-stone-200" />
      {(doc.sounds || []).map((s) => {
        const pl = mood?.placements?.[s.id];
        if (!pl) return null;
        const isSel = s.id === selId;
        return (
          <div
            key={s.id}
            onPointerDown={(e) => {
              onSelect(s.id);
              drag(e, (p) => onPatchPlacement(s.id, p));
            }}
            title={s.label}
            className={"absolute -translate-x-1/2 -translate-y-1/2 cursor-grab " + (pl.muted ? "opacity-30" : "")}
            style={{ left: `${((pl.x + 1) / 2) * 100}%`, top: `${(1 - (pl.y + 1) / 2) * 100}%`, zIndex: isSel ? 20 : 10 }}
          >
            <div
              className={"rounded-full shadow -translate-x-0 mx-auto " + (isSel ? "ring-2 ring-amber-500 ring-offset-1" : "")}
              style={{
                width: 14 + clampNum(pl.gain ?? 0.8, 0, 1.5) * 8,
                height: 14 + clampNum(pl.gain ?? 0.8, 0, 1.5) * 8,
                background: `hsl(${stageHue(doc, s.id)}, 55%, 48%)`,
              }}
            />
            <div className="text-center text-stone-500 whitespace-nowrap mt-0.5" style={{ fontSize: 9 }}>
              {s.label}
            </div>
          </div>
        );
      })}
      <div
        onPointerDown={(e) => drag(e, onMoveListener)}
        title="Listener — drag to move"
        className="absolute -translate-x-1/2 -translate-y-1/2 cursor-grab z-30"
        style={{ left: `${((lis.x + 1) / 2) * 100}%`, top: `${(1 - (lis.y + 1) / 2) * 100}%` }}
      >
        <div className="w-6 h-6 rounded-full bg-stone-900 text-amber-50 flex items-center justify-center shadow ring-2 ring-amber-200" style={{ fontSize: 10 }}>
          ▲
        </div>
        <div className="text-center text-stone-400 mt-0.5" style={{ fontSize: 9 }}>
          listener
        </div>
      </div>
      <div className="absolute bottom-1.5 right-2 text-stone-300 font-mono" style={{ fontSize: 9 }}>
        {d.width}m × {d.depth}m
      </div>
    </div>
  );
}

/* Modal for creating a new sound: write a prompt, generate via ElevenLabs,
   preview the result, tweak and regen, then add to the bank. */
function SoundCreateModal({ elKey, onAdd, onClose }) {
  const [prompt, setPrompt] = useState("");
  const [label, setLabel] = useState("");
  const [duration, setDuration] = useState(10);
  const [kind, setKind] = useState("loop");
  const [generating, setGenerating] = useState(false);
  const [result, setResult] = useState(null); // { bytes, audioUrl }
  const [error, setError] = useState("");

  useEffect(() => {
    return () => { if (result?.audioUrl) URL.revokeObjectURL(result.audioUrl); };
  }, [result]);

  const generate = async () => {
    if (!prompt.trim() || !elKey || generating) return;
    setGenerating(true);
    setError("");
    if (result?.audioUrl) URL.revokeObjectURL(result.audioUrl);
    setResult(null);
    try {
      const sig = soundSig(prompt.trim(), duration);
      let bytes = await audioClipLoad(sig);
      if (!bytes) {
        bytes = await withRetry(() => soundBytes(elKey, prompt.trim(), duration));
        audioClipStore(sig, bytes, {
          type: "sfx",
          prompt: prompt.trim(),
          durationSeconds: duration,
          label: label.trim() || prompt.trim().split(/[,;]/)[0].trim().slice(0, 48),
        }).catch(() => {});
      }
      const blob = new Blob([bytes], { type: "audio/mpeg" });
      setResult({ bytes, audioUrl: URL.createObjectURL(blob) });
      if (!label.trim()) setLabel(prompt.trim().split(/[,;]/)[0].trim().slice(0, 48));
    } catch (e) {
      setError(e.message || "Generation failed — check your ElevenLabs key and try again.");
    } finally {
      setGenerating(false);
    }
  };

  const add = () => {
    if (!result) return;
    const snd = { id: mintSoundId(), label: label.trim() || prompt.trim().slice(0, 48), prompt: prompt.trim(), duration, kind };
    onAdd(snd, result.bytes);
    onClose();
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-stone-900/50" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md mx-4 flex flex-col" style={{ maxHeight: "90vh" }}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-stone-100 shrink-0">
          <div className="font-semibold text-stone-900">Create sound</div>
          <button onClick={onClose} className="text-stone-400 hover:text-stone-700 text-2xl leading-none w-8 h-8 flex items-center justify-center">×</button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-stone-500 uppercase tracking-wider">Prompt</label>
            <textarea
              className={inputCls + " h-20"}
              placeholder={`e.g. "continuous peat fire crackle, low and steady"\nor "heavy wooden door slamming shut once"`}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) generate(); }}
              autoFocus
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-stone-500 uppercase tracking-wider">Label</label>
              <input className={inputCls} placeholder="short name" value={label} onChange={(e) => setLabel(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-stone-500 uppercase tracking-wider">Kind</label>
              <select className={inputCls} value={kind} onChange={(e) => setKind(e.target.value)}>
                <option value="loop">loop — texture</option>
                <option value="oneshot">one-shot — event</option>
              </select>
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-stone-500 uppercase tracking-wider">Duration</label>
            <div className="flex items-center gap-3">
              <input
                type="range" min="1" max="22" step="0.5" value={duration}
                onChange={(e) => setDuration(parseFloat(e.target.value))}
                className="flex-1 accent-amber-600"
              />
              <span className="text-xs font-mono text-stone-600 w-10 text-right">{duration}s</span>
            </div>
          </div>

          <button
            disabled={!prompt.trim() || !elKey || generating}
            onClick={generate}
            className="w-full px-4 py-2.5 rounded-xl font-semibold text-sm transition-colors disabled:opacity-40 disabled:cursor-not-allowed bg-amber-700 text-amber-50 hover:bg-amber-800"
          >
            {generating ? "Generating…" : result ? "↻ Regenerate" : "⚡ Generate with ElevenLabs"}
          </button>

          {!elKey && (
            <div className="text-xs text-stone-500 bg-stone-50 rounded-lg px-3 py-2">No ElevenLabs key — add one in Settings to generate audio.</div>
          )}
          {error && <div className="text-xs text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

          {result && (
            <div className="rounded-xl border border-stone-200 bg-stone-50 p-3 space-y-2">
              <div className="text-xs font-semibold text-stone-500 uppercase tracking-wider">Preview</div>
              <audio src={result.audioUrl} controls className="w-full" style={{ height: 36 }} />
              <div className="text-xs text-stone-400">Happy with it? Click Add, or adjust the prompt and regenerate.</div>
            </div>
          )}
        </div>

        <div className="flex gap-3 px-5 py-4 border-t border-stone-100 shrink-0">
          <button onClick={onClose} className="px-4 py-2 rounded-lg border border-stone-300 text-sm text-stone-600 hover:border-stone-400 transition-colors">
            Cancel
          </button>
          <button
            disabled={!result}
            onClick={add}
            className="flex-1 px-4 py-2 rounded-lg bg-stone-900 text-amber-50 text-sm font-semibold hover:bg-amber-700 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Add to bank
          </button>
        </div>
      </div>
    </div>
  );
}

/* Multitrack loop lanes: one lane per bank sound across the master loop.
   Loops show as a full bar with a phase handle at their offset; one-shots as
   a clip at offset with ghost repeats at their retrigger interval. Sounds from
   the palette can be dragged in and dropped at a position to place them. */
function LoopLanes({ doc, selId, onSelect, onPatchPlacement, statusOf, onDropSound }) {
  const seconds = clampNum(doc.loopSeconds ?? 16, 4, 60);
  const [pps, setPps] = useState(32);
  const [dropAt, setDropAt] = useState(null); // x px of the live drop cursor, or null
  const trackRef = useRef(null);
  const mood = stageMood(doc);
  const ROW = 32;
  const RULER = 20;
  const W = seconds * pps;
  const dropX = (e) => Math.max(0, e.clientX - trackRef.current.getBoundingClientRect().left);
  const handleDrop = (e) => {
    e.preventDefault();
    setDropAt(null);
    const id = e.dataTransfer.getData("text/soundid");
    if (id && onDropSound) onDropSound(id, +Math.min(seconds, dropX(e) / pps).toFixed(2));
  };
  const beginDrag = (e, snd, pl) => {
    e.preventDefault();
    onSelect(snd.id);
    const x0 = e.clientX;
    const o0 = pl.offset || 0;
    const move = (ev) => {
      const offset = +Math.min(seconds, Math.max(0, o0 + (ev.clientX - x0) / pps)).toFixed(2);
      onPatchPlacement(snd.id, { offset });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const pip = (s) => {
    const st = statusOf(s);
    return (
      <span
        className={
          "w-2 h-2 rounded-full shrink-0 " +
          (st === "done" ? "bg-emerald-500" : st === "working" ? "bg-amber-500 animate-pulse" : st === "failed" ? "bg-red-500" : "bg-stone-300")
        }
        title={st === "done" ? "audio ready" : st === "working" ? "generating…" : st === "failed" ? "generation failed" : "not generated yet"}
      />
    );
  };
  return (
    <div className="rounded-xl border border-stone-200 bg-white shadow-sm flex overflow-hidden">
      <div className="shrink-0 border-r border-stone-100 bg-stone-50" style={{ width: 168 }}>
        <div style={{ height: RULER }} className="border-b border-stone-100 flex items-center justify-end px-2 gap-1 text-stone-400" >
          <span style={{ fontSize: 9 }}>zoom</span>
          <input type="range" min="12" max="80" step="2" value={pps} onChange={(e) => setPps(parseInt(e.target.value))} className="w-16 accent-amber-600" />
        </div>
        {(doc.sounds || []).map((s) => (
          <div
            key={s.id}
            onClick={() => onSelect(s.id)}
            style={{ height: ROW }}
            className={
              "flex items-center gap-1.5 px-2 text-xs border-b border-stone-50 truncate cursor-pointer " +
              (s.id === selId ? "bg-stone-200 text-stone-900 font-medium" : "text-stone-500 hover:bg-stone-100")
            }
          >
            {pip(s)}
            <span className="truncate">{s.label}</span>
          </div>
        ))}
      </div>
      <div className="flex-1 overflow-x-auto">
        <div
          ref={trackRef}
          className="relative"
          style={{ width: Math.max(320, W + 24), height: RULER + (doc.sounds || []).length * ROW }}
          onDragOver={onDropSound ? (e) => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; setDropAt(dropX(e)); } : undefined}
          onDragLeave={onDropSound ? (e) => { if (e.currentTarget === e.target) setDropAt(null); } : undefined}
          onDrop={onDropSound ? handleDrop : undefined}
        >
          {dropAt != null && (
            <div className="absolute top-0 bottom-0 w-0.5 bg-amber-500 pointer-events-none z-30" style={{ left: dropAt }}>
              <div className="absolute -top-0.5 -translate-x-1/2 text-amber-700 font-mono bg-amber-50 px-1 rounded" style={{ fontSize: 8 }}>
                {(dropAt / pps).toFixed(1)}s
              </div>
            </div>
          )}
          <div className="absolute top-0 left-0 right-0 border-b border-stone-100" style={{ height: RULER }}>
            {Array.from({ length: Math.floor(seconds / 2) + 1 }, (_, i) => (
              <div key={i} className="absolute top-0" style={{ left: i * 2 * pps }}>
                <div className="w-px h-2 bg-stone-300" />
                <div className="text-stone-400 font-mono ml-0.5" style={{ fontSize: 8 }}>
                  {i * 2}s
                </div>
              </div>
            ))}
          </div>
          {(doc.sounds || []).map((s, i) => {
            const pl = mood?.placements?.[s.id];
            const top = RULER + i * ROW;
            const hue = stageHue(doc, s.id);
            const isSel = s.id === selId;
            return (
              <div key={s.id} className={"absolute left-0 right-0 border-b border-stone-50 " + (i % 2 ? "bg-stone-50/50" : "")} style={{ top, height: ROW }}>
                {!pl ? (
                  <div className="px-2 text-stone-300 italic" style={{ fontSize: 9, lineHeight: `${ROW}px` }}>
                    not placed in this mood
                  </div>
                ) : s.kind === "loop" ? (
                  <div
                    onPointerDown={(e) => beginDrag(e, s, pl)}
                    className={"absolute rounded-md cursor-grab border " + (pl.muted ? "opacity-25" : "") + (isSel ? " ring-2 ring-amber-500" : "")}
                    style={{ left: 0, width: W, top: 5, height: ROW - 10, background: `hsl(${hue}, 30%, 62%)`, borderColor: "transparent" }}
                    title={`${s.label} — loops the whole cycle; drag to shift its phase`}
                  >
                    <div className="absolute top-0 bottom-0 w-1 rounded bg-white/80" style={{ left: ((pl.offset || 0) % seconds) * pps }} />
                    <div className="px-1.5 text-white truncate" style={{ fontSize: 9, lineHeight: `${ROW - 10}px` }}>
                      ∞ {s.label}
                    </div>
                  </div>
                ) : (
                  <>
                    {(pl.every
                      ? Array.from({ length: Math.ceil(seconds / pl.every) }, (_, k) => ((pl.offset || 0) % pl.every) + k * pl.every).filter((t) => t < seconds)
                      : [Math.min(pl.offset || 0, seconds)]
                    ).map((t, k) => (
                      <div
                        key={k}
                        onPointerDown={k === 0 ? (e) => beginDrag(e, s, pl) : undefined}
                        className={
                          "absolute rounded-md cursor-grab border " +
                          (pl.muted ? "opacity-25 " : k > 0 ? "opacity-40 " : "") +
                          (isSel && k === 0 ? "ring-2 ring-amber-500" : "")
                        }
                        style={{ left: t * pps, width: Math.max(8, s.duration * pps), top: 5, height: ROW - 10, background: `hsl(${hue}, 45%, 55%)`, borderColor: "transparent" }}
                        title={k === 0 ? `${s.label} — drag to move within the loop` : `${s.label} (retrigger)`}
                      >
                        {k === 0 && (
                          <div className="px-1.5 text-white truncate" style={{ fontSize: 9, lineHeight: `${ROW - 10}px` }}>
                            {s.label}
                          </div>
                        )}
                      </div>
                    ))}
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/* The immersive soundstage editor — a full-screen takeover. Deliberately
   data-source-agnostic (doc in, doc out) so Scenes or the final mix can mount
   the same editor later. */
function Soundstage({
  title,
  doc,
  onChange,
  resolveBuffer,
  cacheTick,
  genStatus,
  gate,
  onConfirmGate,
  onCancelGate,
  onGenerate,
  onAIDesign,
  onAIAdjust,
  aiBusy,
  aiNote,
  elKey,
  elKeyPresent,
  onCacheAudio,
  onClose,
}) {
  const mood = stageMood(doc);
  const [selId, setSelId] = useState(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [notes, setNotes] = useState("");
  const [playing, setPlaying] = useState(false);
  const previewRef = useRef(null);

  const resolve = (sig) => resolveBuffer(sig);
  const statusOf = (s) => {
    const sig = stageSoundSig(s);
    if (genStatus[sig] === "working") return "working";
    if (resolve(sig)) return "done";
    return genStatus[sig] === "failed" ? "failed" : "missing";
  };
  const missing = (doc.sounds || []).filter((s) => !resolve(stageSoundSig(s)));

  useEffect(() => {
    return () => previewRef.current?.dispose();
  }, []);
  useEffect(() => {
    if (playing) previewRef.current?.update(doc, resolve);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, cacheTick]);

  const togglePreview = () => {
    if (!previewRef.current) previewRef.current = createStagePreview();
    if (playing) {
      previewRef.current.stop();
      setPlaying(false);
    } else {
      previewRef.current.start(doc, resolve);
      setPlaying(true);
    }
  };

  const patchDoc = (patch) => onChange({ ...doc, ...patch });
  const patchMood = (moodId, patch) =>
    patchDoc({ moods: doc.moods.map((m) => (m.id === moodId ? { ...m, ...patch } : m)) });
  const patchPlacement = (sid, patch) => {
    const pl = stageClampPlacement(patch, mood.placements[sid]);
    patchMood(mood.id, { placements: { ...mood.placements, [sid]: pl } });
  };
  const patchSound = (sid, patch) =>
    patchDoc({ sounds: doc.sounds.map((s) => (s.id === sid ? { ...s, ...patch } : s)) });
  const removeSound = (sid) => {
    patchDoc({
      sounds: doc.sounds.filter((s) => s.id !== sid),
      moods: doc.moods.map((m) => {
        const placements = { ...m.placements };
        delete placements[sid];
        return { ...m, placements };
      }),
    });
    if (selId === sid) setSelId(null);
  };
  const addSoundFromModal = (snd, bytes) => {
    patchDoc({
      sounds: [...doc.sounds, snd],
      moods: doc.moods.map((m) => (m.id === mood.id ? { ...m, placements: { ...m.placements, [snd.id]: stageClampPlacement({}) } } : m)),
    });
    setSelId(snd.id);
    if (bytes && onCacheAudio) onCacheAudio(stageSoundSig(snd), bytes);
  };
  const duplicateMood = () => {
    const name = window.prompt("Name for the new mood (it starts as a copy of the current one):", `${mood.name} copy`);
    if (!name) return;
    const id = `mood-${Date.now().toString(36)}`;
    patchDoc({
      moods: [...doc.moods, { id, name: name.slice(0, 32), placements: JSON.parse(JSON.stringify(mood.placements)) }],
      selectedMood: id,
    });
  };
  const deleteMood = () => {
    if (doc.moods.length < 2 || !window.confirm(`Delete the mood "${mood.name}"? The sound bank is untouched.`)) return;
    const rest = doc.moods.filter((m) => m.id !== mood.id);
    patchDoc({ moods: rest, selectedMood: rest[0].id });
  };
  const renameMood = () => {
    const name = window.prompt("Rename this mood:", mood.name);
    if (name) patchMood(mood.id, { name: name.slice(0, 32) });
  };

  return (
    <div className="fixed inset-0 z-50 bg-stone-50 flex flex-col">
      {/* header */}
      <div className="shrink-0 border-b border-stone-200 bg-white px-5 py-3 flex items-center gap-4">
        <button onClick={onClose} className="px-3 py-1.5 rounded-lg border border-stone-300 text-sm text-stone-600 hover:border-amber-600 hover:text-amber-700 transition-colors">
          ← Back
        </button>
        <div>
          <div className="text-xs font-semibold uppercase tracking-widest text-amber-700">Soundstage</div>
          <div className="font-serif text-xl text-stone-900 leading-tight">{title}</div>
        </div>
        <div className="flex items-center gap-1 ml-6">
          {doc.moods.map((m) => (
            <button
              key={m.id}
              onClick={() => patchDoc({ selectedMood: m.id })}
              onDoubleClick={m.id === mood.id ? renameMood : undefined}
              title="Click to switch mood · double-click to rename"
              className={
                "px-3 py-1.5 rounded-full text-xs font-medium transition-colors " +
                (m.id === mood.id ? "bg-stone-900 text-amber-50" : "bg-stone-100 text-stone-500 hover:text-stone-800")
              }
            >
              {m.name}
            </button>
          ))}
          <button onClick={duplicateMood} title="Duplicate the current mood" className="px-2 py-1.5 rounded-full text-xs bg-stone-100 text-stone-500 hover:text-stone-800">
            +
          </button>
          {doc.moods.length > 1 && (
            <button onClick={deleteMood} title="Delete the current mood" className="px-2 py-1.5 rounded-full text-xs text-stone-300 hover:text-red-500">
              ×
            </button>
          )}
        </div>
        <div className="flex-1" />
        <label className="flex items-center gap-2 text-xs text-stone-500">
          loop
          <input
            type="number"
            min="4"
            max="60"
            value={doc.loopSeconds}
            onChange={(e) => patchDoc({ loopSeconds: clampNum(parseFloat(e.target.value) || 16, 4, 60) })}
            className="w-16 rounded-lg border border-stone-300 px-2 py-1.5 text-sm text-stone-700 focus:outline-none focus:ring-2 focus:ring-amber-500"
          />
          s
        </label>
        {missing.length > 0 && (
          <button
            onClick={() => onGenerate(missing, false)}
            className="px-4 py-2 rounded-lg bg-amber-700 text-amber-50 text-sm font-semibold hover:bg-amber-800 transition-colors"
          >
            ⚡ Generate {missing.length} sound{missing.length === 1 ? "" : "s"}
          </button>
        )}
        <button
          onClick={togglePreview}
          className={
            "w-11 h-11 rounded-full flex items-center justify-center shadow transition-colors " +
            (playing ? "bg-amber-700 text-amber-50" : "bg-stone-900 text-amber-50 hover:bg-amber-700")
          }
          title={playing ? "Stop the live preview" : "Audition the stage live (3D, looping)"}
        >
          {playing ? "■" : "▶"}
        </button>
      </div>

      {/* generation cost gate */}
      {gate && (
        <div className="shrink-0 border-b border-amber-200 bg-amber-50 px-5 py-3 flex items-center gap-4">
          <div className="flex-1 text-sm text-amber-900">
            <span className="font-semibold">
              {gate.sounds.length} sound{gate.sounds.length === 1 ? "" : "s"} · ~{Math.round(gate.sounds.reduce((a, s) => a + s.duration, 0))}s of ElevenLabs sound generation
            </span>{" "}
            will be billed{gate.force ? " (fresh takes of existing sounds)" : ""} — everything else on this stage is cached or baked locally, free.
          </div>
          {!elKeyPresent ? (
            <div className="text-sm text-red-700">No ElevenLabs API key — add one in Settings.</div>
          ) : (
            <button onClick={onConfirmGate} className="shrink-0 px-4 py-2 rounded-lg bg-amber-700 text-amber-50 text-sm font-semibold hover:bg-amber-800 transition-colors">
              Roll — generate
            </button>
          )}
          <button onClick={onCancelGate} className="shrink-0 px-3 py-2 rounded-lg border border-stone-300 text-sm text-stone-600 hover:border-red-400 hover:text-red-600 transition-colors">
            Cancel
          </button>
        </div>
      )}

      {/* stage + side panels */}
      <div className="flex-1 min-h-0 flex gap-4 p-4">
        <div className="flex-1 min-w-0 flex items-stretch justify-center">
          <div className="w-full" style={{ maxWidth: `calc((100vh - 360px) * ${doc.room.dimensions.width / doc.room.dimensions.depth})` }}>
            <StagePlane doc={doc} selId={selId} onSelect={setSelId} onPatchPlacement={patchPlacement} onMoveListener={(p) => patchDoc({ listener: p })} />
          </div>
        </div>
        <div className="w-96 shrink-0 overflow-y-auto space-y-4">
          {/* sounds list */}
          <div className="rounded-xl border border-stone-200 bg-white shadow-sm overflow-hidden">
            <div className="flex items-center justify-between px-4 py-3 border-b border-stone-100">
              <div className="text-xs font-semibold uppercase tracking-widest text-stone-500">Sounds</div>
              <button
                onClick={() => setCreateOpen(true)}
                className="text-xs font-semibold text-amber-700 hover:text-amber-800 transition-colors flex items-center gap-1"
              >
                + Create
              </button>
            </div>
            {(doc.sounds || []).length === 0 ? (
              <div className="px-4 py-4 text-sm text-stone-400">
                No sounds yet. Create one above or let the AI design the stage.
              </div>
            ) : (
              (doc.sounds || []).map((s) => {
                const st = statusOf(s);
                const isSel = s.id === selId;
                const pl = mood.placements[s.id];
                return (
                  <div key={s.id} className="border-t border-stone-50 first:border-t-0">
                    {/* row */}
                    <div
                      draggable
                      onDragStart={(e) => { e.dataTransfer.setData("text/soundid", s.id); e.dataTransfer.effectAllowed = "copy"; }}
                      onClick={() => setSelId(isSel ? null : s.id)}
                      className={"flex items-center gap-2.5 px-4 py-2.5 cursor-pointer transition-colors " + (isSel ? "bg-stone-200" : "hover:bg-stone-50")}
                      title={isSel ? "Click to collapse" : "Click to expand · drag to place on timeline"}
                    >
                      <span
                        className={"w-2 h-2 rounded-full shrink-0 " + (st === "done" ? "bg-emerald-500" : st === "working" ? "bg-amber-500 animate-pulse" : st === "failed" ? "bg-red-500" : "bg-stone-300")}
                        title={st === "done" ? "audio ready" : st === "working" ? "generating…" : st === "failed" ? "failed" : "not generated"}
                      />
                      <div className="flex-1 min-w-0">
                        <div className={"text-xs font-medium truncate " + (isSel ? "text-stone-900" : "text-stone-700")}>{s.label}</div>
                        <div className="text-stone-400 truncate" style={{ fontSize: 10 }}>
                          {s.kind === "oneshot" ? "one-shot" : "loop"} · {s.duration}s{pl ? "" : " · unplaced"}
                        </div>
                      </div>
                      <div className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ background: `hsl(${stageHue(doc, s.id)}, 55%, 48%)` }} />
                    </div>

                    {/* expanded detail */}
                    {isSel && (
                      <div className="px-4 pb-4 pt-2 bg-stone-50 space-y-3 border-t border-stone-100">
                        <div className="flex gap-2">
                          <input className={inputCls + " flex-1"} value={s.label} onChange={(e) => patchSound(s.id, { label: e.target.value })} placeholder="label" />
                          <select className={inputCls + " w-28"} value={s.kind} onChange={(e) => patchSound(s.id, { kind: e.target.value })}>
                            <option value="loop">loop</option>
                            <option value="oneshot">one-shot</option>
                          </select>
                        </div>
                        <textarea
                          className={inputCls + " h-14"}
                          value={s.prompt}
                          onChange={(e) => patchSound(s.id, { prompt: e.target.value })}
                          placeholder="sound prompt"
                        />
                        <div className="flex items-center gap-2">
                          <span className="text-xs text-stone-500 shrink-0">length</span>
                          <input
                            type="range" min="1" max="22" step="0.5" value={s.duration}
                            onChange={(e) => patchSound(s.id, { duration: parseFloat(e.target.value) })}
                            className="flex-1 accent-amber-600"
                          />
                          <span className="text-xs font-mono text-stone-600 w-8 text-right">{s.duration}s</span>
                        </div>

                        {!pl ? (
                          <button onClick={() => patchPlacement(s.id, {})} className="w-full px-3 py-1.5 rounded-lg border border-amber-600 text-xs font-semibold text-amber-700 hover:bg-amber-50 transition-colors">
                            Place in "{mood.name}"
                          </button>
                        ) : (
                          <div className="space-y-2">
                            <Slider label="Gain" value={Math.min(1, pl.gain ?? 0.8)} onChange={(v) => patchPlacement(s.id, { gain: v })} />
                            <div className="flex gap-3 flex-wrap">
                              <label className="flex items-center gap-1 text-xs text-stone-500">
                                offset
                                <input type="number" min="0" step="0.5" value={pl.offset || 0}
                                  onChange={(e) => patchPlacement(s.id, { offset: clampNum(parseFloat(e.target.value) || 0, 0, 60) })}
                                  className="w-14 rounded border border-stone-300 px-1.5 py-1 text-xs"
                                /> s
                              </label>
                              {s.kind === "oneshot" && (
                                <label className="flex items-center gap-1 text-xs text-stone-500">
                                  every
                                  <input type="number" min="0" step="0.5" value={pl.every || 0}
                                    onChange={(e) => { const v = parseFloat(e.target.value) || 0; patchPlacement(s.id, { every: v > 0.25 ? clampNum(v, 0.25, 60) : null }); }}
                                    className="w-14 rounded border border-stone-300 px-1.5 py-1 text-xs"
                                  /> s
                                </label>
                              )}
                            </div>
                            <div className="flex gap-2">
                              <button onClick={() => patchPlacement(s.id, { muted: !pl.muted })}
                                className={"px-2.5 py-1 rounded-lg border text-xs font-semibold transition-colors " + (pl.muted ? "border-red-400 text-red-600 bg-red-50" : "border-stone-300 text-stone-600 hover:border-stone-400")}>
                                {pl.muted ? "Unmute" : "Mute"}
                              </button>
                              <button onClick={() => { const pls = { ...mood.placements }; delete pls[s.id]; patchMood(mood.id, { placements: pls }); }}
                                className="px-2.5 py-1 rounded-lg border border-stone-300 text-xs text-stone-600 hover:border-stone-400 transition-colors"
                                title="Remove from this mood only">
                                Unplace
                              </button>
                            </div>
                          </div>
                        )}

                        <div className="flex gap-2 pt-1 border-t border-stone-100">
                          <button
                            onClick={() => s.prompt.trim() && onGenerate([s], true)}
                            disabled={!s.prompt.trim()}
                            className="px-2.5 py-1.5 rounded-lg border border-amber-600 text-xs font-semibold text-amber-700 hover:bg-amber-50 transition-colors disabled:border-stone-200 disabled:text-stone-300"
                          >
                            {st === "done" ? "↻ Regenerate" : "⚡ Generate"}
                          </button>
                          <button onClick={() => removeSound(s.id)} className="ml-auto px-2.5 py-1.5 rounded-lg text-xs text-stone-400 hover:text-red-500 transition-colors">
                            remove
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {/* room */}
          <div className="rounded-xl border border-stone-200 bg-white p-4 shadow-sm">
            <div className="text-xs font-semibold uppercase tracking-widest text-stone-500 mb-3">Room</div>
            <SavedFlash pointer>
              <div className="space-y-2">
                {[
                  ["width", 2, 40],
                  ["depth", 2, 40],
                  ["height", 2, 15],
                ].map(([dim, lo, hi]) => (
                  <div key={dim} className="flex items-center gap-3">
                    <span className="text-xs text-stone-500 w-14 shrink-0">{dim}</span>
                    <input
                      type="range"
                      min={lo}
                      max={hi}
                      step="0.5"
                      value={doc.room.dimensions[dim]}
                      onChange={(e) =>
                        patchDoc({ room: { ...doc.room, dimensions: { ...doc.room.dimensions, [dim]: parseFloat(e.target.value) } } })
                      }
                      className="flex-1 accent-amber-600"
                    />
                    <span className="text-xs font-mono text-stone-600 w-10 text-right">{doc.room.dimensions[dim]}m</span>
                  </div>
                ))}
                <div className="grid grid-cols-2 gap-2 pt-2">
                  {WALLS.map((w) => (
                    <label key={w} className="text-xs text-stone-500">
                      {w === "down" ? "floor" : w === "up" ? "ceiling" : w}
                      <select
                        className={inputCls + " mt-0.5 text-xs"}
                        value={stageMat(doc.room.materials?.[w])}
                        onChange={(e) => patchDoc({ room: { ...doc.room, materials: { ...doc.room.materials, [w]: e.target.value } } })}
                      >
                        {RESONANCE_MATERIALS.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                </div>
              </div>
            </SavedFlash>
          </div>

          {/* acoustics */}
          <div className="rounded-xl border border-stone-200 bg-white p-4 shadow-sm">
            <div className="text-xs font-semibold uppercase tracking-widest text-stone-500 mb-1">Acoustics</div>
            <div className="text-stone-400 mb-3" style={{ fontSize: 10 }}>
              Reverb on top of the room's size & materials. If a space sounds too echoey, pull <span className="font-medium">Reflections</span> down.
            </div>
            <SavedFlash pointer>
              <div className="space-y-2">
                {[
                  ["reverb", "Reverberation", 0, 1, 0.05],
                  ["reflections", "Reflections", 0, 1, 0.05],
                  ["decay", "Decay", 0.2, 2, 0.1],
                ].map(([key, label, lo, hi, step]) => {
                  const ac = stageAcoustics(doc);
                  return (
                    <div key={key} className="flex items-center gap-3">
                      <span className="text-xs text-stone-500 w-24 shrink-0">{label}</span>
                      <input
                        type="range"
                        min={lo}
                        max={hi}
                        step={step}
                        value={ac[key]}
                        onChange={(e) => patchDoc({ acoustics: { ...stageAcoustics(doc), [key]: parseFloat(e.target.value) } })}
                        className="flex-1 accent-amber-600"
                      />
                      <span className="text-xs font-mono text-stone-600 w-12 text-right">
                        {key === "decay" ? ac[key].toFixed(1) + "×" : Math.round(ac[key] * 100) + "%"}
                      </span>
                    </div>
                  );
                })}
              </div>
            </SavedFlash>
          </div>
        </div>
      </div>

      {/* loop lanes */}
      <div className="shrink-0 px-4 pb-2">
        {(doc.sounds || []).length > 0 ? (
          <div style={{ maxHeight: 240, overflowY: "auto" }}>
            <LoopLanes
              doc={doc}
              selId={selId}
              onSelect={setSelId}
              onPatchPlacement={patchPlacement}
              statusOf={statusOf}
              onDropSound={(id, offset) => {
                patchMood(mood.id, {
                  placements: { ...mood.placements, [id]: stageClampPlacement({ offset }, mood.placements[id]) },
                });
                setSelId(id);
              }}
            />
          </div>
        ) : (
          <div className="rounded-xl border border-dashed border-stone-300 bg-white p-6 text-center text-sm text-stone-400">
            No sounds in the bank yet — create one with the button in the Sounds panel, or let the AI design the stage below.
          </div>
        )}
      </div>

      {createOpen && (
        <SoundCreateModal
          elKey={elKey}
          onAdd={addSoundFromModal}
          onClose={() => setCreateOpen(false)}
        />
      )}

      {/* stage director */}
      <div className="shrink-0 border-t border-stone-200 bg-white px-5 py-3">
        <div className="flex gap-2 items-center">
          <input
            className="flex-1 rounded-lg border border-stone-200 bg-white px-3 py-2 text-xs text-stone-700 focus:outline-none focus:ring-1 focus:ring-amber-500"
            placeholder='Stage Director notes… e.g. "move the fire far left", "make the room feel like bare stone", "add distant gulls"'
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && notes.trim() && !aiBusy) {
                onAIAdjust(notes.trim());
                setNotes("");
              }
            }}
          />
          <button
            disabled={aiBusy || !notes.trim()}
            onClick={() => {
              onAIAdjust(notes.trim());
              setNotes("");
            }}
            className={
              "shrink-0 px-4 py-2 rounded-lg text-xs font-semibold transition-colors " +
              (aiBusy || !notes.trim() ? "bg-stone-100 text-stone-300" : "bg-amber-700 text-amber-50 hover:bg-amber-800")
            }
          >
            ✎ Apply notes
          </button>
          <button
            disabled={aiBusy}
            onClick={() => {
              if (doc.sounds.length && !window.confirm("Redesign this soundstage from the location's description? The current bank and moods are replaced (already-generated audio with unchanged prompts stays cached).")) return;
              onAIDesign();
            }}
            className={
              "shrink-0 px-4 py-2 rounded-lg border text-xs font-semibold transition-colors " +
              (aiBusy ? "border-stone-200 text-stone-300" : "border-amber-600 text-amber-700 hover:bg-amber-50")
            }
            title="Design (or redesign) the whole stage from the location's description, ambience prompt and signature sounds"
          >
            ✦ Design from description
          </button>
        </div>
        {aiNote && <div className={"text-xs mt-2 " + (aiBusy ? "text-amber-700 animate-pulse" : "text-stone-500 italic")}>{aiNote}</div>}
      </div>
    </div>
  );
}

/* --------------------------------- The app -------------------------------- */

const VALID_SECTIONS = ["episodes", "library", "world", "cast", "locations", "settings"];
const VALID_EP_VIEWS = ["writing", "script", "playback", "mix"];

function parseNavFromPath(pathname) {
  const parts = pathname.replace(/^\//, "").split("/");
  const s = VALID_SECTIONS.includes(parts[0]) ? parts[0] : "episodes";
  let epSel = "current", epView = "writing";
  let castSel = 0, castView = "dossier";
  let locSel = 0, locView = "overview";
  if (s === "episodes") {
    if (parts[1] === "history" && parts[2] !== undefined) {
      const n = parseInt(parts[2], 10);
      if (!isNaN(n)) epSel = n;
    } else if (VALID_EP_VIEWS.includes(parts[1])) {
      epView = parts[1];
    }
  } else if (s === "cast") {
    const n = parseInt(parts[1], 10);
    if (!isNaN(n)) castSel = n;
    if (parts[2] === "audition") castView = "audition";
  } else if (s === "locations") {
    const n = parseInt(parts[1], 10);
    if (!isNaN(n)) locSel = n;
    if (parts[2] === "soundstage") locView = "soundstage";
  }
  return { section: s, epSel, epView, castSel, castView, locSel, locView };
}

function pathFromNav(section, epSel, epView, castSel, castView, locSel, locView) {
  if (section === "episodes") {
    if (typeof epSel === "number") return `/episodes/history/${epSel}`;
    if (epView !== "writing") return `/episodes/${epView}`;
    return "/episodes";
  }
  if (section === "cast") {
    if (castView !== "dossier") return `/cast/${castSel}/${castView}`;
    return `/cast/${castSel}`;
  }
  if (section === "locations") {
    if (locView !== "overview") return `/locations/${locSel}/${locView}`;
    return `/locations/${locSel}`;
  }
  return `/${section}`;
}

export default function TheStudio() {
  // Navigation: primary section → (for collections) selected item → tab view.
  // Initialized from the URL on first render; synced back to URL via useEffect below.
  const navigate = useNavigate();
  const _n0 = parseNavFromPath(useLocation().pathname);
  const [section, setSection] = useState(_n0.section);
  const [epSel, setEpSel] = useState(_n0.epSel); // "current" | history index
  const [epView, setEpView] = useState(_n0.epView); // writing | script | playback | mix
  const [locSel, setLocSel] = useState(_n0.locSel);
  const [locView, setLocView] = useState(_n0.locView); // overview | soundstage
  const [castSel, setCastSel] = useState(_n0.castSel);
  const [castView, setCastView] = useState(_n0.castView); // dossier | audition
  const [libSel, setLibSel] = useState(null); // library record id
  const [panelQuery, setPanelQuery] = useState("");

  // Legacy navigation shim — the pipeline code below still navigates by the
  // old single-tab keys.
  function setTab(key) {
    if (key === "studio") {
      setSection("episodes");
      setEpSel("current");
      setEpView("writing");
    } else if (key === "episode") {
      setSection("episodes");
      setEpSel("current");
      setEpView("playback");
    } else if (key === "mixroom") {
      setSection("episodes");
      setEpSel("current");
      setEpView("mix");
    } else {
      setSection(key);
    }
  }

  // Keep the URL address bar in sync so refresh restores the current page.
  const _navPath = pathFromNav(section, epSel, epView, castSel, castView, locSel, locView);
  useEffect(() => { navigate(_navPath, { replace: true }); }, [_navPath]); // eslint-disable-line

  const [world, setWorld] = useState(DEFAULT_WORLD);
  const [cast, setCast] = useState(DEFAULT_CAST);
  const [locations, setLocations] = useState(DEFAULT_LOCATIONS);
  const [settings, setSettings] = useState({
    anthropicKey: ENV_ANTHROPIC_KEY,
    elKey: ENV_EL_KEY,
    openaiKey: ENV_OPENAI_KEY,
    elModel: "eleven_multilingual_v2",
  });
  const [voices, setVoices] = useState([]);
  const [voicesStatus, setVoicesStatus] = useState("");
  const [history, setHistory] = useState([]);

  const [seed, setSeed] = useState("");
  const [generating, setGenerating] = useState(false);
  const [stages, setStages] = useState(STAGE_DEFS.map((s) => ({ ...s, status: "idle", note: "" })));
  const [script, setScript] = useState(null);
  const [directed, setDirected] = useState(null);
  const [manifest, setManifest] = useState(null);
  const [mixed, setMixed] = useState(null);
  const [awaitConfirm, setAwaitConfirm] = useState(null); // {manifest, chars}
  const [assetPlan, setAssetPlan] = useState([]);
  const [episode, setEpisode] = useState(null);
  const [fatalError, setFatalError] = useState("");
  const [failedStage, setFailedStage] = useState(null);

  // Mix Room overrides — kept in a ref too so async pipeline code reads fresh values.
  const [mixEdits, _setMixEdits] = useState({ clips: {} });
  const mixEditsRef = useRef({ clips: {} });
  const [mixDirty, setMixDirty] = useState(false);
  const setMixEdits = (next) => {
    _setMixEdits((prev) => {
      const v = typeof next === "function" ? next(prev) : next;
      mixEditsRef.current = v;
      return v;
    });
    setMixDirty(true);
  };
  const [remixing, setRemixing] = useState(false);
  const [specBusy, setSpecBusy] = useState(false);
  const [specNote, setSpecNote] = useState("");

  // Episode library (IndexedDB locally, Supabase when hosted)
  const [library, setLibrary] = useState([]);
  const [libStatus, setLibStatus] = useState("");

  // Studio state — world/cast/locations/seed/settings/history. Hosted mode
  // syncs one shared Supabase row so the whole team works on the same show;
  // local mode autosaves the same payload to IndexedDB.
  const [syncStatus, setSyncStatus] = useState(remoteEnabled ? "loading shared state…" : "loading saved state…");
  const [stateLoading, setStateLoading] = useState(true);
  const stateLoadedRef = useRef(false);

  // Save-confirmation ticks for the SavedFlash check marks — one per save path.
  const [stateSaveTick, setStateSaveTick] = useState(0);
  const [mixSaveTick, setMixSaveTick] = useState(0);

  useEffect(() => {
    (async () => {
      try {
        const s = await stateLoad();
        if (s) {
          if (s.world) setWorld(migrateWorld(s.world));
          if (s.cast) setCast(s.cast);
          if (s.locations) setLocations(s.locations);
          if (s.history) setHistory(s.history);
          if (typeof s.seed === "string") setSeed(s.seed);
          if (s.settings) setSettings((prev) => ({ ...prev, ...s.settings }));

          // Pre-load stored audio bytes for every location that already has a
          // soundstage, so generation status pips and episode bakes are correct
          // without the user having to open each overlay first.
          const locsWithStage = (s.locations || []).filter(
            (l) => l.soundstage && (l.soundstage.sounds || []).length > 0
          );
          if (locsWithStage.length) {
            const decodeCtx = new (window.AudioContext || window.webkitAudioContext)();
            for (const loc of locsWithStage) {
              try {
                const rec = await stageAudioGet(loc.id);
                for (const [sig, bytes] of Object.entries(rec?.assetBytes || {})) {
                  if (!assetCacheRef.current.has(sig))
                    assetCacheRef.current.set(sig, { bytes, buffer: await decodeCtx.decodeAudioData(bytes.slice(0)) });
                }
              } catch (e) { /* no record yet for this location */ }
            }
            decodeCtx.close().catch(() => {});
            setCacheTick((n) => n + 1);
          }
        }
        setSyncStatus("synced");
      } catch (e) {
        setSyncStatus(`sync failed: ${e.message}`);
      }
      stateLoadedRef.current = true;
      setStateLoading(false);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!stateLoadedRef.current) return;
    const t = setTimeout(async () => {
      try {
        // Local mode never persists the API keys — the Settings hint promises
        // they're held in memory only. Hosted mode shares them via the team row.
        const saved = remoteEnabled ? settings : { elModel: settings.elModel };
        await stateSave({ world, cast, locations, history, seed, settings: saved });
        setSyncStatus("synced");
        setStateSaveTick((n) => n + 1);
      } catch (e) {
        setSyncStatus(`sync failed: ${e.message}`);
      }
    }, 1200);
    return () => clearTimeout(t);
  }, [world, cast, locations, history, settings, seed]);

  // Mix Room autosave — once an episode is in the library, every clip edit
  // (drag nudge, volume/pan, spatial pad, mute) and specialist pacing change
  // is written back to its record. persistedMixRef holds what the store last
  // saw, so loading or hand-saving an episode doesn't trigger a re-upload.
  const persistedMixRef = useRef(null);
  useEffect(() => {
    if (!episode?.savedId || !episode.assetIndex || generating) return;
    const sig = JSON.stringify({ edits: mixEdits, mixed });
    if (sig === persistedMixRef.current) return;
    const t = setTimeout(async () => {
      try {
        const rec = buildEpisodeRecord();
        await storePut(rec);
        persistedMixRef.current = sig;
        setMixSaveTick((n) => n + 1);
        setLibStatus(`Autosaved "${rec.title}"`);
        refreshLibrary();
      } catch (e) {
        setLibStatus(`Autosave failed: ${e.message}`);
      }
    }, 2500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mixEdits, mixed, episode, generating]);

  const cancelRef = useRef(false);
  // Raw bytes + decoded audio from every foley run, keyed by a content hash of
  // what produced the sound — so edits and reflows only regenerate (and
  // re-bill) assets whose text/prompt/voice actually changed.
  const assetCacheRef = useRef(new Map());
  const historyRecordedRef = useRef(false);

  // Location soundstage — overlay + generation/AI plumbing. Stage audio lives
  // in the same content-hash cache as episode assets, so a baked stage loop
  // saved with an episode reloads without touching Resonance again.
  const locationsRef = useRef(locations);
  useEffect(() => {
    locationsRef.current = locations;
  }, [locations]);
  const [stageOpen, setStageOpen] = useState(false);
  const [stageGate, setStageGate] = useState(null); // { sounds, force }
  const [stageGenStatus, setStageGenStatus] = useState({}); // sig -> "working" | "failed"
  const [stageAiBusy, setStageAiBusy] = useState(false);
  const [stageAiNote, setStageAiNote] = useState("");
  const [cacheTick, setCacheTick] = useState(0); // bumped when stage audio lands in the cache
  const stageFetchedRef = useRef(new Set()); // location ids whose audio record was loaded

  // Audition room — voice previews and character portraits.
  const [sidesBusy, setSidesBusy] = useState(false);
  const [auditionNote, setAuditionNote] = useState("");
  const [auditionPlaying, setAuditionPlaying] = useState(null); // voiceId of the take playing now
  const [auditionWorking, setAuditionWorking] = useState(null); // voiceId being generated
  const auditionCacheRef = useRef(new Map()); // content-hash sig -> blob object URL
  const auditionAudioRef = useRef(null);
  const [portraitPromptBusy, setPortraitPromptBusy] = useState(false);
  const [portraitBusy, setPortraitBusy] = useState(false);
  const [portraitNote, setPortraitNote] = useState("");
  const [portraits, setPortraits] = useState({}); // portraitKey -> blob object URL
  const portraitFetchedRef = useRef(new Set()); // portrait keys already fetched from storage

  const patchStage = (key, patch) =>
    setStages((prev) => prev.map((s) => (s.key === key ? { ...s, ...patch } : s)));

  const stageLabel = (k) => STAGE_DEFS.find((d) => d.key === k)?.label || k;

  /* ------------------------ Pipeline: LLM passes ------------------------ */

  const contextPayload = () =>
    JSON.stringify(
      {
        show_title: world.showTitle,
        world_context: world.context,
        characters: cast.map((c) => ({
          id: c.id,
          name: c.name,
          persona: c.persona,
          speech_quirks: c.quirks,
          relationships: c.relationships,
        })),
        locations: locations.map((l) => ({
          id: l.id,
          name: l.name,
          description: l.description,
          ambience_prompt: l.ambience,
          signature_sounds: l.signatureSounds,
        })),
        episode_history: history.map((h, i) => ({ episode: i + 1, title: h.title, summary: h.summary })),
        episode_seed: seed.trim() || null,
        episode_number: history.length + 1,
      },
      null,
      2
    );

  // Opens the cost-confirmation gate before any ElevenLabs spend. Reports how
  // much dialogue is already covered by the content-hash cache from prior takes.
  function openFoleyGate(mf) {
    let newChars = 0;
    const chars = manifestCharCount(mf);
    mf.scenes.forEach((s) =>
      (s.lines || []).forEach((ln) => {
        if (!assetCacheRef.current.has(dialogueSig(cast, ln, settings.elModel))) newChars += (ln.text || "").length;
      })
    );
    historyRecordedRef.current = false;
    const stageScenes = mf.scenes.filter((sc) => locStageReady(locations.find((l) => l.id === sc.location))).length;
    setAwaitConfirm({ manifest: mf, chars, newChars, stageScenes });
    patchStage("foley", {
      status: "confirm",
      note: `${newChars.toLocaleString()} new dialogue characters queued (${(chars - newChars).toLocaleString()} cached) — confirm to roll`,
    });
  }

  async function runPipeline(startKey = "writers", overrides = {}) {
    if (generating) return;
    // Pre-flight: outside claude.ai (local dev or hosted deploy) the key is required.
    if ((IS_LOCAL || remoteEnabled) && !settings.anthropicKey.trim()) {
      setFatalError("Add your Anthropic API key in Settings before generating.");
      setFailedStage(null);
      return;
    }
    cancelRef.current = false;
    setFatalError("");
    setFailedStage(null);
    setAwaitConfirm(null);
    const startIdx = STAGE_ORDER.indexOf(startKey);
    // Reset only the stages being (re)run — completed upstream stages keep their output.
    setStages((prev) =>
      prev.map((s) => (STAGE_ORDER.indexOf(s.key) >= startIdx ? { ...s, status: "idle", note: "" } : s))
    );
    if (startIdx === 0) {
      setScript(null);
      setDirected(null);
      setManifest(null);
      setMixed(null);
      setAssetPlan([]);
      setEpisode(null);
      setMixEdits({ clips: {} });
      setMixDirty(false);
    } else if (startIdx === 1) {
      setDirected(null);
      setManifest(null);
      setMixed(null);
    } else if (startIdx === 2) {
      setManifest(null);
      setMixed(null);
    } else if (startIdx === 3) {
      setMixed(null);
    }
    setGenerating(true);

    let phase = startKey;
    try {
      const anthropicKey = settings.anthropicKey.trim();
      let scriptJson = overrides.script ?? script;
      let directedJson = overrides.directed ?? directed;
      let manifestJson = overrides.manifest ?? manifest;
      let mixedJson = overrides.mixed ?? mixed;

      if (startIdx <= 0) {
        phase = "writers";
        patchStage("writers", { status: "active", note: "Breaking the story…" });
        scriptJson = await callClaudeJSON({
          system: WRITER_SYSTEM,
          user: `Write the next episode.\n\nPRODUCTION CONTEXT:\n${contextPayload()}`,
          validate: validateScript,
          onNote: (n) => patchStage("writers", { note: n }),
          apiKey: anthropicKey,
        });
        if (cancelRef.current) throw new Error("cancelled");
        setScript(scriptJson);
        patchStage("writers", { status: "done", note: `${scriptJson.scenes.length} scenes · ~${wordCount(scriptJson)} words` });
      }

      if (startIdx <= 1) {
        phase = "director";
        patchStage("director", { status: "active", note: "Marking up the script…" });
        directedJson = await callClaudeJSON({
          system: DIRECTOR_SYSTEM,
          user: `Here is the Writers' Room script. Direct it.\n\n${JSON.stringify(scriptJson, null, 2)}`,
          validate: validateDirected,
          onNote: (n) => patchStage("director", { note: n }),
          apiKey: anthropicKey,
        });
        if (cancelRef.current) throw new Error("cancelled");
        setDirected(directedJson);
        patchStage("director", { status: "done", note: "Delivery notes and voice parameters set" });
      }

      if (startIdx <= 2) {
        phase = "producer";
        patchStage("producer", { status: "active", note: "Cutting the episode manifest…" });
        manifestJson = await callClaudeJSON({
          system: PRODUCER_SYSTEM,
          user: `Here is the directed script. Produce the final episode manifest.\n\n${JSON.stringify(directedJson, null, 2)}`,
          validate: validateManifest,
          onNote: (n) => patchStage("producer", { note: n }),
          apiKey: anthropicKey,
        });
        if (cancelRef.current) throw new Error("cancelled");
        setManifest(manifestJson);
        const sfxCount = manifestJson.scenes.reduce((a, s) => a + (s.sfx || []).length, 0);
        patchStage("producer", { status: "done", note: `${manifestJson.scenes.length} scenes · ${sfxCount} sfx cues · ambience beds set` });
      }

      if (startIdx <= 3) {
        phase = "mixer";
        patchStage("mixer", { status: "active", note: "Designing room acoustics & soundbeds…" });
        const locationLibrary = locations.map((l) => ({
          id: l.id,
          name: l.name,
          description: l.description,
          ambience_prompt: l.ambience,
          signature_sounds: l.signatureSounds,
        }));
        mixedJson = await callClaudeJSON({
          system: MIXER_SYSTEM,
          user:
            `LOCATION LIBRARY:\n${JSON.stringify(locationLibrary, null, 2)}\n\n` +
            `EPISODE MANIFEST:\n${JSON.stringify(manifestJson, null, 2)}`,
          validate: validateMixed,
          onNote: (n) => patchStage("mixer", { note: n }),
          apiKey: anthropicKey,
        });
        if (cancelRef.current) throw new Error("cancelled");
        setMixed(mixedJson);
        const bedCount = mixedJson.scenes.reduce((a, s) => a + (s.soundbeds || []).length, 0);
        patchStage("mixer", { status: "done", note: `acoustic profiles set · ${bedCount} extra soundbed layers` });

        // Pause for cost confirmation before touching ElevenLabs. The content-hash
        // asset cache survives — unchanged lines won't be re-billed.
        openFoleyGate(mixedJson);
        return; // generating stays true until the user confirms or cancels
      }

      // Resuming at foley/mix — this manifest's cost was already confirmed.
      await runFoleyAndMix(mixedJson);
    } catch (e) {
      if (e.message !== "cancelled") {
        setFatalError(e.message);
        setFailedStage(phase);
        patchStage(phase, { status: "error", note: e.message });
      }
      setGenerating(false);
    }
  }

  /* --------------------- Pipeline: foley + final mix --------------------- */

  async function runFoleyAndMix(mf) {
    setAwaitConfirm(null);
    const key = settings.elKey.trim();
    const skipped = [];
    let phase = "foley";
    const cache = assetCacheRef.current;

    // Build the asset plan
    const plan = [];
    if (mf.intro_sting?.prompt)
      plan.push({ kind: "sting", key: "intro", label: "Title sting", prompt: mf.intro_sting.prompt, duration: mf.intro_sting.duration_s ?? 4 });
    mf.scenes.forEach((sc, si) => {
      // A location with a soundstage replaces the generated ambience bed with
      // its baked 3D loop — rendered locally, zero ElevenLabs spend.
      const stageLoc = locations.find((l) => l.id === sc.location);
      if (locStageReady(stageLoc)) {
        const stage = stageLoc.soundstage;
        plan.push({
          kind: "ambience",
          key: `amb-${si}`,
          sceneIndex: si,
          label: `Soundstage · ${stageLoc.name} · ${stageMood(stage)?.name || ""}`,
          stage,
          stageLocId: stageLoc.id,
          sig: stageBakeSig(stage),
          duration: stage.loopSeconds,
        });
      } else
        plan.push({ kind: "ambience", key: `amb-${si}`, sceneIndex: si, label: `Ambience · scene ${si + 1}`, prompt: sc.ambience?.prompt || "quiet room tone", duration: 20 });
      (sc.soundbeds || []).forEach((b, bi) =>
        plan.push({ kind: "bed", key: `bed-${si}-${bi}`, sceneIndex: si, bedIndex: bi, label: `Soundbed · ${(b.prompt || "").slice(0, 38)}`, prompt: b.prompt, duration: 20 })
      );
      (sc.sfx || []).forEach((s, i) =>
        plan.push({ kind: "sfx", key: `sfx-${si}-${i}`, sceneIndex: si, sfxIndex: i, label: `SFX · ${(s.prompt || "").slice(0, 38)}`, prompt: s.prompt, duration: s.duration_s ?? 2 })
      );
      (sc.lines || []).forEach((ln, li) =>
        plan.push({ kind: "dialogue", key: `dlg-${si}-${li}`, sceneIndex: si, lineIndex: li, label: `${ln.character} · "${(ln.text || "").slice(0, 30)}…"`, line: ln })
      );
    });
    if (mf.outro_sting?.prompt)
      plan.push({ kind: "sting", key: "outro", label: "Outro sting", prompt: mf.outro_sting.prompt, duration: mf.outro_sting.duration_s ?? 5 });

    for (const p of plan)
      if (!p.sig) p.sig = p.kind === "dialogue" ? dialogueSig(cast, p.line, settings.elModel) : soundSig(p.prompt, p.duration);

    const planState = plan.map((p) => ({ key: p.key, label: p.label, kind: p.kind, status: "pending" }));
    setAssetPlan(planState);
    const setAsset = (k, status) =>
      setAssetPlan((prev) => prev.map((a) => (a.key === k ? { ...a, status } : a)));

    patchStage("foley", { status: "active", note: `0 / ${plan.length} assets` });

    const decodeCtx = new (window.AudioContext || window.webkitAudioContext)();
    const assets = { dialogue: new Map(), ambience: new Map(), beds: new Map(), sfx: new Map(), intro: null, outro: null };
    let doneCount = 0;

    const place = (p, buffer) => {
      if (p.kind === "dialogue") assets.dialogue.set(`${p.sceneIndex}-${p.lineIndex}`, buffer);
      else if (p.kind === "ambience") assets.ambience.set(p.sceneIndex, buffer);
      else if (p.kind === "bed") assets.beds.set(`${p.sceneIndex}-${p.bedIndex}`, buffer);
      else if (p.kind === "sfx") assets.sfx.set(`${p.sceneIndex}-${p.sfxIndex}`, buffer);
      else if (p.key === "intro") assets.intro = buffer;
      else if (p.key === "outro") assets.outro = buffer;
    };

    const tasks = plan.map((p) => async () => {
      if (cancelRef.current) return;
      const cached = cache.get(p.sig);
      if (cached) {
        // Identical content generated on an earlier take — reuse, don't re-bill.
        place(p, cached.buffer);
        setAsset(p.key, "done");
      } else if (p.stage) {
        // Soundstage loop: pull the bank from the soundstage store if needed,
        // bake offline through Resonance, keep the WAV bytes so saved episodes
        // reload without re-baking. No ElevenLabs spend.
        setAsset(p.key, "working");
        try {
          if ((p.stage.sounds || []).some((s) => !cache.get(stageSoundSig(s)))) {
            const rec = await stageAudioGet(p.stageLocId);
            for (const [sig, bytes] of Object.entries(rec?.assetBytes || {}))
              if (!cache.has(sig)) cache.set(sig, { bytes, buffer: await decodeCtx.decodeAudioData(bytes.slice(0)) });
          }
          const rendered = await bakeSoundstageLoop(p.stage, (sig) => cache.get(sig)?.buffer || null);
          if (!rendered) throw new Error("soundstage has no generated audio yet");
          const bytes = await audioBufferToWavBlob(rendered).arrayBuffer();
          cache.set(p.sig, { bytes, buffer: rendered });
          place(p, rendered);
          setAsset(p.key, "done");
        } catch (e) {
          skipped.push(p.label);
          setAsset(p.key, "failed");
        }
      } else {
        setAsset(p.key, "working");
        try {
          let bytes = await audioClipLoad(p.sig);
          if (!bytes) {
            bytes = await withRetry(async () => {
              if (p.kind === "dialogue") {
                const ch = resolveCharacter(cast, p.line.character);
                if (!ch || !ch.voiceId) throw new Error(`no voice mapped for "${p.line.character}"`);
                const vs = { ...ch.settings, ...(p.line.voice_settings || {}) };
                return await ttsBytes(key, ch.voiceId, p.line.text, vs, settings.elModel);
              }
              return await soundBytes(key, p.prompt, p.duration);
            });
            const meta = p.kind === "dialogue"
              ? { type: "tts", text: p.line.text, voiceId: resolveCharacter(cast, p.line.character)?.voiceId, model: settings.elModel }
              : { type: "sfx", prompt: p.prompt, durationSeconds: p.duration };
            audioClipStore(p.sig, bytes, meta).catch(() => {});
          }
          // decodeAudioData detaches its input — decode a copy, keep the raw
          // bytes for the episode library.
          const buffer = await decodeCtx.decodeAudioData(bytes.slice(0));
          cache.set(p.sig, { bytes, buffer });
          place(p, buffer);
          setAsset(p.key, "done");
        } catch (e) {
          skipped.push(p.label);
          setAsset(p.key, "failed");
        }
      }
      doneCount++;
      patchStage("foley", { status: "active", note: `${doneCount} / ${plan.length} assets` });
    });

    try {
      await runPool(tasks, 3);
      decodeCtx.close().catch(() => {});
      if (cancelRef.current) throw new Error("cancelled");
      if (assets.dialogue.size === 0) throw new Error("Every dialogue line failed — check your ElevenLabs key and voice ids.");
      patchStage("foley", { status: "done", note: `${plan.length - skipped.length} / ${plan.length} assets ready${skipped.length ? ` · ${skipped.length} skipped` : ""}` });

      // Final mix
      phase = "mix";
      patchStage("mix", { status: "active", note: "Computing timeline & rendering offline…" });
      const timeline = buildTimeline(mf, assets, mixEditsRef.current);
      const rendered = await renderMix(timeline);
      const wavBlob = audioBufferToWavBlob(rendered);
      patchStage("mix", { status: "done", note: `${fmtTime(rendered.duration)} rendered · ${(wavBlob.size / 1048576).toFixed(1)} MB WAV` });

      const ep = {
        manifest: mf,
        mixedManifest: mf,
        buffer: rendered,
        wavBlob,
        lineTimings: timeline.lineTimings,
        sceneMarkers: timeline.sceneMarkers,
        skipped,
        assets,
        assetIndex: plan.map((p) => ({
          key: p.key,
          sig: p.sig,
          kind: p.kind,
          sceneIndex: p.sceneIndex ?? null,
          lineIndex: p.lineIndex ?? null,
          sfxIndex: p.sfxIndex ?? null,
          bedIndex: p.bedIndex ?? null,
          label: p.label,
        })),
      };
      setEpisode(ep);
      setMixDirty(false);
      setTab("episode");

      // Continuity: cheap summary call for the writers' room next time.
      // Guarded so a "retry skipped & remix" of the same manifest doesn't
      // append a duplicate history entry.
      if (!historyRecordedRef.current) {
        historyRecordedRef.current = true;
        try {
          const condensed = mf.scenes
            .map((s, i) => `Scene ${i + 1} (${s.location}): ` + s.lines.map((l) => `${l.character}: ${l.text}`).join(" / "))
            .join("\n");
          const summary = await callClaude({
            model: "claude-haiku-4-5",
            adaptive: false,
            maxTokens: 600,
            system: "You summarize fictional podcast episodes for a writers' room continuity file. Respond with 3-4 plain sentences, no preamble.",
            user: `Title: ${mf.title}\nLogline: ${mf.logline}\n\n${condensed}`,
            apiKey: settings.anthropicKey.trim(),
          });
          setHistory((h) => [...h, { title: mf.title, logline: mf.logline, summary: summary.trim() }]);
        } catch (e) {
          setHistory((h) => [...h, { title: mf.title, logline: mf.logline, summary: mf.logline }]);
        }
      }
    } catch (e) {
      if (e.message !== "cancelled") {
        setFatalError(e.message);
        setFailedStage(phase);
        setStages((prev) => prev.map((s) => (s.status === "active" ? { ...s, status: "error", note: e.message } : s)));
      }
    } finally {
      setGenerating(false);
    }
  }

  /* --------------------------- Location soundstage -------------------------- */

  const resolveStageBuffer = (sig) => assetCacheRef.current.get(sig)?.buffer || null;

  // Immediately cache a newly-created sound (bytes + decoded buffer) so it
  // shows as "done" in the stage without triggering a separate generation pass.
  async function cacheStageAudio(sig, bytes) {
    try {
      const decodeCtx = new (window.AudioContext || window.webkitAudioContext)();
      const buffer = await decodeCtx.decodeAudioData(bytes.slice(0));
      decodeCtx.close().catch(() => {});
      assetCacheRef.current.set(sig, { bytes, buffer });
      setCacheTick((n) => n + 1);
    } catch (e) {
      // bytes invalid — don't crash, just won't be cached
    }
  }

  // A location's stage is usable as a scene's ambience bed once it has at
  // least one sound placed in the selected mood.
  const locStageReady = (loc) => {
    const st = loc?.soundstage;
    return !!(st && (st.sounds || []).length && Object.keys(stageMood(st)?.placements || {}).length);
  };

  // Opening the editor lazily pulls the location's generated bank from the
  // soundstage store into the content-hash cache (same dance as loading an
  // episode record).
  async function openSoundstage(loc) {
    if (!stageFetchedRef.current.has(loc.id)) {
      stageFetchedRef.current.add(loc.id);
      try {
        const rec = await stageAudioGet(loc.id);
        if (rec?.assetBytes && Object.keys(rec.assetBytes).length) {
          const ctx = new (window.AudioContext || window.webkitAudioContext)();
          for (const [sig, bytes] of Object.entries(rec.assetBytes)) {
            if (!assetCacheRef.current.has(sig))
              assetCacheRef.current.set(sig, { bytes, buffer: await ctx.decodeAudioData(bytes.slice(0)) });
          }
          ctx.close().catch(() => {});
          setCacheTick((n) => n + 1);
        }
      } catch (e) {
        /* no record yet */
      }
    }
    setStageOpen(true);
  }

  // Write the bytes for every sound currently in the bank — naturally prunes
  // removed sounds. Throws on error so callers can surface it.
  async function persistStageBank(locId, stage) {
    if (!stage) return;
    const assetBytes = {};
    for (const s of stage.sounds || []) {
      const sig = stageSoundSig(s);
      const c = assetCacheRef.current.get(sig);
      if (c?.bytes) assetBytes[sig] = c.bytes;
    }
    await stageAudioPut(locId, { assetBytes });
  }

  // Save studio state immediately with an explicit (known-fresh) locations
  // array, bypassing the 1.2s autosave debounce. Called after AI changes so
  // the schema is on disk before generation begins.
  async function saveStageSchema(newLocations) {
    try {
      const saved = remoteEnabled ? settings : { elModel: settings.elModel };
      await stateSave({ world, cast, locations: newLocations, history, seed, settings: saved });
      setSyncStatus("synced");
      setStateSaveTick((n) => n + 1);
    } catch (e) {
      setSyncStatus(`sync failed: ${e.message}`);
    }
  }

  async function runStageGeneration(locId, sounds, stageForPersist) {
    const key = settings.elKey.trim();
    if (!key) return;
    setStageGenStatus((m) => ({ ...m, ...Object.fromEntries(sounds.map((s) => [stageSoundSig(s), "working"])) }));
    const decodeCtx = new (window.AudioContext || window.webkitAudioContext)();
    const tasks = sounds.map((s) => async () => {
      const sig = stageSoundSig(s);
      try {
        let bytes = await audioClipLoad(sig);
        if (!bytes) {
          bytes = await withRetry(() => soundBytes(key, s.prompt, s.duration));
          audioClipStore(sig, bytes, { type: "sfx", prompt: s.prompt, durationSeconds: s.duration }).catch(() => {});
        }
        const buffer = await decodeCtx.decodeAudioData(bytes.slice(0));
        assetCacheRef.current.set(sig, { bytes, buffer });
        setStageGenStatus((m) => {
          const n = { ...m };
          delete n[sig];
          return n;
        });
        setCacheTick((n) => n + 1);
      } catch (e) {
        setStageGenStatus((m) => ({ ...m, [sig]: "failed" }));
      }
    });
    await runPool(tasks, 3);
    decodeCtx.close().catch(() => {});
    // Use the stage doc passed by the caller (known-fresh at call time) so we
    // persist the full bank including any sounds added by the Director that
    // setLocations may not have flushed to locationsRef yet.
    const stage = stageForPersist || locationsRef.current.find((x) => x.id === locId)?.soundstage;
    try {
      await persistStageBank(locId, stage);
    } catch (e) {
      setStageAiNote(`Audio saved in memory but failed to persist to storage: ${e.message}`);
    }
  }

  async function confirmStageGate(locId) {
    const gate = stageGate;
    if (!gate) return;
    setStageGate(null);
    // Pass the current stage so persistStageBank uses a fresh doc even if
    // the React effect hasn't synced locationsRef yet.
    const stage = locationsRef.current.find((x) => x.id === locId)?.soundstage;
    await runStageGeneration(locId, gate.sounds, stage);
  }

  async function runStageDesigner(locId) {
    const loc = locationsRef.current.find((x) => x.id === locId);
    if (!loc || stageAiBusy) return;
    setStageAiBusy(true);
    setStageAiNote("The designer is walking the space…");
    try {
      const design = await callClaudeJSON({
        system: SOUNDSTAGE_DESIGNER_SYSTEM,
        user: JSON.stringify(
          {
            name: loc.name,
            description: loc.description,
            ambience_prompt: loc.ambience,
            signature_sounds: loc.signatureSounds,
          },
          null,
          2
        ),
        validate: validateSoundstageDesign,
        onNote: setStageAiNote,
        apiKey: settings.anthropicKey.trim(),
      });
      const doc = applyStageDesign(design);
      const newLocations = locationsRef.current.map((x) => (x.id === locId ? { ...x, soundstage: doc } : x));
      setLocations(newLocations);
      // Save immediately — don't wait for the debounce so the schema is on
      // disk before the user confirms generation.
      await saveStageSchema(newLocations);
      const missing = doc.sounds.filter((s) => !resolveStageBuffer(stageSoundSig(s)));
      setStageGate(missing.length ? { sounds: missing, force: false } : null);
      setStageAiNote(
        `Designed ${doc.sounds.length} sounds across ${doc.moods.length} mood${doc.moods.length === 1 ? "" : "s"}` +
          (missing.length ? " — confirm generation above to hear it." : ".")
      );
    } catch (e) {
      setStageAiNote(`Design failed: ${e.message}`);
    }
    setStageAiBusy(false);
  }

  async function runStageDirector(locId, notes) {
    const loc = locationsRef.current.find((x) => x.id === locId);
    if (!loc?.soundstage || stageAiBusy) return;
    setStageAiBusy(true);
    setStageAiNote("The stage director is listening through the space…");
    try {
      const plan = await callClaudeJSON({
        system: STAGE_DIRECTOR_SYSTEM,
        user: `EDITOR NOTES:\n${notes}\n\nSTAGE SHEET:\n${buildStageSheet(loc.soundstage)}`,
        validate: validateStageAdjust,
        onNote: setStageAiNote,
        apiKey: settings.anthropicKey.trim(),
      });
      const { doc, added } = applyStageAdjust(loc.soundstage, plan);
      const newLocations = locationsRef.current.map((x) => (x.id === locId ? { ...x, soundstage: doc } : x));
      setLocations(newLocations);
      await saveStageSchema(newLocations);
      if (plan.sounds_remove?.length) {
        try {
          await persistStageBank(locId, doc);
        } catch (e) {
          setStageAiNote(`Removed sounds from stage but failed to update storage: ${e.message}`);
        }
      }
      if (added.length) setStageGate({ sounds: added, force: false });
      setStageAiNote(plan.summary || "Stage adjusted.");
    } catch (e) {
      setStageAiNote(`Adjustment failed: ${e.message}`);
    }
    setStageAiBusy(false);
  }

  /* ------------------------- Edit, revise & reflow ------------------------- */

  const STAGE_SYSTEMS = { writers: WRITER_SYSTEM, director: DIRECTOR_SYSTEM, producer: PRODUCER_SYSTEM, mixer: MIXER_SYSTEM };
  const STAGE_VALIDATORS = { writers: validateScript, director: validateDirected, producer: validateManifest, mixer: validateMixed };
  const stageArtifacts = { writers: script, director: directed, producer: manifest, mixer: mixed };

  // Re-run everything downstream of a completed stage, keeping its artifact.
  function reflowFrom(stageKey) {
    if (generating) return;
    if (stageKey === "mixer") {
      if (!mixed) return;
      setFatalError("");
      setFailedStage(null);
      setGenerating(true);
      setStages((prev) => prev.map((s) => (["foley", "mix"].includes(s.key) ? { ...s, status: "idle", note: "" } : s)));
      openFoleyGate(mixed);
    } else {
      runPipeline(STAGE_ORDER[STAGE_ORDER.indexOf(stageKey) + 1]);
    }
  }

  // Send showrunner notes back to a stage: the role revises its own previous
  // output, then the pipeline reflows from the next stage.
  async function reviseAndReflow(stageKey, notes) {
    if (generating) return;
    const artifact = stageArtifacts[stageKey];
    if (!artifact) return;
    setGenerating(true);
    setFatalError("");
    setFailedStage(null);
    patchStage(stageKey, { status: "active", note: "Applying your notes…" });
    try {
      const revised = await callClaudeJSON({
        system:
          STAGE_SYSTEMS[stageKey] +
          `\n\nREVISION MODE: You previously produced the JSON the user provides below, and the showrunner has notes. Apply the notes faithfully, change only what the notes require (plus whatever is needed to keep the piece coherent), and return the COMPLETE revised JSON in the exact same schema.`,
        user:
          `SHOWRUNNER NOTES:\n${notes}\n\n` +
          (stageKey === "writers" ? `PRODUCTION CONTEXT:\n${contextPayload()}\n\n` : "") +
          `YOUR PREVIOUS OUTPUT:\n${JSON.stringify(artifact, null, 2)}`,
        validate: STAGE_VALIDATORS[stageKey],
        onNote: (n) => patchStage(stageKey, { note: n }),
        apiKey: settings.anthropicKey.trim(),
      });
      patchStage(stageKey, { status: "done", note: "revised per your notes" });
      if (stageKey === "writers") {
        setScript(revised);
        setGenerating(false);
        runPipeline("director", { script: revised });
      } else if (stageKey === "director") {
        setDirected(revised);
        setGenerating(false);
        runPipeline("producer", { directed: revised });
      } else if (stageKey === "producer") {
        setManifest(revised);
        setGenerating(false);
        runPipeline("mixer", { manifest: revised });
      } else {
        setMixed(revised);
        setStages((prev) => prev.map((s) => (["foley", "mix"].includes(s.key) ? { ...s, status: "idle", note: "" } : s)));
        openFoleyGate(revised); // generating stays true until confirmed/cancelled
      }
    } catch (e) {
      setFatalError(e.message);
      setFailedStage(stageKey);
      patchStage(stageKey, { status: "error", note: e.message });
      setGenerating(false);
    }
  }

  // Hand-edited JSON committed to a stage: downstream is stale until reflowed.
  function commitManualEdit(stageKey, parsed) {
    const idx = STAGE_ORDER.indexOf(stageKey);
    setStages((prev) =>
      prev.map((s) => (STAGE_ORDER.indexOf(s.key) > idx ? { ...s, status: "idle", note: "" } : s))
    );
    if (stageKey === "writers") {
      setScript(parsed);
      setDirected(null);
      setManifest(null);
      setMixed(null);
    } else if (stageKey === "director") {
      setDirected(parsed);
      setManifest(null);
      setMixed(null);
    } else if (stageKey === "producer") {
      setManifest(parsed);
      setMixed(null);
    } else {
      setMixed(parsed);
    }
    patchStage(stageKey, { status: "done", note: "edited by hand — reflow downstream when ready" });
  }

  /* ----------------------- Mix Room re-render (free) ----------------------- */

  async function rerenderMix(mf) {
    if (!episode?.assets || remixing) return;
    setRemixing(true);
    try {
      const manifest2 = mf || episode.mixedManifest;
      const tl = buildTimeline(manifest2, episode.assets, mixEditsRef.current);
      const rendered = await renderMix(tl);
      setEpisode((ep) => ({
        ...ep,
        manifest: manifest2,
        mixedManifest: manifest2,
        buffer: rendered,
        wavBlob: audioBufferToWavBlob(rendered),
        lineTimings: tl.lineTimings,
        sceneMarkers: tl.sceneMarkers,
      }));
      setMixDirty(false);
    } catch (e) {
      setFatalError(`Remix failed: ${e.message}`);
    }
    setRemixing(false);
  }

  /* --------------------- Mix Specialist (AI mix notes) --------------------- */

  function buildClipSheet() {
    const mf = episode.mixedManifest;
    const tl = buildTimeline(mf, episode.assets, mixEditsRef.current);
    const clips = collectClips(tl, mf);
    const ov = mixEditsRef.current.clips || {};
    const lines = [];
    let lastScene = -1;
    for (const c of clips.sort((a, b) => a.start - b.start)) {
      if (c.sceneIndex != null && c.sceneIndex !== lastScene) {
        lastScene = c.sceneIndex;
        const sc = mf.scenes[c.sceneIndex];
        lines.push(`--- SCENE ${c.sceneIndex + 1} · ${sc.location} · ${sc.acoustics?.space || ""}`);
      }
      let row = `${c.key} | ${c.kind}${c.character ? " " + c.character : ""} | start ${c.start.toFixed(2)}s dur ${c.dur.toFixed(2)}s`;
      if (c.kind === "dialogue") {
        const [, si, li] = c.key.split("-");
        const ln = mf.scenes[+si]?.lines?.[+li];
        row += ` pause_after ${ln?.pause_after_ms ?? 350}ms | "${ln?.text || ""}"`;
        if (ln?.delivery_note) row += ` [note: ${ln.delivery_note}]`;
      } else {
        row += ` | ${c.label}`;
      }
      const o = ov[c.key];
      if (o) row += ` | current: ${Object.entries(o).map(([k, v]) => `${k}=${v}`).join(" ")}`;
      lines.push(row);
    }
    return lines.join("\n");
  }

  async function runMixSpecialist(notes) {
    if (!episode?.assets || specBusy || remixing) return;
    setSpecBusy(true);
    setSpecNote("The specialist is listening through the cut…");
    try {
      const plan = await callClaudeJSON({
        system: MIX_SPECIALIST_SYSTEM,
        user:
          `EDITOR NOTES:\n${notes?.trim() || "(none — apply your full craft: natural pacing, overlaps where earned, stereo staging, level balance)"}\n\n` +
          `CLIP SHEET:\n${buildClipSheet()}`,
        validate: (j) => {
          if (!j || typeof j !== "object") return "not an object";
          if (j.pauses && !Array.isArray(j.pauses)) return "pauses must be an array";
          if (j.clips && typeof j.clips !== "object") return "clips must be an object";
          if (!j.pauses?.length && !Object.keys(j.clips || {}).length) return "no changes returned — include pauses and/or clips";
          return null;
        },
        onNote: (n) => setSpecNote(n),
        apiKey: settings.anthropicKey.trim(),
      });

      // Pause changes re-flow the line layout; they never touch generated audio.
      let mf = episode.mixedManifest;
      if (plan.pauses?.length) {
        mf = JSON.parse(JSON.stringify(mf));
        for (const p of plan.pauses) {
          const ln = mf.scenes?.[p.scene]?.lines?.[p.line];
          if (ln && typeof p.pause_after_ms === "number") ln.pause_after_ms = clampNum(p.pause_after_ms, 60, 2500);
        }
        setMixed(mf);
      }

      const merged = { clips: { ...(mixEditsRef.current.clips || {}) } };
      let applied = 0;
      for (const [k, o] of Object.entries(plan.clips || {})) {
        if (!o || typeof o !== "object") continue;
        const prev = merged.clips[k] || {};
        merged.clips[k] = {
          ...prev,
          ...(o.dt != null && { dt: clampNum(o.dt, -2, 2) }),
          ...(o.gain != null && { gain: clampNum(o.gain, 0, 2) }),
          ...(o.pan != null && { pan: clampNum(o.pan, -1, 1) }),
          ...(o.dist != null && { dist: clampNum(o.dist, 0, 1) }),
          ...(o.muted != null && { muted: !!o.muted }),
        };
        applied++;
      }
      mixEditsRef.current = merged;
      _setMixEdits(merged);

      setSpecNote("Re-rendering the cut…");
      const tl = buildTimeline(mf, episode.assets, merged);
      const rendered = await renderMix(tl);
      setEpisode((ep) => ({
        ...ep,
        manifest: mf,
        mixedManifest: mf,
        buffer: rendered,
        wavBlob: audioBufferToWavBlob(rendered),
        lineTimings: tl.lineTimings,
        sceneMarkers: tl.sceneMarkers,
      }));
      setMixDirty(false);
      setSpecNote(
        `${plan.summary || "Mix updated."} (${plan.pauses?.length || 0} pacing changes · ${applied} clip adjustments)`
      );
    } catch (e) {
      setSpecNote(`Specialist pass failed: ${e.message}`);
    }
    setSpecBusy(false);
  }

  /* ----------------------------- Episode library ---------------------------- */

  async function refreshLibrary() {
    try {
      const all = (await storeAll()) || [];
      setLibrary(
        all
          .map((r) => ({ id: r.id, title: r.title, logline: r.logline, savedAt: r.savedAt, duration: r.duration, sizeMB: r.sizeMB }))
          .sort((a, b) => b.savedAt - a.savedAt)
      );
    } catch (e) {
      setLibStatus(`Library unavailable: ${e.message}`);
    }
  }
  useEffect(() => {
    refreshLibrary();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function buildEpisodeRecord() {
    const cache = assetCacheRef.current;
    const assetBytes = {};
    for (const a of episode.assetIndex || []) {
      const c = cache.get(a.sig);
      if (c?.bytes) assetBytes[a.sig] = c.bytes;
    }
    return {
      id: episode.savedId || `ep-${Date.now().toString(36)}`,
      savedAt: Date.now(),
      title: episode.manifest.title,
      logline: episode.manifest.logline,
      duration: episode.buffer.duration,
      sizeMB: +(Object.values(assetBytes).reduce((a, b) => a + b.byteLength, 0) / 1048576).toFixed(1),
      world,
      cast,
      locations,
      history,
      script,
      directed,
      manifest,
      mixed,
      mixEdits: mixEditsRef.current,
      assetIndex: episode.assetIndex || [],
      assetBytes,
      skipped: episode.skipped || [],
    };
  }

  async function saveEpisodeToLibrary() {
    if (!episode) return;
    if (!episode.assetIndex) {
      setLibStatus("This episode predates the library format — regenerate or reflow it once to save.");
      return;
    }
    setLibStatus("Saving…");
    try {
      const rec = buildEpisodeRecord();
      await storePut(rec);
      persistedMixRef.current = JSON.stringify({ edits: rec.mixEdits, mixed: rec.mixed });
      setMixSaveTick((n) => n + 1);
      setEpisode((ep) => ({ ...ep, savedId: rec.id }));
      setLibStatus(`Saved "${rec.title}" (${rec.sizeMB} MB of audio stems)`);
      refreshLibrary();
    } catch (e) {
      setLibStatus(`Save failed: ${e.message}`);
    }
  }

  async function loadEpisodeRecord(id) {
    setLibStatus("Loading…");
    try {
      const rec = await storeGet(id);
      if (!rec) throw new Error("episode not found");
      setWorld(rec.world);
      setCast(rec.cast);
      setLocations(rec.locations);
      setHistory(rec.history || []);
      setScript(rec.script);
      setDirected(rec.directed);
      setManifest(rec.manifest);
      setMixed(rec.mixed);
      const edits = rec.mixEdits || { clips: {} };
      mixEditsRef.current = edits;
      _setMixEdits(edits);
      persistedMixRef.current = JSON.stringify({ edits, mixed: rec.mixed });

      // Re-decode stems into the content-hash cache, rebuild the asset maps,
      // and re-render the mix (the WAV is never stored — it's reproducible).
      const decodeCtx = new (window.AudioContext || window.webkitAudioContext)();
      const cache = assetCacheRef.current;
      const assets = { dialogue: new Map(), ambience: new Map(), beds: new Map(), sfx: new Map(), intro: null, outro: null };
      for (const a of rec.assetIndex || []) {
        const bytes = rec.assetBytes?.[a.sig];
        if (!bytes) continue;
        let entry = cache.get(a.sig);
        if (!entry) {
          entry = { bytes, buffer: await decodeCtx.decodeAudioData(bytes.slice(0)) };
          cache.set(a.sig, entry);
        }
        if (a.kind === "dialogue") assets.dialogue.set(`${a.sceneIndex}-${a.lineIndex}`, entry.buffer);
        else if (a.kind === "ambience") assets.ambience.set(a.sceneIndex, entry.buffer);
        else if (a.kind === "bed") assets.beds.set(`${a.sceneIndex}-${a.bedIndex}`, entry.buffer);
        else if (a.kind === "sfx") assets.sfx.set(`${a.sceneIndex}-${a.sfxIndex}`, entry.buffer);
        else if (a.key === "intro") assets.intro = entry.buffer;
        else if (a.key === "outro") assets.outro = entry.buffer;
      }
      decodeCtx.close().catch(() => {});

      const tl = buildTimeline(rec.mixed, assets, edits);
      const rendered = await renderMix(tl);
      setEpisode({
        savedId: rec.id,
        manifest: rec.mixed,
        mixedManifest: rec.mixed,
        buffer: rendered,
        wavBlob: audioBufferToWavBlob(rendered),
        lineTimings: tl.lineTimings,
        sceneMarkers: tl.sceneMarkers,
        skipped: rec.skipped || [],
        assets,
        assetIndex: rec.assetIndex || [],
      });
      setMixDirty(false);
      setStages(STAGE_DEFS.map((s) => ({ ...s, status: "done", note: "restored from library" })));
      setFatalError("");
      setFailedStage(null);
      setAssetPlan([]);
      setAwaitConfirm(null);
      setLibStatus("");
      setTab("episode");
    } catch (e) {
      setLibStatus(`Load failed: ${e.message}`);
    }
  }

  async function deleteEpisodeRecord(id) {
    try {
      await storeDelete(id);
      refreshLibrary();
    } catch (e) {
      setLibStatus(`Delete failed: ${e.message}`);
    }
  }

  async function exportEpisodeFile(id) {
    setLibStatus("Exporting…");
    try {
      const rec = await storeGet(id);
      if (!rec) throw new Error("episode not found");
      const out = {
        ...rec,
        assetBytes: Object.fromEntries(Object.entries(rec.assetBytes || {}).map(([k, v]) => [k, bytesToB64(v)])),
        __format: "the-studio-episode",
        __v: 1,
      };
      const blob = new Blob([JSON.stringify(out)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${(rec.title || "episode").replace(/[^a-z0-9]+/gi, "-")}.studio.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      setLibStatus("");
    } catch (e) {
      setLibStatus(`Export failed: ${e.message}`);
    }
  }

  async function importEpisodeFile(file) {
    setLibStatus("Importing…");
    try {
      const j = JSON.parse(await file.text());
      if (j.__format !== "the-studio-episode") throw new Error("not a Studio episode file");
      j.assetBytes = Object.fromEntries(Object.entries(j.assetBytes || {}).map(([k, v]) => [k, b64ToBytes(v)]));
      delete j.__format;
      delete j.__v;
      j.id = j.id || `ep-${Date.now().toString(36)}`;
      await storePut(j);
      setLibStatus(`Imported "${j.title}"`);
      refreshLibrary();
    } catch (e) {
      setLibStatus(`Import failed: ${e.message}`);
    }
  }

  /* ------------------------------ Voice fetch ------------------------------ */

  async function loadVoices() {
    if (!settings.elKey.trim()) {
      setVoicesStatus("Add your ElevenLabs API key first.");
      return;
    }
    setVoicesStatus("Fetching voices…");
    try {
      const v = await fetchVoices(settings.elKey.trim());
      setVoices(v);
      setVoicesStatus(`${v.length} voices loaded.`);
    } catch (e) {
      setVoicesStatus(`Failed: ${e.message}`);
    }
  }

  /* ------------------------------- Audition -------------------------------- */
  // Voice previews read the character's audition sides; portraits are stills
  // shot to the world's look. Both are briefed by Claude from the same payload
  // the Writers' Room sees for this character.

  const charContextPayload = (c) =>
    JSON.stringify(
      {
        show_title: world.showTitle,
        world_context: world.context,
        character: {
          id: c.id,
          name: c.name,
          persona: c.persona,
          speech_quirks: c.quirks,
          relationships: c.relationships,
        },
      },
      null,
      2
    );

  const needsAnthropicKey = () => (IS_LOCAL || remoteEnabled) && !settings.anthropicKey.trim();

  async function writeAuditionSides(idx) {
    const c = cast[idx];
    if (needsAnthropicKey()) {
      setAuditionNote("Add your Anthropic API key in Settings to write sides.");
      return;
    }
    setSidesBusy(true);
    setAuditionNote("The casting director is writing sides…");
    try {
      const j = await callClaudeJSON({
        system: AUDITION_WRITER_SYSTEM,
        user: charContextPayload(c),
        validate: validateAuditionSides,
        maxTokens: 2000,
        apiKey: settings.anthropicKey.trim(),
        onNote: setAuditionNote,
      });
      setCast((cur) => cur.map((x, i) => (i === idx ? { ...x, auditionSides: j.sides.trim() } : x)));
      setAuditionNote("");
    } catch (e) {
      setAuditionNote(`Sides failed: ${e.message}`);
    } finally {
      setSidesBusy(false);
    }
  }

  function stopAudition() {
    if (auditionAudioRef.current) {
      auditionAudioRef.current.pause();
      auditionAudioRef.current = null;
    }
    setAuditionPlaying(null);
  }

  async function auditionVoice(c, voiceId) {
    const text = (c.auditionSides || "").trim();
    if (!text || !voiceId) return;
    const key = settings.elKey.trim();
    if (!key) {
      setAuditionNote("Add your ElevenLabs API key in Settings to audition voices.");
      return;
    }
    stopAudition();
    // Same content-hash discipline as episode assets: a take is only billed
    // once per sides text / voice / settings / model combination.
    const sig = hashKey({ k: "aud", voice: voiceId, model: settings.elModel, text, vs: c.settings });
    try {
      let url = auditionCacheRef.current.get(sig);
      if (!url) {
        setAuditionWorking(voiceId);
        const bytes = await withRetry(() => ttsBytes(key, voiceId, text, c.settings, settings.elModel));
        url = URL.createObjectURL(new Blob([bytes], { type: "audio/mpeg" }));
        auditionCacheRef.current.set(sig, url);
      }
      const audio = new Audio(url);
      auditionAudioRef.current = audio;
      setAuditionPlaying(voiceId);
      audio.onended = () => {
        if (auditionAudioRef.current === audio) {
          auditionAudioRef.current = null;
          setAuditionPlaying(null);
        }
      };
      await audio.play();
      setAuditionNote("");
    } catch (e) {
      setAuditionNote(`Audition failed: ${e.message}`);
      setAuditionPlaying(null);
    } finally {
      setAuditionWorking(null);
    }
  }

  // Cut playback when the user moves to another character or section.
  useEffect(() => {
    stopAudition();
    setAuditionNote("");
    setPortraitNote("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [castSel, section]);

  async function composePortraitPrompt(idx) {
    const c = cast[idx];
    if (needsAnthropicKey()) {
      setPortraitNote("Add your Anthropic API key in Settings to compose the brief.");
      return;
    }
    setPortraitPromptBusy(true);
    setPortraitNote("The stills photographer is composing the brief…");
    try {
      const j = await callClaudeJSON({
        system: PORTRAIT_PROMPT_SYSTEM,
        user: charContextPayload(c),
        validate: validatePortraitPrompt,
        maxTokens: 2000,
        apiKey: settings.anthropicKey.trim(),
        onNote: setPortraitNote,
      });
      setCast((cur) => cur.map((x, i) => (i === idx ? { ...x, portraitPrompt: j.prompt.trim() } : x)));
      setPortraitNote("");
    } catch (e) {
      setPortraitNote(`Brief failed: ${e.message}`);
    } finally {
      setPortraitPromptBusy(false);
    }
  }

  async function generatePortrait(idx) {
    const c = cast[idx];
    const prompt = (c.portraitPrompt || "").trim();
    if (!prompt) return;
    const key = (settings.openaiKey || "").trim();
    if (!key) {
      setPortraitNote("Add your OpenAI API key in Settings to shoot portraits.");
      return;
    }
    setPortraitBusy(true);
    setPortraitNote("Developing the portrait — this can take up to a minute…");
    try {
      const bytes = await imageBytes(key, prompt);
      // portraitKey is minted once and survives renames (the character id is
      // re-slugified from the name, so it can't anchor stored bytes).
      const pk = c.portraitKey || `p-${Date.now().toString(36)}`;
      await portraitPut(pk, bytes);
      const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
      setPortraits((cur) => ({ ...cur, [pk]: url }));
      portraitFetchedRef.current.add(pk);
      setCast((cur) => cur.map((x, i) => (i === idx ? { ...x, portraitKey: pk } : x)));
      setPortraitNote("");
    } catch (e) {
      setPortraitNote(`Portrait failed: ${e.message}`);
    } finally {
      setPortraitBusy(false);
    }
  }

  function removePortrait(idx) {
    const c = cast[idx];
    if (!c.portraitKey) return;
    portraitDelete(c.portraitKey);
    setPortraits((cur) => {
      const next = { ...cur };
      delete next[c.portraitKey];
      return next;
    });
    portraitFetchedRef.current.delete(c.portraitKey);
    setCast((cur) => cur.map((x, i) => (i === idx ? { ...x, portraitKey: null } : x)));
  }

  // Lazy-load a stored portrait the first time its character's Audition tab
  // opens — mirrors the on-demand soundstage audio fetch.
  useEffect(() => {
    if (section !== "cast" || castView !== "audition" || cast.length === 0) return;
    const pk = cast[Math.min(castSel, cast.length - 1)]?.portraitKey;
    if (!pk || portraits[pk] || portraitFetchedRef.current.has(pk)) return;
    portraitFetchedRef.current.add(pk);
    (async () => {
      try {
        const bytes = await portraitGet(pk);
        if (bytes)
          setPortraits((cur) => ({ ...cur, [pk]: URL.createObjectURL(new Blob([bytes], { type: "image/png" })) }));
      } catch (e) {
        setPortraitNote(`Couldn't load the stored portrait: ${e.message}`);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section, castView, castSel, cast]);

  /* ------------------------------ New episode ------------------------------ */

  function startNewEpisode() {
    if (generating) return;
    if (script && !window.confirm("Start a new episode? The current production state will be cleared.")) return;
    setScript(null);
    setDirected(null);
    setManifest(null);
    setMixed(null);
    setEpisode(null);
    setAssetPlan([]);
    setAwaitConfirm(null);
    setFatalError("");
    setFailedStage(null);
    setStages(STAGE_DEFS.map((s) => ({ ...s, status: "idle", note: "" })));
    setMixEdits({ clips: {} });
    setMixDirty(false);
    setSeed("");
    setEpSel("current");
    setEpView("writing");
  }

  /* --------------------------------- Render --------------------------------- */

  const NAV_PRODUCTION = [
    { key: "episodes", label: "Episodes", icon: "♫" },
    { key: "library", label: "Library", icon: "▤" },
  ];
  const NAV_SHOW = [
    { key: "world", label: "World", icon: "✦" },
    { key: "cast", label: "Cast", icon: "☻" },
    { key: "locations", label: "Locations", icon: "⌂" },
  ];
  const COLLECTIONS = ["episodes", "locations", "cast", "library"];

  const estChars = "≈ 8,000–9,500";

  const NavBtn = ({ n }) => (
    <button
      onClick={() => { setSection(n.key); setPanelQuery(""); }}
      className={
        "w-full flex items-center gap-3 px-4 py-2.5 rounded-lg text-sm mb-0.5 transition-colors text-left " +
        (section === n.key ? "bg-stone-200 text-stone-900 font-medium" : "text-stone-600 hover:bg-stone-100")
      }
    >
      <span className={section === n.key ? "text-amber-700" : "text-stone-400"}>{n.icon}</span>
      {n.label}
      {n.key === "episodes" && episode && section !== "episodes" && (
        <span className="ml-auto w-2 h-2 rounded-full bg-amber-600" />
      )}
    </button>
  );

  const NavGroup = ({ label, items }) => (
    <div className="mb-4">
      <div className="px-4 pt-1 pb-1.5 text-xs font-semibold uppercase tracking-widest text-stone-400">
        {label}
      </div>
      {items.map((n) => <NavBtn key={n.key} n={n} />)}
    </div>
  );

  return (
    <SaveTickContext.Provider value={stateSaveTick}>
    <div className="h-screen overflow-hidden bg-stone-50 text-stone-800 flex">
      {/* Primary navigation */}
      <aside className="w-60 shrink-0 border-r border-stone-200 bg-white flex flex-col min-h-0">
        <div className="px-6 pt-4 pb-4 border-b border-stone-100">
          <div className="font-serif text-lg text-stone-900 leading-tight">{world.showTitle || "Untitled Show"}</div>
          <div className="text-xs text-stone-400 ">
            {history.length} episode{history.length === 1 ? "" : "s"}
          </div>
        </div>
        <nav className="p-3 flex-1 overflow-y-auto">
          <NavGroup label="Production" items={NAV_PRODUCTION} />
          <NavGroup label="Show" items={NAV_SHOW} />
        </nav>
        <div className="border-t border-stone-100">
          <div className="p-3">
            <NavBtn n={{ key: "settings", label: "Settings", icon: "⚙" }} />
          </div>
          <div className="px-6 pb-4 text-xs text-stone-400">
            Writers · Director · Producer
            <br />
            powered by Claude &amp; ElevenLabs
            <div className="mt-2 flex items-center justify-between gap-2">
              <span className={syncStatus.startsWith("sync failed") ? "text-red-500" : "text-stone-400"}>
                ⟳ {syncStatus}
              </span>
              {remoteEnabled && (
                <button onClick={signOut} className="text-stone-400 underline hover:text-amber-700">
                  sign out
                </button>
              )}
            </div>
          </div>
        </div>
      </aside>

      {/* Secondary navigation — collection panels */}
      {section === "episodes" &&
        (() => {
          const q = panelQuery.trim().toLowerCase();
          const currentTitle = script?.title || `Episode ${history.length + 1}`;
          const showCurrent = !q || currentTitle.toLowerCase().includes(q);
          const past = history
            .map((h, i) => ({ h, i }))
            .filter(({ h }) => !q || (h.title || "").toLowerCase().includes(q))
            .reverse();
          return (
            <ListPanel
              search={panelQuery}
              onSearch={setPanelQuery}
              searchPlaceholder="Search episodes…"
              action={
                <button onClick={startNewEpisode} disabled={generating} className={createBtnCls}>
                  + Create
                </button>
              }
            >
              <ListGroupLabel>In production</ListGroupLabel>
              {showCurrent && (
                <ListItem
                  active={epSel === "current"}
                  onClick={() => setEpSel("current")}
                  title={currentTitle}
                  subtitle={generating ? "In production…" : script?.logline || "Ready when you are"}
                  meta={episode ? fmtTime(episode.buffer.duration) : null}
                />
              )}
              {past.length > 0 && <ListGroupLabel>In the can</ListGroupLabel>}
              {past.map(({ h, i }) => (
                <ListItem
                  key={i}
                  active={epSel === i}
                  onClick={() => setEpSel(i)}
                  title={h.title}
                  subtitle={h.logline}
                  meta={`Ep ${i + 1}`}
                />
              ))}
              {!showCurrent && past.length === 0 && <ListEmpty>No episodes match.</ListEmpty>}
            </ListPanel>
          );
        })()}
      {section === "locations" && (
        <ListPanel
          search={panelQuery}
          onSearch={setPanelQuery}
          searchPlaceholder="Search locations…"
          action={
            <button
              onClick={() => {
                setLocations([
                  ...locations,
                  { id: `location_${locations.length + 1}`, name: "New Location", description: "", ambience: "", signatureSounds: "" },
                ]);
                setLocSel(locations.length);
                setLocView("overview");
              }}
              className={createBtnCls}
            >
              + Create
            </button>
          }
        >
          {stateLoading && [0, 1].map((i) => (
            <div key={i} className="w-full rounded-lg px-3 py-2.5 mb-1 animate-pulse">
              <div className="h-3 w-3/4 bg-stone-200 rounded mb-1.5" />
              <div className="h-2.5 w-1/2 bg-stone-100 rounded" />
            </div>
          ))}
          {!stateLoading && locations.length === 0 && <ListEmpty>No locations yet — create one.</ListEmpty>}
          {!stateLoading && locations.map((l, i) => {
            const q = panelQuery.trim().toLowerCase();
            if (q && !(l.name || "").toLowerCase().includes(q) && !(l.description || "").toLowerCase().includes(q))
              return null;
            return (
              <ListItem
                key={i}
                active={locSel === i}
                onClick={() => setLocSel(i)}
                title={l.name || "Untitled location"}
                subtitle={l.description}
              />
            );
          })}
        </ListPanel>
      )}
      {section === "cast" && (
        <ListPanel
          search={panelQuery}
          onSearch={setPanelQuery}
          searchPlaceholder="Search cast…"
          action={
            <button
              onClick={() => {
                setCast([
                  ...cast,
                  {
                    id: `character_${cast.length + 1}`,
                    name: "New Character",
                    persona: "",
                    quirks: "",
                    relationships: "",
                    voiceId: "",
                    settings: { stability: 0.5, similarity_boost: 0.8, style: 0.4 },
                  },
                ]);
                setCastSel(cast.length);
              }}
              className={createBtnCls}
            >
              + Create
            </button>
          }
        >
          {stateLoading && [0, 1].map((i) => (
            <div key={i} className="w-full rounded-lg px-3 py-2.5 mb-1 animate-pulse">
              <div className="h-3 w-3/4 bg-stone-200 rounded mb-1.5" />
              <div className="h-2.5 w-1/2 bg-stone-100 rounded" />
            </div>
          ))}
          {!stateLoading && cast.length === 0 && <ListEmpty>No characters yet — create one.</ListEmpty>}
          {!stateLoading && cast.map((c, i) => {
            const q = panelQuery.trim().toLowerCase();
            if (q && !(c.name || "").toLowerCase().includes(q) && !(c.persona || "").toLowerCase().includes(q))
              return null;
            return (
              <ListItem
                key={i}
                active={castSel === i}
                onClick={() => setCastSel(i)}
                title={c.name || "Unnamed character"}
                subtitle={c.persona}
              />
            );
          })}
        </ListPanel>
      )}
      {section === "library" && (
        <ListPanel
          search={panelQuery}
          onSearch={setPanelQuery}
          searchPlaceholder="Search the vault…"
          action={
            <label className={createBtnCls + " cursor-pointer"}>
              ⇪ Import
              <input
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) importEpisodeFile(f);
                  e.target.value = "";
                }}
              />
            </label>
          }
        >
          {library.length === 0 && (
            <ListEmpty>
              Nothing in the vault. Save an episode from playback, or import a{" "}
              <span className="font-mono text-xs">.studio.json</span> file.
            </ListEmpty>
          )}
          {library.map((rec) => {
            const q = panelQuery.trim().toLowerCase();
            if (q && !(rec.title || "").toLowerCase().includes(q)) return null;
            return (
              <ListItem
                key={rec.id}
                active={libSel === rec.id}
                onClick={() => setLibSel(rec.id)}
                title={rec.title}
                subtitle={rec.logline}
                meta={fmtTime(rec.duration || 0)}
              />
            );
          })}
        </ListPanel>
      )}

      {/* Main */}
      <main className="flex-1 min-w-0 overflow-hidden flex flex-col bg-white">
        {/* World is full-bleed: the markdown editor is the only thing in the
            main area, filling 100% width/height with its own internal scroll. */}
        {section === "world" ? (
          stateLoading ? (
            <div className="flex-1 flex items-center justify-center text-stone-300 animate-pulse">Loading…</div>
          ) : (
            <WorldContextEditor
              className="flex-1 min-h-0"
              markdown={world.context}
              onChange={(md) => setWorld({ ...world, context: md })}
            />
          )
        ) : (
        <div className="flex-1 min-h-0 flex flex-col">
          {/* ------------------------------- CAST ------------------------------- */}
          {section === "cast" && (stateLoading || cast.length === 0) && (
            <ScrollPane>
              {stateLoading ? (
                <div className="rounded-xl border border-stone-200 bg-white p-16 text-center text-stone-300 animate-pulse">
                  Loading…
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-stone-300 bg-white p-16 text-center text-stone-400">
                  No characters yet — create one from the list on the left.
                </div>
              )}
            </ScrollPane>
          )}
          {section === "cast" &&
            cast.length > 0 &&
            (() => {
              const idx = Math.min(castSel, cast.length - 1);
              const c = cast[idx];
              const update = (patch) => setCast(cast.map((x, i) => (i === idx ? { ...x, ...patch } : x)));
              const sides = (c.auditionSides || "").trim();
              // Audition roster: the cast voice leads; a hand-pasted voice_id
              // that isn't in the loaded list still gets a row.
              const roster =
                c.voiceId && !voices.some((v) => v.id === c.voiceId)
                  ? [{ id: c.voiceId, name: "Current voice", category: "manual id" }, ...voices]
                  : [...voices].sort((a, b) => (b.id === c.voiceId ? 1 : 0) - (a.id === c.voiceId ? 1 : 0));
              return (
                <Tabs value={castView} onValueChange={setCastView}>
                  <div className="flex justify-center py-6">
                    <TabsList>
                      <TabsTrigger value="dossier">Dossier</TabsTrigger>
                      <TabsTrigger value="audition">Audition</TabsTrigger>
                    </TabsList>
                  </div>
                  <TabsContent value="dossier">
                    <div className="rounded-xl border border-stone-200 bg-white p-6 mb-6 shadow-sm">
                      <div className="flex items-start justify-between mb-4">
                        <div className="flex-1 mr-4">
                          <input
                            className="font-serif text-2xl text-stone-900 w-full bg-transparent border-b border-transparent hover:border-stone-200 focus:border-amber-500 focus:outline-none pb-1"
                            value={c.name}
                            onChange={(e) => update({ name: e.target.value, id: slugify(e.target.value) })}
                          />
                          <div className="text-xs font-mono text-stone-400 mt-1">id: {c.id}</div>
                        </div>
                        <button
                          onClick={() => {
                            if (c.portraitKey) portraitDelete(c.portraitKey);
                            setCast(cast.filter((_, i) => i !== idx));
                            setCastSel(Math.max(0, idx - 1));
                          }}
                          className="text-stone-300 hover:text-red-500 text-sm transition-colors"
                        >
                          remove
                        </button>
                      </div>
                      <Field label="Persona / voice on the page">
                        <textarea className={inputCls + " h-20"} value={c.persona} onChange={(e) => update({ persona: e.target.value })} />
                      </Field>
                      <div className="grid grid-cols-2 gap-4">
                        <Field label="Speech quirks">
                          <textarea className={inputCls + " h-20"} value={c.quirks} onChange={(e) => update({ quirks: e.target.value })} />
                        </Field>
                        <Field label="Relationships">
                          <textarea className={inputCls + " h-20"} value={c.relationships} onChange={(e) => update({ relationships: e.target.value })} />
                        </Field>
                      </div>
                      <Field label="ElevenLabs voice" hint={voices.length === 0 ? "Paste a voice_id, or load your voices in Settings to pick from a list." : undefined}>
                        <div className="flex gap-3">
                          {voices.length > 0 && (
                            <select
                              className={inputCls + " flex-1"}
                              value={voices.some((v) => v.id === c.voiceId) ? c.voiceId : ""}
                              onChange={(e) => e.target.value && update({ voiceId: e.target.value })}
                            >
                              <option value="">— pick a voice —</option>
                              {voices.map((v) => (
                                <option key={v.id} value={v.id}>
                                  {v.name} ({v.category})
                                </option>
                              ))}
                            </select>
                          )}
                          <input
                            className={inputCls + " flex-1 font-mono text-xs"}
                            placeholder="voice_id"
                            value={c.voiceId}
                            onChange={(e) => update({ voiceId: e.target.value })}
                          />
                        </div>
                      </Field>
                      <div className="text-xs font-semibold uppercase tracking-widest text-stone-500 mb-2">Baseline voice settings</div>
                      <div className="space-y-2">
                        <Slider label="Stability" value={c.settings.stability} onChange={(v) => update({ settings: { ...c.settings, stability: v } })} />
                        <Slider label="Similarity" value={c.settings.similarity_boost} onChange={(v) => update({ settings: { ...c.settings, similarity_boost: v } })} />
                        <Slider label="Style" value={c.settings.style} onChange={(v) => update({ settings: { ...c.settings, style: v } })} />
                      </div>
                    </div>
                  </TabsContent>
                  <TabsContent value="audition">
                    {/* ------------------------- Voice audition ------------------------- */}
                    <div className="rounded-xl border border-stone-200 bg-white p-6 mb-6 shadow-sm">
                      <div className="flex items-start justify-between mb-4">
                        <div className="flex-1 mr-4">
                          <div className="font-serif text-xl text-stone-900">Voice audition</div>
                          <div className="text-xs text-stone-400 mt-1">
                            Every voice reads the same sides — in character, in this world — so you can cast by ear.
                          </div>
                        </div>
                        <button
                          onClick={() => writeAuditionSides(idx)}
                          disabled={sidesBusy}
                          className="shrink-0 px-4 py-2 rounded-lg bg-stone-900 text-amber-50 text-sm font-medium hover:bg-amber-700 transition-colors disabled:opacity-50"
                        >
                          {sidesBusy ? "Writing…" : "✦ Write sides"}
                        </button>
                      </div>
                      <Field
                        label="Audition sides"
                        hint={`${sides.length} characters — each new voice's first take is billed at this length; replays are free.`}
                      >
                        <textarea
                          className={inputCls + " h-24"}
                          placeholder="A few in-character lines every auditioning voice will read — write them, or let the casting director."
                          value={c.auditionSides || ""}
                          onChange={(e) => update({ auditionSides: e.target.value })}
                        />
                      </Field>
                      {roster.length === 0 ? (
                        <div className="text-sm text-stone-500 rounded-lg bg-stone-50 p-4">
                          No voices to audition yet —{" "}
                          <button onClick={loadVoices} className="underline font-medium hover:text-amber-700">
                            load your ElevenLabs voices
                          </button>{" "}
                          or paste a voice_id in the Dossier tab. {voicesStatus}
                        </div>
                      ) : (
                        <div className="max-h-80 overflow-y-auto -mx-2 px-2">
                          {roster.map((v) => {
                            const isCast = v.id === c.voiceId;
                            return (
                              <div
                                key={v.id}
                                className={
                                  "flex items-center gap-3 rounded-lg px-3 py-2 mb-1 transition-colors " +
                                  (isCast ? "bg-stone-200" : "hover:bg-stone-100")
                                }
                              >
                                <button
                                  onClick={() => (auditionPlaying === v.id ? stopAudition() : auditionVoice(c, v.id))}
                                  disabled={!sides || (auditionWorking && auditionWorking !== v.id)}
                                  title={sides ? "Hear this voice read the sides" : "Write audition sides first"}
                                  className="shrink-0 w-9 h-9 rounded-full bg-stone-900 text-amber-50 text-xs hover:bg-amber-700 transition-colors disabled:opacity-40"
                                >
                                  {auditionWorking === v.id ? (
                                    <span className="animate-pulse">…</span>
                                  ) : auditionPlaying === v.id ? (
                                    "■"
                                  ) : (
                                    "▶"
                                  )}
                                </button>
                                <div className="flex-1 min-w-0">
                                  <div className="text-sm font-medium text-stone-800 truncate">{v.name}</div>
                                  <div className="text-xs text-stone-400 truncate">
                                    {v.category} · <span className="font-mono">{v.id}</span>
                                  </div>
                                </div>
                                {isCast ? (
                                  <span className="shrink-0 text-xs font-medium text-amber-700">✓ cast in role</span>
                                ) : (
                                  <button
                                    onClick={() => update({ voiceId: v.id })}
                                    className="shrink-0 text-xs text-stone-400 underline hover:text-amber-700 transition-colors"
                                  >
                                    cast in role
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                      {auditionNote && <div className="text-xs text-stone-500 italic mt-3">{auditionNote}</div>}
                    </div>
                    {/* ------------------------ Character portrait ---------------------- */}
                    <div className="rounded-xl border border-stone-200 bg-white p-6 shadow-sm">
                      <div className="flex items-start justify-between mb-4">
                        <div className="flex-1 mr-4">
                          <div className="font-serif text-xl text-stone-900">Portrait</div>
                          <div className="text-xs text-stone-400 mt-1">
                            A photorealistic still of {c.name || "this character"}, shot to match the world's look.
                          </div>
                        </div>
                        <button
                          onClick={() => composePortraitPrompt(idx)}
                          disabled={portraitPromptBusy}
                          className="shrink-0 px-4 py-2 rounded-lg bg-stone-900 text-amber-50 text-sm font-medium hover:bg-amber-700 transition-colors disabled:opacity-50"
                        >
                          {portraitPromptBusy ? "Composing…" : "✦ Compose brief"}
                        </button>
                      </div>
                      <Field label="Photographer's brief" hint="Drawn from the world bible and this dossier — edit before shooting.">
                        <textarea
                          className={inputCls + " h-28"}
                          placeholder="Describe the portrait — or let the stills photographer compose it from the world and dossier."
                          value={c.portraitPrompt || ""}
                          onChange={(e) => update({ portraitPrompt: e.target.value })}
                        />
                      </Field>
                      <div className="flex items-center gap-4">
                        <button
                          onClick={() => generatePortrait(idx)}
                          disabled={portraitBusy || !(c.portraitPrompt || "").trim()}
                          className="px-5 py-2.5 rounded-lg bg-stone-900 text-amber-50 text-sm font-semibold hover:bg-amber-700 transition-colors disabled:opacity-50"
                        >
                          {portraitBusy ? "Shooting…" : c.portraitKey ? "Re-shoot portrait" : "Shoot portrait"}
                        </button>
                        {c.portraitKey && !portraitBusy && (
                          <button onClick={() => removePortrait(idx)} className="text-stone-300 hover:text-red-500 text-sm transition-colors">
                            remove
                          </button>
                        )}
                        {portraitNote && (
                          <span className={"text-xs " + (portraitBusy || portraitPromptBusy ? "text-amber-700 animate-pulse" : "text-stone-500 italic")}>
                            {portraitNote}
                          </span>
                        )}
                      </div>
                      {c.portraitKey &&
                        (portraits[c.portraitKey] ? (
                          <img
                            src={portraits[c.portraitKey]}
                            alt={`Portrait of ${c.name || "character"}`}
                            className="mt-5 w-full rounded-xl border border-stone-200"
                          />
                        ) : (
                          <div className="mt-5 w-full aspect-square rounded-xl border border-stone-200 bg-stone-50 flex items-center justify-center text-sm text-stone-400 animate-pulse">
                            Loading portrait…
                          </div>
                        ))}
                    </div>
                  </TabsContent>
                </Tabs>
              );
            })()}

          {/* ----------------------------- LOCATIONS ---------------------------- */}
          {section === "locations" && (stateLoading || locations.length === 0) && (
            <ScrollPane>
              {stateLoading ? (
                <div className="rounded-xl border border-stone-200 bg-white p-16 text-center text-stone-300 animate-pulse">
                  Loading…
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-stone-300 bg-white p-16 text-center text-stone-400">
                  No locations yet — create one from the list on the left.
                </div>
              )}
            </ScrollPane>
          )}
          {section === "locations" &&
            locations.length > 0 &&
            (() => {
              const idx = Math.min(locSel, locations.length - 1);
              const l = locations[idx];
              const update = (patch) => setLocations(locations.map((x, i) => (i === idx ? { ...x, ...patch } : x)));
              return (
                <Tabs value={locView} onValueChange={setLocView}>
                  <div className="flex justify-center py-6">
                    <TabsList>
                      <TabsTrigger value="overview">Overview</TabsTrigger>
                      <TabsTrigger value="soundstage">Soundstage</TabsTrigger>
                    </TabsList>
                  </div>
                  <TabsContent value="overview">
                    <div className="rounded-xl border border-stone-200 bg-white p-6 shadow-sm">
                      <div className="flex items-start justify-between mb-4">
                        <div className="flex-1 mr-4">
                          <input
                            className="font-serif text-2xl text-stone-900 w-full bg-transparent border-b border-transparent hover:border-stone-200 focus:border-amber-500 focus:outline-none pb-1"
                            value={l.name}
                            onChange={(e) => update({ name: e.target.value, id: slugify(e.target.value) })}
                          />
                          <div className="text-xs font-mono text-stone-400 mt-1">id: {l.id}</div>
                        </div>
                        <button
                          onClick={() => {
                            stageAudioDelete(l.id);
                            setLocations(locations.filter((_, i) => i !== idx));
                            setLocSel(Math.max(0, idx - 1));
                          }}
                          className="text-stone-300 hover:text-red-500 text-sm transition-colors"
                        >
                          remove
                        </button>
                      </div>
                      <Field label="Description">
                        <textarea className={inputCls + " h-20"} value={l.description} onChange={(e) => update({ description: e.target.value })} />
                      </Field>
                    </div>
                  </TabsContent>
                  <TabsContent value="soundstage">
                    <div className="rounded-xl border border-stone-200 bg-white p-6 shadow-sm">
                      <Field label="Ambience prompt" hint="A continuous, loopable background texture — fed to ElevenLabs sound generation.">
                        <textarea className={inputCls + " h-16"} value={l.ambience} onChange={(e) => update({ ambience: e.target.value })} />
                      </Field>
                      <Field label="Signature sounds" hint="The producer draws foley cues from these.">
                        <input className={inputCls} value={l.signatureSounds} onChange={(e) => update({ signatureSounds: e.target.value })} />
                      </Field>
                      <div className="flex items-center justify-between gap-4 pt-4 border-t border-stone-100">
                        <div className="text-sm text-stone-500">
                          {locStageReady(l) ? (
                            <>
                              <span className="font-medium text-stone-700">{l.soundstage.sounds.length} sounds</span> ·{" "}
                              {l.soundstage.moods.length} mood{l.soundstage.moods.length === 1 ? "" : "s"} ·{" "}
                              {l.soundstage.loopSeconds}s loop — scenes set here use this stage as their ambience bed, free.
                            </>
                          ) : (
                            "No soundstage yet — design a standing 3D sound environment so every scene here reuses the same loop."
                          )}
                        </div>
                        <button
                          onClick={() => openSoundstage(l)}
                          className="shrink-0 px-5 py-2.5 rounded-lg bg-stone-900 text-amber-50 text-sm font-semibold hover:bg-amber-700 transition-colors"
                        >
                          Open Soundstage →
                        </button>
                      </div>
                    </div>
                    {stageOpen && (
                      <Soundstage
                        title={l.name || "Untitled location"}
                        doc={ensureSoundstage(l)}
                        onChange={(doc) => {
                          // Use functional setState so concurrent rapid edits
                          // (dragging a dot + slider) don't clobber each other.
                          setLocations((cur) =>
                            cur.map((x) => (x.id === l.id ? { ...x, soundstage: doc } : x))
                          );
                          // Persist audio bank when sounds are removed.
                          const prev = l.soundstage;
                          if (prev && (doc.sounds || []).length < (prev.sounds || []).length) {
                            persistStageBank(l.id, doc).catch((e) =>
                              setStageAiNote(`Failed to update storage after removing sound: ${e.message}`)
                            );
                          }
                        }}
                        resolveBuffer={resolveStageBuffer}
                        cacheTick={cacheTick}
                        genStatus={stageGenStatus}
                        gate={stageGate}
                        onConfirmGate={() => confirmStageGate(l.id)}
                        onCancelGate={() => setStageGate(null)}
                        onGenerate={(sounds, force) => setStageGate({ sounds, force })}
                        onAIDesign={() => runStageDesigner(l.id)}
                        onAIAdjust={(notes) => runStageDirector(l.id, notes)}
                        aiBusy={stageAiBusy}
                        aiNote={stageAiNote}
                        elKey={settings.elKey.trim()}
                        elKeyPresent={!!settings.elKey.trim()}
                        onCacheAudio={cacheStageAudio}
                        onClose={() => {
                          setStageOpen(false);
                          setStageGate(null);
                          setStageAiNote("");
                        }}
                      />
                    )}
                  </TabsContent>
                </Tabs>
              );
            })()}

          {/* ------------------------- EPISODES · IN THE CAN --------------------- */}
          {section === "episodes" && epSel !== "current" && (
            <ScrollPane>
            <div>
              <div className="flex items-start justify-between mb-6">
                <div>
                  <div className="text-xs font-semibold uppercase tracking-widest text-stone-400 mb-1">
                    Episode {(typeof epSel === "number" ? epSel : 0) + 1} · in the can
                  </div>
                  <h2 className="font-serif text-3xl text-stone-900 tracking-tight">{history[epSel]?.title || "Episode"}</h2>
                </div>
                <button
                  onClick={() => {
                    if (!window.confirm(`Remove "${history[epSel]?.title || "this episode"}" from the continuity log?`)) return;
                    setHistory((h) => h.filter((_, i) => i !== epSel));
                    setEpSel("current");
                  }}
                  className="text-stone-300 hover:text-red-500 text-sm transition-colors mt-1"
                >
                  remove
                </button>
              </div>
              {history[epSel] ? (
                <div>
                  <p className="text-stone-500 italic mb-6 -mt-3">{history[epSel].logline}</p>
                  <div className="rounded-xl border border-stone-200 bg-white p-6 shadow-sm">
                    <div className="text-xs font-semibold uppercase tracking-widest text-stone-500 mb-3">
                      Continuity summary
                    </div>
                    <p className="text-sm leading-relaxed text-stone-700">{history[epSel].summary}</p>
                  </div>
                  <div className="text-xs text-stone-400 mt-4">
                    Full audio and stems live in the{" "}
                    <button onClick={() => setSection("library")} className="text-amber-700 underline">
                      Library
                    </button>{" "}
                    if this episode was saved.
                  </div>
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-stone-300 bg-white p-16 text-center text-stone-400">
                  Episode not found.
                </div>
              )}
            </div>
            </ScrollPane>
          )}

          {/* ------------------------ EPISODES · CURRENT ------------------------- */}
          {section === "episodes" && epSel === "current" && (
            <Tabs value={epView} onValueChange={setEpView}>
              <div className="flex justify-center py-6">
                <TabsList>
                  <TabsTrigger value="writing">Writing Room</TabsTrigger>
                  <TabsTrigger value="script" disabled={!script}>
                    Script
                  </TabsTrigger>
                  <TabsTrigger value="playback" disabled={!episode}>
                    Episode
                  </TabsTrigger>
                  <TabsTrigger value="mix" disabled={!episode?.assets}>
                    Mix Room
                  </TabsTrigger>
                </TabsList>
              </div>

              <TabsContent value="writing">
            <div>
              <div className="rounded-xl border border-stone-200 bg-white p-6 shadow-sm mb-8">
                <Field label="Episode seed (optional)" hint="A premise, an image, a complication. Leave blank and the writers' room invents.">
                  <input
                    className={inputCls}
                    placeholder='e.g. "a stranger pays Marla with a key that fits no lock in town"'
                    value={seed}
                    onChange={(e) => setSeed(e.target.value)}
                  />
                </Field>
                <div className="flex items-center gap-5">
                  <button
                    onClick={() => runPipeline("writers")}
                    disabled={generating}
                    className={
                      "px-8 py-4 rounded-xl text-base font-semibold shadow transition-colors " +
                      (generating
                        ? "bg-stone-200 text-stone-400 cursor-not-allowed"
                        : "bg-amber-700 text-amber-50 hover:bg-amber-800")
                    }
                  >
                    {generating ? "In production…" : `● Generate Episode ${history.length + 1}`}
                  </button>
                  <div className="text-xs text-stone-400 leading-relaxed">
                    ~10 min episode · {estChars} ElevenLabs characters of dialogue
                    <br />
                    exact count confirmed before any audio is billed
                  </div>
                  {generating && (
                    <button
                      onClick={() => {
                        cancelRef.current = true;
                        setGenerating(false);
                        setAwaitConfirm(null);
                        setStages((prev) => prev.map((s) => (s.status === "active" || s.status === "confirm" ? { ...s, status: "idle", note: "cancelled" } : s)));
                      }}
                      className="ml-auto text-sm text-stone-400 hover:text-red-500 transition-colors"
                    >
                      cancel
                    </button>
                  )}
                </div>
              </div>

              {fatalError && (
                <div className="mb-6 rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 flex items-center gap-4">
                  <span className="flex-1">
                    Production halted{failedStage ? ` at ${stageLabel(failedStage)}` : ""}: {fatalError}
                  </span>
                  {failedStage && !generating && (
                    <button
                      onClick={() => runPipeline(failedStage === "mix" ? "foley" : failedStage)}
                      className="shrink-0 px-4 py-2 rounded-lg bg-stone-900 text-amber-50 text-sm font-semibold hover:bg-amber-700 transition-colors"
                    >
                      ↻ Retry from {stageLabel(failedStage === "mix" ? "foley" : failedStage)}
                    </button>
                  )}
                </div>
              )}

              {/* Pipeline board */}
              <div className="space-y-4">
                {stages.map((s, i) => (
                  <div
                    key={s.key}
                    className={
                      "rounded-xl border bg-white shadow-sm transition-colors " +
                      (s.status === "active" || s.status === "confirm"
                        ? "border-amber-400"
                        : s.status === "done"
                        ? "border-stone-200"
                        : s.status === "error"
                        ? "border-red-300"
                        : "border-stone-100")
                    }
                  >
                    <div className="flex items-center gap-4 px-5 py-4">
                      <div
                        className={
                          "w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold shrink-0 " +
                          (s.status === "done"
                            ? "bg-stone-900 text-amber-50"
                            : s.status === "active" || s.status === "confirm"
                            ? "bg-amber-600 text-white animate-pulse"
                            : s.status === "error"
                            ? "bg-red-500 text-white"
                            : "bg-stone-100 text-stone-400")
                        }
                      >
                        {s.status === "done" ? "✓" : i + 1}
                      </div>
                      <div className="flex-1">
                        <div className={"font-serif text-lg " + (s.status === "idle" ? "text-stone-400" : "text-stone-900")}>
                          {s.label}
                        </div>
                        <div className="text-xs text-stone-400">{s.note || s.sub}</div>
                      </div>
                      {s.status === "error" && !generating && (
                        <button
                          onClick={() => runPipeline(s.key === "mix" ? "foley" : s.key)}
                          className="shrink-0 px-3 py-1.5 rounded-lg border border-red-300 text-xs font-semibold text-red-700 hover:bg-red-50 transition-colors"
                        >
                          ↻ Retry step
                        </button>
                      )}
                    </div>

                    {/* Stage reveals */}
                    {s.key === "writers" && script && (
                      <div className="border-t border-stone-100 px-5 py-4">
                        <div className="font-serif text-stone-900 mb-1">{script.title}</div>
                        <div className="text-sm italic text-stone-500 mb-3">{script.logline}</div>
                        <div className="space-y-1 max-h-48 overflow-y-auto pr-2">
                          {script.scenes.map((sc, sidx) => (
                            <div key={sidx} className="text-xs text-stone-500">
                              <span className="font-semibold text-amber-700">{sc.id}</span> · {sc.location} ·{" "}
                              {sc.lines.length} lines · budget {sc.word_budget ?? "—"}w
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    {s.key === "director" && directed && (
                      <div className="border-t border-stone-100 px-5 py-4 max-h-56 overflow-y-auto">
                        {directed.scenes.slice(0, 2).map((sc, sidx) => (
                          <div key={sidx} className="mb-3">
                            {sc.lines.slice(0, 3).map((ln, li) => (
                              <div key={li} className="text-xs mb-2">
                                <span className="font-bold uppercase text-stone-500">{ln.character}</span>{" "}
                                <span className="text-stone-700">{renderTaggedText(ln.text)}</span>
                                <div className="italic text-amber-800 pl-4">
                                  ✎ {ln.delivery_note} · stab {ln.voice_settings?.stability} / style {ln.voice_settings?.style}
                                </div>
                              </div>
                            ))}
                          </div>
                        ))}
                        <div className="text-xs text-stone-400">…full notes visible in the episode transcript</div>
                      </div>
                    )}
                    {s.key === "producer" && manifest && s.status !== "idle" && (
                      <div className="border-t border-stone-100 px-5 py-4">
                        <div className="grid grid-cols-2 gap-2">
                          {manifest.scenes.map((sc, sidx) => (
                            <div key={sidx} className="text-xs text-stone-500 rounded-lg bg-stone-50 px-3 py-2">
                              <span className="font-semibold text-amber-700">{sc.id}</span> · {sc.transition_in?.type}
                              <div className="text-stone-400 mt-0.5">amb: {(sc.ambience?.prompt || "").slice(0, 48)}…</div>
                              <div className="text-stone-400">{(sc.sfx || []).length} sfx cues</div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {s.key === "mixer" && mixed && s.status !== "idle" && (
                      <div className="border-t border-stone-100 px-5 py-4">
                        <div className="grid grid-cols-2 gap-2">
                          {mixed.scenes.map((sc, sidx) => (
                            <div key={sidx} className="text-xs text-stone-500 rounded-lg bg-stone-50 px-3 py-2">
                              <span className="font-semibold text-amber-700">{sc.id}</span> · {sc.acoustics?.space || "room acoustics"}
                              <div className="text-stone-400 mt-0.5">
                                reverb {sc.acoustics?.reverb?.decay_s}s · wet {sc.acoustics?.reverb?.wet}
                                {sc.acoustics?.echo ? ` · echo ${sc.acoustics.echo.delay_ms}ms` : ""}
                                {sc.acoustics?.filter ? ` · ${sc.acoustics.filter.type} ${sc.acoustics.filter.frequency}Hz` : ""}
                              </div>
                              <div className="text-stone-400">+{(sc.soundbeds || []).length} soundbed layer(s)</div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Cost confirmation gate */}
                    {s.key === "foley" && awaitConfirm && (
                      <div className="border-t border-amber-200 bg-amber-50 px-5 py-4 rounded-b-xl">
                        <div className="text-sm text-amber-900 mb-3">
                          <span className="font-semibold">{awaitConfirm.chars.toLocaleString()} characters</span> of dialogue
                          total —{" "}
                          <span className="font-semibold">{(awaitConfirm.newChars ?? awaitConfirm.chars).toLocaleString()} new</span>
                          {awaitConfirm.newChars != null && awaitConfirm.newChars < awaitConfirm.chars
                            ? ` (${(awaitConfirm.chars - awaitConfirm.newChars).toLocaleString()} reused from earlier takes, not re-billed)`
                            : ""}{" "}
                          — will be sent to ElevenLabs, plus {awaitConfirm.manifest.scenes.length - (awaitConfirm.stageScenes || 0)} ambience beds,{" "}
                          {awaitConfirm.manifest.scenes.reduce((a, x) => a + (x.soundbeds || []).length, 0)} soundbed layers,{" "}
                          {awaitConfirm.manifest.scenes.reduce((a, x) => a + (x.sfx || []).length, 0)} sfx and 2 stings via
                          sound generation (cached ones also reused).
                          {(awaitConfirm.stageScenes || 0) > 0 && (
                            <>
                              {" "}
                              {awaitConfirm.stageScenes} scene{awaitConfirm.stageScenes === 1 ? " uses" : "s use"} a location
                              soundstage — its loop is baked locally from the existing sound bank, free.
                            </>
                          )}
                        </div>
                        {!settings.elKey.trim() ? (
                          <div className="text-sm text-red-700">
                            No ElevenLabs API key — add one in <button onClick={() => setTab("settings")} className="underline font-medium">Settings</button> to continue.
                          </div>
                        ) : (
                          <div className="flex gap-3">
                            <button
                              onClick={() => runFoleyAndMix(awaitConfirm.manifest)}
                              className="px-5 py-2 rounded-lg bg-amber-700 text-amber-50 text-sm font-semibold hover:bg-amber-800 transition-colors"
                            >
                              Roll tape — generate audio
                            </button>
                            <button
                              onClick={() => {
                                setAwaitConfirm(null);
                                setGenerating(false);
                                patchStage("foley", { status: "idle", note: "declined" });
                              }}
                              className="px-5 py-2 rounded-lg border border-stone-300 text-sm text-stone-600 hover:border-red-400 hover:text-red-600 transition-colors"
                            >
                              Cancel
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Foley asset grid */}
                    {s.key === "foley" && assetPlan.length > 0 && (
                      <div className="border-t border-stone-100 px-5 py-4 max-h-56 overflow-y-auto">
                        <div className="grid grid-cols-2 gap-1.5">
                          {assetPlan.map((a) => (
                            <div key={a.key} className="flex items-center gap-2 text-xs">
                              <span
                                className={
                                  "w-2 h-2 rounded-full shrink-0 " +
                                  (a.status === "done"
                                    ? "bg-emerald-500"
                                    : a.status === "working"
                                    ? "bg-amber-500 animate-pulse"
                                    : a.status === "failed"
                                    ? "bg-red-500"
                                    : "bg-stone-200")
                                }
                              />
                              <span className={a.status === "failed" ? "text-red-500 line-through" : "text-stone-500"}>
                                {a.label}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Showrunner notes, manual JSON edit & reflow — on completed LLM stages */}
                    {["writers", "director", "producer", "mixer"].includes(s.key) &&
                      s.status === "done" &&
                      !generating &&
                      stageArtifacts[s.key] && (
                        <StageEditPanel
                          roleLabel={s.label}
                          artifact={stageArtifacts[s.key]}
                          validator={STAGE_VALIDATORS[s.key]}
                          busy={generating}
                          onRevise={(notes) => reviseAndReflow(s.key, notes)}
                          onReflow={() => reflowFrom(s.key)}
                          onCommit={(parsed) => commitManualEdit(s.key, parsed)}
                        />
                      )}
                  </div>
                ))}
              </div>
            </div>
              </TabsContent>

              {/* ------------------------------ SCRIPT ----------------------------- */}
              <TabsContent value="script">
                <ScriptView script={mixed || manifest || directed || script} />
              </TabsContent>

              {/* ----------------------------- PLAYBACK ---------------------------- */}
              <TabsContent value="playback">
                {episode ? (
                  <EpisodeView
                    episode={episode}
                    onSave={saveEpisodeToLibrary}
                    saveNote={libStatus}
                    onRetrySkipped={() => {
                      setEpView("writing");
                      runPipeline("foley");
                    }}
                  />
                ) : (
                  <div className="rounded-xl border border-dashed border-stone-300 bg-white p-16 text-center text-stone-400">
                    Nothing in the can yet.{" "}
                    <button onClick={() => setEpView("writing")} className="text-amber-700 underline">
                      Head to the Writing Room
                    </button>{" "}
                    and generate one.
                  </div>
                )}
              </TabsContent>

              {/* ----------------------------- MIX ROOM ----------------------------- */}
              <TabsContent value="mix">
                {episode?.assets ? (
                  <MixRoom
                    episode={episode}
                    mixEdits={mixEdits}
                    setMixEdits={setMixEdits}
                    onRerender={() => rerenderMix()}
                    remixing={remixing}
                    dirty={mixDirty}
                    onSpecialist={runMixSpecialist}
                    specBusy={specBusy}
                    specNote={specNote}
                  />
                ) : (
                  <div className="rounded-xl border border-dashed border-stone-300 bg-white p-16 text-center text-stone-400">
                    The mix room opens once an episode's audio stems are in hand —{" "}
                    <button onClick={() => setEpView("writing")} className="text-amber-700 underline">
                      generate an episode
                    </button>{" "}
                    or load one from the{" "}
                    <button onClick={() => setSection("library")} className="text-amber-700 underline">
                      library
                    </button>
                    .
                  </div>
                )}
              </TabsContent>
            </Tabs>
          )}

          {/* ------------------------------ LIBRARY ------------------------------ */}
          {section === "library" && (
            <ScrollPane>
            {(() => {
              const rec = library.find((r) => r.id === libSel) || null;
              return (
                <div>
                  <SectionTitle kicker="The vault" title={rec ? rec.title : "Library"} />
                  {libStatus && <div className="text-sm text-stone-500 mb-4">{libStatus}</div>}
                  {!rec ? (
                    <div className="rounded-xl border border-dashed border-stone-300 bg-white p-16 text-center text-stone-400">
                      {library.length === 0 ? (
                        <>
                          Nothing in the vault. Save an episode from playback, or import a{" "}
                          <span className="font-mono text-xs">.studio.json</span> file.
                        </>
                      ) : (
                        "Select an episode from the list on the left."
                      )}
                    </div>
                  ) : (
                    <div className="rounded-xl border border-stone-200 bg-white p-6 shadow-sm">
                      <div className="text-sm text-stone-500 italic mb-2">{rec.logline}</div>
                      <div className="text-xs text-stone-400 mb-5">
                        saved {new Date(rec.savedAt).toLocaleString()} · {fmtTime(rec.duration || 0)} ·{" "}
                        {rec.sizeMB ?? "?"} MB stems
                      </div>
                      <div className="flex gap-3">
                        <button
                          onClick={() => loadEpisodeRecord(rec.id)}
                          className="px-4 py-2 rounded-lg bg-amber-700 text-amber-50 text-sm font-semibold hover:bg-amber-800 transition-colors"
                        >
                          ▶ Load
                        </button>
                        <button
                          onClick={() => exportEpisodeFile(rec.id)}
                          className="px-3 py-2 rounded-lg border border-stone-300 text-xs font-semibold text-stone-600 hover:border-amber-600 hover:text-amber-700 transition-colors"
                        >
                          ↓ Export
                        </button>
                        <button
                          onClick={() => {
                            deleteEpisodeRecord(rec.id);
                            setLibSel(null);
                          }}
                          className="px-3 py-2 rounded-lg border border-stone-300 text-xs font-semibold text-stone-400 hover:border-red-400 hover:text-red-600 transition-colors"
                        >
                          ✕ Delete
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}
            </ScrollPane>
          )}

          {/* ----------------------------- SETTINGS ----------------------------- */}
          {section === "settings" && (
            <ScrollPane>
            <div>
              <SectionTitle kicker="Patch bay" title="Settings" />
              <div className="rounded-xl border border-stone-200 bg-white p-6 shadow-sm mb-6">
                <Field label="Show title" hint="The name of the show — used across the Studio and on every episode.">
                  <input
                    className={inputCls}
                    value={world.showTitle}
                    onChange={(e) => setWorld({ ...world, showTitle: e.target.value })}
                  />
                </Field>
              </div>
              <div className="rounded-xl border border-stone-200 bg-white p-6 shadow-sm">
                <Field
                  label="Anthropic API key"
                  hint={
                    remoteEnabled
                      ? "Shared with everyone on this Studio — synced via the team database."
                      : "Only needed when running outside claude.ai (e.g. the local dev server). Held in memory only — never persisted, never logged."
                  }
                >
                  <input
                    type="password"
                    className={inputCls + " font-mono"}
                    placeholder="sk-ant-…"
                    value={settings.anthropicKey}
                    onChange={(e) => setSettings({ ...settings, anthropicKey: e.target.value })}
                  />
                </Field>
                <Field
                  label="ElevenLabs API key"
                  hint={
                    remoteEnabled
                      ? "Shared with everyone on this Studio — synced via the team database."
                      : "Held in memory only — never persisted, never logged."
                  }
                >
                  <input
                    type="password"
                    className={inputCls + " font-mono"}
                    placeholder="xi-…"
                    value={settings.elKey}
                    onChange={(e) => setSettings({ ...settings, elKey: e.target.value })}
                  />
                </Field>
                <Field
                  label="OpenAI API key"
                  hint={
                    (remoteEnabled
                      ? "Shared with everyone on this Studio — synced via the team database."
                      : "Held in memory only — never persisted, never logged.") +
                    " Used for character portraits in the Audition room."
                  }
                >
                  <input
                    type="password"
                    className={inputCls + " font-mono"}
                    placeholder="sk-…"
                    value={settings.openaiKey || ""}
                    onChange={(e) => setSettings({ ...settings, openaiKey: e.target.value })}
                  />
                </Field>
                <Field label="ElevenLabs TTS model">
                  <select
                    className={inputCls}
                    value={settings.elModel}
                    onChange={(e) => setSettings({ ...settings, elModel: e.target.value })}
                  >
                    {EL_MODELS.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </Field>
                <div className="flex items-center gap-4">
                  <button
                    onClick={loadVoices}
                    className="px-4 py-2 rounded-lg bg-stone-900 text-amber-50 text-sm font-medium hover:bg-amber-700 transition-colors"
                  >
                    Load my voices
                  </button>
                  <span className="text-sm text-stone-500">{voicesStatus}</span>
                </div>
                {voices.length > 0 && (
                  <div className="mt-4 max-h-48 overflow-y-auto rounded-lg bg-stone-50 p-3">
                    {voices.map((v) => (
                      <div key={v.id} className="text-xs text-stone-500 py-0.5">
                        <span className="font-medium text-stone-700">{v.name}</span>{" "}
                        <span className="font-mono text-stone-400">{v.id}</span> · {v.category}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
            </ScrollPane>
          )}
        </div>
        )}
      </main>
    </div>
    </SaveTickContext.Provider>
  );
}
