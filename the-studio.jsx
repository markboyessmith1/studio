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
import { usePodcasts, PodcastSwitcher } from "./src/PodcastsContext.jsx";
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

// One blank line separates merged same-speaker paragraphs in stored text; at TTS
// time it becomes an ElevenLabs pause so the single clip breathes between beats.
const PARA_PAUSE = '<break time="0.4s" />';

// Returns the audio bytes plus ElevenLabs' request-id header — the id lets later
// generations stitch onto this one via previous_request_ids / next_request_ids.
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
  return { bytes: await res.arrayBuffer(), requestId: res.headers.get("request-id") || "" };
}

// Plain spoken text for previous_text / next_text conditioning: no markup, no
// pause tags, single-spaced.
const ttsContext = (text) =>
  (text || "").replace(/<break[^>]*>/gi, " ").replace(/\s+/g, " ").trim();

// previous_text / next_text and request-id stitching are model-dependent.
// `eleven_v3` rejects them with "unsupported_model"; the multilingual, turbo
// and flash families accept them. Default unknown ids to NOT supported so a
// new/experimental model never gets bad requests by accident.
const modelSupportsContinuity = (modelId) => {
  const m = (modelId || "").toLowerCase();
  if (!m) return false;
  if (m.includes("v3")) return false;
  return m.includes("multilingual_v2") || m.includes("turbo") || m.includes("flash");
};

// Returns { bytes, requestId }. opts carries cross-clip continuity:
//   previousText / nextText        — the surrounding lines' spoken text
//   previousRequestIds / nextRequestIds — ids of already-generated neighbours
const ttsBytes = (key, voiceId, text, voiceSettings, modelId, opts = {}) => {
  const continuity = modelSupportsContinuity(modelId);
  const prevIds = continuity ? (opts.previousRequestIds || []).filter(Boolean).slice(-3) : [];
  const nextIds = continuity ? (opts.nextRequestIds || []).filter(Boolean).slice(0, 3) : [];
  const prevText = continuity ? ttsContext(opts.previousText) : "";
  const nextText = continuity ? ttsContext(opts.nextText) : "";
  return elBytes(`${EL_BASE}/text-to-speech/${voiceId}`, key, {
    // Paragraph breaks (merged same-speaker beats) become an ElevenLabs pause.
    text: (text || "").replace(/\n{2,}/g, ` ${PARA_PAUSE} `).replace(/\s*\n\s*/g, " ").trim(),
    model_id: modelId,
    voice_settings: voiceSettings,
    ...(prevText ? { previous_text: prevText } : {}),
    ...(nextText ? { next_text: nextText } : {}),
    ...(prevIds.length ? { previous_request_ids: prevIds } : {}),
    ...(nextIds.length ? { next_request_ids: nextIds } : {}),
  });
};

const soundBytes = async (key, prompt, durationSeconds) =>
  (
    await elBytes(`${EL_BASE}/sound-generation`, key, {
      text: prompt,
      duration_seconds: Math.min(22, Math.max(0.5, durationSeconds)),
    })
  ).bytes;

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

// Exponential backoff: 4 attempts at ~0.6s / 1.5s / 3.5s. A 4xx that isn't 429
// is deterministic (bad request, missing voice, etc.) so we fail fast on those
// to avoid wasting time and bills on requests the server already rejected.
async function withRetry(fn) {
  const delays = [600, 1500, 3500];
  let lastErr;
  for (let i = 0; i <= delays.length; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      const m = /ElevenLabs (\d{3})/.exec(e?.message || "");
      const status = m ? Number(m[1]) : 0;
      if (status >= 400 && status < 500 && status !== 429) throw e;
      if (i === delays.length) throw e;
      await new Promise((r) => setTimeout(r, delays[i] + Math.random() * 200));
    }
  }
  throw lastErr;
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

  // Category sub-mix levels (Voice / SFX / Ambience) and the voice leveler are
  // mastering-wide settings; per-clip overrides layer on top of them.
  const levels = { ...DEFAULT_LEVELS, ...(edits?.levels || {}) };
  const levelerOn = !!edits?.leveler;
  const catOf = (key) =>
    key.startsWith("dlg-") ? "voice" : key.startsWith("sfx-") ? "sfx" : key.startsWith("amb-") || key.startsWith("bed-") ? "ambience" : null;

  // The Mix Room's per-clip overrides (time nudge, gain, pan, distance, mute,
  // EQ) are applied on top of the computed auto-layout. The nudge moves the
  // clip without re-flowing the lines after it.
  const applyOv = (p, key) => {
    p.key = key;
    // Auto-layout pan (e.g. per-speaker stereo placement) is the default; a Mix
    // Room override replaces it only when it explicitly sets a pan value.
    const autoPan = clampNum(p.pan || 0, -1, 1);
    p.pan = autoPan;
    p.eq = null;
    const cat = catOf(key);
    if (cat) p.volume *= clampNum(levels[cat] ?? 1, 0, 2); // category sub-mix
    const o = edits?.clips?.[key];
    if (!o) return p;
    p.start = Math.max(0, p.start + (o.dt || 0));
    const dist = Math.min(1, Math.max(0, o.dist || 0));
    p.volume = o.muted ? 0 : p.volume * (o.gain ?? 1) * (1 - 0.6 * dist);
    p.pan = o.pan != null ? Math.min(1, Math.max(-1, o.pan)) : autoPan;
    p.muted = !!o.muted;
    p.eq = eqIsFlat(o.eq) ? null : o.eq;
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

    // Per-speaker stereo placement: spread the scene's distinct speakers across
    // the field (kept modest so voices stay intelligible) so alternating or
    // overlapping characters are easy to tell apart. Mix Room pan overrides win.
    const speakers = [];
    for (const ln of scene.lines || []) {
      const c = (ln.character || "").trim();
      if (c && !speakers.includes(c)) speakers.push(c);
    }
    const PAN_SPREAD = 0.45;
    const speakerPan = {};
    speakers.forEach((c, i) => {
      speakerPan[c] = speakers.length < 2 ? 0 : -PAN_SPREAD + (2 * PAN_SPREAD * i) / (speakers.length - 1);
    });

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
        // Voice leveler normalizes every line toward a common loudness before
        // the category level and any per-clip gain are applied.
        const baseVol = levelerOn ? levelerGain(dbuf) : 1;
        pl = applyOv({ buffer: dbuf, start, volume: baseVol, sceneIndex: si, pan: speakerPan[(line.character || "").trim()] ?? 0 }, `dlg-${si}-${li}`);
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

/* ------------------------------- Mastering -------------------------------- */

// Category sub-mix levels (multipliers applied per clip kind) and the per-clip
// 3-band EQ used by the Mix Room. Defaults are unity / flat so an untouched
// mix renders exactly as before.
const DEFAULT_LEVELS = { voice: 1, sfx: 1, ambience: 1 };

// Fixed band centres for the per-track EQ. Low/high are shelves, mid is a
// gentle peak — enough to warm up, de-mud or brighten a voice or bed.
const EQ_BANDS = [
  { k: "low", type: "lowshelf", freq: 180 },
  { k: "mid", type: "peaking", freq: 1100, q: 0.9 },
  { k: "high", type: "highshelf", freq: 4200 },
];
const eqIsFlat = (eq) => !eq || (!eq.low && !eq.mid && !eq.high);

// Build a serial biquad chain for a clip's EQ. Returns null (no nodes) when the
// curve is flat so the dry signal passes through untouched.
function makeEqChain(ctx, eq) {
  if (eqIsFlat(eq)) return null;
  let input = null;
  let prev = null;
  for (const b of EQ_BANDS) {
    const db = clampNum(eq[b.k] ?? 0, -15, 15);
    const f = ctx.createBiquadFilter();
    f.type = b.type;
    f.frequency.value = b.freq;
    if (b.q) f.Q.value = b.q;
    f.gain.value = db;
    if (prev) prev.connect(f);
    else input = f;
    prev = f;
  }
  return { input, output: prev };
}

// Voice leveler: target RMS that all dialogue is matched toward when the
// leveler is on (≈ -17 dBFS — a comfortable, consistent spoken level).
const LEVELER_TARGET = 0.14;
const _rmsCache = new WeakMap();
function bufferRms(buf) {
  if (!buf) return LEVELER_TARGET;
  if (_rmsCache.has(buf)) return _rmsCache.get(buf);
  const ch = buf.getChannelData(0);
  const n = ch.length;
  const step = Math.max(1, Math.floor(n / 200000)); // sample long clips for speed
  let sum = 0;
  let cnt = 0;
  for (let i = 0; i < n; i += step) {
    const v = ch[i];
    sum += v * v;
    cnt++;
  }
  const rms = Math.sqrt(sum / Math.max(1, cnt)) || LEVELER_TARGET;
  _rmsCache.set(buf, rms);
  return rms;
}
// Gain that brings a dialogue clip to the leveler target, clamped so quiet
// breaths or hot clips don't get pushed to extremes.
const levelerGain = (buf) => clampNum(LEVELER_TARGET / Math.max(1e-4, bufferRms(buf)), 0.35, 3);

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

  const playOnce = ({ buffer, start, volume, sceneIndex, pan, eq }) => {
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const g = ctx.createGain();
    g.gain.value = volume;
    src.connect(g);
    let tail = g;
    const eqc = makeEqChain(ctx, eq);
    if (eqc) {
      tail.connect(eqc.input);
      tail = eqc.output;
    }
    if (pan) {
      const pn = ctx.createStereoPanner();
      pn.pan.value = clampNum(pan, -1, 1);
      tail.connect(pn);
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
    const eqc = makeEqChain(ctx, a.eq);
    if (eqc) {
      tail.connect(eqc.input);
      tail = eqc.output;
    }
    if (a.pan) {
      const pn = ctx.createStereoPanner();
      pn.pan.value = clampNum(a.pan, -1, 1);
      tail.connect(pn);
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

// Local IndexedDB primitives — used as the offline fallback when no
// Supabase is configured. The hosted/local split lives in the component-level
// wrappers (defined inside TheStudio) which close over the active podcast.
const idbStateGet = () => idbTx("readonly", (s) => s.get(1), DB_STATE_STORE).then((r) => r?.data || null);
const idbStatePut = (data) => idbTx("readwrite", (s) => s.put({ id: 1, data }), DB_STATE_STORE);

const idbStagePut = (locationId, rec) => idbTx("readwrite", (s) => s.put({ id: locationId, assetBytes: rec.assetBytes || {} }), DB_STAGE_STORE);
const idbStageGet = (locationId) => idbTx("readonly", (s) => s.get(locationId), DB_STAGE_STORE).then((r) => r || null);
const idbStageDelete = (locationId) => idbTx("readwrite", (s) => s.delete(locationId), DB_STAGE_STORE);

const idbPortraitPut = (key, bytes) => idbTx("readwrite", (s) => s.put({ id: key, bytes }), DB_PORTRAIT_STORE);
const idbPortraitGet = (key) => idbTx("readonly", (s) => s.get(key), DB_PORTRAIT_STORE).then((r) => r?.bytes || null);
const idbPortraitDelete = (key) => idbTx("readwrite", (s) => s.delete(key), DB_PORTRAIT_STORE);

const idbAudioClipPut = (id, bytes) =>
  idbTx("readwrite", (s) => s.put({ id, bytes }), DB_AUDIO_CLIP_STORE);
const idbAudioClipGet = (id) =>
  idbTx("readonly", (s) => s.get(id), DB_AUDIO_CLIP_STORE).then((r) => r?.bytes || null);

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
  // previous_text / next_text change the rendered audio, so they belong in the
  // cache key — but only when present, so context-free lines keep their old sig.
  // Request-ids are non-deterministic and deliberately excluded.
  const key = { k: "dlg", voice: ch?.voiceId || "?", model, text: line.text, vs };
  if (line.previous_text) key.prev = line.previous_text;
  if (line.next_text) key.next = line.next_text;
  return hashKey(key);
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
  const rendered = await ctx.startRendering();
  // Resonance's ambisonic decode (early reflections + low late-tail gain) leaves the
  // bake far quieter than its source sounds, so soundstage ambience used to arrive
  // almost inaudible on the episode timeline and had to be cranked in the Mix Room.
  // Peak-normalize the loop to a consistent, audible level before it leaves the stage.
  return normalizePeak(rendered, 0.9, 12);
}

// Scale a rendered buffer (in place) so its loudest sample hits targetPeak, capped at
// maxGain so a near-silent loop isn't blown up. Uniform gain keeps the stage's
// internal balance intact.
function normalizePeak(buffer, targetPeak = 0.9, maxGain = 12) {
  if (!buffer) return buffer;
  let peak = 0;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < d.length; i++) {
      const a = Math.abs(d[i]);
      if (a > peak) peak = a;
    }
  }
  if (peak <= 0) return buffer;
  const gain = Math.min(maxGain, targetPeak / peak);
  if (gain <= 1.01) return buffer;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < d.length; i++) d[i] *= gain;
  }
  return buffer;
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
    <div className="">
      <div className="max-w-3xl mx-auto">{children}</div>
    </div>
  );
}

/* ------------------------------- Tabs (shadcn) ----------------------------- */
// Modeled on the shadcn/ui · Radix Tabs API (Tabs / TabsList / TabsTrigger /
// TabsContent, controlled via value/onValueChange, ARIA tab roles) but
// implemented inline — this file must stay dependency-free for the claude.ai
// artifact context.

const TabsContext = React.createContext({ value: null, onValueChange: () => {} });

function Tabs({ value, onValueChange, className = "", pinned = false, children }) {
  return (
    <TabsContext.Provider value={{ value, onValueChange }}>
      {pinned ? (
        // One scroll container that fills the viewport height; the tab bar inside
        // sticks to the top while the active panel scrolls beneath it.
        <div className={"flex-1 min-h-0 overflow-y-auto " + className}>{children}</div>
      ) : (
        // Two-row grid: the tab bar pins to the top (auto) row, the active panel
        // takes the remaining row and scrolls.
        <div className={"flex-1 min-h-0 grid grid-rows-[auto_minmax(0,1fr)] gap-y-10 " + className}>{children}</div>
      )}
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
    <div role="tabpanel" className={"min-h-0 overflow-y-auto pt-5 " + className}>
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
                    <span className="flex-1 text-sm leading-relaxed text-stone-700 whitespace-pre-line">{renderTaggedText(ln.text)}</span>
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
                <span className={"text-sm leading-relaxed whitespace-pre-line " + (isActive ? "text-stone-900" : "text-stone-700")}>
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

// Smooth (Catmull-Rom → cubic bezier) path through a list of {x,y} points.
function smoothPath(pts) {
  if (pts.length < 2) return "";
  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] || pts[i + 1];
    const c1x = p1.x + (p2.x - p0.x) / 6;
    const c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6;
    const c2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)} ${c2x.toFixed(1)} ${c2y.toFixed(1)} ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

// Visual 3-band EQ: drag a band handle up to boost, down to cut. The curve is
// a smooth interpolation through the three band gains — a readable picture of
// the tone shaping, written straight into the clip's `eq` override.
function EqGraph({ eq, onChange }) {
  const W = 320;
  const H = 132;
  const PAD = 12;
  const MAXDB = 12;
  const ref = useRef(null);
  const yOf = (db) => PAD + (1 - (clampNum(db, -MAXDB, MAXDB) + MAXDB) / (2 * MAXDB)) * (H - 2 * PAD);
  const dbAtClientY = (clientY) => {
    const r = ref.current.getBoundingClientRect();
    const t = ((clientY - r.top) / r.height); // 0 top .. 1 bottom in element space
    return clampNum(MAXDB - t * 2 * MAXDB, -MAXDB, MAXDB);
  };
  const drag = (e, k) => {
    e.preventDefault();
    const apply = (ev) => onChange({ [k]: +dbAtClientY(ev.clientY).toFixed(1) });
    apply(e);
    const mv = (ev) => apply(ev);
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  };
  const xOf = (frac) => PAD + frac * (W - 2 * PAD);
  const handles = [
    { k: "low", label: "Low", frac: 0.16 },
    { k: "mid", label: "Mid", frac: 0.5 },
    { k: "high", label: "High", frac: 0.84 },
  ];
  const g = (k) => eq?.[k] || 0;
  const curve = smoothPath([
    { x: xOf(0), y: yOf(g("low")) },
    { x: xOf(0.16), y: yOf(g("low")) },
    { x: xOf(0.5), y: yOf(g("mid")) },
    { x: xOf(0.84), y: yOf(g("high")) },
    { x: xOf(1), y: yOf(g("high")) },
  ]);
  const zero = yOf(0);
  return (
    <div className="w-full max-w-md">
      <svg
        ref={ref}
        viewBox={`0 0 ${W} ${H}`}
        className="w-full select-none rounded-lg border border-stone-200 bg-gradient-to-b from-stone-50 to-white"
        style={{ height: H, touchAction: "none" }}
      >
        {/* gridlines at ±6 dB and 0 */}
        {[MAXDB / 2, 0, -MAXDB / 2].map((db) => (
          <line key={db} x1={PAD} x2={W - PAD} y1={yOf(db)} y2={yOf(db)} stroke="#e7e5e4" strokeWidth="1" />
        ))}
        <line x1={PAD} x2={W - PAD} y1={zero} y2={zero} stroke="#d6d3d1" strokeWidth="1" />
        {/* filled response */}
        <path d={`${curve} L ${W - PAD} ${zero} L ${PAD} ${zero} Z`} fill="rgba(180,131,42,0.12)" />
        <path d={curve} fill="none" stroke="#b45309" strokeWidth="2" />
        {/* band handles */}
        {handles.map((b) => (
          <g key={b.k} onPointerDown={(e) => drag(e, b.k)} className="cursor-ns-resize">
            <line x1={xOf(b.frac)} x2={xOf(b.frac)} y1={PAD} y2={H - PAD} stroke="#e7e5e4" strokeWidth="1" />
            <circle cx={xOf(b.frac)} cy={yOf(g(b.k))} r="11" fill="transparent" />
            <circle cx={xOf(b.frac)} cy={yOf(g(b.k))} r="6" fill="#b45309" stroke="#fff" strokeWidth="2" />
          </g>
        ))}
      </svg>
      <div className="mt-1 flex justify-between px-1">
        {handles.map((b) => (
          <span key={b.k} className="text-center" style={{ fontSize: 10 }}>
            <span className="text-stone-500">{b.label}</span>{" "}
            <span className="font-mono text-stone-700">
              {g(b.k) > 0 ? "+" : ""}
              {g(b.k).toFixed(1)} dB
            </span>
          </span>
        ))}
      </div>
    </div>
  );
}

function MixRoom({ episode, mixEdits, setMixEdits, onRerender, remixing, dirty, onSpecialist, specBusy, specNote, onClose }) {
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

  /* mastering: category sub-mix levels + voice leveler */
  const levels = { ...DEFAULT_LEVELS, ...(mixEdits.levels || {}) };
  const leveler = !!mixEdits.leveler;
  const setLevel = (cat, v) =>
    setMixEdits((prev) => ({ ...prev, levels: { ...DEFAULT_LEVELS, ...(prev.levels || {}), [cat]: v } }));
  const toggleLeveler = () => setMixEdits((prev) => ({ ...prev, leveler: !prev.leveler }));
  const levelsTouched = leveler || Object.values(levels).some((v) => v !== 1);
  const canReset = editCount > 0 || levelsTouched;

  /* selected-clip EQ */
  const selEq = selOv.eq || { low: 0, mid: 0, high: 0 };
  const setEq = (patch) => setOv({ eq: { ...selEq, ...patch } });
  const eqActive = !eqIsFlat(selEq);

  const LEVEL_META = [
    { cat: "voice", label: "Voice", hint: "all dialogue" },
    { cat: "sfx", label: "SFX", hint: "spot effects" },
    { cat: "ambience", label: "Ambience", hint: "beds & room tone" },
  ];

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-stone-50">
      {/* Full-screen soundstage header */}
      <div className="flex shrink-0 items-center gap-4 border-b border-stone-200 bg-white px-5 py-3">
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-widest text-stone-400">Spatial mix</div>
          <div className="font-serif text-xl text-stone-900">Mix Room</div>
        </div>
        <div className="flex-1" />
        <button
          onClick={onClose}
          className="rounded-lg border border-stone-300 px-4 py-2 text-sm font-medium text-stone-600 transition-colors hover:border-stone-400 hover:text-stone-900"
        >
          ✕ Close
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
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
        {remixing ? (
          <span className="text-xs px-2 py-1 rounded-full bg-amber-100 text-amber-800 font-medium animate-pulse">
            ● Rendering…
          </span>
        ) : dirty ? (
          <span className="text-xs px-2 py-1 rounded-full bg-amber-100 text-amber-800 font-medium">
            Updating mix…
          </span>
        ) : (
          <span className="text-xs px-2 py-1 rounded-full bg-stone-100 text-stone-500 font-medium">
            ✓ Mix up to date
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
          onClick={() => setMixEdits({ clips: {}, levels: { ...DEFAULT_LEVELS }, leveler: false })}
          disabled={!canReset}
          className={
            "px-3 py-2 rounded-lg border text-xs font-semibold transition-colors " +
            (!canReset ? "border-stone-200 text-stone-300" : "border-stone-300 text-stone-600 hover:border-red-400 hover:text-red-600")
          }
        >
          Reset all ({editCount})
        </button>
        <button
          onClick={onRerender}
          disabled={remixing}
          title="Edits re-render automatically — use this to force a re-render"
          className={
            "px-3 py-2 rounded-lg border text-xs font-semibold transition-colors " +
            (remixing ? "border-stone-200 text-stone-300" : "border-stone-300 text-stone-600 hover:border-amber-600 hover:text-amber-700")
          }
        >
          ⟳ Re-render
        </button>
      </div>

      {/* mastering — category sub-mix levels + voice leveler */}
      <div className="rounded-xl border border-stone-200 bg-white p-4 shadow-sm mb-4">
        <div className="text-xs font-semibold uppercase tracking-widest text-stone-500 mb-3">
          Levels &amp; Mastering{" "}
          <span className="normal-case font-normal text-stone-400">— balance the stems, then even out every voice</span>
        </div>
        <div className="flex flex-wrap items-stretch gap-6">
          <div className="flex flex-1 flex-wrap gap-5" style={{ minWidth: 280 }}>
            {LEVEL_META.map(({ cat, label, hint }) => (
              <div key={cat} className="flex flex-col gap-1" style={{ minWidth: 130 }}>
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-xs font-medium text-stone-600">{label}</span>
                  <span className="text-xs font-mono text-stone-500">{Math.round(levels[cat] * 100)}%</span>
                </div>
                <input
                  type="range"
                  min="0"
                  max="1.5"
                  step="0.05"
                  value={levels[cat]}
                  onChange={(e) => setLevel(cat, parseFloat(e.target.value))}
                  className="accent-amber-600"
                />
                <span className="text-stone-400" style={{ fontSize: 10 }}>
                  {hint}
                </span>
              </div>
            ))}
          </div>
          <div className="flex items-center border-l border-stone-100 pl-6">
            <button
              onClick={toggleLeveler}
              role="switch"
              aria-checked={leveler}
              className={
                "flex items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors " +
                (leveler ? "border-amber-300 bg-amber-50" : "border-stone-200 bg-white hover:border-stone-300")
              }
            >
              <span
                className={
                  "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors " +
                  (leveler ? "bg-amber-600" : "bg-stone-300")
                }
              >
                <span
                  className={
                    "inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform " +
                    (leveler ? "translate-x-4" : "translate-x-0.5")
                  }
                />
              </span>
              <span>
                <span className="block text-xs font-semibold text-stone-700">Voice leveler</span>
                <span className="block text-stone-400" style={{ fontSize: 10 }}>
                  match every line to one loudness
                </span>
              </span>
            </button>
          </div>
        </div>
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
            Select a clip to position it in space, shape its tone with the per-track EQ, and set its level. Drag clips
            horizontally to nudge their timing — the pipeline keeps the underlying sequence, your edits are layered on top.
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
              {/* per-track EQ */}
              <div className="mt-4">
                <div className="mb-1.5 flex items-center gap-2">
                  <span className="text-xs font-semibold uppercase tracking-widest text-stone-500">EQ</span>
                  {eqActive && (
                    <button
                      onClick={() => setOv({ eq: { low: 0, mid: 0, high: 0 } })}
                      className="text-xs text-stone-400 hover:text-red-600 transition-colors"
                    >
                      reset EQ
                    </button>
                  )}
                </div>
                <EqGraph eq={selEq} onChange={setEq} />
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

const VALID_SECTIONS = ["episodes", "world", "cast", "locations", "settings"];

function parseNavFromPath(pathname) {
  const parts = pathname.replace(/^\//, "").split("/");
  const s = VALID_SECTIONS.includes(parts[0]) ? parts[0] : "episodes";
  let activeEpisodeId = null;
  let castSel = 0, castView = "dossier";
  let locSel = 0, locView = "overview";
  if (s === "episodes") {
    if (parts[1]) activeEpisodeId = decodeURIComponent(parts[1]);
  } else if (s === "cast") {
    const n = parseInt(parts[1], 10);
    if (!isNaN(n)) castSel = n;
    if (parts[2] === "audition") castView = "audition";
  } else if (s === "locations") {
    const n = parseInt(parts[1], 10);
    if (!isNaN(n)) locSel = n;
    if (parts[2] === "soundstage") locView = "soundstage";
  }
  return { section: s, activeEpisodeId, castSel, castView, locSel, locView };
}

function pathFromNav(section, activeEpisodeId, castSel, castView, locSel, locView) {
  if (section === "episodes") {
    return activeEpisodeId ? `/episodes/${encodeURIComponent(activeEpisodeId)}` : "/episodes";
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

/* ===========================================================================
   EPISODE WORKSPACE — document-first redesign
   The episode is a living document the writer owns. Structured blocks are
   inserted with slash commands; AI acts as a collaborator via the Actions menu,
   inserting focused content and editable review blocks rather than generating a
   finished episode from a single prompt.
   ========================================================================= */

const wsUid = () => Math.random().toString(36).slice(2, 9);

// Collision-proof episode id: timestamp + random suffix. A bare Date.now() key
// lets two episodes minted in the same millisecond clobber each other in the store.
const mintEpisodeId = () => `ep-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

const EMPTY_WORKSPACE = { title: "", synopsis: "", blocks: [] };

// Scenes are the top-level container; script, sound design and notes live as
// children inside a scene. Fold any flat/legacy block list into that shape:
// each scene starts a container and absorbs the blocks that follow it.
function nestBlocks(flat) {
  const out = [];
  let current = null;
  for (const b of flat) {
    if (b.type === "scene") {
      current = { ...b, children: Array.isArray(b.children) ? b.children : [] };
      out.push(current);
    } else {
      if (!current) {
        current = newWorkspaceBlock("scene", { name: "" });
        out.push(current);
      }
      current.children.push(b);
    }
  }
  return out;
}

// Normalize whatever is in saved state into a workspace document.
function migrateWorkspace(w) {
  if (!w || typeof w !== "object") return { ...EMPTY_WORKSPACE, blocks: [] };
  return {
    title: typeof w.title === "string" ? w.title : "",
    synopsis: typeof w.synopsis === "string" ? w.synopsis : "",
    blocks: nestBlocks(Array.isArray(w.blocks) ? w.blocks : []),
  };
}

const REVIEW_ROLES = {
  writer: { label: "AI Writer Review", glyph: "✍", accent: "text-violet-700" },
  director: { label: "Director Review", glyph: "✎", accent: "text-amber-700" },
  producer: { label: "Producer Review", glyph: "▰", accent: "text-sky-700" },
  sound: { label: "Sound Designer Review", glyph: "♪", accent: "text-emerald-700" },
};

// Tinted treatment for the supporting block types — faded background, saturated
// label/text in a hue that signals the block's purpose at a glance.
const WS_BLOCK_STYLES = {
  sound: { title: "Sound Design", glyph: "♪", bg: "bg-sky-50", label: "text-sky-600", body: "text-sky-900", ph: "placeholder:text-sky-400/70" },
  director: { title: "Director Notes", glyph: "✎", bg: "bg-emerald-50", label: "text-emerald-600", body: "text-emerald-900", ph: "placeholder:text-emerald-400/70" },
  producer: { title: "Producer Notes", glyph: "▰", bg: "bg-violet-50", label: "text-violet-600", body: "text-violet-900", ph: "placeholder:text-violet-400/70" },
  location: { title: "Location", glyph: "⌂", bg: "bg-amber-50", label: "text-amber-600", body: "text-amber-900", ph: "placeholder:text-amber-500/60" },
};

// Default per-scene dialogue target (~2 min at conversational pace); editable per scene.
const SCENE_TARGET_DEFAULT = 300;

function newWorkspaceBlock(type, extra = {}) {
  const base = { id: wsUid(), type };
  switch (type) {
    case "location":
      return { ...base, locationId: "", mood: "", notes: "", ...extra };
    case "scene":
      return { ...base, name: "", location: "", intent: "", targetWords: SCENE_TARGET_DEFAULT, children: [], ...extra };
    case "script":
      return { ...base, lines: [{ id: wsUid(), character: "", delivery: "", text: "" }], ...extra };
    case "sound":
      return { ...base, text: "", ...extra };
    case "director":
      return { ...base, text: "", ...extra };
    case "producer":
      return { ...base, text: "", ...extra };
    case "review":
      return { ...base, role: extra.role || "director", text: "", ...extra };
    case "generated":
      return { ...base, label: extra.label || "Generated", ...extra };
    case "separator":
      return { ...base, ...extra };
    default:
      return { ...base, text: "", ...extra };
  }
}

// The slash-command / insert palette. Order mirrors the PRD's command list.
const WS_COMMANDS = [
  { type: "scene", label: "Scene", glyph: "❖", hint: "Narrative section" },
  { type: "location", label: "Location", glyph: "⌂", hint: "Physical setting" },
  { type: "script", label: "Script", glyph: "❝", hint: "Dialogue lines" },
  { type: "sound", label: "Sound Design", glyph: "♪", hint: "Foley & ambience" },
  { type: "director", label: "Director Notes", glyph: "✎", hint: "Performance guidance" },
  { type: "producer", label: "Producer Notes", glyph: "▰", hint: "Production constraints" },
  { type: "review", label: "Review", glyph: "★", hint: "Editable critique" },
  { type: "generated", label: "Generated Section", glyph: "✦", hint: "AI content marker" },
  { type: "separator", label: "Separator", glyph: "—", hint: "Divider" },
];

// Blocks the writer can insert INSIDE a scene via the / menu. Reviews, the
// generated-section marker and separators are produced by AI / structure, not
// hand-inserted, so they're kept out of the palette.
const WS_CHILD_COMMANDS = WS_COMMANDS.filter(
  (c) => !["scene", "review", "generated", "separator"].includes(c.type)
);

// Append one non-scene block's text representation to `lines`.
function serializeBlockLines(b, lines, locations = []) {
  switch (b.type) {
    case "location": {
      const loc = locations.find((l) => l.id === b.locationId);
      lines.push("## LOCATION");
      if (loc) lines.push(loc.name);
      if (loc?.description) lines.push(loc.description);
      const mood = loc?.soundstage?.moods?.find((m) => m.id === b.mood);
      if (mood) lines.push(`Mood: ${mood.name}`);
      if (b.notes) lines.push(b.notes);
      break;
    }
    case "script":
      for (const ln of b.lines || []) {
        if (!ln.character && !ln.text) continue;
        const d = ln.delivery ? ` [${ln.delivery}]` : "";
        lines.push(`${(ln.character || "").toUpperCase()}${d}: ${ln.text || ""}`);
      }
      break;
    case "sound":
      lines.push("## SOUND DESIGN");
      if (b.text) lines.push(b.text);
      break;
    case "director":
      lines.push("## DIRECTOR NOTES");
      if (b.text) lines.push(b.text);
      break;
    case "producer":
      lines.push("## PRODUCER NOTES");
      if (b.text) lines.push(b.text);
      break;
    case "review":
      lines.push(`## ${(REVIEW_ROLES[b.role]?.label || "REVIEW").toUpperCase()}`);
      if (b.text) lines.push(b.text);
      break;
    case "separator":
      lines.push("---");
      break;
    default:
      break;
  }
  lines.push("");
}

// Render the whole document as plain text for AI context.
function serializeWorkspace(ws, locations = []) {
  const lines = [];
  lines.push(`TITLE: ${ws.title || "(untitled)"}`);
  if (ws.synopsis) lines.push(`SYNOPSIS: ${ws.synopsis}`);
  lines.push("");
  for (const b of ws.blocks) {
    if (b.type === "scene") {
      lines.push(`## SCENE: ${b.name || "(untitled scene)"}`);
      if (b.location) lines.push(`Location: ${b.location}`);
      if (b.intent) lines.push(`Scene intent: ${b.intent}`);
      if (b.targetWords) lines.push(`Target length: about ${b.targetWords} words of dialogue.`);
      lines.push("");
      for (const child of b.children || []) serializeBlockLines(child, lines, locations);
    } else {
      serializeBlockLines(b, lines, locations);
    }
  }
  return lines.join("\n").trim();
}

// Build the shared show-context preamble every workspace AI call receives.
function workspaceContext(world, cast, locations) {
  const parts = [];
  if (world?.context?.trim()) parts.push(`SHOW BIBLE:\n${world.context.trim()}`);
  if (cast?.length) {
    parts.push(
      "CHARACTERS:\n" +
        cast
          .map((c) => `- ${c.name}${c.persona ? ` — ${c.persona}` : ""}${c.quirks ? ` (quirks: ${c.quirks})` : ""}`)
          .join("\n")
    );
  }
  if (locations?.length) {
    parts.push(
      "LOCATIONS:\n" +
        locations.map((l) => `- ${l.name}${l.description ? ` — ${l.description}` : ""}`).join("\n")
    );
  }
  return parts.join("\n\n");
}

const WS_SCENE_SYSTEM = `You are a collaborating screenwriter inside a single episode document for a serialized fictional audio drama. The writer owns the document; you insert ONE focused scene of dialogue, never rewriting their existing work.

You receive the show context and the current episode document. Write the next scene's dialogue consistent with everything established. Respond with STRICT JSON ONLY — no markdown fences, no preamble:
{
  "scene": "short scene title",
  "location": "one of the provided location names (or a fitting new one)",
  "lines": [
    { "character": "Character Name", "delivery": "brief performance note", "text": "spoken words only" }
  ]
}
Rules: Ground the scene in the episode SYNOPSIS and where the story currently stands in the document — the new scene must advance that through-line. Size the spoken dialogue to the requested target length (use the line count to hit it; default to 6–14 lines when no target is given). "character" must be a name from the provided characters when possible. "text" is ONLY spoken words — no stage directions. Keep "delivery" terse (e.g. "quietly", "barely holding it together"). Honor each character's established voice and any director/producer notes in the document.`;

const WS_DIALOGUE_SYSTEM = `You are a collaborating screenwriter inside a single episode document for a serialized fictional audio drama. The writer owns the document. You CONTINUE the most recent scene with more dialogue — never rewrite existing lines.

You receive the show context and the current document. Respond with STRICT JSON ONLY — no markdown fences, no preamble:
{ "lines": [ { "character": "Character Name", "delivery": "brief note", "text": "spoken words only" } ] }
Rules: Continue so the new lines flow naturally from the last lines in the document. Ground the dialogue in BOTH the current scene's intent/description AND the episode SYNOPSIS. Respect the scene's target length — add roughly the number of words requested below and then stop; do not overshoot the scene's target. "text" is ONLY spoken words. Honor established character voices and any notes in the document.`;

const WS_SOUND_SYSTEM = `You are the Sound Designer of a fictional audio drama, collaborating inside an episode document. You receive the show context and the episode's dialogue as a NUMBERED list of script lines. Weave the sound design directly INTO the script by attaching concrete foley and ambient effects to specific lines as inline "(...)" cues. Respond with STRICT JSON ONLY — no markdown fences, no preamble:
{ "effects": [ { "line": 3, "position": "start", "sound": "door creaks open" }, { "line": 7, "position": "end", "sound": "distant thunder" } ] }
Rules:
- 3–8 effects total, placed on the lines where the action naturally calls for them.
- "line" is the number of a script line from the NUMBERED SCRIPT LINES below. "position" is "start" or "end" — where in that line the cue sits.
- "sound" is a short, concrete sound phrase: no full sentences, no dialogue, no character names.
- Inline "(...)" cues are NEVER spoken — they are stripped out before voice synthesis — so describe the SOUND itself, never words for a character to say.
- Never change the spoken words of any line; you only add sound cues.`;

const WS_IMPORT_SYSTEM = `You are a script editor for a fictional audio drama. You are given RAW TEXT — a prose story, a rough script, an outline, a transcript, anything — and you structure it into a producible episode document. You do NOT invent a new story: preserve the source's content, dialogue and meaning; only segment, assign and lightly format it.

You receive the show context (characters and locations) and the raw text. Respond with STRICT JSON ONLY — no markdown fences, no preamble:
{
  "title": "short episode title",
  "synopsis": "one or two sentence logline",
  "scenes": [
    {
      "name": "short scene title",
      "location": "a fitting location name (prefer one from the provided locations)",
      "lines": [
        { "character": "Character Name", "delivery": "brief performance note or empty string", "text": "spoken words only — no stage directions" }
      ],
      "sounds": [ "distant traffic", "door creak" ]
    }
  ]
}
Rules:
- Split the text into scenes at clear shifts in location, time or focus.
- Turn narration/prose dialogue into "lines". "text" is ONLY the spoken words. Put tone/action cues in "delivery" (terse), never in "text".
- "character" must match a provided character name when the speaker is identifiable; otherwise use a sensible name from the text (e.g. "Narrator", "Stranger"). Keep names consistent across scenes.
- "sounds": 0–6 concrete ambience/foley items implied by the scene. Short phrases only.
- Keep every scene's dialogue faithful to the source. Do not pad or rewrite beyond formatting.`;

function workspaceReviewSystem(role) {
  const persona = {
    writer:
      "You are a seasoned Script Editor (AI Writer). Critique structure, pacing of the prose, dialogue believability, character consistency and clarity of intent.",
    director:
      "You are the Director. Critique performance, emotional transitions, pacing and dramatic beats — where moments need silence, build or restraint.",
    producer:
      "You are the Producer. Critique runtime, scope, cast size and production feasibility. Estimate rough runtime from the dialogue and flag anything over target.",
    sound:
      "You are the Sound Designer. Critique atmosphere, ambience and audio richness — where scenes lack a supporting sound layer or environmental texture.",
  }[role];
  return `${persona}

You are reviewing a single episode document for a serialized fictional audio drama. Give a SHORT, actionable critique the writer can act on — 2 to 4 specific observations, each with a concrete suggestion. Refer to scenes by name. Do NOT rewrite the script; only advise. Respond with STRICT JSON ONLY — no markdown fences, no preamble:
{ "review": "your critique as a few short paragraphs or bullet lines of markdown" }`;
}

// Map the workspace document into the legacy writers'-room script shape so the
// existing audio pipeline (director → producer → foley → mix) can run on it.
function workspaceToScript(ws, cast, locations) {
  const findLoc = (name) => {
    const n = (name || "").toLowerCase().trim();
    return (
      locations.find((l) => l.name.toLowerCase() === n) ||
      locations.find((l) => n && l.name.toLowerCase().includes(n)) ||
      locations[0]
    );
  };
  const findChar = (name) => resolveCharacter(cast, name);

  const scenes = [];
  let idx = 0;
  for (const sceneBlock of ws.blocks) {
    if (sceneBlock.type !== "scene") continue;
    idx += 1;
    // A scene's location comes from its selector, or a Location child within it
    // (which references a predefined location by id).
    const childLocId = (sceneBlock.children || []).find((c) => c.type === "location" && c.locationId)?.locationId;
    const resolved = childLocId ? locations.find((l) => l.id === childLocId) : findLoc(sceneBlock.location);
    const current = {
      id: `scene-${idx}`,
      location: (resolved || locations[0])?.id || "",
      characters: [],
      word_budget: 350,
      lines: [],
    };
    for (const child of sceneBlock.children || []) {
      if (child.type !== "script") continue;
      for (const ln of child.lines || []) {
        if (!ln.text?.trim()) continue;
        const ch = findChar(ln.character);
        const cid = ch?.id || (ln.character || "").trim();
        if (cid && !current.characters.includes(cid)) current.characters.push(cid);
        current.lines.push({
          character: cid,
          text: ln.text.trim(),
          direction: ln.delivery?.trim() || "",
        });
      }
    }
    scenes.push(current);
  }
  const usable = scenes.filter((s) => s.lines.length > 0);
  return {
    title: ws.title || "Untitled Episode",
    logline: ws.synopsis || "",
    scenes: usable,
  };
}

// Strip [bracketed] delivery cues out of the spoken text, and pull the cue text
// out separately (for display / the director note).
// Inline sound effects: writers drop (door slam) anywhere in a line. The tag is
// stripped from the spoken text and turned into an SFX that plays in parallel
// with the line (under_line), not in series.
const INLINE_SFX_RE = /\(([^)]+)\)/g;
// stripCue keeps merged paragraph breaks as plain "\n\n" (so the transcript reads
// cleanly); ttsBytes turns each into a PARA_PAUSE so the single clip breathes.
const stripCue = (text) =>
  (text || "")
    .replace(/\[[^\]]+\]/g, "")
    .replace(INLINE_SFX_RE, "")
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n\n");
// A neighbour line's clean spoken text, for previous_text / next_text conditioning.
const lineContext = (line) => (line ? stripCue(line.text).replace(/\s+/g, " ").trim() : "");
// ElevenLabs caps a single text-to-speech request at 5,000 characters, so a merged
// line must stay under it.
const MAX_LINE_CHARS = 5000;
// Combine consecutive lines whose (non-empty) character matches the previous line.
// Each original line's text becomes its own paragraph; the first line's id wins.
// A merge is skipped (the speaker continues on a fresh line) when it would exceed
// the per-line character cap.
function mergeConsecutiveSpeakers(lines) {
  const out = [];
  for (const ln of lines || []) {
    const prev = out[out.length - 1];
    const ch = (ln.character || "").trim();
    const combined = prev ? `${(prev.text || "").trim()}\n\n${(ln.text || "").trim()}`.trim() : "";
    if (prev && ch && (prev.character || "").trim() === ch && combined.length <= MAX_LINE_CHARS) {
      prev.text = combined;
    } else {
      out.push({ ...ln });
    }
  }
  return out;
}
const cueOf = (text, fallback) => {
  const m = (text || "").match(/\[([^\]]+)\]/g);
  return (m ? m.map((s) => s.slice(1, -1)).join("; ") : "") || (fallback || "");
};
function inlineSfxTags(text) {
  const out = [];
  let m;
  INLINE_SFX_RE.lastIndex = 0;
  while ((m = INLINE_SFX_RE.exec(text || ""))) {
    const prompt = m[1].trim();
    if (prompt) out.push(prompt);
  }
  return out;
}

// The episode's SFX "bank": every distinct sound prompt already written into the
// document (Sound blocks + inline tags), ranked by how often it's used so the
// most-reached-for effects surface first in the inline picker.
function collectSfxBank(ws) {
  const counts = new Map();
  const bump = (p) => {
    const k = (p || "").trim();
    if (k) counts.set(k, (counts.get(k) || 0) + 1);
  };
  for (const b of ws?.blocks || []) {
    if (b.type !== "scene") continue;
    for (const c of b.children || []) {
      if (c.type === "sound") (c.text || "").split("\n").forEach(bump);
      else if (c.type === "script") for (const ln of c.lines || []) inlineSfxTags(ln.text).forEach(bump);
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([p]) => p);
}

// Simple-mode manifest: build a render-ready manifest straight from the workspace
// document — plain TTS for each dialogue line + an SFX cue for each Sound Design
// item, no LLM director/producer/mixer. The same manifest feeds buildTimeline,
// renderMix and the Mix Room. Also returns lineRefs mapping "sceneIndex-lineIndex"
// to the editor's block/line ids so playback can highlight the live document.
function workspaceToManifest(ws, cast, locations) {
  const findLoc = (name) => {
    const n = (name || "").toLowerCase().trim();
    return (
      locations.find((l) => l.name.toLowerCase() === n) ||
      locations.find((l) => n && l.name.toLowerCase().includes(n)) ||
      null
    );
  };
  const scenes = [];
  const lineRefs = {};
  let idx = 0;
  for (const sceneBlock of ws.blocks) {
    if (sceneBlock.type !== "scene") continue;
    const si = scenes.length;
    idx += 1;
    const childLoc = (sceneBlock.children || []).find((c) => c.type === "location" && c.locationId);
    const resolved = childLoc
      ? locations.find((l) => l.id === childLoc.locationId)
      : findLoc(sceneBlock.location);
    const locName = resolved?.name || sceneBlock.location || `Scene ${idx}`;
    const lines = [];
    const sfx = []; // sound-block cues, anchored positionally after counting lines
    const inlineSfx = []; // @() tags, already anchored to their own line
    for (const child of sceneBlock.children || []) {
      if (child.type === "script") {
        for (const ln of child.lines || []) {
          const tags = inlineSfxTags(ln.text);
          const text = stripCue(ln.text);
          if (!text) {
            // Sound-only line: play under the previous spoken line so it still
            // runs in parallel, or open the scene if nothing precedes it.
            for (const p of tags) {
              if (lines.length > 0) inlineSfx.push({ prompt: p, duration_s: 3, volume: 0.6, anchor: { type: "under_line", line: lines.length - 1 } });
              else sfx.push({ prompt: p, duration_s: 3, volume: 0.6, _at: 0 });
            }
            continue;
          }
          const ch = resolveCharacter(cast, ln.character);
          const lineIndex = lines.length;
          lineRefs[`${si}-${lineIndex}`] = { sceneBlockId: sceneBlock.id, lineId: ln.id };
          lines.push({ character: ch?.name || (ln.character || "").trim() || "—", text, direction: cueOf(ln.text, ln.delivery) });
          // Inline tags play in parallel with their line.
          for (const p of tags) inlineSfx.push({ prompt: p, duration_s: 3, volume: 0.6, anchor: { type: "under_line", line: lineIndex } });
        }
      } else if (child.type === "sound") {
        const at = lines.length;
        for (const item of (child.text || "").split("\n").map((s) => s.trim()).filter(Boolean))
          sfx.push({ prompt: item, duration_s: 3, volume: 0.7, _at: at });
      }
    }
    const total = lines.length;
    const placedSfx = [];
    for (const s of sfx) {
      if (total === 0) continue; // no dialogue line to anchor against
      s.anchor = s._at >= total ? { type: "after_line", line: total - 1 } : { type: "before_line", line: s._at };
      delete s._at;
      placedSfx.push(s);
    }
    placedSfx.push(...inlineSfx);
    // Location ambience bed: a baked soundstage loop (if the location has one) or
    // the location's ambience prompt. Resolved at generation time from locationId.
    scenes.push({
      id: `scene-${idx}`,
      location: locName,
      locationId: resolved?.id || null,
      ambience: resolved?.ambience ? { prompt: resolved.ambience, volume: 0.25 } : null,
      lines,
      sfx: placedSfx,
    });
  }
  return { manifest: { title: ws.title || "Untitled Episode", logline: ws.synopsis || "", scenes }, lineRefs };
}

// Reconstruct an editable workspace document from a manifest — used when opening
// a legacy episode record that has no stored `blocks`.
function manifestToWorkspaceBlocks(manifest) {
  return (manifest?.scenes || []).map((sc) => {
    const children = [];
    if (sc.lines?.length)
      children.push({
        id: wsUid(),
        type: "script",
        lines: mergeConsecutiveSpeakers(
          sc.lines.map((l) => ({
            id: wsUid(),
            character: l.character || "",
            delivery: "",
            text: l.direction ? `[${l.direction}] ${l.text}` : l.text || "",
          }))
        ),
      });
    if (sc.sfx?.length)
      children.push({ id: wsUid(), type: "sound", text: sc.sfx.map((s) => s.prompt).join("\n") });
    return { id: wsUid(), type: "scene", name: sc.id || "", location: sc.location || "", intent: "", children };
  });
}

// The content signature of everything in the document that affects audio, used to
// flag a rendered episode as stale after the writer edits the script.
const workspaceAudioSig = (ws, cast, locations) => {
  const { manifest } = workspaceToManifest(ws, cast, locations);
  return hashKey(
    manifest.scenes.map((s) => ({
      loc: s.locationId || s.location || "",
      amb: s.ambience?.prompt || "",
      l: s.lines.map((x) => `${x.character}:${x.text}`),
      f: s.sfx.map((x) => `${x.prompt}@${x.anchor ? x.anchor.type + x.anchor.line : ""}`),
    }))
  );
};

// Shared by every inline audio control in the document: clip readiness, single
// clip generate/preview, and the id of the line currently playing in the transport.
const WorkspaceAudioContext = React.createContext(null);

// Web Audio player for a single rendered episode buffer — drives the workspace
// transport (play/pause/seek + a clock the document highlights against).
function useBufferPlayer(buffer) {
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const ctxRef = useRef(null);
  const srcRef = useRef(null);
  const offRef = useRef(0);
  const startRef = useRef(0);
  const rafRef = useRef(null);
  const duration = buffer?.duration || 0;

  const stop = () => {
    if (srcRef.current) {
      try { srcRef.current.stop(); } catch (e) {}
      srcRef.current = null;
    }
    cancelAnimationFrame(rafRef.current);
  };
  useEffect(() => () => { stop(); ctxRef.current?.close?.().catch(() => {}); }, []);
  useEffect(() => { stop(); offRef.current = 0; setTime(0); setPlaying(false); }, [buffer]); // eslint-disable-line

  const tick = () => {
    const ctx = ctxRef.current;
    if (ctx && srcRef.current) {
      const t = Math.min(duration, ctx.currentTime - startRef.current);
      setTime(t);
      if (t >= duration) { stop(); setPlaying(false); offRef.current = 0; setTime(0); return; }
      rafRef.current = requestAnimationFrame(tick);
    }
  };
  const playFrom = (off) => {
    if (!buffer) return;
    if (!ctxRef.current) ctxRef.current = new (window.AudioContext || window.webkitAudioContext)();
    const ctx = ctxRef.current;
    if (ctx.state === "suspended") ctx.resume();
    stop();
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    src.start(0, Math.max(0, Math.min(off, duration - 0.01)));
    srcRef.current = src;
    startRef.current = ctx.currentTime - off;
    offRef.current = off;
    setPlaying(true);
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(tick);
  };
  const pause = () => {
    const ctx = ctxRef.current;
    if (ctx && srcRef.current) offRef.current = ctx.currentTime - startRef.current;
    stop();
    setPlaying(false);
  };
  const toggle = () => (playing ? pause() : playFrom(offRef.current));
  const seek = (t) => { offRef.current = t; setTime(t); if (playing) playFrom(t); };
  return { playing, time, duration, toggle, seek };
}

/* ----------------------------- Workspace UI bits -------------------------- */

// Auto-growing borderless textarea used throughout the document editor.
function WSText({ value, onChange, placeholder, className = "", onKeyDown }) {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = el.scrollHeight + "px";
    }
  }, [value]);
  return (
    <textarea
      ref={ref}
      rows={1}
      value={value}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={onKeyDown}
      className={"w-full resize-none bg-transparent outline-none placeholder:text-stone-400 " + className}
    />
  );
}

// Render script text with [bracketed] delivery cues highlighted green and
// (inline sound) tags highlighted sky-blue.
function renderBracketHighlight(text) {
  if (!text) return null;
  return text.split(/(\[[^\]]*\]|\([^)]*\))/g).map((p, i) =>
    /^\[[^\]]*\]$/.test(p) ? (
      <span key={i} className="font-medium text-emerald-600">
        {p}
      </span>
    ) : /^\([^)]*\)$/.test(p) ? (
      <span key={i} className="font-medium text-sky-600">
        {p}
      </span>
    ) : (
      <span key={i}>{p}</span>
    )
  );
}

// Spoken-line editor: a transparent textarea over a highlighted backdrop so
// [delivery] cues read green and (sound) tags read blue while staying editable.
// Typing "(" opens an SFX picker fed by the episode's sound bank.
function ScriptLineText({ value, onChange, placeholder, suggestions }) {
  const shared = "w-full font-sans text-[15px] leading-relaxed whitespace-pre-wrap break-words p-0 border-0 m-0";
  const taRef = useRef(null);
  const [menu, setMenu] = useState(null); // { open: index of "(", query } | null
  const [hi, setHi] = useState(0);
  const bank = suggestions || [];

  // The active "(" context: the nearest "(" before the caret with no ")" after
  // it yet — that's an open tag the writer is filling in.
  const menuFor = (text, caret) => {
    const upto = text.slice(0, caret);
    const open = upto.lastIndexOf("(");
    if (open === -1) return null;
    if (upto.slice(open + 1).includes(")")) return null;
    return { open, query: upto.slice(open + 1) };
  };

  const sync = (text, caret) => {
    if (!bank.length) return setMenu(null);
    setMenu(menuFor(text, caret));
    setHi(0);
  };

  const filtered = React.useMemo(() => {
    if (!menu) return [];
    const q = menu.query.trim().toLowerCase();
    return (q ? bank.filter((s) => s.toLowerCase().includes(q)) : bank).slice(0, 8);
  }, [menu, bank]);

  const accept = (prompt) => {
    const el = taRef.current;
    const caret = el ? el.selectionStart : value.length;
    const before = value.slice(0, menu.open + 1); // up to and including "("
    const after = value.slice(caret);
    const insert = prompt + (after.startsWith(")") ? "" : ")");
    onChange(before + insert + after);
    setMenu(null);
    const pos = (before + insert).length + (after.startsWith(")") ? 1 : 0);
    requestAnimationFrame(() => {
      if (el) {
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  };

  const onKeyDown = (e) => {
    if (!menu || !filtered.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHi((h) => (h + 1) % filtered.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHi((h) => (h - 1 + filtered.length) % filtered.length);
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      accept(filtered[hi]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      setMenu(null);
    }
  };

  return (
    <div className="relative w-full">
      <div aria-hidden className={shared + " pointer-events-none text-stone-800"}>
        {value ? renderBracketHighlight(value) : "​"}
        {value.endsWith("\n") ? "​" : ""}
      </div>
      <textarea
        ref={taRef}
        rows={1}
        value={value}
        placeholder={placeholder}
        onChange={(e) => {
          onChange(e.target.value);
          sync(e.target.value, e.target.selectionStart);
        }}
        onKeyDown={onKeyDown}
        onClick={(e) => sync(value, e.target.selectionStart)}
        onKeyUp={(e) => {
          if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) sync(value, e.target.selectionStart);
        }}
        onBlur={() => setTimeout(() => setMenu(null), 120)}
        className={shared + " absolute inset-0 resize-none overflow-hidden bg-transparent text-transparent caret-stone-800 outline-none placeholder:text-stone-400"}
      />
      {menu && filtered.length > 0 && (
        <div className="absolute left-0 top-full z-30 mt-1 w-64 overflow-hidden rounded-lg border border-stone-200 bg-white py-1 shadow-lg">
          <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-widest text-stone-400">Sound bank</div>
          {filtered.map((s, i) => (
            <button
              key={s}
              onMouseDown={(e) => {
                e.preventDefault();
                accept(s);
              }}
              onMouseEnter={() => setHi(i)}
              className={
                "flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm transition-colors " +
                (i === hi ? "bg-stone-100 text-stone-900" : "text-stone-600")
              }
            >
              <span className="text-sky-500">♪</span>
              <span className="truncate">{s}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// Character picker for a script line. The name reads as a ghost button; clicking
// it opens a shadcn-style command popover to search the cast or create a new
// name. No chrome until interacted with — the name is just text in the document.
function ScriptCharacterSelect({ value, onChange, cast }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useRef(null);
  const names = [...new Set((cast || []).map((c) => c.name).filter(Boolean))];

  useEffect(() => {
    if (!open) return;
    const onDown = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const q = query.trim();
  const filtered = names.filter((n) => !q || n.toLowerCase().includes(q.toLowerCase()));
  const exact = names.some((n) => n.toLowerCase() === q.toLowerCase());
  const pick = (v) => {
    onChange(v);
    setOpen(false);
    setQuery("");
  };

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        className={
          "max-w-full truncate rounded-md px-1.5 py-1 text-left text-[13px] font-semibold transition-colors hover:bg-stone-100 " +
          (value ? "text-stone-800" : "text-stone-400")
        }
        title="Set character"
      >
        {value || "Character"}
      </button>
      {open && (
        <div className="absolute left-0 z-30 mt-1 w-56 overflow-hidden rounded-xl border border-stone-200 bg-white shadow-lg">
          <div className="border-b border-stone-100 px-2 py-1.5">
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (filtered.length) pick(filtered[0]);
                  else if (q) pick(q);
                }
              }}
              placeholder="Search or create…"
              className="w-full bg-transparent px-1 py-0.5 text-sm text-stone-700 outline-none placeholder:text-stone-400"
            />
          </div>
          <div className="max-h-56 overflow-y-auto py-1">
            {filtered.map((n) => (
              <button
                key={n}
                onClick={() => pick(n)}
                className={
                  "flex w-full items-center justify-between px-3 py-1.5 text-left text-sm hover:bg-stone-100 " +
                  (n === value ? "bg-stone-200 font-medium text-stone-900" : "text-stone-700")
                }
              >
                <span className="truncate">{n}</span>
                {n === value && <span className="text-stone-400">✓</span>}
              </button>
            ))}
            {q && !exact && (
              <button
                onClick={() => pick(q)}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-amber-700 hover:bg-stone-100"
              >
                <span className="text-stone-400">+</span>
                <span className="truncate">Create “{q}”</span>
              </button>
            )}
            {filtered.length === 0 && !q && (
              <div className="px-3 py-2 text-xs text-stone-400">No cast yet — type a name to create one.</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// Location picker for a scene — a ghost chip that opens a command popover of the
// show's locations, or lets the writer name a new one inline.
function SceneLocationSelect({ value, onChange, locations }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useRef(null);
  const names = [...new Set((locations || []).map((l) => l.name).filter(Boolean))];

  useEffect(() => {
    if (!open) return;
    const onDown = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const q = query.trim();
  const filtered = names.filter((n) => !q || n.toLowerCase().includes(q.toLowerCase()));
  const exact = names.some((n) => n.toLowerCase() === q.toLowerCase());
  const pick = (v) => {
    onChange(v);
    setOpen(false);
    setQuery("");
  };

  return (
    <div ref={ref} className="relative inline-block">
      <button
        onClick={() => setOpen((o) => !o)}
        className={
          "inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-colors hover:bg-stone-100 " +
          (value ? "text-stone-600" : "text-stone-400")
        }
        title="Set location"
      >
        <span>⌂</span>
        {value || "Set location"}
      </button>
      {open && (
        <div className="absolute left-0 z-30 mt-1 w-60 overflow-hidden rounded-xl border border-stone-200 bg-white shadow-lg">
          <div className="border-b border-stone-100 px-2 py-1.5">
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (filtered.length) pick(filtered[0]);
                  else if (q) pick(q);
                }
              }}
              placeholder="Search or create…"
              className="w-full bg-transparent px-1 py-0.5 text-sm text-stone-700 outline-none placeholder:text-stone-400"
            />
          </div>
          <div className="max-h-56 overflow-y-auto py-1">
            {filtered.map((n) => (
              <button
                key={n}
                onClick={() => pick(n)}
                className={
                  "flex w-full items-center justify-between px-3 py-1.5 text-left text-sm hover:bg-stone-100 " +
                  (n === value ? "bg-stone-200 font-medium text-stone-900" : "text-stone-700")
                }
              >
                <span className="truncate">{n}</span>
                {n === value && <span className="text-stone-400">✓</span>}
              </button>
            ))}
            {q && !exact && (
              <button
                onClick={() => pick(q)}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-amber-700 hover:bg-stone-100"
              >
                <span className="text-stone-400">+</span>
                <span className="truncate">Create “{q}”</span>
              </button>
            )}
            {filtered.length === 0 && !q && (
              <div className="px-3 py-2 text-xs text-stone-400">No locations yet — type a name to create one.</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// Generic ghost-button → command popover for picking one value from a fixed
// list of { value, label } options. No free text — selection only.
function WSPopoverSelect({ value, options, onPick, placeholder = "Select…", icon, search = true, triggerClass = "", emptyText = "Nothing to choose" }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const q = query.trim().toLowerCase();
  const filtered = options.filter((o) => !q || o.label.toLowerCase().includes(q));
  const sel = options.find((o) => o.value === value);
  const pick = (v) => {
    onPick(v);
    setOpen(false);
    setQuery("");
  };
  return (
    <div ref={ref} className="relative inline-block">
      <button
        onClick={() => setOpen((o) => !o)}
        className={
          "inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-colors " +
          (sel ? "" : "opacity-70 ") +
          triggerClass
        }
      >
        {icon && <span>{icon}</span>}
        {sel ? sel.label : placeholder}
        <span className="text-[10px] opacity-60">▾</span>
      </button>
      {open && (
        <div className="absolute left-0 z-30 mt-1 w-56 overflow-hidden rounded-xl border border-stone-200 bg-white shadow-lg">
          {search && (
            <div className="border-b border-stone-100 px-2 py-1.5">
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && filtered.length) {
                    e.preventDefault();
                    pick(filtered[0].value);
                  }
                }}
                placeholder="Search…"
                className="w-full bg-transparent px-1 py-0.5 text-sm text-stone-700 outline-none placeholder:text-stone-400"
              />
            </div>
          )}
          <div className="max-h-56 overflow-y-auto py-1">
            {filtered.map((o) => (
              <button
                key={o.value}
                onClick={() => pick(o.value)}
                className={
                  "flex w-full items-center justify-between px-3 py-1.5 text-left text-sm hover:bg-stone-100 " +
                  (o.value === value ? "bg-stone-200 font-medium text-stone-900" : "text-stone-700")
                }
              >
                <span className="truncate">{o.label}</span>
                {o.value === value && <span className="text-stone-400">✓</span>}
              </button>
            ))}
            {filtered.length === 0 && <div className="px-3 py-2 text-xs text-stone-400">{emptyText}</div>}
          </div>
        </div>
      )}
    </div>
  );
}

// Shared popover of insertable blocks. Used by the inline "+" buttons and the
// trailing slash composer. `filter` narrows the list (slash-command typing).
function WSInsertMenu({ filter = "", onPick, onClose, commands = WS_COMMANDS }) {
  const q = filter.trim().toLowerCase();
  const items = commands.filter((c) => !q || c.label.toLowerCase().includes(q) || c.type.includes(q));
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") onClose?.();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  if (items.length === 0)
    return (
      <div className="absolute z-30 mt-1 w-64 rounded-xl border border-stone-200 bg-white p-3 text-sm text-stone-400 shadow-lg">
        No matching block
      </div>
    );
  return (
    <div className="absolute z-30 mt-1 w-64 overflow-hidden rounded-xl border border-stone-200 bg-white py-1 shadow-lg">
      {items.map((c) => (
        <button
          key={c.type}
          onMouseDown={(e) => {
            e.preventDefault();
            onPick(c.type);
          }}
          className="flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-stone-100"
        >
          <span className="flex h-6 w-6 items-center justify-center rounded-md bg-stone-100 text-stone-500">
            {c.glyph}
          </span>
          <span className="flex-1">
            <span className="block text-sm text-stone-800">{c.label}</span>
            <span className="block text-xs text-stone-400">{c.hint}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

// The "+" gutter button that opens the insert menu at a given position.
function WSAddButton({ onPick, commands }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex h-6 w-6 items-center justify-center rounded-md text-stone-300 transition-colors hover:bg-stone-100 hover:text-stone-600"
        title="Insert block"
      >
        +
      </button>
      {open && (
        <WSInsertMenu
          commands={commands}
          onClose={() => setOpen(false)}
          onPick={(t) => {
            setOpen(false);
            onPick(t);
          }}
        />
      )}
    </div>
  );
}

// Hover toolbar shown on the left gutter of every block.
function WSBlockShell({ children, onInsertAfter, onMoveUp, onMoveDown, onDelete, glyph, label, commands }) {
  return (
    <div className="group relative -mx-3 rounded-lg px-2 py-2 transition-colors hover:bg-stone-50/70">
      <div className="absolute -left-16 top-2 flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
        <WSAddButton onPick={onInsertAfter} commands={commands} />
        <div className="flex flex-col">
          <button onClick={onMoveUp} className="h-3 leading-none text-stone-300 hover:text-stone-600" title="Move up">▴</button>
          <button onClick={onMoveDown} className="h-3 leading-none text-stone-300 hover:text-stone-600" title="Move down">▾</button>
        </div>
        <button onClick={onDelete} className="text-stone-300 hover:text-red-500" title="Delete block">×</button>
      </div>
      {label && (
        <div className="mb-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-widest text-stone-400">
          <span>{glyph}</span>
          {label}
        </div>
      )}
      {children}
    </div>
  );
}

// Inline ♪/▶ control on a script line or sound item. Reads the shared workspace
// audio context: shows generate (♪) when no clip is cached, play (▶) when ready,
// and a spinner while ElevenLabs is working. Quietly hidden when there's no
// audio context (e.g. read-only contexts) or nothing to generate yet.
function WSClipButton({ sig, disabled, onClick, title, small }) {
  const audio = React.useContext(WorkspaceAudioContext);
  if (!audio) return null;
  const ready = !!sig && audio.isReady(sig);
  const working = !!sig && audio.workingSig === sig;
  const playing = !!sig && audio.playingSig === sig;
  const glyph = working ? "◌" : playing ? "❚❚" : ready ? "▶" : "♪";
  return (
    <button
      onClick={onClick}
      disabled={disabled || working}
      title={title || (ready ? "Play" : "Generate audio")}
      className={
        "shrink-0 flex items-center justify-center rounded-md transition-colors disabled:opacity-30 " +
        (small ? "h-6 w-6 text-xs " : "h-7 w-7 text-sm ") +
        (working ? "text-amber-600 animate-pulse " : ready ? "text-amber-700 hover:bg-amber-100 " : "text-stone-400 hover:bg-stone-100 hover:text-amber-700 ")
      }
    >
      {glyph}
    </button>
  );
}

function WorkspaceBlock({ block, cast, locations, commands = WS_CHILD_COMMANDS, onChange, onInsertAfter, onMoveUp, onMoveDown, onDelete }) {
  const set = (patch) => onChange({ ...block, ...patch });
  const audio = React.useContext(WorkspaceAudioContext);
  const generatedBadge = block.generated ? (
    <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-700">
      ✦ generated
    </span>
  ) : null;

  const shell = (label, glyph, body) => (
    <WSBlockShell
      commands={commands}
      onInsertAfter={onInsertAfter}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
      onDelete={onDelete}
      glyph={glyph}
      label={
        label ? (
          <>
            {label}
            {generatedBadge}
          </>
        ) : null
      }
    >
      {body}
    </WSBlockShell>
  );

  // Tinted card for the supporting block types (sound / notes / location).
  const noteCard = (style, body) =>
    shell(
      null,
      style.glyph,
      <div className={"rounded-lg px-4 py-3 " + style.bg}>
        <div className={"mb-1.5 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest " + style.label}>
          <span>{style.glyph}</span> {style.title} {generatedBadge}
        </div>
        {body}
      </div>
    );

  switch (block.type) {
    case "location": {
      const loc = (locations || []).find((l) => l.id === block.locationId) || null;
      const moods = loc?.soundstage?.moods || [];
      const amberTrigger = "text-amber-800 hover:bg-amber-100";
      return noteCard(
        WS_BLOCK_STYLES.location,
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <WSPopoverSelect
              value={block.locationId}
              options={(locations || []).map((l) => ({ value: l.id, label: l.name || "Untitled" }))}
              onPick={(v) => set({ locationId: v, mood: "" })}
              placeholder="Select location"
              icon="⌂"
              triggerClass={amberTrigger}
              emptyText="No locations in the library yet."
            />
            {loc && moods.length > 0 && (
              <>
                <span className="text-amber-300">·</span>
                <WSPopoverSelect
                  value={block.mood}
                  options={moods.map((m) => ({ value: m.id, label: m.name || "Mood" }))}
                  onPick={(v) => set({ mood: v })}
                  placeholder="Mood"
                  icon="◐"
                  search={false}
                  triggerClass={amberTrigger}
                />
              </>
            )}
          </div>
          {loc?.description && <div className="text-xs italic text-amber-700/80">{loc.description}</div>}
          <WSText
            value={block.notes}
            onChange={(v) => set({ notes: v })}
            placeholder="Further notes for this setting…"
            className="text-sm leading-relaxed text-amber-800"
          />
        </div>
      );
    }
    case "script": {
      const lines = block.lines || [];
      const updateLine = (i, patch) => set({ lines: lines.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
      const insertLineAfter = (i) => {
        const next = lines.slice();
        next.splice(i + 1, 0, { id: wsUid(), character: "", delivery: "", text: "" });
        set({ lines: next });
      };
      const moveLine = (i, dir) => {
        const j = i + dir;
        if (j < 0 || j >= lines.length) return;
        const next = lines.slice();
        [next[i], next[j]] = [next[j], next[i]];
        set({ lines: next });
      };
      const deleteLine = (i) => set({ lines: lines.filter((_, j) => j !== i) });
      return shell(
        null,
        "❝",
        <div>
          {generatedBadge && <div className="mb-2">{generatedBadge}</div>}
          <div className="space-y-3">
            {lines.map((ln, i) => {
              const lineSig =
                audio && ln.character && stripCue(ln.text)
                  ? audio.dialogueSig({ character: ln.character, text: stripCue(ln.text) })
                  : null;
              const sfxTags = inlineSfxTags(ln.text);
              const isActive = audio && audio.activeLineId === ln.id;
              return (
                <div
                  key={ln.id}
                  ref={isActive ? audio.activeRef : null}
                  className={
                    "group/line grid grid-cols-3 items-start gap-4 rounded-md transition-colors " +
                    (isActive ? "bg-stone-200" : "")
                  }
                >
                  <div className="col-span-1">
                    <ScriptCharacterSelect
                      value={ln.character}
                      cast={cast}
                      onChange={(v) => updateLine(i, { character: v })}
                    />
                  </div>
                  <div className="col-span-2 pt-1">
                    <div className="flex items-start gap-2">
                    <ScriptLineText
                      value={ln.text}
                      onChange={(v) => updateLine(i, { text: v })}
                      suggestions={audio?.sfxBank}
                      placeholder="What the character says… [brackets] for delivery cues, (sound) for effects"
                    />
                    {audio && (
                      <WSClipButton
                        sig={lineSig}
                        disabled={!lineSig}
                        onClick={() =>
                          audio.isReady(lineSig)
                            ? audio.play(lineSig)
                            : audio.generate("dialogue", { line: { character: ln.character, text: stripCue(ln.text) } })
                        }
                      />
                    )}
                    <div className="shrink-0 mt-0.5 flex items-center gap-1 opacity-0 transition-opacity group-hover/line:opacity-100">
                      <div className="flex flex-col">
                        <button
                          onClick={() => moveLine(i, -1)}
                          disabled={i === 0}
                          className="h-3 leading-none text-stone-300 transition-colors hover:text-stone-600 disabled:opacity-30"
                          title="Move line up"
                        >
                          ▴
                        </button>
                        <button
                          onClick={() => moveLine(i, 1)}
                          disabled={i === lines.length - 1}
                          className="h-3 leading-none text-stone-300 transition-colors hover:text-stone-600 disabled:opacity-30"
                          title="Move line down"
                        >
                          ▾
                        </button>
                      </div>
                      <button
                        onClick={() => insertLineAfter(i)}
                        className="text-stone-300 transition-colors hover:text-amber-700"
                        title="Add line below"
                      >
                        +
                      </button>
                      <button
                        onClick={() => deleteLine(i)}
                        className="text-stone-300 transition-colors hover:text-red-500"
                        title="Remove line"
                      >
                        ×
                      </button>
                    </div>
                    </div>
                    {audio && sfxTags.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {sfxTags.map((tag, ti) => {
                          const sig = audio.soundSig(tag);
                          return (
                            <span
                              key={ti}
                              className={
                                "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs " +
                                (audio.isReady(sig) ? "border-sky-300 bg-sky-100 text-sky-800" : "border-sky-200 text-sky-700")
                              }
                            >
                              <WSClipButton
                                sig={sig}
                                small
                                onClick={() => (audio.isReady(sig) ? audio.play(sig) : audio.generate("sound", { prompt: tag }))}
                              />
                              <span className="max-w-[12rem] truncate">{tag}</span>
                            </span>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <button
            onClick={() => set({ lines: [...lines, { id: wsUid(), character: "", delivery: "", text: "" }] })}
            className="ml-1.5 mt-3 rounded-md px-1.5 py-1 text-xs font-medium text-stone-400 transition-colors hover:bg-stone-100 hover:text-amber-700"
          >
            + line
          </button>
        </div>
      );
    }
    case "sound": {
      const soundItems = (block.text || "").split("\n").map((s) => s.trim()).filter(Boolean);
      return noteCard(
        WS_BLOCK_STYLES.sound,
        <>
          <WSText value={block.text} onChange={(v) => set({ text: v })} placeholder={"One sound per line —\ndistant jazz trio\nglasses clinking"} className="text-sm leading-relaxed text-sky-900" />
          {audio && soundItems.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {soundItems.map((item, i) => {
                const sig = audio.soundSig(item);
                return (
                  <span
                    key={i}
                    className={
                      "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs " +
                      (audio.isReady(sig) ? "border-sky-300 bg-sky-100 text-sky-800" : "border-sky-200 text-sky-700")
                    }
                  >
                    <WSClipButton
                      sig={sig}
                      small
                      onClick={() => (audio.isReady(sig) ? audio.play(sig) : audio.generate("sound", { prompt: item }))}
                    />
                    <span className="max-w-[12rem] truncate">{item}</span>
                  </span>
                );
              })}
            </div>
          )}
        </>
      );
    }
    case "director":
      return noteCard(
        WS_BLOCK_STYLES.director,
        <WSText value={block.text} onChange={(v) => set({ text: v })} placeholder="Performance & emotional direction…" className="text-sm leading-relaxed text-emerald-900" />
      );
    case "producer":
      return noteCard(
        WS_BLOCK_STYLES.producer,
        <WSText value={block.text} onChange={(v) => set({ text: v })} placeholder="Production constraints, runtime targets…" className="text-sm leading-relaxed text-violet-900" />
      );
    case "review": {
      const role = REVIEW_ROLES[block.role] || REVIEW_ROLES.director;
      return (
        <WSBlockShell commands={commands} onInsertAfter={onInsertAfter} onMoveUp={onMoveUp} onMoveDown={onMoveDown} onDelete={onDelete}>
          <div className="rounded-xl border border-stone-200 bg-white p-4 shadow-sm">
            <div className={"mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-widest " + role.accent}>
              <span>{role.glyph}</span>
              {role.label}
              {generatedBadge}
              <select
                value={block.role}
                onChange={(e) => set({ role: e.target.value })}
                className="ml-auto rounded border border-stone-200 bg-stone-50 px-1.5 py-0.5 text-[11px] font-normal normal-case tracking-normal text-stone-500"
              >
                {Object.entries(REVIEW_ROLES).map(([k, v]) => (
                  <option key={k} value={k}>{v.label}</option>
                ))}
              </select>
            </div>
            <WSText value={block.text} onChange={(v) => set({ text: v })} placeholder="Review notes…" className="text-sm leading-relaxed text-stone-700" />
          </div>
        </WSBlockShell>
      );
    }
    case "generated":
      return shell(
        null,
        "✦",
        <div className="flex items-center gap-3 py-1 text-xs font-semibold uppercase tracking-widest text-amber-700">
          <span className="h-px flex-1 bg-amber-200" />
          <span>✦ {block.label || "Generated"}</span>
          <span className="h-px flex-1 bg-amber-200" />
        </div>
      );
    case "separator":
      return shell(
        null,
        "—",
        <div className="py-2">
          <div className="h-px bg-stone-200" />
        </div>
      );
    default:
      return null;
  }
}

// In-scene composer: typing "/" opens the command palette, Notion-style.
function WSComposer({ onInsert, commands = WS_CHILD_COMMANDS, placeholder = "Type / to add script, sound design or notes…" }) {
  const [text, setText] = useState("");
  const ref = useRef(null);
  const slashOpen = text.startsWith("/");
  useEffect(() => {
    if (!slashOpen) return;
    const onDown = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setText("");
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [slashOpen]);
  return (
    <div ref={ref} className="relative">
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={placeholder}
        className="w-full bg-transparent py-1.5 text-sm text-stone-700 outline-none placeholder:text-stone-400"
        onKeyDown={(e) => {
          if (e.key === "Enter" && !slashOpen && text.trim()) {
            // Plain text → a script line so the writer can just type.
            e.preventDefault();
            onInsert(newWorkspaceBlock("script", { lines: [{ id: wsUid(), character: "", delivery: "", text: text.trim() }] }));
            setText("");
          }
        }}
      />
      {slashOpen && (
        <WSInsertMenu
          commands={commands}
          filter={text.slice(1)}
          onClose={() => setText("")}
          onPick={(t) => {
            onInsert(newWorkspaceBlock(t));
            setText("");
          }}
        />
      )}
    </div>
  );
}

// A scene: the top-level container holding script, sound design and notes.
function SceneContainer({ scene, index, cast, locations, onChange, onDelete, onMoveUp, onMoveDown, onAddSceneAfter }) {
  const setChildren = (updater) =>
    onChange({ ...scene, children: typeof updater === "function" ? updater(scene.children || []) : updater });
  const updateChild = (id, next) => setChildren((cs) => cs.map((c) => (c.id === id ? next : c)));
  const deleteChild = (id) => setChildren((cs) => cs.filter((c) => c.id !== id));
  const moveChild = (id, dir) =>
    setChildren((cs) => {
      const i = cs.findIndex((c) => c.id === id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= cs.length) return cs;
      const copy = cs.slice();
      [copy[i], copy[j]] = [copy[j], copy[i]];
      return copy;
    });
  const insertChildAfter = (id, block) =>
    setChildren((cs) => {
      const i = cs.findIndex((c) => c.id === id);
      const copy = cs.slice();
      copy.splice(i + 1, 0, block);
      return copy;
    });
  const generatedBadge = scene.generated ? (
    <span className="rounded-full bg-stone-100 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-stone-500">
      ✦ generated
    </span>
  ) : null;

  return (
    <div className="group/scene relative mb-8 border-b border-stone-200 pb-8">
      {/* Scene-level gutter: add scene · reorder · delete */}
      <div className="absolute -left-16 top-1 flex items-center gap-1 opacity-0 transition-opacity group-hover/scene:opacity-100">
        <button
          onClick={onAddSceneAfter}
          className="flex h-6 w-6 items-center justify-center rounded-md text-stone-300 transition-colors hover:bg-stone-100 hover:text-stone-600"
          title="Add scene below"
        >
          +
        </button>
        <div className="flex flex-col">
          <button onClick={onMoveUp} className="h-3 leading-none text-stone-300 hover:text-stone-600" title="Move scene up">▴</button>
          <button onClick={onMoveDown} className="h-3 leading-none text-stone-300 hover:text-stone-600" title="Move scene down">▾</button>
        </div>
        <button onClick={onDelete} className="text-stone-300 hover:text-red-500" title="Delete scene">×</button>
      </div>

      <div>
        <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-stone-400">
          <span>❖</span> Scene {index + 1} {generatedBadge}
          <div className="ml-auto normal-case tracking-normal">
            <SceneLocationSelect value={scene.location} locations={locations} onChange={(v) => onChange({ ...scene, location: v })} />
          </div>
        </div>
        <div className="pt-1">
          <WSText value={scene.name} onChange={(v) => onChange({ ...scene, name: v })} placeholder="Scene title…" className="font-serif text-2xl text-stone-900" />
          <WSText value={scene.intent} onChange={(v) => onChange({ ...scene, intent: v })} placeholder="What happens here" className="mt-1 text-sm text-stone-500" />
          <div className="mt-1 flex items-center gap-2 text-xs text-stone-400">
            <label htmlFor={`scene-target-${scene.id}`}>Target length</label>
            <input
              id={`scene-target-${scene.id}`}
              type="number"
              min={40}
              max={2000}
              step={20}
              value={scene.targetWords ?? SCENE_TARGET_DEFAULT}
              onChange={(e) => {
                const n = parseInt(e.target.value, 10);
                onChange({ ...scene, targetWords: Number.isFinite(n) ? Math.max(40, Math.min(2000, n)) : SCENE_TARGET_DEFAULT });
              }}
              className="w-16 rounded-md border border-stone-200 bg-white px-1.5 py-0.5 text-right text-xs text-stone-700 focus:border-stone-400 focus:outline-none"
            />
            <span>words of dialogue (~{((scene.targetWords ?? SCENE_TARGET_DEFAULT) / 150).toFixed(1)} min)</span>
          </div>

          <div className="mt-3 space-y-1">
            {(scene.children || []).map((c) => (
              <WorkspaceBlock
                key={c.id}
                block={c}
                cast={cast}
                locations={locations}
                onChange={(next) => updateChild(c.id, next)}
                onInsertAfter={(t) => insertChildAfter(c.id, newWorkspaceBlock(t))}
                onMoveUp={() => moveChild(c.id, -1)}
                onMoveDown={() => moveChild(c.id, 1)}
                onDelete={() => deleteChild(c.id)}
              />
            ))}
            <WSComposer onInsert={(block) => setChildren((cs) => [...cs, block])} />
          </div>
        </div>
      </div>
    </div>
  );
}

// Top-right Actions popover with AI workflows.
function WSActionsMenu({ busy, onAction, archived }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  const run = (key) => {
    setOpen(false);
    onAction(key);
  };
  const Item = ({ k, label, glyph, disabled = false, accent = false }) => (
    <button
      onClick={() => run(k)}
      disabled={!!busy || disabled}
      className={
        "flex w-full items-center gap-3 px-3 py-2 text-left text-sm hover:bg-stone-100 disabled:opacity-40 " +
        (accent ? "font-semibold text-amber-700" : "text-stone-700")
      }
    >
      <span className={"w-4 " + (accent ? "text-amber-600" : "text-stone-400")}>{glyph}</span>
      {label}
    </button>
  );
  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        disabled={!!busy}
        className={
          "flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold shadow-sm transition-colors " +
          (busy ? "bg-stone-200 text-stone-400" : "bg-stone-900 text-amber-50 hover:bg-amber-700")
        }
      >
        {busy ? "Working…" : "Actions"} <span className="text-xs">▾</span>
      </button>
      {open && (
        <div className="absolute right-0 z-30 mt-1 w-60 overflow-hidden rounded-xl border border-stone-200 bg-white py-1 shadow-lg">
          <div className="px-3 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-widest text-stone-400">Generate</div>
          <Item k="scene" label="Generate Scene" glyph="❖" />
          <Item k="dialogue" label="Generate Dialogue" glyph="❝" />
          <Item k="sound" label="Place Sound Effects" glyph="♪" />
          <div className="mt-1 border-t border-stone-100 px-3 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-widest text-stone-400">Reviews</div>
          <Item k="review:writer" label="AI Writer Review" glyph="✍" />
          <Item k="review:director" label="Director Review" glyph="✎" />
          <Item k="review:producer" label="Producer Review" glyph="▰" />
          <Item k="review:sound" label="Sound Designer Review" glyph="♪" />
          <div className="mt-1 border-t border-stone-100 px-3 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-widest text-stone-400">Episode</div>
          {archived ? (
            <Item k="unarchive" label="Unarchive episode" glyph="⌃" />
          ) : (
            <Item k="archive" label="Archive episode" glyph="⌄" />
          )}
        </div>
      )}
    </div>
  );
}

function EpisodeWorkspace({ workspace, setWorkspace, world, cast, locations, apiKey, audio, episode, gen, error, onGenerateAudio, onOpenMix, onSave, onArchive, archived, libStatus }) {
  const ws = workspace;
  const [busy, setBusy] = useState(null);
  const [err, setErr] = useState("");

  // Transport: play the rendered episode top-to-bottom and surface which line is
  // sounding so the document can highlight it. lineRefs maps timeline positions
  // back to the editor's line ids.
  const player = useBufferPlayer(episode?.buffer || null);
  const activeRef = useRef(null);
  const activeLineId = React.useMemo(() => {
    if (!episode) return null;
    const lt = episode.lineTimings.find((l) => player.time >= l.start && player.time < l.end + 0.15);
    return lt ? episode.lineRefs?.[`${lt.sceneIndex}-${lt.lineIndex}`]?.lineId || null : null;
  }, [episode, player.time]);
  useEffect(() => {
    if (activeRef.current) activeRef.current.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [activeLineId]);

  // Everything the inline ♪/▶ controls and active-line highlight need.
  const audioCtx = React.useMemo(
    () => (audio ? { ...audio, activeLineId, activeRef } : null),
    [audio, activeLineId]
  );

  // Has the document changed since the rendered episode? (stale → offer re-gen)
  const docSig = React.useMemo(() => workspaceAudioSig(ws, cast, locations), [ws, cast, locations]);
  const stale = episode && episode.docSig && episode.docSig !== docSig;

  const setBlocks = (updater) =>
    setWorkspace((prev) => ({ ...prev, blocks: typeof updater === "function" ? updater(prev.blocks) : updater }));

  const updateBlock = (id, next) => setBlocks((bs) => bs.map((b) => (b.id === id ? next : b)));
  const deleteBlock = (id) => setBlocks((bs) => bs.filter((b) => b.id !== id));
  const moveBlock = (id, dir) =>
    setBlocks((bs) => {
      const i = bs.findIndex((b) => b.id === id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= bs.length) return bs;
      const copy = bs.slice();
      [copy[i], copy[j]] = [copy[j], copy[i]];
      return copy;
    });
  const insertAfter = (id, block) =>
    setBlocks((bs) => {
      const i = bs.findIndex((b) => b.id === id);
      const copy = bs.slice();
      copy.splice(i + 1, 0, block);
      return copy;
    });
  const appendBlocks = (blocks) => setBlocks((bs) => [...bs, ...blocks]);
  const addScene = (extra) => appendBlocks([newWorkspaceBlock("scene", extra)]);

  // Append a child block into the last scene, creating a scene if there is none.
  const addChildToLastScene = (child) =>
    setBlocks((bs) => {
      const scenes = bs.filter((b) => b.type === "scene");
      if (!scenes.length) return [...bs, newWorkspaceBlock("scene", { children: [child] })];
      const lastId = scenes[scenes.length - 1].id;
      return bs.map((b) => (b.id === lastId ? { ...b, children: [...(b.children || []), child] } : b));
    });

  async function runAction(key) {
    setErr("");
    if (key === "archive" || key === "unarchive") {
      onArchive?.(key === "archive");
      return;
    }
    if (!apiKey?.trim()) {
      setErr("Add an Anthropic API key in Settings to use AI actions.");
      return;
    }
    setBusy(key);
    try {
      const ctx = workspaceContext(world, cast, locations);
      const doc = serializeWorkspace(ws, locations);
      const user = `${ctx}\n\n=== CURRENT EPISODE DOCUMENT ===\n${doc}`;
      // Fold the AI's delivery note inline as a [bracketed] cue so it renders
      // green in the editor, matching how the writer types instructions.
      const aiLine = (l) => {
        const d = (l.delivery || "").trim();
        const t = (l.text || "").trim();
        return { id: wsUid(), character: l.character || "", delivery: "", text: d ? `[${d}] ${t}` : t };
      };
      if (key === "scene") {
        // A whole new scene with its dialogue as a script child. The model
        // grounds the scene in the episode SYNOPSIS (provided in `user`) and
        // sizes the dialogue to the requested target.
        const target = SCENE_TARGET_DEFAULT;
        const out = await callClaudeJSON({
          system: WS_SCENE_SYSTEM,
          user: `${user}\n\n=== NEW SCENE TARGET ===\nTarget dialogue length for this new scene: about ${target} words. Use the episode synopsis to decide what should happen.`,
          validate: (j) => (Array.isArray(j?.lines) && j.lines.length ? null : "missing lines"),
          apiKey,
        });
        addScene({
          name: out.scene || "New Scene",
          location: out.location || "",
          targetWords: target,
          generated: true,
          children: [newWorkspaceBlock("script", { generated: true, lines: mergeConsecutiveSpeakers(out.lines.map(aiLine)) })],
        });
      } else if (key === "dialogue") {
        // Continuing the last scene: respect its target. Count words already
        // spoken in that scene and ask only for the remainder.
        const scenes = ws.blocks.filter((b) => b.type === "scene");
        const lastScene = scenes[scenes.length - 1] || null;
        const target = lastScene?.targetWords || SCENE_TARGET_DEFAULT;
        const wordCount = (s) => (s || "").trim().split(/\s+/).filter(Boolean).length;
        const sceneScripts = (lastScene?.children || []).filter((c) => c.type === "script");
        const usedWords = sceneScripts.reduce(
          (n, c) => n + (c.lines || []).reduce((m, ln) => m + wordCount(stripCue(ln.text)), 0),
          0
        );
        const remaining = Math.max(0, target - usedWords);
        if (remaining < 20) {
          setErr(`This scene is already at its ${target}-word target (used ${usedWords}). Raise the target or generate a new scene.`);
          return;
        }
        const out = await callClaudeJSON({
          system: WS_DIALOGUE_SYSTEM,
          user: `${user}\n\n=== CONTINUATION BUDGET ===\nThe current scene's target length is ${target} words; about ${usedWords} have been spoken so far. Add roughly ${remaining} more words of dialogue, then stop.`,
          validate: (j) => (Array.isArray(j?.lines) && j.lines.length ? null : "missing lines"),
          apiKey,
        });
        const newLines = mergeConsecutiveSpeakers(out.lines.map(aiLine));
        // Append onto the last script child of the last scene, else add one.
        setBlocks((bs) => {
          const scenes = bs.filter((b) => b.type === "scene");
          if (!scenes.length)
            return [...bs, newWorkspaceBlock("scene", { children: [newWorkspaceBlock("script", { generated: true, lines: newLines })] })];
          const lastId = scenes[scenes.length - 1].id;
          return bs.map((b) => {
            if (b.id !== lastId) return b;
            const children = b.children || [];
            const lastScriptIdx = [...children].map((c) => c.type).lastIndexOf("script");
            if (lastScriptIdx === -1)
              return { ...b, children: [...children, newWorkspaceBlock("script", { generated: true, lines: newLines })] };
            return {
              ...b,
              // Re-merge at the seam so a continued speaker fuses onto the last line.
              children: children.map((c, i) => (i === lastScriptIdx ? { ...c, lines: mergeConsecutiveSpeakers([...c.lines, ...newLines]) } : c)),
            };
          });
        });
      } else if (key === "sound") {
        // Enumerate every script line in document order so the model can target
        // them by number, then weave its effects back in as inline "(...)" cues —
        // which stripCue/inlineSfxTags already exclude from voice synthesis.
        const refs = [];
        const numbered = [];
        for (const b of ws.blocks) {
          const kids = b.type === "scene" ? b.children || [] : [b];
          for (const c of kids) {
            if (c.type !== "script") continue;
            for (const ln of c.lines || []) {
              if (!ln.character && !ln.text) continue;
              refs.push({ blockId: c.id, lineId: ln.id });
              numbered.push(`${refs.length}. ${(ln.character || "—").toUpperCase()}: ${ln.text || ""}`);
            }
          }
        }
        if (!refs.length) {
          setErr("Add some script lines first — sound effects are placed inline within the dialogue.");
        } else {
          const out = await callClaudeJSON({
            system: WS_SOUND_SYSTEM,
            user: `${user}\n\n=== NUMBERED SCRIPT LINES ===\n${numbered.join("\n")}`,
            validate: (j) => (Array.isArray(j?.effects) && j.effects.length ? null : "missing effects"),
            apiKey,
          });
          // Collect cues per target line, keyed by block + line id.
          const edits = new Map();
          for (const e of out.effects || []) {
            const r = refs[Number(e.line) - 1];
            const sound = (e.sound || "").replace(/[()]/g, "").trim();
            if (!r || !sound) continue;
            const k = `${r.blockId}::${r.lineId}`;
            const ed = edits.get(k) || { starts: [], ends: [] };
            (e.position === "start" ? ed.starts : ed.ends).push(sound);
            edits.set(k, ed);
          }
          if (!edits.size) {
            setErr("The sound designer didn't return any placeable effects — try again.");
          } else {
            const withSfx = (text, ed) => {
              let t = (text || "").trim();
              for (const s of ed.starts) if (!t.includes(`(${s})`)) t = `(${s}) ${t}`.trim();
              for (const s of ed.ends) if (!t.includes(`(${s})`)) t = `${t} (${s})`.trim();
              return t;
            };
            const patchScript = (c) =>
              c.type === "script"
                ? { ...c, lines: (c.lines || []).map((ln) => { const ed = edits.get(`${c.id}::${ln.id}`); return ed ? { ...ln, text: withSfx(ln.text, ed) } : ln; }) }
                : c;
            setBlocks((bs) => bs.map((b) => (b.type === "scene" ? { ...b, children: (b.children || []).map(patchScript) } : patchScript(b))));
          }
        }
      } else if (key.startsWith("review:")) {
        const role = key.split(":")[1];
        const out = await callClaudeJSON({
          system: workspaceReviewSystem(role),
          user,
          validate: (j) => (typeof j?.review === "string" && j.review.trim() ? null : "missing review"),
          apiKey,
        });
        addChildToLastScene(newWorkspaceBlock("review", { role, generated: true, text: out.review.trim() }));
      }
    } catch (e) {
      setErr(e.message || "Action failed.");
    } finally {
      setBusy(null);
    }
  }

  const hasScript = ws.blocks.some(
    (b) => b.type === "scene" && (b.children || []).some((c) => c.type === "script" && (c.lines || []).some((l) => l.text?.trim()))
  );
  const canGenerate = !!ws.title.trim() && hasScript;

  return (
    <ScrollPane>
      <div className="mx-auto max-w-3xl pl-16">
        {/* Header: required metadata + actions */}
        <div className="mb-6 flex items-start justify-between gap-4">
          <div className="flex-1">
            <label className="mb-1 block text-[11px] font-semibold uppercase tracking-widest text-stone-400">
              Episode Title <span className="text-amber-600">*</span>
            </label>
            <input
              value={ws.title}
              onChange={(e) => setWorkspace((p) => ({ ...p, title: e.target.value }))}
              placeholder="The Last Train Home"
              className="w-full bg-transparent font-serif text-4xl tracking-tight text-stone-900 outline-none placeholder:text-stone-400"
            />
          </div>
          <div className="pt-5">
            <WSActionsMenu busy={busy} onAction={runAction} archived={archived} />
          </div>
        </div>

        <div className="mb-8">
          <label className="mb-1 block text-[11px] font-semibold uppercase tracking-widest text-stone-400">
            Synopsis <span className="text-amber-600">*</span>
          </label>
          <WSText
            value={ws.synopsis}
            onChange={(v) => setWorkspace((p) => ({ ...p, synopsis: v }))}
            placeholder="A washed-up detective receives a mysterious suitcase at an abandoned railway station…"
            className="text-base italic leading-relaxed text-stone-600"
          />
        </div>

        {busy && (
          <div className="mb-4 flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-800">
            <span className="h-2 w-2 animate-pulse rounded-full bg-amber-500" />
            {busy.startsWith("review:") ? "Gathering notes…" : "Generating…"}
          </div>
        )}
        {err && (
          <div className="mb-4 rounded-lg border border-red-300 bg-red-50 px-4 py-2 text-sm text-red-700">{err}</div>
        )}

        <WorkspaceAudioContext.Provider value={audioCtx}>
        <div className="border-t border-stone-100 pt-4 pb-28">
          {ws.blocks.length === 0 && (
            <div className="mb-2 rounded-xl border border-dashed border-stone-200 p-8 text-center text-sm text-stone-400">
              Add a scene to begin. Inside a scene, type <span className="font-mono text-stone-500">/</span> to add Script,
              Sound Design or notes. Or open <span className="font-medium text-stone-600">Actions</span> to have AI draft a scene.
            </div>
          )}
          {ws.blocks.map((b, i) => (
            <SceneContainer
              key={b.id}
              scene={b}
              index={i}
              cast={cast}
              locations={locations}
              onChange={(next) => updateBlock(b.id, next)}
              onMoveUp={() => moveBlock(b.id, -1)}
              onMoveDown={() => moveBlock(b.id, 1)}
              onDelete={() => deleteBlock(b.id)}
              onAddSceneAfter={() => insertAfter(b.id, newWorkspaceBlock("scene"))}
            />
          ))}
          <button
            onClick={() => addScene()}
            className="mt-2 flex items-center gap-2 rounded-lg border border-dashed border-stone-300 px-4 py-2.5 text-sm font-medium text-stone-500 transition-colors hover:border-amber-400 hover:text-amber-700"
          >
            <span className="text-base">❖</span> Add scene
          </button>
        </div>
        </WorkspaceAudioContext.Provider>

        {/* Transport / production bar — floats at the bottom of the viewport */}
        <div className="sticky bottom-0 z-30 bg-gradient-to-t from-white via-white to-transparent pt-6 pb-4">
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-stone-200 bg-white px-4 py-3 shadow-lg">
            <button
              onClick={player.toggle}
              disabled={!episode}
              className={
                "flex h-11 w-11 items-center justify-center rounded-full text-lg shadow transition-colors " +
                (episode ? "bg-stone-900 text-amber-50 hover:bg-amber-700" : "bg-stone-200 text-stone-400")
              }
              title={episode ? "Play episode" : "Generate audio first"}
            >
              {player.playing ? "❚❚" : "▶"}
            </button>
            <div className="min-w-[150px] flex-1">
              {episode ? (
                <>
                  <input
                    type="range"
                    min="0"
                    max={player.duration || 0}
                    step="0.05"
                    value={player.time}
                    onChange={(e) => player.seek(parseFloat(e.target.value))}
                    className="w-full accent-amber-600"
                  />
                  <div className="font-mono text-xs text-stone-500">
                    {fmtTime(player.time)} <span className="text-stone-400">/ {fmtTime(player.duration)}</span>
                    {episode.skipped?.length ? <span className="ml-2 text-amber-700">· {episode.skipped.length} skipped</span> : null}
                  </div>
                </>
              ) : (
                <div className="text-sm text-stone-400">No audio yet — generate the episode to play it here.</div>
              )}
            </div>
            {gen?.busy ? (
              <div className="flex items-center gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
                <span className="h-2 w-2 animate-pulse rounded-full bg-amber-500" />
                {gen.note} {gen.total ? `${gen.done}/${gen.total}` : ""}
              </div>
            ) : (
              <>
                {stale && <span className="rounded-full bg-amber-100 px-2 py-1 text-xs font-medium text-amber-800">script changed</span>}
                <button
                  onClick={onGenerateAudio}
                  disabled={!canGenerate}
                  className={
                    "rounded-lg px-4 py-2 text-sm font-semibold shadow-sm transition-colors " +
                    (canGenerate ? "bg-amber-700 text-amber-50 hover:bg-amber-800" : "bg-stone-200 text-stone-400")
                  }
                  title={canGenerate ? "" : "Add a title and at least one line of dialogue"}
                >
                  {episode ? (stale ? "↻ Regenerate audio" : "↻ Regenerate") : "♪ Generate audio"}
                </button>
                <button
                  onClick={onOpenMix}
                  disabled={!episode?.assets}
                  className={
                    "rounded-lg border px-4 py-2 text-sm font-semibold transition-colors " +
                    (episode?.assets ? "border-stone-300 text-stone-700 hover:border-amber-600 hover:text-amber-700" : "border-stone-200 text-stone-300")
                  }
                >
                  ▦ Mix Room
                </button>
                {episode?.wavBlob && (
                  <button
                    onClick={() => {
                      const url = URL.createObjectURL(episode.wavBlob);
                      const a = document.createElement("a");
                      a.href = url;
                      a.download = `${(ws.title || "episode").replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "episode"}.wav`;
                      document.body.appendChild(a);
                      a.click();
                      a.remove();
                      setTimeout(() => URL.revokeObjectURL(url), 5000);
                    }}
                    className="rounded-lg border border-stone-300 px-4 py-2 text-sm font-medium text-stone-700 transition-colors hover:border-amber-600 hover:text-amber-700"
                    title="Download the rendered mix as a WAV"
                  >
                    ↓ Download
                  </button>
                )}
              </>
            )}
            {libStatus && <span className="w-full text-xs text-stone-400">{libStatus}</span>}
            {error && <span className="w-full text-xs text-red-600">{error}</span>}
          </div>
        </div>
      </div>
    </ScrollPane>
  );
}

export default function TheStudio() {
  // Active podcast (show). Each podcast owns its own world / cast / locations /
  // episodes / history / audio library. The provider above sets the key on
  // this component so all per-podcast state resets cleanly on switch — these
  // wrappers therefore close over a stable `podcast` value for the whole
  // lifetime of the component.
  const { active: podcast } = usePodcasts();

  const stateLoad = () => (remoteEnabled ? loadStudioState(podcast) : idbStateGet());
  const stateSave = (data) => (remoteEnabled ? saveStudioState(podcast, data) : idbStatePut(data));

  const storePut = (rec) => (remoteEnabled ? dbEpisodePut(podcast, rec) : idbPut(rec));
  const storeGet = (id) => (remoteEnabled ? dbEpisodeGet(podcast, id) : idbGet(id));
  const storeDelete = (id) => (remoteEnabled ? dbEpisodeDelete(podcast, id) : idbDelete(id));
  const storeAll = () => (remoteEnabled ? dbEpisodeAll(podcast) : idbAll());

  const stageAudioPut = (locationId, rec) =>
    remoteEnabled ? dbSoundstagePut(podcast, locationId, rec) : idbStagePut(locationId, rec);
  const stageAudioGet = (locationId) =>
    remoteEnabled ? dbSoundstageGet(podcast, locationId) : idbStageGet(locationId);
  const stageAudioDelete = (locationId) =>
    (remoteEnabled ? dbSoundstageDelete(podcast, locationId) : idbStageDelete(locationId)).catch(() => {});

  const portraitPut = (key, bytes) =>
    remoteEnabled ? dbPortraitPut(podcast, key, bytes) : idbPortraitPut(key, bytes);
  const portraitGet = (key) =>
    remoteEnabled ? dbPortraitGet(podcast, key) : idbPortraitGet(key);
  const portraitDelete = (key) =>
    (remoteEnabled ? dbPortraitDelete(podcast, key) : idbPortraitDelete(key)).catch(() => {});

  const audioClipStore = (id, bytes, meta) =>
    remoteEnabled ? dbAudioClipPut(podcast, id, bytes, meta) : idbAudioClipPut(id, bytes);
  const audioClipLoad = (id) =>
    remoteEnabled ? dbAudioClipGet(podcast, id) : idbAudioClipGet(id);

  // Navigation: primary section → (for collections) selected item → tab view.
  // Initialized from the URL on first render; synced back to URL via useEffect below.
  const navigate = useNavigate();
  const _n0 = parseNavFromPath(useLocation().pathname);
  const [section, setSection] = useState(_n0.section);
  const [activeEpisodeId, setActiveEpisodeId] = useState(_n0.activeEpisodeId); // open episode record id | null
  const [locSel, setLocSel] = useState(_n0.locSel);
  const [locView, setLocView] = useState(_n0.locView); // overview | soundstage
  const [castSel, setCastSel] = useState(_n0.castSel);
  const [castView, setCastView] = useState(_n0.castView); // dossier | audition
  const [panelQuery, setPanelQuery] = useState("");

  // Legacy navigation shim — dead-coded pipeline JSX still calls this; only the
  // section cases matter now (episode/mixroom/studio are no-ops).
  function setTab(key) {
    if (["world", "cast", "locations", "settings", "episodes"].includes(key)) setSection(key);
  }

  // Keep the URL address bar in sync so refresh restores the current page.
  const _navPath = pathFromNav(section, activeEpisodeId, castSel, castView, locSel, locView);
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
  // Durable SFX bank: every sound prompt ever written, kept even after it's
  // deleted from the script so it stays reusable from the inline picker.
  const [savedSfx, setSavedSfx] = useState([]);
  const [workspace, setWorkspace] = useState(EMPTY_WORKSPACE);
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

  // Workspace audio: inline TTS/SFX generation + top-to-bottom playback live in
  // the Workspace now (Send to Production is gone). The Mix Room opens as a
  // full-screen overlay over the document.
  const [mixOpen, setMixOpen] = useState(false);

  // Auto re-render: the Mix Room render is local and free, so any edit re-renders
  // the mix automatically (debounced so a drag settles before rendering). The
  // manual button stays as a fallback. Retries once an in-flight render or
  // specialist pass finishes if edits are still pending.
  useEffect(() => {
    if (!mixOpen || !mixDirty || remixing || specBusy || !episode?.assets) return;
    const t = setTimeout(() => rerenderMix(), 300);
    return () => clearTimeout(t);
  }, [mixOpen, mixDirty, mixEdits, remixing, specBusy]); // eslint-disable-line

  const [wsGen, setWsGen] = useState(null); // { busy, done, total, note } while generating
  const [wsError, setWsError] = useState("");
  const [wsGate, setWsGate] = useState(null); // cost-confirm gate { manifest, lineRefs, chars, newChars, sfxCount }
  const [playingSig, setPlayingSig] = useState(null); // sig of the inline clip previewing now
  const [workingSig, setWorkingSig] = useState(null); // sig of the inline clip generating now
  const decodeCtxRef = useRef(null);
  const clipCtxRef = useRef(null);
  const clipSrcRef = useRef(null);

  // Episodes — first-class CRUD records (IndexedDB locally, Supabase when hosted).
  // Replaces both the singleton "current" workspace and the old Library.
  const [episodes, setEpisodes] = useState([]); // [{ id, title, logline, savedAt, duration, archived }]
  const [showArchived, setShowArchived] = useState(false);
  const [libStatus, setLibStatus] = useState("");
  const [importOpen, setImportOpen] = useState(false); // raw-text → AI import modal
  const [importText, setImportText] = useState("");
  const [importBusy, setImportBusy] = useState(false);
  const [importErr, setImportErr] = useState("");
  const generatedSigsRef = useRef(new Set()); // every clip sig generated for the open episode
  const docReadyRef = useRef(false); // gates autosave until an episode has finished loading
  const loadedEpisodeRef = useRef(null); // id of the episode currently loaded into the editor
  const activeArchivedRef = useRef(false); // archived flag of the open episode (preserved across autosaves)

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
          if (Array.isArray(s.savedSfx)) setSavedSfx(s.savedSfx);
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

        // Load the episodes list, then one-time migrate the legacy singleton
        // draft (studio_state.workspace) into a real episode record.
        await refreshEpisodes();
        const w = s?.workspace ? migrateWorkspace(s.workspace) : null;
        if (w && ((w.title || "").trim() || (w.synopsis || "").trim() || (w.blocks || []).length)) {
          const id = mintEpisodeId();
          const rec = {
            id, title: w.title || "", logline: w.synopsis || "", blocks: w.blocks || [],
            manifest: null, mixEdits: { clips: {} }, assetIndex: null, lineRefs: null,
            generatedSigs: [], duration: null, skipped: [], savedAt: Date.now(), updatedAt: Date.now(),
            migratedFrom: "workspace",
          };
          try {
            await storePut(rec);
            await refreshEpisodes();
            // Clear the legacy workspace from studio_state so we never migrate twice.
            const saved = remoteEnabled ? (s.settings || {}) : { elModel: s.settings?.elModel };
            await stateSave({ world: s.world, cast: s.cast, locations: s.locations, history: s.history || [], seed: s.seed || "", settings: saved });
            if (!_n0.activeEpisodeId) setActiveEpisodeId(id);
          } catch (e) { /* migration is best-effort */ }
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
        await stateSave({ world, cast, locations, history, seed, savedSfx, settings: saved });
        setSyncStatus("synced");
        setStateSaveTick((n) => n + 1);
      } catch (e) {
        setSyncStatus(`sync failed: ${e.message}`);
      }
    }, 1200);
    return () => clearTimeout(t);
  }, [world, cast, locations, history, settings, seed, savedSfx]);

  // Mix edits are persisted by the active-episode autosave effect (defined with
  // the episode CRUD functions below), which depends on `mixEdits`.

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

  /* ----------- Workspace audio: simple inline TTS + SFX generation ----------- */

  // Generate (or reuse from cache / clip store) a single clip and decode it into
  // the shared content-hash cache. `spec` is { kind, sig, line?|prompt?, duration? }.
  async function ensureClip(spec) {
    const cache = assetCacheRef.current;
    if (cache.has(spec.sig)) return cache.get(spec.sig).buffer;
    if (!decodeCtxRef.current) decodeCtxRef.current = new (window.AudioContext || window.webkitAudioContext)();
    // Request-id of an already-generated neighbour (if any), so this clip stitches
    // onto it. Available when re-generating between existing clips; best-effort mid-render.
    const ridOf = (s) => (s && cache.get(s)?.requestId) || null;
    let bytes = await audioClipLoad(spec.sig).catch(() => null);
    let requestId = "";
    if (!bytes) {
      const key = settings.elKey.trim();
      bytes = await withRetry(async () => {
        if (spec.kind === "dialogue") {
          const ch = resolveCharacter(cast, spec.line.character);
          if (!ch || !ch.voiceId) throw new Error(`No voice mapped for "${spec.line.character}"`);
          const vs = { ...ch.settings, ...(spec.line.voice_settings || {}) };
          const r = await ttsBytes(key, ch.voiceId, spec.line.text, vs, settings.elModel, {
            previousText: spec.line.previous_text,
            nextText: spec.line.next_text,
            previousRequestIds: ridOf(spec.prevSig) ? [ridOf(spec.prevSig)] : [],
            nextRequestIds: ridOf(spec.nextSig) ? [ridOf(spec.nextSig)] : [],
          });
          requestId = r.requestId;
          return r.bytes;
        }
        return await soundBytes(key, spec.prompt, spec.duration ?? 3);
      });
      const meta =
        spec.kind === "dialogue"
          ? { type: "tts", text: spec.line.text, voiceId: resolveCharacter(cast, spec.line.character)?.voiceId, model: settings.elModel, requestId }
          : { type: "sfx", prompt: spec.prompt, durationSeconds: spec.duration ?? 3 };
      // Persist the clip to the shared content-addressed store BEFORE returning so
      // the episode can rehydrate it on reload. Surface failures rather than
      // swallowing them — a silent miss is why audio "disappears" after a reload.
      try {
        await audioClipStore(spec.sig, bytes, meta);
      } catch (e) {
        setWsError(`Audio clip failed to store (${e.message}) — it may not survive a reload.`);
      }
    }
    const buffer = await decodeCtxRef.current.decodeAudioData(bytes.slice(0));
    cache.set(spec.sig, { bytes, buffer, requestId });
    generatedSigsRef.current.add(spec.sig); // remembered on the episode record for rehydration
    return buffer;
  }

  // A scene's ambience bed from its location's baked soundstage loop — rendered
  // locally through Resonance (zero ElevenLabs spend). The baked WAV is written to
  // the shared clip store so the episode rehydrates without re-baking. `p` carries
  // { sig, stage, stageLocId }.
  async function ensureStageLoop(p) {
    const cache = assetCacheRef.current;
    if (cache.has(p.sig)) return cache.get(p.sig).buffer;
    if (!decodeCtxRef.current) decodeCtxRef.current = new (window.AudioContext || window.webkitAudioContext)();
    const decode = decodeCtxRef.current;
    // A baked loop saved on an earlier run? reuse it.
    let bytes = await audioClipLoad(p.sig).catch(() => null);
    if (bytes) {
      const buffer = await decode.decodeAudioData(bytes.slice(0));
      cache.set(p.sig, { bytes, buffer });
      generatedSigsRef.current.add(p.sig);
      return buffer;
    }
    // Pull the location's sound bank into the cache, then bake the loop.
    if ((p.stage.sounds || []).some((s) => !cache.get(stageSoundSig(s)))) {
      const rec = await stageAudioGet(p.stageLocId);
      for (const [sig, b] of Object.entries(rec?.assetBytes || {}))
        if (!cache.has(sig)) cache.set(sig, { bytes: b, buffer: await decode.decodeAudioData(b.slice(0)) });
    }
    const rendered = await bakeSoundstageLoop(p.stage, (sig) => cache.get(sig)?.buffer || null);
    if (!rendered) throw new Error("soundstage has no generated audio yet");
    const wav = await audioBufferToWavBlob(rendered).arrayBuffer();
    cache.set(p.sig, { bytes: wav, buffer: rendered });
    try { await audioClipStore(p.sig, wav, { type: "ambience", prompt: `soundstage:${p.stageLocId}` }); } catch (e) {}
    generatedSigsRef.current.add(p.sig);
    return rendered;
  }

  // Derive the full asset plan (dialogue + sfx + ambience) from a manifest. The
  // single source of truth for both generation and rehydration, so the sigs always
  // line up with what's in the shared clip bank. Each entry carries everything
  // needed to BOTH generate the clip and place it on the timeline.
  function manifestAssetPlan(manifest) {
    const plan = [];
    (manifest.scenes || []).forEach((sc, si) => {
      const loc = sc.locationId ? locations.find((l) => l.id === sc.locationId) : null;
      if (loc && locStageReady(loc)) {
        const stage = loc.soundstage;
        plan.push({ kind: "ambience", sceneIndex: si, sig: stageBakeSig(stage), stage, stageLocId: loc.id, duration: stage.loopSeconds, label: `Ambience · ${loc.name}` });
      } else if (sc.ambience?.prompt) {
        plan.push({ kind: "ambience", sceneIndex: si, sig: soundSig(sc.ambience.prompt, 20), prompt: sc.ambience.prompt, duration: 20, label: `Ambience · scene ${si + 1}` });
      }
      (sc.sfx || []).forEach((s, i) =>
        plan.push({ kind: "sfx", sceneIndex: si, sfxIndex: i, sig: soundSig(s.prompt, s.duration_s ?? 3), prompt: s.prompt, duration: s.duration_s ?? 3, label: s.prompt })
      );
      // Enrich each line with its neighbours' spoken text (previous_text / next_text)
      // so separately-generated clips keep prosody continuity; carry neighbour sigs
      // so request-id stitching can resolve them at generation time.
      const lines = sc.lines || [];
      const continuity = modelSupportsContinuity(settings.elModel);
      const enriched = lines.map((ln, li) => ({
        ...ln,
        previous_text: continuity ? lineContext(lines[li - 1]) : "",
        next_text: continuity ? lineContext(lines[li + 1]) : "",
      }));
      const sigs = enriched.map((l) => dialogueSig(cast, l, settings.elModel));
      // ElevenLabs only accepts previous_request_ids / next_request_ids from the
      // SAME voice — passing a different speaker's id deterministically 400s. Only
      // carry a neighbour sig when that neighbour shares this line's character.
      const sameChar = (a, b) => a && b && (a.character || "").trim() === (b.character || "").trim();
      enriched.forEach((line, li) =>
        plan.push({
          kind: "dialogue", sceneIndex: si, lineIndex: li, sig: sigs[li], line, label: line.character,
          prevSig: continuity && li > 0 && sameChar(lines[li - 1], line) ? sigs[li - 1] : null,
          nextSig: continuity && li < enriched.length - 1 && sameChar(lines[li + 1], line) ? sigs[li + 1] : null,
        })
      );
    });
    return plan;
  }

  const placeAsset = (assets, p, buffer) => {
    if (p.kind === "dialogue") assets.dialogue.set(`${p.sceneIndex}-${p.lineIndex}`, buffer);
    else if (p.kind === "ambience") assets.ambience.set(p.sceneIndex, buffer);
    else assets.sfx.set(`${p.sceneIndex}-${p.sfxIndex}`, buffer);
  };

  const planToAssetIndex = (plan) =>
    plan.map((p) => ({
      key: p.kind === "dialogue" ? `dlg-${p.sceneIndex}-${p.lineIndex}` : p.kind === "ambience" ? `amb-${p.sceneIndex}` : `sfx-${p.sceneIndex}-${p.sfxIndex}`,
      sig: p.sig,
      kind: p.kind,
      sceneIndex: p.sceneIndex,
      lineIndex: p.lineIndex ?? null,
      sfxIndex: p.sfxIndex ?? null,
      bedIndex: null,
      label: p.label || "",
    }));

  // Play a cached clip (inline ♪/▶ preview). Stops any clip already previewing.
  function playClip(sig) {
    const c = assetCacheRef.current.get(sig);
    if (!c) return;
    if (!clipCtxRef.current) clipCtxRef.current = new (window.AudioContext || window.webkitAudioContext)();
    const ctx = clipCtxRef.current;
    if (ctx.state === "suspended") ctx.resume();
    try { clipSrcRef.current?.stop(); } catch (e) {}
    const src = ctx.createBufferSource();
    src.buffer = c.buffer;
    src.connect(ctx.destination);
    src.onended = () => setPlayingSig((s) => (s === sig ? null : s));
    src.start();
    clipSrcRef.current = src;
    setPlayingSig(sig);
  }

  // Inline single-clip generate-and-preview, triggered from a line / sound item.
  async function generateClipInteractive(kind, payload) {
    setWsError("");
    if (!settings.elKey.trim()) {
      setWsError("Add an ElevenLabs API key in Settings to generate audio.");
      return;
    }
    const sig = kind === "dialogue" ? dialogueSig(cast, payload.line, settings.elModel) : soundSig(payload.prompt, 3);
    if (assetCacheRef.current.has(sig)) { playClip(sig); return; }
    setWorkingSig(sig);
    try {
      await ensureClip(kind === "dialogue" ? { kind, sig, line: payload.line } : { kind, sig, prompt: payload.prompt, duration: 3 });
      setCacheTick((n) => n + 1);
      playClip(sig);
      saveActiveEpisode(); // persist the new sig onto the episode record
    } catch (e) {
      setWsError(e.message || "Generation failed.");
    } finally {
      setWorkingSig(null);
    }
  }

  // The audio API handed to the Workspace document (inline controls read it from
  // context). cacheTick is in the deps so readiness re-evaluates after a clip lands.
  // Fold any sound prompt currently in the document into the durable bank so it
  // survives later deletion from the script.
  useEffect(() => {
    const inDoc = collectSfxBank(workspace);
    if (!inDoc.length) return;
    setSavedSfx((prev) => {
      const seen = new Set(prev);
      const added = inDoc.filter((p) => !seen.has(p));
      return added.length ? [...prev, ...added] : prev;
    });
  }, [workspace]);

  // The bank shown in the inline picker: prompts in the current episode first
  // (ranked by usage), then everything else ever saved.
  const sfxBank = React.useMemo(() => {
    const inDoc = collectSfxBank(workspace);
    const inDocSet = new Set(inDoc);
    return [...inDoc, ...savedSfx.filter((p) => !inDocSet.has(p))];
  }, [workspace, savedSfx]);
  const wsAudio = React.useMemo(
    () => ({
      dialogueSig: (ln) => dialogueSig(cast, ln, settings.elModel),
      soundSig: (prompt) => soundSig(prompt, 3),
      isReady: (sig) => !!sig && assetCacheRef.current.has(sig),
      playingSig,
      workingSig,
      play: playClip,
      generate: generateClipInteractive,
      sfxBank,
    }),
    [cast, settings.elModel, playingSig, workingSig, cacheTick, sfxBank] // eslint-disable-line
  );

  // Open the cost-confirm gate for a whole-document render.
  function openWorkspaceGate() {
    setWsError("");
    const { manifest, lineRefs } = workspaceToManifest(workspace, cast, locations);
    if (!manifest.scenes.some((s) => s.lines.length)) {
      setWsError("Write at least one line of dialogue before generating audio.");
      return;
    }
    let chars = 0;
    let newChars = 0;
    manifest.scenes.forEach((s) =>
      (s.lines || []).forEach((ln) => {
        chars += ln.text.length;
        if (!assetCacheRef.current.has(dialogueSig(cast, ln, settings.elModel))) newChars += ln.text.length;
      })
    );
    const sfxCount = manifest.scenes.reduce((a, s) => a + (s.sfx || []).length, 0);
    // Ambience beds: soundstage loops are baked locally (free); a location's
    // ambience prompt is generated via ElevenLabs sound generation.
    let stageBeds = 0;
    let ambBeds = 0;
    manifest.scenes.forEach((s) => {
      const loc = s.locationId ? locations.find((l) => l.id === s.locationId) : null;
      if (loc && locStageReady(loc)) stageBeds += 1;
      else if (s.ambience?.prompt) ambBeds += 1;
    });
    setWsGate({ manifest, lineRefs, chars, newChars, sfxCount, ambBeds, stageBeds });
  }

  // Generate every clip (dialogue + SFX), build the timeline, render the mix and
  // store the result as the current episode — the same shape the Mix Room and
  // playback expect, minus the LLM director/producer/mixer passes.
  async function runWorkspaceAudio(manifest, lineRefs) {
    setWsGate(null);
    setWsError("");
    if (!settings.elKey.trim()) {
      setWsError("Add an ElevenLabs API key in Settings to generate audio.");
      return;
    }
    const assets = { dialogue: new Map(), ambience: new Map(), beds: new Map(), sfx: new Map(), intro: null, outro: null };
    const plan = manifestAssetPlan(manifest);
    const skipped = [];
    let done = 0;
    setWsGen({ busy: true, done: 0, total: plan.length, note: "Generating audio…" });
    const tasks = plan.map((p) => async () => {
      try {
        const buffer = p.kind === "ambience" && p.stage ? await ensureStageLoop(p) : await ensureClip(p);
        placeAsset(assets, p, buffer);
      } catch (e) {
        const label = p.kind === "dialogue" ? `${p.line.character}: "${(p.line.text || "").slice(0, 24)}…"` : p.prompt || `ambience scene ${p.sceneIndex + 1}`;
        skipped.push(`${label} — ${(e?.message || "unknown").slice(0, 120)}`);
      }
      done++;
      setWsGen({ busy: true, done, total: plan.length, note: "Generating audio…" });
    });
    try {
      await runPool(tasks, 3);
      setCacheTick((n) => n + 1);
      if (assets.dialogue.size === 0 && assets.sfx.size === 0)
        throw new Error("Nothing generated — check your ElevenLabs key and that characters have voices mapped.");
      setWsGen({ busy: true, done: plan.length, total: plan.length, note: "Mixing…" });
      const tl = buildTimeline(manifest, assets, mixEditsRef.current);
      const rendered = await renderMix(tl);
      const wavBlob = audioBufferToWavBlob(rendered);
      const assetIndex = planToAssetIndex(plan);
      const docSig = workspaceAudioSig(workspace, cast, locations);
      setEpisode({
        manifest,
        mixedManifest: manifest,
        buffer: rendered,
        wavBlob,
        lineTimings: tl.lineTimings,
        sceneMarkers: tl.sceneMarkers,
        lineRefs,
        docSig,
        skipped,
        assets,
        assetIndex,
      });
      setMixDirty(false);
      setWsGen(null);

      // Persist the mix metadata IMMEDIATELY (not via the debounced autosave,
      // which a navigation could cancel). The rendered WAV is never stored — it's
      // rebuilt on open from manifest + mixEdits + the clips in the shared bank.
      if (activeEpisodeId) {
        const rec = {
          id: activeEpisodeId,
          title: workspace.title || "",
          logline: workspace.synopsis || "",
          blocks: workspace.blocks || [],
          manifest,
          mixEdits: mixEditsRef.current,
          assetIndex,
          lineRefs,
          docSig,
          generatedSigs: [...generatedSigsRef.current],
          duration: rendered.duration,
          skipped,
          savedAt: Date.now(),
          updatedAt: Date.now(),
        };
        try {
          await storePut(rec);
          refreshEpisodes();
        } catch (e) {
          setWsError(`Audio generated but the episode failed to save: ${e.message}`);
        }
      }
    } catch (e) {
      setWsError(e.message || "Audio generation failed.");
      setWsGen(null);
    }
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
      // Neighbour spoken text (previous_text / next_text) + neighbour sigs for
      // request-id stitching — keeps separately-generated clips continuous.
      // Some models (e.g. eleven_v3) reject these fields, so gate on model
      // support and only stitch within a single voice.
      const lines = sc.lines || [];
      const continuity = modelSupportsContinuity(settings.elModel);
      const enriched = lines.map((ln, li) => ({
        ...ln,
        previous_text: continuity ? lineContext(lines[li - 1]) : "",
        next_text: continuity ? lineContext(lines[li + 1]) : "",
      }));
      const sigs = enriched.map((l) => dialogueSig(cast, l, settings.elModel));
      const sameChar = (a, b) => a && b && (a.character || "").trim() === (b.character || "").trim();
      enriched.forEach((line, li) =>
        plan.push({
          kind: "dialogue", key: `dlg-${si}-${li}`, sceneIndex: si, lineIndex: li,
          label: `${line.character} · "${(line.text || "").slice(0, 30)}…"`, line,
          sig: sigs[li],
          prevSig: continuity && li > 0 && sameChar(lines[li - 1], line) ? sigs[li - 1] : null,
          nextSig: continuity && li < enriched.length - 1 && sameChar(lines[li + 1], line) ? sigs[li + 1] : null,
        })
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
          skipped.push(`${p.label} — ${(e?.message || "unknown").slice(0, 120)}`);
          setAsset(p.key, "failed");
        }
      } else {
        setAsset(p.key, "working");
        try {
          let bytes = await audioClipLoad(p.sig);
          let requestId = "";
          if (!bytes) {
            const ridOf = (s) => (s && cache.get(s)?.requestId) || null;
            bytes = await withRetry(async () => {
              if (p.kind === "dialogue") {
                const ch = resolveCharacter(cast, p.line.character);
                if (!ch || !ch.voiceId) throw new Error(`no voice mapped for "${p.line.character}"`);
                const vs = { ...ch.settings, ...(p.line.voice_settings || {}) };
                const r = await ttsBytes(key, ch.voiceId, p.line.text, vs, settings.elModel, {
                  previousText: p.line.previous_text,
                  nextText: p.line.next_text,
                  previousRequestIds: ridOf(p.prevSig) ? [ridOf(p.prevSig)] : [],
                  nextRequestIds: ridOf(p.nextSig) ? [ridOf(p.nextSig)] : [],
                });
                requestId = r.requestId;
                return r.bytes;
              }
              return await soundBytes(key, p.prompt, p.duration);
            });
            const meta = p.kind === "dialogue"
              ? { type: "tts", text: p.line.text, voiceId: resolveCharacter(cast, p.line.character)?.voiceId, model: settings.elModel, requestId }
              : { type: "sfx", prompt: p.prompt, durationSeconds: p.duration };
            audioClipStore(p.sig, bytes, meta).catch(() => {});
          }
          // decodeAudioData detaches its input — decode a copy, keep the raw
          // bytes for the episode library.
          const buffer = await decodeCtx.decodeAudioData(bytes.slice(0));
          cache.set(p.sig, { bytes, buffer, requestId });
          place(p, buffer);
          setAsset(p.key, "done");
        } catch (e) {
          skipped.push(`${p.label} — ${(e?.message || "unknown").slice(0, 120)}`);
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
      await stateSave({ world, cast, locations: newLocations, history, seed, savedSfx, settings: saved });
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

      const merged = { ...mixEditsRef.current, clips: { ...(mixEditsRef.current.clips || {}) } };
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

  /* ------------------------- Episodes (CRUD records) ------------------------ */

  async function refreshEpisodes() {
    try {
      const all = (await storeAll()) || [];
      setEpisodes(
        all
          .map((r) => ({ id: r.id, title: r.title, logline: r.logline, savedAt: r.savedAt, duration: r.duration, archived: !!r.archived }))
          .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0))
      );
    } catch (e) {
      setLibStatus(`Episodes unavailable: ${e.message}`);
    }
  }

  // The lightweight record persisted for the open episode — document + last
  // render metadata + mix edits + the sigs of every clip generated for it.
  // No audio bytes (those live in the shared audio_clips store) and no show
  // data (world/cast/locations stay global).
  function buildActiveRecord(extra = {}) {
    return {
      id: activeEpisodeId,
      title: workspace.title || "",
      logline: workspace.synopsis || "",
      blocks: workspace.blocks || [],
      archived: activeArchivedRef.current,
      manifest: episode?.manifest || null,
      mixEdits: mixEditsRef.current,
      assetIndex: episode?.assetIndex || null,
      lineRefs: episode?.lineRefs || null,
      docSig: episode?.docSig || null,
      generatedSigs: [...generatedSigsRef.current],
      duration: episode?.buffer?.duration || null,
      skipped: episode?.skipped || [],
      savedAt: Date.now(),
      updatedAt: Date.now(),
      ...extra,
    };
  }

  async function saveActiveEpisode() {
    // Only persist when the loaded document IS the active episode and its load has
    // finished — never write one episode's content under another's id.
    if (!activeEpisodeId || loadedEpisodeRef.current !== activeEpisodeId || !docReadyRef.current) return;
    try {
      const rec = buildActiveRecord();
      await storePut(rec);
      setEpisodes((prev) => {
        const meta = { id: rec.id, title: rec.title, logline: rec.logline, savedAt: rec.savedAt, duration: rec.duration };
        const i = prev.findIndex((e) => e.id === rec.id);
        if (i < 0) return [meta, ...prev];
        const copy = prev.slice();
        copy[i] = meta;
        return copy;
      });
    } catch (e) {
      setLibStatus(`Save failed: ${e.message}`);
    }
  }

  // Rehydrate a record into the editor. The mix is NOT stored as audio — it's
  // rebuilt from the document (manifest + mix edits) and the clips in the shared
  // bank: derive the asset plan from the current document, pull each clip by sig
  // (baking soundstage loops locally if needed), then build + render the mix. This
  // is self-healing — it works even for records that predate stored render
  // metadata, and reflects edits made since the last generate. Never touches
  // world/cast/locations.
  async function loadRecordIntoEditor(rec) {
    docReadyRef.current = false;
    const blocks =
      rec.blocks && rec.blocks.length
        ? rec.blocks
        : rec.manifest
        ? manifestToWorkspaceBlocks(rec.manifest)
        : [];
    const ws = { title: rec.title || "", synopsis: rec.logline || "", blocks };
    setWorkspace(ws);
    const edits = rec.mixEdits || { clips: {} };
    mixEditsRef.current = edits;
    _setMixEdits(edits);
    setMixDirty(false);
    generatedSigsRef.current = new Set(rec.generatedSigs || []);
    activeArchivedRef.current = !!rec.archived;

    const cache = assetCacheRef.current;
    if (!decodeCtxRef.current) decodeCtxRef.current = new (window.AudioContext || window.webkitAudioContext)();
    const decode = decodeCtxRef.current;
    // Seed the cache with any legacy embedded stems (old export/library format).
    for (const [sig, b] of Object.entries(rec.assetBytes || {})) {
      if (cache.has(sig)) continue;
      try { cache.set(sig, { bytes: b, buffer: await decode.decodeAudioData(b.slice(0)) }); } catch (e) {}
    }

    const { manifest, lineRefs } = workspaceToManifest(ws, cast, locations);
    const plan = manifestAssetPlan(manifest);

    if (!plan.length) {
      setEpisode(null);
      setMixDirty(false);
      docReadyRef.current = true;
      return;
    }

    const assets = { dialogue: new Map(), ambience: new Map(), beds: new Map(), sfx: new Map(), intro: null, outro: null };
    let missing = 0;
    for (const p of plan) {
      let buffer = cache.get(p.sig)?.buffer;
      if (!buffer) {
        const bytes = await audioClipLoad(p.sig).catch(() => null);
        if (bytes) {
          try { buffer = await decode.decodeAudioData(bytes.slice(0)); cache.set(p.sig, { bytes, buffer }); } catch (e) {}
        }
      }
      if (!buffer && p.kind === "ambience" && p.stage) {
        // soundstage loop isn't in the bank yet — bake it locally (free)
        try { buffer = await ensureStageLoop(p); } catch (e) {}
      }
      if (buffer) placeAsset(assets, p, buffer);
      else missing++;
    }
    setCacheTick((n) => n + 1);

    if (assets.dialogue.size === 0 && assets.sfx.size === 0 && assets.ambience.size === 0) {
      setEpisode(null);
      setMixDirty(false);
      docReadyRef.current = true;
      setLibStatus("No generated audio found in the bank for this episode — generate it to hear the mix.");
      return;
    }

    try {
      const tl = buildTimeline(manifest, assets, edits);
      const rendered = await renderMix(tl);
      setEpisode({
        manifest,
        mixedManifest: manifest,
        buffer: rendered,
        wavBlob: audioBufferToWavBlob(rendered),
        lineTimings: tl.lineTimings,
        sceneMarkers: tl.sceneMarkers,
        lineRefs,
        docSig: workspaceAudioSig(ws, cast, locations),
        skipped: [],
        assets,
        assetIndex: planToAssetIndex(plan),
      });
      setLibStatus(missing ? `${missing} clip(s) not in the bank yet — regenerate to fill them in.` : "");
    } catch (e) {
      setEpisode(null);
      setLibStatus(`Mix rebuild failed: ${e.message}`);
    }
    setMixDirty(false);
    docReadyRef.current = true;
  }

  async function createEpisode(initial) {
    const id = mintEpisodeId();
    const title = initial?.title || "";
    const logline = initial?.synopsis || "";
    const rec = {
      id, title, logline, blocks: initial?.blocks || [], manifest: null, mixEdits: { clips: {} },
      assetIndex: null, lineRefs: null, generatedSigs: [], duration: null, skipped: [], archived: false,
      savedAt: Date.now(), updatedAt: Date.now(),
    };
    try {
      await storePut(rec);
    } catch (e) {
      setLibStatus(`Create failed: ${e.message}`);
      return;
    }
    setEpisodes((prev) => [{ id, title, logline, savedAt: rec.savedAt, duration: null, archived: false }, ...prev]);
    setSection("episodes");
    setActiveEpisodeId(id); // the load effect rehydrates the record
  }

  // Import: paste raw text → Claude structures it into scenes/script/sfx → new episode.
  async function importEpisodeFromText(text) {
    if (!text.trim()) return;
    if (!settings.anthropicKey.trim()) {
      setImportErr("Add an Anthropic API key in Settings to use AI import.");
      return;
    }
    setImportBusy(true);
    setImportErr("");
    try {
      const ctx = workspaceContext(world, cast, locations);
      const out = await callClaudeJSON({
        system: WS_IMPORT_SYSTEM,
        user: `${ctx}\n\n=== RAW TEXT TO STRUCTURE ===\n${text.trim()}`,
        validate: (j) => (Array.isArray(j?.scenes) && j.scenes.length ? null : "missing scenes"),
        apiKey: settings.anthropicKey,
      });
      const blocks = (out.scenes || []).map((sc) => {
        const children = [];
        const lines = (sc.lines || []).filter((l) => (l.text || "").trim());
        if (lines.length)
          children.push(
            newWorkspaceBlock("script", {
              generated: true,
              lines: mergeConsecutiveSpeakers(
                lines.map((l) => ({
                  id: wsUid(),
                  character: l.character || "",
                  delivery: "",
                  text: (l.delivery || "").trim() ? `[${l.delivery.trim()}] ${l.text.trim()}` : (l.text || "").trim(),
                }))
              ),
            })
          );
        const sounds = (sc.sounds || []).map((s) => (s || "").trim()).filter(Boolean);
        if (sounds.length) children.push(newWorkspaceBlock("sound", { generated: true, text: sounds.join("\n") }));
        return newWorkspaceBlock("scene", { name: sc.name || "", location: sc.location || "", generated: true, children });
      });
      setImportOpen(false);
      setImportText("");
      await createEpisode({ title: out.title || "", synopsis: out.synopsis || "", blocks });
    } catch (e) {
      setImportErr(e.message || "Import failed.");
    } finally {
      setImportBusy(false);
    }
  }

  async function deleteEpisode(id) {
    if (!window.confirm("Delete this episode? This can't be undone.")) return;
    try {
      await storeDelete(id);
    } catch (e) {
      setLibStatus(`Delete failed: ${e.message}`);
      return;
    }
    setEpisodes((prev) => prev.filter((e) => e.id !== id));
    if (activeEpisodeId === id) {
      loadedEpisodeRef.current = null;
      setActiveEpisodeId(null);
      setEpisode(null);
      setWorkspace(EMPTY_WORKSPACE);
    }
  }

  // Archive / unarchive an episode (id defaults to the open one). Archived episodes
  // are hidden from the list unless "Show archived" is on. The record is preserved.
  async function setEpisodeArchived(id, archived) {
    try {
      const rec = await storeGet(id);
      if (!rec) return;
      await storePut({ ...rec, archived, updatedAt: Date.now() });
    } catch (e) {
      setLibStatus(`${archived ? "Archive" : "Unarchive"} failed: ${e.message}`);
      return;
    }
    if (activeEpisodeId === id) activeArchivedRef.current = archived;
    setEpisodes((prev) => prev.map((e) => (e.id === id ? { ...e, archived } : e)));
    // Archiving the open episode closes it (it's about to leave the visible list).
    if (archived && activeEpisodeId === id) {
      loadedEpisodeRef.current = null;
      setActiveEpisodeId(null);
      setEpisode(null);
      setWorkspace(EMPTY_WORKSPACE);
    }
  }

  async function duplicateEpisode(id) {
    try {
      const rec = await storeGet(id);
      if (!rec) return;
      const copy = { ...rec, id: mintEpisodeId(), title: `${rec.title || "Untitled"} (copy)`, savedAt: Date.now(), updatedAt: Date.now() };
      await storePut(copy);
      await refreshEpisodes();
      setActiveEpisodeId(copy.id);
    } catch (e) {
      setLibStatus(`Duplicate failed: ${e.message}`);
    }
  }

  async function exportEpisodeFile(id) {
    setLibStatus("Exporting…");
    try {
      const rec = await storeGet(id);
      if (!rec) throw new Error("episode not found");
      // Bundle the audio bytes (pulled from the shared clip store / cache) so the
      // export is self-contained.
      const assetBytes = {};
      const sigs = new Set([...(rec.generatedSigs || []), ...((rec.assetIndex || []).map((a) => a.sig))]);
      for (const sig of sigs) {
        const bytes = assetCacheRef.current.get(sig)?.bytes || (await audioClipLoad(sig).catch(() => null));
        if (bytes) assetBytes[sig] = bytesToB64(bytes);
      }
      const out = { ...rec, assetBytes, __format: "the-studio-episode", __v: 2 };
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

  // Load the active episode whenever the route id changes. Waits for studio state
  // (cast/locations) so the rebuilt mix's content-hash sigs match the clip bank.
  useEffect(() => {
    if (!activeEpisodeId) { docReadyRef.current = false; setEpisode(null); return; }
    if (stateLoading) return; // cast/locations not ready yet — re-runs when they are
    if (loadedEpisodeRef.current === activeEpisodeId) return;
    loadedEpisodeRef.current = activeEpisodeId;
    docReadyRef.current = false; // block autosave until this episode finishes loading (no A→B bleed)
    setEpisode(null); // reset the transport immediately so it never plays the previous episode
    (async () => {
      try {
        const rec = await storeGet(activeEpisodeId);
        if (rec) await loadRecordIntoEditor(rec);
        else setLibStatus("Episode not found.");
      } catch (e) {
        setLibStatus(`Open failed: ${e.message}`);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeEpisodeId, stateLoading]);

  // Debounced autosave of the open episode's document + render metadata.
  useEffect(() => {
    if (!activeEpisodeId || !docReadyRef.current) return;
    const t = setTimeout(() => { saveActiveEpisode(); }, 1200);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace, mixEdits, episode, activeEpisodeId]);

  async function importEpisodeFile(file) {
    setLibStatus("Importing…");
    try {
      const j = JSON.parse(await file.text());
      if (j.__format !== "the-studio-episode") throw new Error("not a Studio episode file");
      j.assetBytes = Object.fromEntries(Object.entries(j.assetBytes || {}).map(([k, v]) => [k, b64ToBytes(v)]));
      delete j.__format;
      delete j.__v;
      j.id = j.id || mintEpisodeId();
      await storePut(j);
      setLibStatus(`Imported "${j.title}"`);
      refreshEpisodes();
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
        const { bytes } = await withRetry(() => ttsBytes(key, voiceId, text, c.settings, settings.elModel));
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

  /* --------------------------------- Render --------------------------------- */

  const NAV_PRODUCTION = [
    { key: "episodes", label: "Episodes", icon: "♫" },
  ];
  const NAV_SHOW = [
    { key: "world", label: "World", icon: "✦" },
    { key: "cast", label: "Cast", icon: "☻" },
    { key: "locations", label: "Locations", icon: "⌂" },
  ];
  const COLLECTIONS = ["episodes", "locations", "cast"];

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
          <PodcastSwitcher />
          <div className="text-xs text-stone-400 mt-1">
            {world.showTitle ? `${world.showTitle} · ` : ""}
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
          const archivedCount = episodes.filter((e) => e.archived).length;
          const shown = episodes.filter(
            (e) =>
              (showArchived ? e.archived : !e.archived) &&
              (!q || (e.title || "").toLowerCase().includes(q) || (e.logline || "").toLowerCase().includes(q))
          );
          return (
            <ListPanel
              search={panelQuery}
              onSearch={setPanelQuery}
              searchPlaceholder="Search episodes…"
              action={
                <div className="flex items-center gap-1.5">
                  <button
                    onClick={() => { setImportErr(""); setImportText(""); setImportOpen(true); }}
                    disabled={generating}
                    className="rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs font-semibold text-stone-600 transition-colors hover:border-amber-600 hover:text-amber-700"
                    title="Import raw text and format it into an episode with AI"
                  >
                    ⇪ Import
                  </button>
                  <button onClick={() => createEpisode()} disabled={generating} className={createBtnCls}>
                    + Create
                  </button>
                </div>
              }
            >
              {stateLoading && [0, 1].map((i) => (
                <div key={i} className="w-full rounded-lg px-3 py-2.5 mb-1 animate-pulse">
                  <div className="h-3 w-3/4 bg-stone-200 rounded mb-1.5" />
                  <div className="h-2.5 w-1/2 bg-stone-100 rounded" />
                </div>
              ))}
              {!stateLoading && episodes.length === 0 && <ListEmpty>No episodes yet — create one.</ListEmpty>}
              {!stateLoading && episodes.length > 0 && shown.length === 0 && (
                <ListEmpty>{showArchived ? "No archived episodes." : "No episodes match."}</ListEmpty>
              )}
              {shown.map((e) => (
                <ListItem
                  key={e.id}
                  active={activeEpisodeId === e.id}
                  onClick={() => setActiveEpisodeId(e.id)}
                  title={e.title || "Untitled episode"}
                  subtitle={e.logline || "Draft"}
                  meta={e.duration ? fmtTime(e.duration) : null}
                />
              ))}
              {!stateLoading && (archivedCount > 0 || showArchived) && (
                <button
                  onClick={() => setShowArchived((v) => !v)}
                  className="mt-2 w-full px-3 py-2 text-left text-xs font-medium text-stone-400 hover:text-amber-700 transition-colors"
                >
                  {showArchived ? "‹ Back to active episodes" : `⌄ Archived (${archivedCount})`}
                </button>
              )}
            </ListPanel>
          );
        })()}

      {/* Import raw text → AI-structured episode */}
      {importOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-stone-900/40 p-4"
          onClick={() => !importBusy && setImportOpen(false)}
        >
          <div className="w-full max-w-xl rounded-2xl border border-stone-200 bg-white p-6 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <div className="font-serif text-2xl text-stone-900">Import from text</div>
            <p className="mt-1 mb-3 text-sm text-stone-500">
              Paste a story, rough script, outline or transcript. AI structures it into scenes, dialogue with character
              assignment, and sound design — as a new episode you can edit.
            </p>
            <textarea
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              placeholder="Paste your raw text here…"
              autoFocus
              className="h-64 w-full resize-none rounded-lg border border-stone-200 bg-stone-50 p-3 text-sm text-stone-800 outline-none focus:ring-1 focus:ring-amber-500"
            />
            {importErr && <div className="mt-2 text-sm text-red-600">{importErr}</div>}
            <div className="mt-4 flex items-center justify-end gap-3">
              <button
                onClick={() => setImportOpen(false)}
                disabled={importBusy}
                className="rounded-lg border border-stone-300 px-4 py-2 text-sm text-stone-600 transition-colors hover:border-stone-400 disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                onClick={() => importEpisodeFromText(importText)}
                disabled={importBusy || !importText.trim()}
                className={
                  "rounded-lg px-5 py-2 text-sm font-semibold transition-colors " +
                  (importBusy || !importText.trim() ? "bg-stone-200 text-stone-400" : "bg-amber-700 text-amber-50 hover:bg-amber-800")
                }
              >
                {importBusy ? "Formatting…" : "✦ Format into episode"}
              </button>
            </div>
          </div>
        </div>
      )}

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

          {/* ----------------------- EPISODES · EMPTY STATE --------------------- */}
          {section === "episodes" && !activeEpisodeId && (
            <>
              <div className="shrink-0 h-[72px]" />
              <div className="flex-1 min-h-0 overflow-y-auto">
                <ScrollPane>
                  <div className="rounded-xl border border-dashed border-stone-300 bg-white p-16 text-center text-stone-400">
                    {episodes.length === 0 ? "No episodes yet." : "Select an episode from the list,"}{" "}
                    <button onClick={createEpisode} className="text-amber-700 underline">
                      {episodes.length === 0 ? "create your first one" : "or create a new one"}
                    </button>
                    .
                  </div>
                </ScrollPane>
              </div>
            </>
          )}

          {/* --------------------------- EPISODES · OPEN ------------------------ */}
          {section === "episodes" && activeEpisodeId && (
            <>
              {/* Reserve the tab-bar band so the document sits at the same offset
                  as every other section, even though this view has no tabs. */}
              <div className="shrink-0 h-[72px]" />
              <div className="flex-1 min-h-0 overflow-y-auto">
              <EpisodeWorkspace
                key={activeEpisodeId}
                workspace={workspace}
                setWorkspace={setWorkspace}
                world={world}
                cast={cast}
                locations={locations}
                apiKey={settings.anthropicKey}
                audio={wsAudio}
                episode={episode}
                gen={wsGen}
                error={wsError}
                onGenerateAudio={openWorkspaceGate}
                onOpenMix={() => setMixOpen(true)}
                onSave={saveActiveEpisode}
                onArchive={(archive) => setEpisodeArchived(activeEpisodeId, archive)}
                archived={!!episodes.find((e) => e.id === activeEpisodeId)?.archived}
                libStatus={libStatus}
              />
              </div>

              {/* Mix Room — full-screen soundstage overlay over the document */}
              {mixOpen && episode?.assets && (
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
                  onClose={() => setMixOpen(false)}
                />
              )}

              {/* Cost-confirm gate before any ElevenLabs spend */}
              {wsGate && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-stone-900/40 p-4" onClick={() => setWsGate(null)}>
                  <div className="w-full max-w-md rounded-2xl border border-stone-200 bg-white p-6 shadow-xl" onClick={(e) => e.stopPropagation()}>
                    <div className="font-serif text-2xl text-stone-900">Generate episode audio</div>
                    <p className="mt-2 text-sm leading-relaxed text-stone-600">
                      <span className="font-semibold">{wsGate.newChars.toLocaleString()} new</span> dialogue characters
                      {wsGate.newChars < wsGate.chars
                        ? ` (${(wsGate.chars - wsGate.newChars).toLocaleString()} reused from earlier takes, not re-billed)`
                        : ""}{" "}
                      will be sent to ElevenLabs, plus {wsGate.sfxCount} sound effect{wsGate.sfxCount === 1 ? "" : "s"}
                      {wsGate.ambBeds ? ` and ${wsGate.ambBeds} ambience bed${wsGate.ambBeds === 1 ? "" : "s"}` : ""}.
                      {wsGate.stageBeds ? ` ${wsGate.stageBeds} scene${wsGate.stageBeds === 1 ? "" : "s"} use a location soundstage — baked locally, free.` : ""}
                    </p>
                    {!settings.elKey.trim() ? (
                      <div className="mt-4 text-sm text-red-700">
                        No ElevenLabs API key — add one in{" "}
                        <button onClick={() => { setWsGate(null); setSection("settings"); }} className="font-medium underline">
                          Settings
                        </button>{" "}
                        to continue.
                      </div>
                    ) : (
                      <div className="mt-5 flex gap-3">
                        <button
                          onClick={() => runWorkspaceAudio(wsGate.manifest, wsGate.lineRefs)}
                          className="rounded-lg bg-amber-700 px-5 py-2 text-sm font-semibold text-amber-50 transition-colors hover:bg-amber-800"
                        >
                          Roll tape — generate audio
                        </button>
                        <button
                          onClick={() => setWsGate(null)}
                          className="rounded-lg border border-stone-300 px-5 py-2 text-sm text-stone-600 transition-colors hover:border-stone-400"
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </>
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
