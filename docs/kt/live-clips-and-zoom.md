# KT: Live courts — Clip button, all-angle clips, zoom

Shipped 2026-12-05 in PR #37 (Clip button, Clips card, gallery tab) and PR #38 (all angles in one MP4, pinch zoom).
Live at https://3apes.club/live/. Service worker cache bumped to `3apes-home-v44`.

## What it does (user view)

- **Clip** — a big red round button. One tap records the **next 60 seconds**, shows a countdown ring on the button,
  **stops by itself at 1:00**, saves the video to the club gallery, and is ready for the next clip. Taps while
  recording are ignored. One clip at a time per phone.
- **All angles, one file** — every live camera the phone can see is drawn side by side into one 1280×720 video
  (1 camera = full frame, 2 = side by side, 3–4 = 2×2 grid). Each angle has a "Camera N" label; bottom right has a
  "3apes.club · time" mark. Saved as **MP4** where the browser can record it (Safari, Chrome 126+), else WebM.
- **Where the button is** — on the streaming phone (right edge of the camera screen) and floating bottom-right on
  the viewer screen whenever at least one camera is live.
- **Zoom (viewer)** — in full screen, pinch to zoom into a spot (1–6×), drag to move, double-tap or tap the
  "× · tap to reset" pill to reset. Mouse wheel on a computer. Only that phone's view; clips are not zoomed.
- **Zoom (streaming phone)** — pinch the preview to zoom the camera itself (hardware/digital zoom via the track's
  `zoom` constraint). Everyone watching, and every clip, sees the zoomed picture. Tap the pill to reset.
  Phones without a `zoom` capability show "This camera can't zoom."
- **Clips card** on the home page (latest 3 thumbnails, count, who clipped the last one) → opens
  `gallery/?f=clips`. **Clips tab** in the gallery.

![Frame from a 3-camera clip](../previews/clip-all-angles.png)

## How it works

| Piece | File | Notes |
|---|---|---|
| Clip button, recorder, compositor | `live/index.html` — section `// ===== CLIP =====` | `startClip(btn)`, `clipSources()`, `drawClip()`, `saveClip()` |
| Viewer pinch zoom | `live/index.html` — `makeTile()` | per tile `t.z = {k,x,y}`, CSS transform on the `<video>`; `unbig()` resets |
| Camera zoom | `live/index.html` — `zoomCap()`, `setCamZoom()` | `applyConstraints({advanced:[{zoom}]})` |
| Clips tab | `gallery/index.html` | `isClip(it)`, filter `clip`, `?f=clips` |
| Clips card | `index.html` | `window.APES_CLIPS(items)` fed by the existing gallery `/list` fetch |

Recording pipeline:

1. `clipSources()` collects every video with a picture: the phone's own camera (`#camV`, when streaming) plus every
   tile's `<video>` (viewers' tiles carry the WebRTC streams, already through the replay delay if on).
2. A hidden 1280×720 canvas is redrawn every 40 ms by `drawClip()`; cameras that join or drop mid-clip are picked up.
3. `canvas.captureStream(25)` + one audio track (full-screen camera, else own camera, else first) →
   `MediaRecorder` at 4 Mbps video / 96 kbps audio (~30 MB per minute).
   Type preference: `video/mp4;codecs=avc1,mp4a.40.2` → `video/mp4` → `video/webm;…`.
4. At 60 s (or on error) the recorder stops; `saveClip()` uploads to the gallery Worker exactly like a normal video:
   `PUT /up/{id}/thumb` (480×270 JPEG), then `PUT /up/{id}/media` with headers
   `X-Dur`, `X-W/H` = 1280/720, `X-Shot` = time Clip was tapped, `X-Cam` = `Live clip Cameras 1 2 and 4`.
   Auth: Firebase ID token (`APES_AUTH.token()`) + `X-By-Id`, same as gallery uploads.
5. Audit action `live.clip` with `{courts, id}`.

**A clip is just a gallery video whose `cam` metadata starts with `Live clip`.** No Worker, R2 or Firestore rules
change was needed. Deleting clips = admin delete in the gallery, as for any item.

## Known limits

- On the **streaming phone** its own camera is live while other cameras play `club/live.delay` behind (Replay mode),
  so a clip taken there mixes timings. Clips taken from a **watching** phone are all in step. Switching that phone to
  Live mode also keeps them in step.
- The page must stay open and on screen for the full minute (canvas drawing pauses when the browser is in the
  background). Leaving mid-clip prompts "leave page?"; whatever was recorded is still saved on stop.
- Older Android browsers save WebM, which some older iPhones can't play.
- Viewer zoom is not baked into the clip. Hardware zoom depends on the phone.
- Clips start at the tap (no pre-roll from the buffer). The replay delay already gives viewers the "after the fact"
  effect: in Replay a viewer sees a shot ~60 s after it happened and can still clip it as it replays.

## How to test

- Two phones: one streams (Stream a camera), the other opens Live courts. Tap Clip on either; wait 60 s; check the
  toast "Clip of … saved to the gallery", then Home → Clips card and Gallery → Clips.
- Headless check used during build: extract the CLIP section into a page with 3 `canvas.captureStream()` "cameras",
  stub `fetch`, run `startClip()` with `CLIP_SEC = 3`, then decode the uploaded blob and screenshot a frame
  (that's the preview image above).

## Ideas not built

- Pre-roll: include the 20–30 s before the tap from the viewer's replay buffer (needs remuxing encoded frames).
- Auto-clips on crowd noise / motion spikes / fall detection.
- Server-side merge of each camera's full-quality recording (needs storage + a transcode step).
