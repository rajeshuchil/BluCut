# Rajesh Long-form Commentary Editor (personal preset)

The long-form preset for Hindi/Hinglish roasting, storytelling and commentary
videos. It sits **on top of** `hindi-commentary-comedy-editor`:

| Skill | Role |
|---|---|
| `hindi-commentary-comedy-editor` | Base workflow (mechanics): roles → assemble → transcribe → Roman Hinglish → align script → plan → apply → credits |
| `rajesh-longform-commentary-editor` | Editorial judgment for long videos: beat map, joke types, review of each plan entry, callbacks/replays, markers for uncertain moments |

The preset loads the base skill itself (`load_skill`), so the mechanics live
in one place. Shorts are out of scope; they will get a separate workflow.

## Install / update

The app reads custom skills from `~/.openchatcut/skills/<slug>/`. Install
both skills, because the preset needs the base:

```bash
for s in hindi-commentary-comedy-editor rajesh-longform-commentary-editor; do
  mkdir -p ~/.openchatcut/skills/$s && cp personal/skills/$s/SKILL.md ~/.openchatcut/skills/$s/
done
```

`environment: openchatcut` in the frontmatter tells the app that the skill
uses OpenChatCut's own tools. Without it, the app would treat words like
"voiceover" and "SFX" as requests for TTS or sound-generation services.

## Use

Import the footage, voiceover and (optionally) facecam/B-roll. Open the chat,
click the wand (Creative Mode), pick **rajesh-longform-commentary-editor**,
and say what you want, e.g. "edit this roast video" (optionally paste
the script). The agent will:

1. Run the base workflow up to transcription and script alignment.
2. **Pass A:** build a beat map (hook/setup/escalation/payoff, joke types,
   callbacks, confidence) from the transcript, the script and scene changes.
3. **Pass B:** run the planner at light density, then review every entry. It
   drops keyword accidents, deadpan moments, stacked effects and anything
   covering the joke's target. It retimes reactions to land after the
   punchline. It shows you the kept and dropped entries and asks before applying.
4. **Pass C:** after apply, propose the extras the planner cannot do: callback
   inserts, short replays, game audio up when the footage is the joke, a few
   text callouts, section music, and yellow **Review** markers for moments
   it wasn't sure about.
5. **Pass D:** report what was actually applied, what is pending, the markers,
   and the CC BY credits.

Undo: one Ctrl+Z reverts the applied plan, and each Pass C change undoes separately.

## Not supported (it will say so instead of faking)

- Freeze frames: no tool. It leaves a marker instead.
- Seeing the footage without a vision model: it works from the transcript,
  script, scene changes and media search, and says "unknown" otherwise.

## Real-video checklist

- [ ] Beat map sections match the real story of the video.
- [ ] Dropped entries are really bad picks, and kept ones land after the punchline.
- [ ] Deadpan lines stay clean, and pauses are not removed.
- [ ] Callback/replay inserts show the right earlier moment (source times correct).
- [ ] Review markers point at the moments you'd actually look at.
- [ ] No TTS or sound-generation "service missing" message appears when the skill is selected.
