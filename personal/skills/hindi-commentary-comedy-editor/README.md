# Hindi Commentary Comedy Editor (personal profile)

A personal Creative Mode skill. It only changes the agent's behaviour while you
select it in the chat composer (wand icon → **hindi-commentary-comedy-editor**).
The app's general behaviour is unchanged.

## Install / update

The app reads custom skills from `~/.openchatcut/skills/<slug>/SKILL.md`. This
folder is the source copy:

```bash
mkdir -p ~/.openchatcut/skills/hindi-commentary-comedy-editor
cp personal/skills/hindi-commentary-comedy-editor/SKILL.md ~/.openchatcut/skills/hindi-commentary-comedy-editor/
```

For long-form roasting/storytelling videos, use the preset
`rajesh-longform-commentary-editor` (see its README). It runs this workflow
and adds the editorial review on top.

## Workflow (what the agent runs)

1. `commentary_edit roles`: voiceover / main footage / B-roll / facecam /
   supporting. Name files clearly (`voiceover…`, `gameplay…`, `broll…`,
   `facecam…`) or put them in `Incoming/<Role>` folders. If a role is unclear,
   the agent asks you.
2. `commentary_edit assemble`: voiceover from 0 and main footage under it, with game audio
   at 20%. If the import already placed the clips, it lowers the game
   audio, trims the tail past the voiceover, and removes the B-roll/facecam
   copies the import appended after the main footage.
3. `transcribe_track` with `language:"hi"` (Groq). For an English voiceover,
   use `"en"` or `"auto"`. Audio that is already transcribed is never sent again.
4. `manage_transcript transliterate_roman`: local Devanagari → Roman
   Hinglish, one word for one word, same timestamps.
5. Optional written script: paste the script you recorded from and the agent
   runs `commentary_edit align_script`. It lines the script up with the actual
   transcript (local, no API, no re-transcription) and tells you which lines
   you skipped, changed or ad-libbed. The script then guides what each moment
   is, and the recording decides when. Lines you didn't record get no edits.
   Optional ideas in the script:

   ```
   # Boss fight                      ← new section (transition only if you paused)
   Ye toh bahut badi galti ho gayi. [sfx: sad trombone] [punchline]
   Matlab ye map bahut bada hai. [broll: map overview]
   [meme: facepalm]                  ← a line on its own belongs to the sentence above
   ```

   Directions are suggestions: if the approved library has nothing tagged for
   them, the moment is skipped. The script is remembered for the session.
6. `commentary_edit plan`: SFX, memes, zooms, B-roll, music bed, silence beat
   and facecam, chosen only from the approved local library. Each entry has a
   start/end, asset id, track, effect and reason.
7. `commentary_edit apply`: one timeline change, so one Ctrl+Z undoes it.

## Low-memory settings (8 GB RAM, integrated graphics)

- Settings → quality mode **Balanced** (not Master).
- Preview source **Proxy** for long 1080p+ gameplay; preview quality lower.
- Export at 720p for drafts; 1080p for the final cut. A 32 s 720p export took
  about 60 s on this machine.
- Keep GLM concurrency at 1 (free tier answers 429/1305 when busy).

## Manual checklist (UI items not covered by automated tests)

- [ ] Creative Mode shows **hindi-commentary-comedy-editor** and the chip stays on.
- [ ] Facecam looks right (position/size); change with `facecam:{position,size}`.
- [ ] Music is audible but under the voice; SFX are not louder than the voice.
- [ ] Ctrl+Z once removes the whole applied plan; Ctrl+Shift+Z restores it.
- [ ] Close and reopen the project: the edit is still there.
- [ ] Export plays correctly; paste the CC BY credits into the description.
- [ ] With a script: `align_script` lists the lines you really skipped; no meme or SFX appears for them.
- [ ] Vision (optional): Settings → Vision model → Custom with a provider that
      has quota. GLM-4.7-Flash itself is text-only.
