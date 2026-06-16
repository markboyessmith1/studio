# Episode Workspace Redesign

## Overview

The current workflow treats an episode as an AI-generated output:

```text
Seed
→ Generate Episode
→ Review Script
→ Review Audio
→ Mix
```

This approach makes the user wait for AI before they can meaningfully engage with the creative process.

The proposed redesign turns the episode into a living workspace where users can write, direct, produce, and mix content themselves, with AI acting as a collaborator rather than the primary creator.

The shift is:

```text
Episode Workspace
→ Write
→ Generate
→ Review
→ Produce
→ Mix
```

The episode becomes the source of truth. AI becomes a creative assistant layered onto the document.

---

# Core Product Philosophy

## Current Model

Episode = Output

The user provides a seed and waits for a complete episode to be generated.

## Proposed Model

Episode = Workspace

The user begins with a blank episode document and can:

- Write content manually
- Generate content selectively
- Request reviews
- Generate voice assets
- Generate sound assets
- Mix audio

The user maintains ownership of the creative process.

---

# Information Architecture

Rather than separate tabs for:

- Writers Room
- Script
- Episode

the platform should revolve around a single Episode document.

```text
Episode
├── Metadata
├── Script Content
├── Reviews
├── Assets
└── Mix
```

Everything originates from and is attached to the episode document.

---

# Episode Structure

## Required Metadata

At the top of every episode:

```text
Episode Title *
Synopsis *
```

Both fields are mandatory.

### Example

```text
Title:
The Last Train Home

Synopsis:
A washed-up detective receives a mysterious suitcase at an abandoned railway station and discovers a secret that should have stayed buried.
```

---

# Document Blocks

The editor should support structured blocks that can be inserted using slash commands.

---

## Location Block

```markdown
## Location

The Black Swan Jazz Club
Chicago, 1957

A dimly lit basement club with cigarette haze and a small stage.
```

Purpose:

- Define physical setting
- Provide environmental context
- Inform sound design generation

---

## Scene Block

```markdown
## Scene

Opening Night
```

Purpose:

- Separate narrative sections
- Create natural production boundaries
- Enable scene-level generation

---

## Director Notes Block

```markdown
## Director Notes

Tension should build slowly.

Audience should feel slightly uncomfortable before the reveal.
```

Purpose:

- Performance guidance
- Emotional direction
- Narrative intent

---

## Producer Notes Block

```markdown
## Producer Notes

Keep runtime under 10 minutes.

Limit cast to four voices.
```

Purpose:

- Production constraints
- Budget considerations
- Runtime targets

---

## Sound Design Block

```markdown
## Sound Design

- Distant jazz trio
- Glasses clinking
- Low crowd murmur
```

Purpose:

- Foley planning
- Ambient planning
- Mix planning

---

## Script Block

This should become the primary content type.

### Example

```text
JACK: [quietly]

You ever notice how nobody comes here for the music anymore?

MARLA: [laughs softly]

Nobody ever came for the music, Jack.
```

### Visual Layout

Avoid tables.

Instead render script entries as:

```text
JACK                 [quietly]
You ever notice how nobody comes here
for the music anymore?

MARLA                [laughs softly]
Nobody ever came for the music, Jack.
```

Benefits:

- Easier editing
- Mobile-friendly
- Better readability
- Easier voice generation

---

# Slash Commands

Typing:

```text
/
```

should open a command menu.

## Available Commands

```text
Location
Scene
Script
Sound Design
Director Notes
Producer Notes
Review
Separator
Generated Section
```

This should feel similar to Notion's command experience.

---

# Actions Menu

A contextual Actions button should sit in the top-right corner of the editor.

This opens a popover menu containing AI-powered workflows.

---

## Initial Actions

```text
Generate Scene
Generate Dialogue
Generate Sound Design

AI Writer Review
Director Review
Producer Review
Sound Designer Review
```

---

# Why Reviews Instead of Generation?

Current terminology:

```text
Generate Script
Add Director Review
Add Producer Review
```

creates ambiguity once the user has already started writing.

Questions emerge:

- Generate which script?
- Replace existing work?
- Generate the entire episode?
- Generate the current scene?

Review-based language is clearer and aligns more closely with real creative workflows.

---

# AI as an Editor, Not an Author

This is the most important design principle.

The user creates the structure.

Example:

```markdown
## Location

Abandoned railway station
```

```markdown
## Scene

Jack discovers the suitcase.
```

The user then chooses:

```text
Actions
→ Generate Scene
```

The AI inserts content into the episode.

Example:

```text
JACK: [hesitant]

What the hell is this?
```

The user remains in control while AI accelerates execution.

---

# Review Workflow

Reviews should become first-class citizens.

They are generated as editable blocks within the document.

---

## Director Review

```markdown
## Director Review

The emotional transition between Scene 2 and Scene 3 feels abrupt.

Consider adding a moment of silence before Marla responds.
```

Purpose:

- Improve pacing
- Improve emotion
- Improve storytelling

---

## Producer Review

```markdown
## Producer Review

Current runtime estimate: 14 minutes.

Target runtime: 10 minutes.

Recommend removing Scene 4.
```

Purpose:

- Runtime management
- Cost management
- Production feasibility

---

## Sound Designer Review

```markdown
## Sound Designer Review

Scene 2 introduces a new environment but lacks a supporting ambient layer.

Consider adding distant traffic and intermittent train announcements.
```

Purpose:

- Improve atmosphere
- Improve realism
- Improve audio richness

---

# Relationship to the Mix Room

The Mix Room becomes an extension of the episode rather than a separate destination.

Current:

```text
Episode
→ Mix Room
```

Proposed:

```text
Script Blocks
↓
Voice Assets
↓
Sound Assets
↓
Mix Timeline
```

Everything originates from the document.

---

# Asset Generation

Each script block can generate:

- Voice assets
- Foley assets
- Ambient assets

Example:

```text
SCENE 1

✓ Jack Voice
✓ Marla Voice
✓ Jazz Ambience
✓ Crowd Bed
✓ Glass Foley
```

Each asset should support:

- Regenerate
- Replace
- Remix
- Adjust settings

without affecting the underlying script.

---

# Future Opportunities

Because the episode is now the source of truth, future capabilities become easier to add:

## Additional Reviews

- Casting Review
- Editor Review
- Script Doctor Review
- Audience Review

## Additional AI Actions

- Rewrite Scene
- Shorten Scene
- Expand Scene
- Add Suspense
- Improve Dialogue
- Improve Character Consistency

## Collaboration

- Multiple writers
- Producer comments
- Director comments
- Version history

## Production Intelligence

- Runtime estimation
- Voice budget estimation
- Cast count analysis
- Sound effect analysis

---

# Summary

The redesign moves the product from a generation-first experience to a creation-first experience.

Instead of:

```text
Prompt
→ Generate
→ Review
```

the experience becomes:

```text
Write
→ Collaborate
→ Review
→ Produce
→ Mix
```

The episode document becomes the heart of the product.

AI becomes a creative collaborator that helps write, critique, direct, produce, and mix, rather than a machine that generates a finished episode from a single prompt.

This creates a workflow that feels significantly closer to how writers, directors, producers, and sound designers actually work while providing a more flexible foundation for future AI-powered features.