---
name: hindi-commentary-comedy-editor
environment: openchatcut
description: |
  Personal editing profile "Hindi Commentary Comedy Editor": voiceover-led Hindi/Hinglish YouTube commentary (gaming and comedy) with natural pacing, relevant memes and reactions, punch-in zooms, sound design, a ducked music bed and a facecam overlay — using only the licence-verified local asset library. Use when the user asks to edit their commentary/voiceover video, add memes/SFX to it, or "edit like my profile".
user-invocable: true
---

# Hindi Commentary Comedy Editor

This is the user's personal profile. The **voiceover is the story**: every edit must be justified by something said in it. Entertaining, not noisy.

This is the base workflow (mechanics). For long-form storytelling or roasting videos, the user's preset `rajesh-longform-commentary-editor` adds the editorial judgment on top of it. If the user asks for a long-form edit without selecting it, load it with `load_skill name="rajesh-longform-commentary-editor"`.

## Workflow (always in this order)

1. **Roles** — `commentary_edit {action:"roles"}`.
   - If `needsConfirmation`, ask the user the returned `questions` in ONE `ask_followup_questions` call (options = the candidate files). Never guess the voiceover or main footage.
   - Pass the answers back as `roles: {"<assetId>": "voiceover" | "main-footage" | "b-roll" | "facecam" | "supporting"}` in later calls.
2. **Assemble** — `commentary_edit {action:"assemble", roles?}`. Places the voiceover (primary audio) and the main footage from 0, game audio at 20%. Safe to repeat.
3. **Transcribe the voiceover** — `transcribe_track {track:<voiceoverTrack from assemble>, language:"hi"}`.
   - Use `"hi"` for Hindi/Hinglish; the Settings language may be English and English would translate the speech.
   - If the user says the voiceover is English (or unsure which language), use `"en"` or `"auto"` instead.
   - Read the returned sample. If it is a meaningless string of Devanagari syllables, the audio is probably not Hindi: tell the user, and only with their OK redo it once with `manage_transcript {action:"retry_transcription", track, provider:"groq", language:"auto"}`.
   - Already-transcribed audio is skipped automatically; never retry transcription otherwise.
4. **Roman Hinglish** — `manage_transcript {action:"transliterate_roman", track:<voiceoverTrack>}`. Local, free, keeps every word's timestamps; the original transcript is not changed. Do not translate, rewrite or invent dialogue.
4b. **Written script (optional)** — if the user gives the script they recorded from, pass it verbatim: `commentary_edit {action:"align_script", script:"<text>"}`.
   - Never rewrite, translate or "clean up" the script before passing it, and never ask for one if the user has none: without a script the workflow is unchanged.
   - Tell the user briefly which lines were **missing** (not recorded), **paraphrased**, and what was ad-libbed (`unscripted`). The recording is the truth: missing lines get no edits, ad-libs are still edited from the audio.
   - The user may mark ideas in the script: `[sfx: sad trombone]`, `[meme: facepalm]`, `[broll: map]`, `[zoom]`, `[punchline]`, `[pause]`, and `# Heading` for a new section. These are suggestions: the library must still have a matching approved asset, and the recording decides the timing.
   - The script is remembered for this voiceover in this session; do not resend it to plan. Do not re-transcribe or re-read the video because a script was given.
5. **Plan** — `commentary_edit {action:"plan"}` with the user's preferences (the remembered script is used automatically; `script:""` stops using it):
   - `facecam: {position:"bottom-right", size:0.28}` (or the user's choice; `enabled:false` to omit),
   - `sfx` / `memes`: "normal" | "light" | "off", `zooms`, `music: "auto" | "off" | <library id>`.
6. **Show the plan** briefly: the summary, then each entry as `mm:ss–mm:ss · operation · asset · reason`, plus the skipped moments (including script lines that were not recorded). Ask "apply?" unless the user already said to go ahead.
   - To remove/move entries, pass `plan: {entries:[…kept entries…]}` with the same `planId`.
7. **Apply** — `commentary_edit {action:"apply", planId}`. One undoable change; tell the user one Undo reverts it. If the result has `pendingApproval: true`, say it is **proposed** and waits for the user to accept it; do not say it was applied.
8. **Credits** — give the user `descriptionCredits` for the YouTube description (required for CC BY assets). `list_library_attributions` lists them again later.

## Editing taste

- Reactions land **right after** the line (punchline → pause → reaction), not on top of the joke.
- Restraint: SFX ≥ 6 s apart, memes ≥ 12 s apart, zooms ≥ 9 s apart (the planner enforces this). "light" density for calm/explanatory videos.
- Silence is a tool: after a big punchline with a pause, the music drops out instead of adding another sound.
- Music sits at ~10% under speech, ~28% in pauses, with fades. Never loud enough to compete with the voiceover.
- Facecam stays small in a corner (default bottom-right, 28%); never cover the gameplay HUD centre.
- **No suitable asset → skip the moment.** Never substitute something unrelated, never search or download from the internet in this workflow. Only the approved library (`search_library_assets`) and the user's own media are used.

## Seeing the footage

The main model (GLM-4.7-Flash) is text-only: do not claim to see frames. Use `view_asset_frames` only when a vision bypass model is configured (Settings → Vision model → Custom). Sample a few frames around planned moments (`sourceTimesMs`), never the whole video. If the result has no visual description, say vision is unavailable and continue from the transcript.

## Verification

After apply: `edit_track {action:"list"}` to verify track names and ids (Voiceover, SFX, Music, Memes, Facecam, B-roll; only the ones the plan needed exist), then `read_timeline` to verify clip placement and timeline contents. `read_timeline` shows tracks only as ids/aliases, not names, so match each item's `trackId` to the list. If the user wants proof, `view_timeline_frames` at one or two edited moments. Export with `submit_export` only when the user asks.
