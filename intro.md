# Build Prompt: Self-Generating Fictional Podcast Engine

Build a complete, single-file React application (one .jsx artifact) called **"The Studio"** — a self-generating podcast engine for a fictional world. I provide the world bible, characters, and recurring scenes once; then I press **Generate Episode** and the app produces a fully mixed ~10-minute audio episode with distinct character voices, scene ambience, and foley sound effects.

## Core Concept: A Virtual Production Studio

The app simulates a real production team as a pipeline of distinct AI passes, each with its own system prompt and its own job. Do not merge these into one generation — each pass receives the previous pass's output and transforms it:

1. **The Writers' Room** (Anthropic API call #1)
   Input: world bible, character dossiers, scene library, episode history (summaries of prior episodes this session), and an optional "episode seed" from me.
   Output: a structured episode script as strict JSON — 3 to 5 scenes, each with a location (from the scene library), the characters present, and dialogue lines with stage directions. The writers own plot, character dynamics, callbacks, and an episode arc (cold open → development → button/cliffhanger). Target **1,400–1,600 spoken words total** (≈10 minutes at conversational pace) — enforce this in the prompt and state the word budget per scene.

2. **The Director** (Anthropic API call #2)
   Input: the writers' script.
   Output: the same JSON enriched per-line with delivery notes: emotional register, pacing, subtext ("she's lying and almost enjoying it"), and concrete voice parameters. The director's notes must map to ElevenLabs `voice_settings` per line — `stability` (lower = more emotive/erratic), `style` (higher = more expressive), `similarity_boost` — plus optional bracketed audio tags in the text itself (e.g. `[whispers]`, `[sighs]`, `[laughing]`) which ElevenLabs v3 models interpret. The director may also trim or punch up lines for performability.

3. **The Producer** (Anthropic API call #3)
   Input: the directed script.
   Output: the final **episode manifest** — the master JSON the audio engine executes. The producer decides scene order and transitions (hard cut, crossfade, ambience swell), inserts the show's title sting and outro, sets each scene's ambience bed, and writes the **foley manifest**: for each scene, 2–4 sound-effect cues with a text prompt for ElevenLabs sound generation, a timestamp anchor (before line N / under line N / after line N), duration, and relative volume.

4. **The Foley Stage + Mix** (audio engine, no LLM)
   Executes the manifest against the ElevenLabs API and mixes the result.

## Episode Manifest Schema (the contract everything parses)

Have every LLM pass return ONLY raw JSON (no markdown fences, no preamble — say this explicitly in each system prompt, and strip ```json fences defensively before JSON.parse). Final manifest shape:

```json
{
  "title": "Ep. 3 — The Lighthouse Keeper's Debt",
  "logline": "...",
  "scenes": [
    {
      "id": "scene-1",
      "location": "harbor_tavern",
      "transition_in": { "type": "crossfade", "duration_ms": 1500 },
      "ambience": { "prompt": "dim tavern interior, murmuring crowd, rain on windows, creaking wood", "volume": 0.25 },
      "sfx": [
        { "prompt": "heavy wooden door slamming shut", "anchor": { "type": "before_line", "line": 0 }, "duration_s": 2, "volume": 0.7 }
      ],
      "lines": [
        {
          "character": "marla",
          "text": "[low, guarded] You're late. Again.",
          "voice_settings": { "stability": 0.35, "similarity_boost": 0.8, "style": 0.6 },
          "pause_after_ms": 400
        }
      ]
    }
  ]
}
```

## ElevenLabs Integration

- I supply my ElevenLabs API key in a settings panel (held in React state only — never persisted, never logged).
- **Dialogue**: `POST https://api.elevenlabs.io/v1/text-to-speech/{voice_id}` with header `xi-api-key`, body `{ text, model_id: "eleven_multilingual_v2", voice_settings }`. Each character dossier stores a `voice_id` (text input; also fetch and list my available voices via `GET /v1/voices` so I can pick from a dropdown).
- **Foley & ambience**: `POST https://api.elevenlabs.io/v1/sound-generation` with `{ text, duration_seconds }`. Use it for both one-shot SFX and ambience beds (generate ~20s of ambience and loop it under the scene).
- All responses are audio bytes → `arrayBuffer()` → `AudioContext.decodeAudioData`.
- Generate audio **sequentially with a small concurrency cap (2–3 parallel requests)** to respect rate limits; show per-request progress. Retry once on failure; on persistent failure, skip the asset, flag it in the UI, and keep going — never abort a whole episode for one missing SFX.
- Show a running **character-count estimate before generation** (dialogue chars ≈ ElevenLabs cost) and ask me to confirm.

## The Audio Engine (Web Audio API)

Mix offline rather than in realtime: compute a timeline from the manifest, then render with `OfflineAudioContext` so the result is a single seekable buffer.

Mixing rules:
- Dialogue lines play sequentially within a scene, separated by each line's `pause_after_ms` (default 350ms; the director can lengthen for dramatic beats).
- Ambience bed loops under the full scene at its set volume, with **ducking**: drop ambience ~4dB further while dialogue plays, using short gain ramps.
- SFX are placed at their anchors; `under_line` cues start simultaneously with the line.
- Scene transitions per the producer: crossfade ambience beds over `duration_ms`, or hard cut with 500ms of room tone.
- Render the final mix, then encode to **WAV** (write the encoder inline — small and dependency-free) for the download button. Playback uses the rendered buffer directly.

## UI — keep it elegant and theatrical

Light, calm, editorial design: generous whitespace, strong type hierarchy, vivid accents on neutral ground. Tabs or a sidebar with:

1. **World** — world bible textarea, show title, tone/genre notes.
2. **Cast** — character cards: name, persona/voice-on-the-page description, speech quirks, relationships, ElevenLabs voice picker, baseline voice_settings sliders.
3. **Locations** — scene library cards: name, description, ambience prompt, signature sounds.
4. **The Studio** — the generate view. An optional "episode seed" input, the cost estimate, and a big **Generate Episode** button. While generating, show the pipeline as a staged progress board with theatrical labels: *Writers' Room → Director's Notes → Producer's Cut → Foley Stage → Final Mix*, each stage revealing its output as it completes (the script appears, then gains margin notes, etc.).
5. **Episode** — player with play/pause, seek bar, elapsed/total time, scene markers on the timeline, a synced transcript (highlight the current line, show the director's note on hover), and **Download WAV**.
6. **Settings** — ElevenLabs API key field, model picker.

Keep episode history in state: after each episode, make a cheap 4th LLM call to summarize it into 3–4 sentences and append to history so the writers' room has continuity for "next episode."

## Constraints & Quality Bar

- Single .jsx file, default export, no required props. React state only — **no localStorage/sessionStorage** (not supported in this environment). Tailwind core utilities for styling. No `<form>` tags — use onClick handlers.
- Preload 2 example characters, 2 locations, and a short example world bible so I can test the full pipeline immediately after pasting my API key.
- Defensive everywhere: validate every LLM JSON output against the schema; if a pass returns malformed JSON, retry that pass once with an error-correction instruction before surfacing an error.
- The Anthropic API is available in this environment without a key — use it for all writer/director/producer/summary calls.

Build the complete application now. Don't stub anything — every feature above should work end to end.