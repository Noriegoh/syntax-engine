# Presentations

Motion advert and slide decks for SyntaxEngine.

| File | What it is |
| --- | --- |
| `advert.html` | Self-contained motion piece: intro → CLI → pipeline → artifacts → targets → Savant → outro. Open it in a browser to watch it live. |
| `timeline.cjs` | Scene durations and event offsets, shared by the animation, the recorder and the soundtrack so picture and sound stay in sync. |
| `record.cjs` | Records `advert.html` with headless Edge via playwright-core, capturing timestamped frames (CDP screencast) and writing a frame manifest for ffmpeg. |
| `soundtrack.cjs` | Synthesizes the soundtrack (pads, typing clicks, pings, chimes) from the same timeline into a 16-bit stereo WAV. |
| `syntax-engine-advert.mp4` | 33 s, 1280×720, 30 fps, H.264 + AAC stereo. The encoded advert. |
| `slides.html` | The three slide decks (app, technical workflow, Savant) as one presentable page: `slides.html#app`, `#tech`, `#savant`. |

## Timeline

| Chapter | Duration |
| --- | --- |
| intro | 4.2 s |
| terminal | 4.8 s |
| pipeline | 6.8 s |
| artifacts | 4.0 s |
| targets | 4.8 s |
| savant | 4.0 s |
| outro | 3.6 s |

## Regenerating the advert

Prerequisites: Node, `playwright-core` (a dev dependency), Microsoft Edge, and
ffmpeg with libx264.

```powershell
# 1. Capture frames + manifest (1280x720)
node docs/presentations/record.cjs --out .tmp/capture

# 2. Synthesize the soundtrack
node docs/presentations/soundtrack.cjs .tmp/capture/soundtrack.wav

# 3. Encode the MP4 (the manifest paths must resolve from the repo root)
ffmpeg -y -f concat -safe 0 -i .tmp/capture/manifest.txt -i .tmp/capture/soundtrack.wav `
  -vf "fps=30,format=yuv420p" -c:v libx264 -preset slow -crf 18 `
  -c:a aac -b:a 192k -shortest -movflags +faststart docs/presentations/syntax-engine-advert.mp4
```

The soundtrack is synthesized, so there are no licensed audio assets; replace
it with your own track if you want a different mood. Update `advert.html` and
`timeline.cjs` together when the copy or pacing changes.
