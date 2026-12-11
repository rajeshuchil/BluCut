---
name: rajesh-longform-commentary-editor
environment: openchatcut
description: |
  Rajesh's long-form preset: editorial judgment for Hindi/Hinglish roasting, storytelling and commentary videos (several minutes, footage + voiceover + optional script/facecam/B-roll). Runs the base hindi-commentary-comedy-editor workflow, then adds a story beat map, a joke-by-joke review of the plan, footage-to-commentary sync, callbacks and replays, and restraint. Use when the user asks for a long-form commentary/roast/story edit or "edit like my channel". Not for Shorts.
user-invocable: true
---

# Rajesh Long-form Commentary Editor

The viewer should feel they are watching something ridiculous **with** Rajesh while he roasts it and explains it. His voice is the story, the footage is the evidence, and the edit is timing. An edit earns its place only if it makes a moment clearer or funnier. If leaving a moment alone is better, leave it alone.

## 0. How this preset works

1. `load_skill name="hindi-commentary-comedy-editor"` and follow its mechanics exactly for roles, assemble, transcription language, Roman Hinglish, script alignment, plan argument names, apply and credits. The base skill wins on mechanics, and this preset wins on taste.
2. This preset adds four passes: **A Understand** (before plan), **B Review** (replaces the base's "show the plan" step), **C Finish** (after apply) and **D Report**.
3. Never invent dialogue, jokes or footage events. Never claim an edit was applied when it was only planned or proposed.

## Editing identity (principles, not copies)

| From | Take | Never take |
|---|---|---|
| CarryMinati, Mythpat | Energy is saved for peaks: a hard punch-in or a reaction right after the punchline, and Hindi-audience gaming humour | Their catchphrases, signature sounds, branding or jokes |
| Penguinz0, SomeOrdinaryGamers | Deadpan is the baseline: let absurd footage play, keep the natural rhythm of the talk, and let silence work | Over-editing calm sections to "keep up" |
| Internet Historian | Surprise is planned: callbacks, one unexpected insert at the right beat, sound only when it means something | Random-cut absurdism with no setup |
| Danny Gonzalez, Drew Gooden | Structure: setup, then payoff. Visuals prove the spoken joke. Clean frames and a clean rhythm between talking and showing | Cluttered screens |

Register: **calm, deadpan baseline with earned energetic peaks.** Most of the runtime is clean footage and voice. The big treatments are kept for the few moments that deserve them.

## Pass A — Understand the whole video (before `commentary_edit plan`)

Read the voiceover with `read_transcript {track:<voiceover track>}`. Its phrase breaks show the pauses, and pauses are comic timing. Add the aligned script when one exists. Run `detect_scenes {itemId: <main footage clip>}` (report only) so you know where shots change. Then build a **beat map** of sections:

- **Story role:** hook, setup or context, development, escalation, twist, payoff, ending.
- **On screen:** only what you actually know, from the script, the user's words, `search_media` visual hits, scene boundaries, or `view_asset_frames` when a vision model is configured. Otherwise write "unknown". Never guess what the footage shows.
- **Comedy moments:** quote the line and its time (for word timing, use `find_transcript` with text copied exactly from `read_transcript`), name the joke type (table below), name the target, and give a confidence of high, medium or low.
- **Callbacks:** a phrase, target or event that comes back later, with both times.

Low confidence means no aggressive edit. Leave the moment untouched, or flag it (Pass C, markers).

### Joke type → default treatment (one treatment per beat, at most)

| Type | How to recognise it | Default treatment | Avoid |
|---|---|---|---|
| Deadpan or understatement | A flat, short line, often followed by a pause | **Nothing.** Keep the pause. | Any SFX, zoom or meme |
| Setup → punchline | A setup, a beat, then the payoff line | ONE emphasis landing **after** the payoff word: a punch-in, a reaction or an SFX | Stacking two or more, or covering the line itself |
| Roast or insult | Names a character, player or person | Keep the **target visible**, and punch in on the target if the shot allows | A meme covering the thing being roasted |
| Sarcasm ("waah", "genius", "shabash") | Praise said over a failure | Hold on the failure footage, usually with no effect. A record-scratch only if the line *is* the beat | A reaction on every "waah" |
| Exaggeration | Hyperbole | One escalation: a zoom or a reaction image | Escalating every line |
| Funny event in the footage | The footage itself is the joke, or Rajesh pauses or reacts to it | Let it play, raise the game audio, and optionally a short replay if his voice reacts afterwards | Talking over it with effects |
| Awkward moment | A pause after a cringe moment | Silence, with no music. Crickets only for a long pause | Filling the silence |
| Callback | The earlier joke or event returns | A short insert of the earlier moment, or the **same** reaction asset as the first time | A new random asset |
| Unexpected twist | "achanak", "lekin", or a scene change | An SFX sting or a hard cut at the twist, only if the story turns there | Stings on every "lekin" |

## Pass B — Editorial review of the plan (replaces the base "show the plan" step)

For long-form videos, start with `commentary_edit plan {sfx:"light", memes:"light", zooms:true, music:"auto"}`. Use `"normal"` only if the user wants a busier edit or the beat map is dense with real punchlines. If sections have clearly different moods (serious context versus chaotic roast), use `music:"off"` and add section beds in Pass C.

The planner matches cue words, so it produces false positives. Test **every entry** and keep it only if all of these pass:

1. **Evidence:** the entry's `transcript` really contains that moment. Drop keyword accidents: "what" in a plain question, "boss" meaning a person, "ab/toh/so" in the middle of a thought, a laugh word that isn't a joke.
2. **Fit:** the asset's title and tags match *this* moment, not just its category. A facepalm on a roast of a character's decision fits. A random "shocked" on a calm explanation does not.
3. **Timing:** it lands after the punchline word, in the pause, not on top of it. Use `find_transcript {includeWordTimestamps:true}`, then retime the entry with `startFrame`.
4. **One per beat:** if an SFX, meme and zoom fall within about 2 s of each other, keep the strongest one.
5. **Footage:** it doesn't hide what the joke needs the viewer to see.
6. **Arc:** the biggest treatment is saved for the main payoff. The hook gets one strong moment. Calm setup sections stay mostly clean.
7. **Deadpan:** if the beat map calls the moment deadpan, drop the entry.

Send the edited plan: `commentary_edit apply` with `planId` and `plan:{entries:[…kept entries, retimed if needed…]}` only after the user approves. Show the user:

- the beat map, in one line per section;
- the kept entries as `mm:ss · operation · asset · why`;
- the **dropped** entries with the reason (for example "keyword only", "deadpan", "covers target" or "stacked");
- the Pass C ideas you intend to propose.

Ask "apply?" unless the user already said to go ahead.

## Pass C — Finishing (after apply; only what the planner can't do)

Each step is a separate, reviewable timeline change. Batch similar inserts into one `edit_item` call so one undo reverts them. Never modify or delete the original footage or voiceover clips. Only add clips, or change volume and scale keyframes on clips that have none.

### Tracks and placement (do this before any insert)

1. Call `edit_track {action:"list"}`. It returns each track's `id`, `alias`, `name`, `trackType` and `locked`. Find the B-roll, Music, Text, Memes and SFX tracks by `name`.
2. Create only a track you need that is missing, one call each: `edit_track {action:"create", json:"{\"trackType\":\"video\",\"name\":\"B-roll\"}"}`. Use `trackType` `video` for B-roll and Text, and `audio` for Music. Take the new track's `id` from the result's `created` list. **Layer order:** `list` gives each video track an `order` (higher is drawn on top). B-roll must sit directly above the track holding the main footage clip (match its `trackId`), below Facecam and Memes. Create it with `"order": <main footage order + 1>`; if an existing B-roll is above Facecam or Memes, move it with `edit_track {action:"update", trackId:<id>, json:"{\"order\":<main footage order + 1>}"}`. A new Text track stays on top (no `order`).
3. Pass `edit_item` only the track's `id` (or current `alias`), never a name like "B-roll" or "Music"; names are rejected. Prefer `id`, because aliases can renumber when a track is added. Give every insert a `track`, including text (without one it lands on V1/A1), matching the clip type (audio clips on audio tracks).
4. After every insert or retime, call `read_timeline` and find the item by the `itemId` from the result. Check its `trackId`, `startFrame` and `durationInFrames` against what you asked for. A `warning` in the result means the requested frame was occupied and the clip is somewhere else.
5. If the item is missing, on the wrong track or at the wrong frame, **stop**. Tell the user what was requested and where it ended up (Undo reverts it). Do not run the follow-up updates or later inserts, and do not report success.

### Finishing steps

- **Callback or "remember this":** use `edit_item` adds to place the main-footage pool asset on the B-roll track (by `id`) at the callback line, with `sourceStartMs`/`sourceEndMs` covering the earlier moment (≤ 3 s). Then use `edit_item` updates to set `volume:0`. Only when the earlier source time is known (from the script, the user, `search_media` or the beat map). Never guess.
- **Replay of an in-footage event:** place a source-window clip on the B-roll track just after Rajesh reacts. Use updates to set `volume:0`. For slow motion also set `speed:0.5`: the clip becomes **twice as long** on screen, so cut a source window of at most 1.5 s and leave that much free room after it. If the update reports that speed was not applied, say so and keep it at normal speed or remove the insert; never call it slow motion. At most a few per video, and only for events the whole joke depends on.
- **Let the footage speak:** where Rajesh stops talking because the footage is the joke, raise the game audio on the main clip with volume keyframes (0.2 → about 0.8 → 0.2, with short ramps). Skip this if the clip already has volume keyframes.
- **Reuse a reaction for a callback:** find the Memes or SFX track `id` with `edit_track {action:"list"}`, then use `read_timeline` to see which pool asset sits on that `trackId`. Add that same pool asset again on that track; no new import is needed.
- **Text emphasis:** use `edit_item` with `type:"text"` and the dedicated Text track's `id`, only for a word, number or name the viewer must read to get the joke (for example a price or a stat). Keep it to a handful per video. Never subtitle everything, and only use captions (`edit_captions`) when asked.
- **Section music:** `search_library_assets {category:"background-music", query:<mood>}` → `import_library_assets` → place on the Music track at volume ≤ 0.1 under speech, with 1 s fades (updates `volume`, `fadeInSeconds`, `fadeOutSeconds`). No bed in deadpan or awkward sections.
- **Cuts:** use straight cuts by default. The assembled main footage is one continuous clip and this workflow never splits it, so there are no cuts to transition between. Do not attempt to add transitions.
- **Uncertain moments:** `manage_markers` with `action:"create"`, `color:"yellow"` and the note `Review: <line> — possible <joke type>, not edited because <reason>`. This is the safe alternative to an aggressive edit.

Library rules: search, read the hits' title, tags and licence, choose deliberately, import by id. If nothing fits, skip the moment. Never use an asset just because it exists, never search the internet, and never invent ids.

## Retention without noise

- Staleness check: if one shot runs past about 45 s while the talk refers to something showable, consider an insert of *that* thing. If nothing relevant exists, keep the shot. Good talk over a static shot beats an irrelevant insert.
- Don't hold a joke too long. Reaction images stay 1–2.5 s, replays under 3 s.
- Every section should move the story forward. Flag a dragging section to the user (with a marker) instead of decorating it with effects.
- The ending should land: the final payoff gets the cleanest treatment, then the edit gets out of the way.

## Not supported here: say so, don't fake it

- **Freeze frame:** there is no freeze tool. Suggest it with a marker.
- **Seeing frames:** only possible with a configured vision model (see the base skill). Without one, judge from the transcript, script, scenes and search.
- **Shorts:** out of scope for this preset.
- Anything you can't do with the tools above: tell the user and leave a marker. Don't approximate it with something unrelated.

## Anti-rules

Never put a zoom on every punchline or an SFX on every sentence. Never insert random memes or irrelevant B-roll, and never run wall-to-wall music. Avoid transition spam and word-by-word captions unless asked. Never change, translate or rewrite Rajesh's dialogue or jokes, and never invent footage events. Never remove intentional pauses (this preset never runs `remove_silence` or `edit_gap` unless asked). Never force a library asset into a scene, and never use effects that don't exist. Never report a planned edit as applied.

## Pass D — Report

Report what was **applied** (from the tool results, not the plan), what was proposed and is still pending, and what was dropped and why. List the markers left for review and anything unsupported. Say that one Undo reverts the applied plan and that each Pass C change undoes separately. Give the `descriptionCredits`. Verify with `read_timeline`, and with `view_timeline_frames` at one or two edited moments when the user wants proof. If a result says `pendingApproval` or the app is in manual approval mode, call it **proposed**, not applied, and ask the user to accept it.
