import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

// ```audio block: one track per line (plain path/URL or ![label](src)).
// Optional directives: `# loop` and `# autoplay` (advance to the next track).
// Per-track info for the details dialog: `@artist/@album/@genre/@mood/
// @year/@bpm/@key/@notes value` lines after a track attach to it, and
// `@lyrics` starts a lyrics section (following lines until the next
// `@directive` or track line) attached to the preceding track.
// Also mounts as a file viewer for audio files. Playback is one clip at a
// time (the host Audio service owns a single active clip per plugin), so
// every player in the window drives the same transport.
//
// Seek: uses the host's native Audio.Seek when Position() actually answers;
// otherwise restarts playback from an ffmpeg slice (`ffmpeg -ss t -i src`),
// so seeking works on hosts without the 1.23 seek API. Position is tracked
// with our own clock (corrected by Audio.Position() when available) and
// durations are probed with afinfo/ffprobe, because the host reports
// duration 0 for clips started from bytes on some builds.
const MIME = {
  flac: "audio/flac",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/opus",
  m4a: "audio/mp4",
  m4b: "audio/mp4",
  aac: "audio/aac",
  aif: "audio/aiff",
  aiff: "audio/aiff",
  webm: "audio/webm",
  wma: "audio/x-ms-wma",
  mka: "audio/x-matroska",
  ape: "audio/ape",
  dsf: "audio/dsf",
  dff: "audio/dff",
}
// Formats the host accepts via PlayBytesAsync directly. Anything else is
// transcoded to FLAC with ffmpeg first (same path as a seek slice), so any
// ffmpeg-readable format plays.
const HOST_BYTES = { flac: 1, mp3: 1, wav: 1, ogg: 1, oga: 1, m4a: 1, m4b: 1, aac: 1 }
const MAX_BYTES = 32 * 1024 * 1024

function extOf(src) {
  const m = String(src).split(/[?#]/)[0].match(/\.([a-z0-9]+)$/i)
  return m ? m[1].toLowerCase() : ""
}

function basename(src) {
  const parts = String(src).split("/").filter(Boolean)
  return parts.length ? parts[parts.length - 1] : String(src)
}

function fmt(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0
  const s = Math.floor(sec)
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0")
}

const AUDIO_EXT = /\.(flac|mp3|wav|ogg|oga|opus|m4a|m4b|aac|aif|aiff|webm|wma|mka|ape|dsf|dff)(\?.*)?$/i
const META_KEYS = ["artist", "album", "genre", "mood", "year", "notes", "bpm", "key"]

// Clean up lyric text for display: literal \n / " / " markers become line
// breaks; bracketed section tags like [verse], [<chorus>], [verse: female]
// go on their own line with a blank line above them.
function normalizeLyrics(raw) {
  let t = String(raw || "")
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\/[ \t]+/g, "\n")
    .replace(/[ \t]+\/[ \t]*$/gm, "\n")
  t = t.replace(/\[\s*\]/g, "") // empty [] removed
  t = t.replace(/\[[ \t]*<+[ \t]*([^\[\]<>]+?)[ \t]*>+[ \t]*\]/g, "[$1]") // [<verse>] -> [verse]
  t = t.replace(/[ \t]*\[([^\[\]\n]{1,80})\][ \t]*(\n?)/g, (m, tag) => "\n\n[" + tag.trim() + "]\n")
  t = t.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n")
  return t.trim()
}

function parse(code) {
  const items = []
  let loop = false
  let autoplay = false
  let cur = null
  let inLyrics = false
  const isTrackLine = (line) =>
    /^!\[.*\]\(.+\)$/.test(line) || AUDIO_EXT.test(line) || /^https?:\/\/\S+$/.test(line)

  for (const raw of String(code).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) {
      if (inLyrics && cur) cur.lyricsLines.push("")
      continue
    }
    if (line.startsWith("@")) {
      const m = line.slice(1).trim().match(/^([a-zA-Z-]+)\s*:?\s*(.*)$/)
      if (m) {
        const key = m[1].toLowerCase()
        const val = m[2] || ""
        if (key === "lyrics") {
          inLyrics = true
          if (cur) {
            cur.lyricsLines = cur.lyricsLines || []
            if (val) cur.lyricsLines.push(val)
          }
          continue
        }
        inLyrics = false
        if (cur && META_KEYS.includes(key)) cur[key] = val
        continue
      }
    }
    if (inLyrics && cur && !isTrackLine(line)) {
      cur.lyricsLines.push(line)
      continue
    }
    inLyrics = false
    if (/^#\s*loop\b/i.test(line)) { loop = true; continue }
    if (/^#\s*autoplay\b/i.test(line)) { autoplay = true; continue }
    if (line.startsWith("#")) continue
    const md = line.match(/^!\[([^\]]*)\]\((.+)\)$/)
    if (md) cur = { label: md[1] || basename(md[2]), src: md[2].trim(), lyricsLines: [] }
    else cur = { label: basename(line), src: line, lyricsLines: [] }
    items.push(cur)
  }
  for (const it of items) {
    const lyr = normalizeLyrics((it.lyricsLines || []).join("\n"))
    it.lyrics = lyr || null
    delete it.lyricsLines
  }
  return { items, loop, autoplay }
}

export default plugin.defineWindow((ctx) => {
  const Audio = ctx.GetService("Audio")
  const Process = ctx.GetService("Process")
  const TimelineSvc = ctx.GetService("Timeline")
  const SessionsSvc = ctx.GetService("Sessions")
  const TabsSvc = ctx.GetService("Tabs")
  const DialogSvc = ctx.GetService("Dialog")
  const LayoutSvc = ctx.GetService("Layout")
  const ComposerSvc = ctx.GetService("Composer")
  const StoreSvc = ctx.GetService("Store")
  const favStore = StoreSvc.Value("favorites", [])
  const metaBySrc = new Map() // src -> parsed item (with artist/lyrics/etc)
  const ConsoleSvc = ctx.GetService("Console")
  const changed = ctx.CreateSignal()

  // Singleton transport state shared by every player in this window.
  const S = {
    status: "idle", // idle | loading | playing | paused | stopped | ended | error
    src: null,
    label: "",
    originSessionId: null, // session where the current track was started
    originServer: null,
    flashSrc: null,   // src to temporarily highlight in its player block
    flashUntil: 0,
    flashTick: 0,
    volume: 0.8,
    muted: false,
    prevVolume: 0.8,
    loop: false,
    autoplay: false,
    position: 0,      // seconds, for the current clip segment
    offset: 0,        // segment start within the full track
    segStart: 0,      // Date.now() when the segment started/resumed
    duration: 0,      // full-track duration, probed
    scrubbing: false,
    scrubPos: 0,
    error: null,
    playlist: [],
    index: -1,
    gen: 0,
  }

  const hasNativeSeek = typeof Audio.Position === "function" && typeof Audio.Seek === "function"
  const durations = new Map() // src -> seconds (0 until probed)
  // NOTE: no audio byte cache. Each FLAC is 10-25 MiB and the plugin VM is
  // capped at 64 MiB; caching played tracks exhausts it within a few plays.
  // Bytes live only in the current playback closure and are freed on end.

  function fire() { changed.Fire() }

  function safe(fn) {
    try { fn() } catch (err) { ConsoleSvc.Error("small-audio: " + String(err)) }
  }

  // Wrap a control in a hover tooltip showing its info text.
  function tip(text, node) {
    return ui.tooltip({ side: "bottom" }, [node, ui.text(text, { size: 12 })])
  }

  // Favorites: persistent store of {src,label} snapshots.
  function favList() {
    try {
      const v = favStore.Get()
      return Array.isArray(v) ? v : []
    } catch (err) { return [] }
  }
  function isFav(src) {
    return favList().some((f) => f && f.src === src)
  }
  function toggleFav(item) {
    const cur = favList()
    const exists = cur.some((f) => f && f.src === item.src)
    const next = exists
      ? cur.filter((f) => !f || f.src !== item.src)
      : [...cur, { src: item.src, label: item.label || basename(item.src) }]
    try { favStore.Set(next) } catch (err) { ConsoleSvc.Error("small-audio: save favorites failed: " + String(err)) }
    fire()
  }
  function starButton(view, item) {
    const fav = isFav(item.src)
    return tip(
      fav ? "Remove from favorites" : "Add to favorites",
      ui.iconButton({
        icon: fav ? "star-filled" : "star",
        label: fav ? "Remove from favorites" : "Add to favorites",
        size: "small",
        variant: fav ? "primary" : "ghost-muted",
        pressed: fav,
        onPress: view.Handler(() => toggleFav(item)),
      }),
    )
  }
  try { favStore.Changed.Connect(() => fire()) } catch (err) {}

  // Attachments currently in the composer: src -> {fileId, noteId}.
  // The attach button highlights while attached; clicking again detaches.
  // Cleared on submit (attachments are sent with the prompt).
  const attachedBySrc = new Map()
  let attachedVersion = 0
  try {
    ComposerSvc.Submitted.Connect(() => {
      if (attachedBySrc.size) { attachedBySrc.clear(); attachedVersion++; fire() }
    })
  } catch (err) {}

  // Attach a song file (+ info note) to the active composer (chat draft).
  function attachButton(view, item) {
    const attached = attachedBySrc.has(item.src)
    return tip(
      attached ? "Remove attachment from chat" : "Attach to chat",
      ui.iconButton({
        icon: "attach",
        label: attached ? "Remove attachment from chat" : "Attach to chat",
        size: "small",
        variant: attached ? "primary" : "ghost-muted",
        pressed: attached,
        onPress: view.Handler(() => {
          const existing = attachedBySrc.get(item.src)
          if (existing) {
            try { if (existing.fileId) ComposerSvc.DetachAttachment(existing.fileId) } catch (err) {}
            try { if (existing.noteId) ComposerSvc.DetachAttachment(existing.noteId) } catch (err) {}
            attachedBySrc.delete(item.src)
            attachedVersion++
            fire()
            return
          }
          const meta = Object.assign({}, metaBySrc.get(item.src) || {}, item)
          const d = durations.get(item.src) || 0
          const fields = [
            ["Artist", meta.artist], ["Album", meta.album], ["Genre", meta.genre],
            ["Mood", meta.mood], ["Year", meta.year], ["BPM", meta.bpm], ["Key", meta.key],
          ].filter((f) => f[1])
          const summary = fields.slice(0, 3).map((f) => f[1]).join(" · ")
          const infoText = [
            "Song: " + (meta.label || basename(item.src)),
            ...fields.map((f) => f[0] + ": " + f[1]),
            ...(d ? ["Duration: " + fmt(d)] : []),
            ...(meta.notes ? ["Notes: " + meta.notes] : []),
            "File: " + item.src,
            "",
            "Lyrics:",
            meta.lyrics || "(no lyrics provided)",
          ].join("\n")
          const preview = meta.lyrics
            ? meta.lyrics.split(/\n/).filter(Boolean).slice(0, 2).join(" ")
            : summary || meta.label || basename(item.src)
          let id = null
          try {
            id = ComposerSvc.AttachFile({ path: item.src, preview, comment: summary || undefined })
          } catch (err) { ConsoleSvc.Error("small-audio: attach threw: " + String(err)) }
          if (!id) ConsoleSvc.Error("small-audio: attach to chat failed for " + item.src)
          let noteId = null
          try {
            noteId = ComposerSvc.AttachNote({ title: "Song info — " + (meta.label || basename(item.src)), text: infoText })
          } catch (err) { ConsoleSvc.Error("small-audio: attach note threw: " + String(err)) }
          if (id || noteId) {
            attachedBySrc.set(item.src, { fileId: id, noteId, preview })
            attachedVersion++
            fire()
          }
          try { ComposerSvc.Focus() } catch (err) {}
        }),
      }),
    )
  }

  // Shown in place of the (disabled) jump-back button when the current
  // song has no player block to jump to (e.g. played from the sidebar).
  function sidebarToggleButton(view) {
    return tip(
      "Open/close song library",
      ui.iconButton({
        icon: "sidebar",
        label: "Open/close song library",
        size: "small",
        variant: "ghost-muted",
        onPress: view.Handler(() => {
          try { LayoutSvc.TogglePanel("library") } catch (err) { ConsoleSvc.Error("small-audio: toggle library failed: " + String(err)) }
        }),
      }),
    )
  }

  function spawn(fn) {
    if (typeof task !== "undefined" && task && typeof task.spawn === "function") task.spawn(fn)
    else void fn()
  }

  // Thumb-less song progress slider. The real ui.slider stays in flow and
  // handles all clicking/dragging (it is the working control); a
  // non-interactive canvas is pinned over it, painting the card background
  // plus a plain track + accent fill, hiding the slider's thumb/track.
  function seekBarNode(view, pos, dur, extra) {
    const o = extra || {}
    const W = 1000, H = 100, barH = 22, y = (H - barH) / 2
    const disabled = !dur || !S.src
    const frac = dur > 0 ? Math.max(0, Math.min(1, pos / dur)) : 0
    // Fill grows strictly proportionally from 0 (no minimum pill that would
    // look already-advanced right at the start of a song).
    const fillW = frac * W
    const shapes = [
      { kind: "rect", rect: [0, 0, W, H], fill: o.bg || "surface-1" },
      { kind: "rect", rect: [0, y, W, barH], radius: barH / 2, fill: "surface-3" },
    ]
    if (fillW > 0.5) shapes.push({ kind: "rect", rect: [0, y, fillW, barH], radius: Math.min(barH / 2, fillW / 2), fill: "accent" })
    const slider = ui.slider({
      key: "seek-slider",
      w: "full",
      value: pos,
      min: 0,
      max: Math.max(dur, 0.001),
      step: 0.1,
      disabled,
      onChange: view.Handler((ev) => {
        if (!ev || typeof ev.numberValue !== "number") return
        if (ev.committed === false) {
          S.scrubbing = true; S.scrubPos = ev.numberValue; fire()
        } else {
          seekTo(ev.numberValue)
        }
      }),
    })
    const overlay = ui.canvas({
      pin: { left: 0, top: 0, right: 0, bottom: 0 },
      w: "full",
      h: "full",
      viewBox: [W, H],
      shapes,
    })
    // Thumb: its own fixed 10x10 canvas (a true circle — a circle drawn in
    // the wide bar's viewBox got stretched into a wide oval). It occupies
    // ZERO layout width (a 0-wide box with the 10x10 circle pinned at
    // left:-5), so the grow spacers split the full bar width and the dot's
    // centre lands exactly on the end of the accent fill at any fraction.
    const thumbZero = ui.box({ w: 0, h: 10 }, [
      ui.canvas({
        pin: { left: -5, top: 0 },
        w: 10,
        h: 10,
        viewBox: [10, 10],
        shapes: [{ kind: "circle", center: [5, 5], radius: 4.5, fill: o.thumb || ui.hex("#FFFFFF") }],
      }),
    ])
    const thumbLayer = ui.frame(
      { pin: { left: 0, top: 0, right: 0, bottom: 0 }, direction: "row", align: "center", w: "full", h: "full" },
      disabled
        ? []
        : [
            ui.box({ grow: Math.max(0.0001, frac), h: 1 }, []),
            thumbZero,
            ui.box({ grow: Math.max(0.0001, 1 - frac), h: 1 }, []),
          ],
    )
    const props = { w: "full" }
    if (o.key) props.key = o.key
    if (o.grow !== undefined) props.grow = o.grow
    return ui.box(props, [slider, overlay, thumbLayer])
  }

  function clockPos() {
    if (S.status === "playing") {
      const p = S.offset + (Date.now() - S.segStart) / 1000
      return S.duration ? Math.min(p, S.duration) : p
    }
    return S.position
  }

  // Drives the seek bar/clock while playing.
  let lastSec = -1
  let attPoll = 0
  if (typeof task !== "undefined" && task && typeof task.spawn === "function" && typeof task.wait === "function") {
    task.spawn(async () => {
      for (;;) {
        try { await task.wait(0.1) } catch (err) { break }
        // Detect attachments the user removed manually from the composer:
        // empty composer clears all; otherwise probe the file attachment
        // id every ~2s (UpdateAttachment returns false once it's gone).
        if (attachedBySrc.size) {
          attPoll++
          let cleared = false
          try {
            if (ComposerSvc.IsEmpty()) { attachedBySrc.clear(); cleared = true }
          } catch (err) {}
          if (!cleared && attPoll % 20 === 0) {
            for (const pair of Array.from(attachedBySrc.entries())) {
              const src = pair[0]
              const entry = pair[1]
              if (entry.fileId) {
                let alive = null
                try { alive = ComposerSvc.UpdateAttachment(entry.fileId, { preview: entry.preview }) } catch (err) {}
                if (alive === false) { attachedBySrc.delete(src); cleared = true }
              }
            }
          }
          if (cleared) { attachedVersion++; fire() }
        }
        if (S.status !== "playing") { lastSec = -1; continue }
        // Own clock only: Audio.Position().time is relative to the current
        // clip (a slice restarts at 0) and its duration is slice-length —
        // mixing it in broke seeking once FLAC headers had a real duration.
        S.position = clockPos()
        // Redraw every tick (10 Hz) so the progress bar glides smoothly. No
        // redraws while scrubbing so the slider's drag isn't interrupted; the
        // slider's own onChange fires handle that preview.
        if (S.scrubbing) continue
        fire()
        const sec = Math.floor(S.position)
        if (sec !== lastSec) {
          lastSec = sec
          if (sec % 10 === 0) {
            let host = "n/a"
            try { const hp = Audio.Position(); if (hp) host = `${(hp.time || 0).toFixed(1)}/${(hp.duration || 0).toFixed(1)}` } catch (err) {}
            dbg(`tick pos=${S.position.toFixed(1)} dur=${S.duration} status=${S.status} hostPos=${host} loop=${S.loop} autoplay=${S.autoplay} idx=${S.index}/${S.playlist.length}`)
          }
        }
      }
    })
  }

  function dbg(msg) {
    try {
      const line = new Date().toISOString().slice(11, 23) + " " + msg + "\n"
      Process.RunAsync({ program: "tee", args: ["-a", "/tmp/small-audio-debug.log"], stdin: line, timeout: 10 }).catch(() => {})
    } catch (err) {}
  }

  async function runProcess(program, args, timeout, asBytes) {
    const spec = { program, args, timeout: timeout || 60 }
    if (asBytes) spec.encoding = "bytes"
    const out = await Process.RunAsync(spec)
    if (!out.ok) throw new Error(String(out.stderr || out.error || program + " failed").trim().slice(0, 300))
    return out
  }

  function probeDuration(src) {
    if (durations.has(src)) return durations.get(src) || 0
    durations.set(src, 0)
    spawn(async () => {
      let d = 0
      try {
        if (/^https?:\/\//i.test(src)) {
          const ff = await runProcess("ffprobe", ["-v", "error", "-show_entries", "stream=duration", "-of", "csv=p=0", src], 30)
          d = parseFloat(String(ff.stdout || "")) || 0
        } else {
          try {
            const ai = await runProcess("afinfo", [src], 30)
            const m = String(ai.stdout || "").match(/estimated duration:\s*([\d.]+)\s*sec/i)
            if (m) d = parseFloat(m[1]) || 0
          } catch (err) {}
          if (!d) {
            const ff = await runProcess("ffprobe", ["-v", "error", "-show_entries", "stream=duration", "-of", "csv=p=0", src], 30)
            d = parseFloat(String(ff.stdout || "")) || 0
          }
        }
      } catch (err) {
        ConsoleSvc.Error(`small-audio: duration probe failed for ${src}: ${err}`)
      }
      if (d > 0) {
        durations.set(src, d)
        if (S.src === src) S.duration = d
        fire()
      }
    })
    return 0
  }

  // Process stdout is capped at 16 MiB (a 26 MB FLAC read with `cat` came
  // back as exactly 16,777,216 bytes and the host player stopped ~2 min in).
  // Read large files in 4 MiB `dd` chunks into one Uint8Array instead.
  const CHUNK = 4 * 1024 * 1024
  async function fullBytes(src) {
    let total = 0
    try {
      const wc = await runProcess("wc", ["-c", src], 30)
      total = parseInt(String(wc.stdout || "").trim(), 10) || 0
    } catch (err) {}
    if (total > 0 && total <= CHUNK) {
      const out = await runProcess("cat", [src], 30, true)
      return out.stdoutBytes
    }
    if (!(total > 0)) {
      const out = await runProcess("cat", [src], 30, true)
      return out.stdoutBytes
    }
    const result = new Uint8Array(total)
    let off = 0
    let k = 0
    while (off < total) {
      const out = await runProcess("dd", ["if=" + src, "bs=" + CHUNK, "skip=" + k, "count=1"], 60, true)
      const chunk = out.stdoutBytes
      if (!chunk || !chunk.length) break
      const n = Math.min(chunk.length, total - off)
      result.set(n === chunk.length ? chunk : chunk.subarray(0, n), off)
      off += n
      k++
      if (chunk.length < CHUNK) break
    }
    return result.subarray(0, off)
  }

  // ACE-generated FLACs carry total_samples = 0 in STREAMINFO ("length
  // unknown"); the host clip player stops early (~2 min into a 3 min song)
  // on such streams. FFmpeg writing to a real (seekable) file back-patches
  // STREAMINFO with the true sample count, so re-encode to a temp FLAC file
  // and read it back. Piped FLAC has the same unknown-length header, so
  // slices go through a temp file as well.
  let tmpSeq = 0
  function tempPath() {
    tmpSeq++
    const rnd = Math.floor(Math.random() * 0xffffff).toString(36)
    const base = (typeof process !== "undefined" && process.env && process.env.TMPDIR) ? String(process.env.TMPDIR) : "/tmp/"
    return base.replace(/\/+$/, "") + "/small-audio-" + Date.now().toString(36) + "-" + tmpSeq + "-" + rnd + ".flac"
  }

  async function flacViaTempFile(src, offset) {
    const tmp = tempPath()
    try {
      const args = ["-y", "-v", "error"]
      if (offset > 0) args.push("-ss", String(offset))
      args.push("-i", src, "-c:a", "flac", "-f", "flac", tmp)
      await runProcess("ffmpeg", args, 180)
      const out = await fullBytes(tmp)
      dbg(`flacViaTempFile ok src=${basename(src)} offset=${offset} bytes=${out ? out.length : 0} tmp=${tmp}`)
      return out
    } catch (err) {
      dbg(`flacViaTempFile FAILED src=${basename(src)} offset=${offset}: ${err}`)
      throw err
    } finally {
      try { await runProcess("rm", ["-f", tmp], 10) } catch (err) {}
    }
  }

  async function sliceBytes(src, offset) {
    return flacViaTempFile(src, offset)
  }

  // Seek slices can be >10 MB, which the plugin JS engine cannot allocate
  // as one Uint8Array ("RangeError: Invalid array length"), so large slices
  // are written by ffmpeg straight into a temp file inside the workspace and
  // played with PlayFileAsync (workspace-confined), never through JS memory.
  let sliceSeq = 0
  let currentSlice = null
  function sliceTempDir() {
    let dir = null
    try { const d = ComposerSvc.Directory(); if (d) dir = String(d) } catch (err) {}
    if (!dir) { try { const r = SessionsSvc.Routed(); if (r && r.directory) dir = String(r.directory) } catch (err) {} }
    if (!dir) { try { const r = S.originSessionId ? SessionsSvc.Get(S.originSessionId) : null; if (r && r.directory) dir = String(r.directory) } catch (err) {} }
    return dir ? dir.replace(/\/+$/, "") + "/.opencode/small-audio-tmp" : null
  }
  function cleanupSlice() {
    if (!currentSlice) return
    const p = currentSlice
    currentSlice = null
    try { Process.RunAsync({ program: "rm", args: ["-f", p], timeout: 10 }).catch(() => {}) } catch (err) {}
  }
  // Sweep leftover slice files from crashed/closed sessions. Only older than
  // 30 min so a slice still playing in another window is not removed.
  let staleCleaned = false
  async function cleanupStaleSlices(force) {
    if (staleCleaned && !force) return
    const dir = sliceTempDir()
    if (!dir) return
    staleCleaned = true
    try {
      await runProcess("find", [dir, "-type", "f", "-name", "seek-*.flac", "-mmin", "+30", "-delete"], 20)
      dbg("stale slice cleanup done " + dir)
    } catch (err) {}
  }
  spawn(() => cleanupStaleSlices(false))

  async function makeSliceFile(src, offset) {
    const dir = sliceTempDir()
    if (!dir) return null
    void cleanupStaleSlices(false)
    await runProcess("mkdir", ["-p", dir], 15)
    sliceSeq++
    const out = dir + "/seek-" + Date.now().toString(36) + "-" + sliceSeq + ".flac"
    const args = ["-y", "-v", "error", "-ss", String(offset), "-i", src, "-c:a", "flac", "-f", "flac", out]
    await runProcess("ffmpeg", args, 180)
    return out
  }

  function playAt(index, playlist) {
    if (playlist) S.playlist = playlist
    if (!S.playlist.length) return
    const i = ((index % S.playlist.length) + S.playlist.length) % S.playlist.length
    S.index = i
    startTrack(S.playlist[i].src, S.playlist[i].label, 0, false)
  }

  // opts: { offset: seconds into the track, paused: start paused }
  function startTrack(src, label, offset, paused) {
    const myGen = ++S.gen
    if (src !== S.src) {
      // Remember which tab/session this track belongs to (the routed
      // session at click time is the one showing its player block), so the
      // header jump button can find it from any other tab.
      try {
        const routed = SessionsSvc.Routed()
        if (routed && routed.id) {
          S.originSessionId = routed.id
          S.originServer = routed.serverId || null
        }
      } catch (err) {}
    }
    S.src = src
    S.label = label || basename(src)
    S.status = "loading"
    S.error = null
    S.offset = offset || 0
    S.position = S.offset
    S.duration = durations.get(src) || 0
    S.segStart = Date.now()
    S.scrubbing = false
    lastSec = -1
    probeDuration(src)
    fire()
    safe(() => Audio.Stop())
    cleanupSlice()

    const run = async () => {
      let completed = false
      try {
        const gain = S.muted ? 0 : S.volume
        const isUrl = /^https?:\/\//i.test(src)
        const pauseSoon = () => {
          if (!(paused && myGen === S.gen)) return
          safe(() => Audio.Pause())
          S.status = "paused"; S.position = S.offset; fire()
          // The player may not be ready for the first Pause; re-apply it.
          spawn(async () => {
            if (typeof task !== "undefined" && task && typeof task.wait === "function") {
              try { await task.wait(0.35) } catch (err) {}
            }
            if (myGen === S.gen && S.status === "paused") safe(() => Audio.Pause())
          })
        }
        if (isUrl && !offset) {
          S.status = "playing"; S.segStart = Date.now(); fire()
          completed = await Audio.PlayFileAsync(src, { volume: gain })
        } else {
          // Local file at offset 0: play straight from disk first
          // (workspace-confined file, no byte copy, no 16 MiB stdout cap).
          if (!isUrl && offset === 0) {
            dbg(`startTrack(file) src=${basename(src)}`)
            S.status = "playing"; S.segStart = Date.now(); fire()
            completed = await Audio.PlayFileAsync(src, { volume: gain })
            if (myGen !== S.gen) return
            if (!completed) dbg(`PlayFileAsync returned false src=${basename(src)}; falling back to bytes`)
          }
          // Seek (offset > 0) or non-host format: prefer an ffmpeg slice file
          // in the workspace (no JS Uint8Array size limit).
          let viaBytes = !completed && offset === 0
          if (!completed && offset > 0) {
            try {
              const sl = await makeSliceFile(src, offset)
              if (sl) {
                if (myGen !== S.gen) { try { await runProcess("rm", ["-f", sl], 10) } catch (err) {} ; return }
                cleanupSlice()
                currentSlice = sl
                dbg(`slice file ready src=${basename(src)} offset=${offset} path=${sl}`)
                S.status = "playing"; S.segStart = Date.now(); fire()
                const promise = Audio.PlayFileAsync(sl, { volume: gain })
                pauseSoon()
                completed = await promise
                if (!completed && myGen === S.gen) viaBytes = true
              } else {
                viaBytes = true
              }
            } catch (err) {
              dbg(`slice file failed src=${basename(src)} offset=${offset}: ${err}; trying bytes`)
              viaBytes = true
            }
          }
          if (!completed && viaBytes) {
            let bytes = null
            try {
              bytes =
                offset > 0 || !HOST_BYTES[extOf(src)]
                  ? await sliceBytes(src, offset)
                  : await fullBytes(src)
              dbg(`bytes ready src=${basename(src)} offset=${offset} len=${bytes ? bytes.length : 0}`)
            } catch (err) {
              dbg(`read failed src=${basename(src)}: ${err}`)
              ConsoleSvc.Error(`small-audio: reading ${src} failed: ${err}; trying file playback`)
            }
            if (myGen !== S.gen) return
            if (bytes && bytes.length && bytes.length <= MAX_BYTES) {
              S.status = "playing"; S.segStart = Date.now(); fire()
              const promise = Audio.PlayBytesAsync(bytes, offset > 0 || !HOST_BYTES[extOf(src)] ? "audio/flac" : (MIME[extOf(src)] || "audio/flac"), { volume: gain })
              pauseSoon()
              completed = await promise
            }
          }
        }
      } catch (err) {
        if (myGen !== S.gen) return
        S.status = "error"; S.error = String(err); fire()
        return
      }
      dbg(`PlayBytesAsync resolved src=${basename(S.src)} completed=${completed} genOk=${myGen === S.gen} status=${S.status} dur=${S.duration}`)
      if (myGen !== S.gen) return
      if (S.status !== "playing" && S.status !== "paused") return
      if (S.duration) S.position = S.duration
      if (S.loop) { playAt(S.index, S.playlist); return }
      S.status = "ended"; fire()
      cleanupSlice()
      if (S.autoplay && S.playlist.length > 1 && S.index >= 0 && S.index < S.playlist.length - 1) {
        playAt(S.index + 1, S.playlist)
      }
    }
    spawn(run)
  }

  function pause() {
    if (S.status !== "playing") return
    S.position = clockPos()
    safe(() => Audio.Pause())
    S.status = "paused"
    fire()
  }

  function resume() {
    if (S.status !== "paused") return
    S.offset = S.position
    S.segStart = Date.now()
    safe(() => Audio.Resume())
    S.status = "playing"
    fire()
  }

  function playPauseCurrent() {
    if (S.status === "playing") pause()
    else if (S.status === "paused") resume()
    else if (S.src) startTrack(S.src, S.label, 0, false)
    else if (S.playlist.length) playAt(0, S.playlist)
  }

  function stop() {
    S.gen++
    safe(() => Audio.Stop())
    cleanupSlice()
    S.status = "stopped"
    S.position = 0; S.offset = 0
    lastSec = -1
    fire()
  }

  function seekTo(sec) {
    if (!S.src || !S.duration) return
    const t = Math.max(0, Math.min(S.duration - 0.05, sec))
    S.scrubbing = false
    // Always seek by restarting from an ffmpeg slice. The host's native
    // Audio.Seek() stops playback on these FLACs, and a slice is a new clip
    // whose host time starts at 0 (so host time is never mixed into ours).
    const wasPaused = S.status === "paused" || S.status === "stopped" || S.status === "ended" || S.status === "idle"
    startTrack(S.src, S.label, t, wasPaused)
  }

  // Library sidebar state: audio files found under the workspace folder.
  let libFiles = []
  let libFavOnly = false
  let libDir = null
  let libLoading = false
  function ensureLibrary(dir) {
    if (!dir || libLoading) return
    if (libDir === dir && libFiles.length) return
    void cleanupStaleSlices(false)
    libLoading = true
    spawn(async () => {
      try {
        const out = await runProcess("find", [dir, "-maxdepth", "3", "-type", "f"], 30)
        const seen = new Set()
        const files = []
        for (const line of String(out.stdout || "").split(/\n/)) {
          const p = line.trim()
          if (!p || !AUDIO_EXT.test(p) || seen.has(p)) continue
          seen.add(p)
          files.push({ label: basename(p).replace(AUDIO_EXT, ""), src: p })
        }
        files.sort((a, b) => a.label.localeCompare(b.label))
        libFiles = files.slice(0, 200)
        libDir = dir
        for (const f of libFiles.slice(0, 60)) probeDuration(f.src)
      } catch (err) {
        ConsoleSvc.Error("small-audio: library scan failed: " + String(err))
      }
      libLoading = false
      fire()
    })
  }

  function openInFinder(item) {
    spawn(async () => {
      try {
        await runProcess("open", ["-R", item.src], 30)
      } catch (err) {
        ConsoleSvc.Error("small-audio: open in Finder failed: " + String(err))
      }
    })
  }

  async function deleteLibraryItem(item, items) {
    let ok = false
    try {
      ok = await DialogSvc.ConfirmAsync({
        title: "Delete song?",
        body: item.label + "\n" + item.src,
        confirmLabel: "Delete",
        cancelLabel: "Cancel",
        destructive: true,
      })
    } catch (err) {
      ConsoleSvc.Error("small-audio: delete confirm failed: " + String(err))
      return
    }
    if (!ok) return
    try {
      await runProcess("rm", [item.src], 30)
    } catch (err) {
      ConsoleSvc.Error("small-audio: delete failed: " + String(err))
      return
    }
    libFiles = libFiles.filter((f) => f.src !== item.src)
    if (S.playlist === items) S.playlist = libFiles
    metaBySrc.delete(item.src)
    try { favStore.Set(favList().filter((f) => !f || f.src !== item.src)) } catch (err) {}
    if (S.src === item.src) stop()
    fire()
  }

  // src -> { sessionId, messageId, server } of the turn whose ```audio
  // block contains this track, so the header button can jump back to the
  // full player even from a different tab. Searches, in order: the session
  // the track was started from, the calling session, all OPEN TABS, then
  // other known sessions as a last resort.
  const msgBySrc = new Map()
  function locateSrc(src, label, preferredSessionId) {
    if (!src) return null
    if (msgBySrc.has(src)) return msgBySrc.get(src)
    const needles = [src, basename(src), label || ""].filter(Boolean)
    const candidates = [] // { sessionId, server }
    const seen = new Set()
    const add = (sessionId, server) => {
      if (!sessionId || seen.has(sessionId)) return
      seen.add(sessionId)
      candidates.push({ sessionId, server: server || null })
    }
    add(S.originSessionId, S.originServer)
    add(preferredSessionId, null)
    try {
      const routed = SessionsSvc.Routed()
      if (routed && routed.id) add(routed.id, routed.serverId || null)
    } catch (err) {}
    try {
      for (const tab of TabsSvc.List() || []) {
        if (tab && tab.sessionId) add(tab.sessionId, tab.server || null)
      }
    } catch (err) {}

    const search = (sessionId, server) => {
      try {
        const turns = TimelineSvc.Turns(sessionId) || []
        for (let i = turns.length - 1; i >= 0; i--) {
          const t = turns[i]
          if (t && t.messageId && t.text && needles.some((n) => t.text.includes(n))) {
            return { sessionId, messageId: t.messageId, server: server || null }
          }
        }
      } catch (err) {}
      return null
    }

    for (const c of candidates) {
      const hit = search(c.sessionId, c.server)
      if (hit) { msgBySrc.set(src, hit); return hit }
    }
    // Last resort: other known sessions (e.g. its tab was closed).
    try {
      let all = []
      try { all = SessionsSvc.List({ server: "*" }) || [] } catch (err) { all = SessionsSvc.List() || [] }
      let tried = 0
      for (const s of all) {
        if (!s || !s.id || seen.has(s.id) || tried >= 30) continue
        tried++
        const hit = search(s.id, s.serverId || null)
        if (hit) { msgBySrc.set(src, hit); return hit }
      }
    } catch (err) {}
    return null
  }

  // Briefly blink-highlight the current song's row in its player block,
  // so after jumping back the eye lands on the track, not the message text.
  function flashCurrent() {
    if (!S.src) return
    S.flashSrc = S.src
    S.flashUntil = Date.now() + 600
    S.flashTick++
    fire()
    spawn(async () => {
      while (Date.now() < S.flashUntil) {
        if (typeof task !== "undefined" && task && typeof task.wait === "function") {
          try { await task.wait(0.25) } catch (err) { break }
        } else break
        S.flashTick++
        fire()
      }
      S.flashTick++
      fire()
    })
  }

  function jumpToPlayer(found) {
    if (!found) return
    const tryScroll = () => {
      try { return TimelineSvc.ScrollToMessage(found.sessionId, found.messageId, { highlight: true }) }
      catch (err) { ConsoleSvc.Error("small-audio: ScrollToMessage threw: " + String(err)); return false }
    }
    if (tryScroll()) { flashCurrent(); return }
    // Not routed yet: focus its tab (or reopen it), then retry once.
    spawn(async () => {
      try {
        const tabs = TabsSvc.List() || []
        const tab = tabs.find((t) => t.sessionId === found.sessionId && (!found.server || !t.server || t.server === found.server))
        if (tab) TabsSvc.Focus(tab.id)
        else TabsSvc.Open({ sessionId: found.sessionId, server: found.server || undefined, focus: true })
      } catch (err) {}
      if (typeof task !== "undefined" && task && typeof task.wait === "function") {
        try { await task.wait(0.35) } catch (err) {}
      }
      if (!tryScroll()) {
        ConsoleSvc.Error(`small-audio: jump to player failed (${found.sessionId}/${found.messageId})`)
      } else {
        flashCurrent()
      }
    })
  }

  function setVolume(v) {
    S.volume = Math.max(0, Math.min(1, v))
    if (S.volume > 0) { S.muted = false; S.prevVolume = S.volume }
    safe(() => Audio.SetVolume(S.muted ? 0 : S.volume))
    fire()
  }

  function toggleMute() {
    if (S.muted) { S.muted = false; S.volume = S.prevVolume || 0.8 }
    else { S.prevVolume = S.volume; S.muted = true }
    safe(() => Audio.SetVolume(S.muted ? 0 : S.volume))
    fire()
  }

  function renderPlayer(view, items, opts) {
    const o = opts || {}
    if (o.loop) S.loop = true
    if (o.autoplay) S.autoplay = true
    if (items.length) S.playlist = items
    for (const it of items) { probeDuration(it.src); metaBySrc.set(it.src, it) }

    const curIdx = items.findIndex((it) => it.src === S.src)
    const pos = S.scrubbing ? S.scrubPos : (S.status === "playing" ? clockPos() : S.position)
    const dur = S.duration || durations.get(S.src) || 0
    const flashing = !!(S.flashSrc && Date.now() < S.flashUntil)
    const memoKey = [
      changed.Version(), S.status, S.src, pos.toFixed(2), Math.floor(dur),
      Math.round(S.volume * 100), S.muted ? 1 : 0, S.loop ? 1 : 0, S.autoplay ? 1 : 0,
      flashing ? "flash:" + S.flashSrc + ":" + S.flashTick : "",
      "fav" + favStore.Version(), "att" + attachedVersion,
      items.map((i) => i.src + ":" + Math.floor(durations.get(i.src) || 0)).join(","),
    ].join("|")

    return view.Memo("audio-player", memoKey, () => {
      const trackRows = items.map((item, i) => {
        const current = item.src === S.src
        const isFlash = flashing && S.flashSrc === item.src
        const d = durations.get(item.src) || 0
        const base = item.label
        // Glyph pinned at the row's left edge (as its own element, not part
        // of the centered button label), with a spacer keeping titles aligned.
        const glyph = isFlash
          ? ui.text("★", { size: 13, weight: "semibold" })
          : current && S.status === "playing"
            ? ui.icon("pause", { size: 15 })
            : current && S.status === "paused"
              ? ui.icon("play", { size: 15 })
              : ui.icon("play", { size: 15, color: "text-weak" })
        // Full-width row: `selected` paints the background across the whole
        // row for the current song. Glyph pinned left, a matching spacer on
        // the right keeps the label centered as before.
        return ui.frame(
          {
            direction: "row", align: "center", justify: "between", w: "full", radius: 6, px: 8, py: 8,
            hover: "surface-2", press: "surface-2",
            selected: isFlash ? S.flashTick % 2 === 0 : current,
            onPress: view.Handler(() => {
              S.playlist = items
              if (current && S.status === "playing") pause()
              else if (current && S.status === "paused") resume()
              else { S.index = i; startTrack(item.src, item.label, 0, false) }
            }),
          },
          [
            ui.row({ gap: 8, align: "center" }, [
              glyph,
              ui.text(base, { size: 13, weight: current ? "semibold" : undefined, opacity: current ? undefined : 0.75 }),
            ]),
            ui.row({ gap: 8, align: "center" }, [
              ...(d ? [ui.text(fmt(d), { size: 12, tabular: true, color: current ? undefined : "text-weak" })] : []),
              starButton(view, item),
              attachButton(view, item),
              tip(
                "Details & lyrics · " + item.label,
                ui.iconButton({
                  icon: "info",
                  label: "Details & lyrics",
                  size: "small",
                  variant: "ghost-muted",
                  onPress: view.Handler(() => DialogSvc.Open("details", { src: item.src })),
                }),
              ),
            ]),
          ],
        )
      })

      const playInfo = S.status === "playing" ? "Pause" : S.status === "paused" ? "Resume" : "Play"
      const detailItem =
        (S.src && items.find((it) => it.src === S.src)) || items[0] || null
      const baseIdx = curIdx < 0 ? 0 : curIdx
      const prevItem = items.length > 1 ? items[(baseIdx - 1 + items.length) % items.length] : null
      const nextItem = items.length > 1 ? items[(baseIdx + 1) % items.length] : null

      const statusBit =
        S.status === "error" ? "⚠ " + (S.error || "playback failed")
        : S.status === "loading" ? "loading…"
        : S.status === "ended" ? "ended"
        : S.status === "stopped" ? "stopped"
        : ""

      return ui.frame(
        { direction: "col", w: "full", gap: 8, pad: 10, fill: "surface-1", radius: 10 },
        [
          ui.row({ gap: 8, align: "center", w: "full", justify: "between" }, [
            ui.row({ gap: 8, align: "center" }, [
              ui.text(S.src ? S.label : items[0].label, { size: 13, weight: "semibold" }),
              ...(statusBit ? [ui.text(statusBit, { size: 11, color: S.status === "error" ? "status-danger" : "text-weak" })] : []),
            ]),
            tip(
              "Song library",
              ui.iconButton({
                icon: "sidebar",
                label: "Song library",
                size: "small",
                variant: "ghost-muted",
                onPress: view.Handler(() => {
                  try { LayoutSvc.TogglePanel("library") } catch (err) { ConsoleSvc.Error("small-audio: open library failed: " + String(err)) }
                }),
              }),
            ),
          ]),
          ui.col({ gap: 2 }, trackRows),
          seekBarNode(view, pos, dur, { key: "seek" }),
          ui.row({ gap: 8, align: "center", wrap: true, w: "full", justify: "between" }, [
            ui.row({ gap: 8, align: "center" }, [
              tip(playInfo + (S.label ? " · " + S.label : ""), ui.iconButton({
                icon: S.status === "playing" ? "pause" : "play",
                label: playInfo,
                size: "small",
                variant: "ghost",
                onPress: view.Handler(() => {
                  S.playlist = items
                  if (S.src && items.some((it) => it.src === S.src)) playPauseCurrent()
                  else playAt(Math.max(curIdx, 0), items)
                }),
              })),
              tip(prevItem ? "Prev · " + prevItem.label : "Prev", ui.iconButton({ icon: "arrow-left", label: "Prev", size: "small", variant: "ghost", disabled: items.length < 2, onPress: view.Handler(() => playAt((curIdx < 0 ? 0 : curIdx) - 1, items)) })),
              tip(nextItem ? "Next · " + nextItem.label : "Next", ui.iconButton({ icon: "arrow-right", label: "Next", size: "small", variant: "ghost", disabled: items.length < 2, onPress: view.Handler(() => playAt((curIdx < 0 ? -1 : curIdx) + 1, items)) })),
              tip("Stop", ui.iconButton({ icon: "stop", label: "Stop", size: "small", variant: "ghost", disabled: !(S.status === "playing" || S.status === "paused"), onPress: view.Handler(() => stop()) })),
              ui.text(fmt(pos) + " / " + fmt(dur), { w: 76, size: 12, tabular: true, color: "text-weak" }),
            ]),
            ui.row({ gap: 8, align: "center" }, [
              tip(S.loop ? "Loop: on" : "Loop: off", ui.iconButton({ icon: "loop", label: "Loop", size: "small", variant: S.loop ? "primary" : "ghost", pressed: S.loop, onPress: view.Handler(() => { S.loop = !S.loop; fire() }) })),
              ...(items.length > 1 ? [tip(S.autoplay ? "Auto-next: on" : "Auto-next: off", ui.iconButton({ icon: "chevron-double-right", label: "Auto-next", size: "small", variant: S.autoplay ? "primary" : "ghost", pressed: S.autoplay, onPress: view.Handler(() => { S.autoplay = !S.autoplay; fire() }) }))] : []),
              tip(S.muted ? "Unmute" : "Mute", ui.iconButton({ icon: S.muted ? "volume-off" : "volume-on", label: S.muted ? "Unmute" : "Mute", size: "small", variant: "ghost", pressed: S.muted, onPress: view.Handler(() => toggleMute()) })),
              ui.slider({
                key: "volume",
                w: 90,
                value: Math.round((S.muted ? 0 : S.volume) * 100),
                min: 0, max: 100, step: 1, size: "small",
                onChange: view.Handler((ev) => {
                  if (ev && typeof ev.numberValue === "number") setVolume(ev.numberValue / 100)
                }),
              }),
            ]),
          ]),
          ...(S.status === "error" ? [ui.text(S.error || "playback failed", { size: 12, color: "status-danger" })] : []),
        ],
      )
    })
  }

  // Song details & lyrics dialog, opened from the player's right-edge
  // info button. Data comes from `@artist/@genre/@lyrics/...` lines the
  // agent puts in the ```audio block (see parse()).
  ctx.AddDialog({
    id: "details",
    title: "Song details",
    size: "normal",
    render: (view, props) => {
      const src = props && props.data ? props.data.src : null
      const item =
        (src && metaBySrc.get(src)) ||
        (src && S.playlist.find((it) => it.src === src)) ||
        { label: S.label || (src ? basename(src) : "Audio"), src: src || S.src }
      const d = (item.src && durations.get(item.src)) || 0
      const key = ["details", changed.Version(), item.src, (item.lyrics || "").length, Math.floor(d)].join("|")
      return view.Memo("details", key, () => {
        const fields = [
          ["Artist", item.artist],
          ["Album", item.album],
          ["Genre", item.genre],
          ["Mood", item.mood],
          ["Year", item.year],
          ["BPM", item.bpm],
          ["Key", item.key],
        ].filter((f) => f[1])
        const lyricLines = item.lyrics ? item.lyrics.split(/\n/) : []
        const rows = [
          ...(d ? [["Duration", fmt(d)]] : []),
          ...fields,
        ]
        return ui.col({ w: "full" }, [
          ui.dialogHeader({
            title: item.label,
            description: item.artist || item.genre || "Song details",
            badge: d ? fmt(d) : undefined,
          }),
          ui.col({ gap: 16, w: "full", pad: 16 }, [
            ...(rows.length || item.notes
              ? [
                  ui.frame({ direction: "col", w: "full", gap: 8, pad: 12, fill: "surface-1", radius: 10 }, [
                    ...rows.map((f) =>
                      ui.row({ gap: 12, align: "center" }, [
                        ui.text(f[0], { w: 72, size: 12, weight: "semibold", color: "text-weak" }),
                        ui.text(f[1], { size: 13, wrap: true }),
                      ]),
                    ),
                    ...(item.notes ? [ui.text(item.notes, { size: 12, color: "text-weak", wrap: true })] : []),
                  ]),
                ]
              : []),
            ui.col({ gap: 8, w: "full" }, [
              ui.text("LYRICS", { size: 11, weight: "semibold", color: "text-weak", tracking: 1 }),
              ...(lyricLines.length
                ? [
                    ui.frame({ direction: "col", w: "full", gap: 3, pad: 14, fill: "surface-1", radius: 10 }, [
                      ui.col({ gap: 1 }, lyricLines.map((l) => ui.text(l || " ", { size: 13, lineHeight: 20, wrap: true }))),
                    ]),
                  ]
                : [ui.text("No lyrics or details were provided for this track.", { size: 12, color: "text-weak" })]),
            ]),
            ...(item.src ? [ui.text(item.src, { size: 11, color: "text-weak", mono: true, truncate: true })] : []),
          ]),
        ])
      })
    },
  })

  // Library sidebar: audio files found under the workspace folder, current
  // song highlighted. Clicking a row plays it and makes the library list
  // the active playlist (Prev/Next walk it). Opened from the header
  // folder button in the session.header slot.
  ctx.AddPanel({
    id: "library",
    title: "Songs",
    description: "Audio files in this workspace",
    icon: "folder",
    width: 320,
    render: (view, props) => {
      const dir = props && props.directory ? props.directory : null
      ensureLibrary(dir)
      const key = ["library", changed.Version(), dir || "", libDir === dir ? "ok" : "", libLoading ? 1 : 0, S.src || "", libFiles.length, "fav" + favStore.Version(), libFavOnly ? "favonly" : "", (S.status === "playing" ? clockPos() : S.position).toFixed(2), Math.floor(S.duration || 0), Math.round(S.volume * 100), S.muted ? 1 : 0, S.loop ? 1 : 0, S.autoplay ? 1 : 0, S.index, S.playlist.length, "att" + attachedVersion].join("|")
      return view.Memo("library", key, () => {
        const items = libFiles
        const header = ui.row({ gap: 8, align: "center", w: "full", justify: "between" }, [
          ui.text(
            libFavOnly
              ? (favList().length ? "Favorites · " + favList().length : "Favorites")
              : items.length ? "Songs · " + items.length : "Songs",
            { size: 13, weight: "semibold" },
          ),
          ui.row({ gap: 8, align: "center" }, [
            tip(
              libFavOnly ? "Show all songs" : "Show favorites only",
              ui.iconButton({
                icon: libFavOnly ? "star-filled" : "star",
                label: libFavOnly ? "Show all songs" : "Show favorites only",
                size: "small",
                variant: libFavOnly ? "primary" : "ghost-muted",
                pressed: libFavOnly,
                onPress: view.Handler(() => { libFavOnly = !libFavOnly; fire() }),
              }),
            ),
            tip(
              libLoading ? "Scanning…" : "Refresh",
              ui.iconButton({
                icon: "refresh",
                label: "Refresh",
                size: "small",
                variant: "ghost-muted",
                disabled: libLoading || !dir,
                onPress: view.Handler(() => {
                  libDir = null
                  ensureLibrary(dir)
                }),
              }),
            ),
          ]),
        ])
        const rowFor = (item, i, list, assignPlaylist) => {
          const current = item.src === S.src
          const d = durations.get(item.src) || 0
          const glyph = current && S.status === "playing"
            ? ui.icon("pause", { size: 15 })
            : current && S.status === "paused"
              ? ui.icon("play", { size: 15 })
              : ui.box({ w: 14, h: 12 }, [])
          return ui.frame(
            {
              direction: "row", align: "center", justify: "between", w: "full", radius: 6, px: 8, py: 8,
              hover: "surface-2", press: "surface-2", selected: current,
              onPress: view.Handler(() => {
                if (assignPlaylist) { S.playlist = list; S.index = i }
                if (current && S.status === "playing") pause()
                else if (current && S.status === "paused") resume()
                else startTrack(item.src, item.label, 0, false)
              }),
            },
            [
              ui.row({ gap: 8, align: "center" }, [
                glyph,
                ui.text(item.label, { size: 13, weight: current ? "semibold" : undefined, opacity: current ? undefined : 0.75 }),
              ]),
              ui.row({ gap: 8, align: "center" }, [
                ...(d ? [ui.text(fmt(d), { size: 12, tabular: true, color: current ? undefined : "text-weak" })] : []),
                starButton(view, item),
                attachButton(view, item),
                tip(
                  "Details & lyrics · " + item.label,
                  ui.iconButton({
                    icon: "info",
                    label: "Details & lyrics",
                    size: "small",
                    variant: "ghost-muted",
                    onPress: view.Handler(() => DialogSvc.Open("details", { src: item.src })),
                  }),
                ),
                tip(
                  "Show in Finder",
                  ui.iconButton({
                    icon: "folder-open",
                    label: "Show in Finder",
                    size: "small",
                    variant: "ghost-muted",
                    onPress: view.Handler(() => openInFinder(item)),
                  }),
                ),
                ...(assignPlaylist
                  ? [tip(
                      "Delete",
                      ui.iconButton({
                        icon: "trash",
                        label: "Delete",
                        size: "small",
                        variant: "ghost-muted",
                        onPress: view.Handler(() => { void deleteLibraryItem(item, list) }),
                      }),
                    )]
                  : []),
              ]),
            ],
          )
        }
        const rows = items.map((item, i) => rowFor(item, i, items, true))
        // Current song not in this workspace's file list (e.g. played from
        // another folder): pin it separately on top, with its Finder button
        // pointing at its real location.
        const pinnedItem =
          S.src && !items.some((it) => it.src === S.src)
            ? { label: (metaBySrc.get(S.src) && metaBySrc.get(S.src).label) || S.label || basename(S.src), src: S.src }
            : null
        const pinnedSection = pinnedItem
          ? [
              ui.text("NOW PLAYING", { size: 11, weight: "semibold", color: "text-weak", tracking: 1 }),
              rowFor(pinnedItem, 0, [pinnedItem], false),
            ]
          : []
        const favItems = favList().map((f) => ({ label: f.label || basename(f.src), src: f.src }))
        const favRows = favItems.map((item, i) => rowFor(item, i, favItems, true))
        const favSection = favRows.length
          ? [ui.text("FAVORITES", { size: 11, weight: "semibold", color: "text-weak", tracking: 1 }), ...favRows]
          : []
        // Bottom control bar: full transport controls, pinned below the
        // scrolling list. Shown only when a track is loaded.
        const panelSessionId = props && props.sessionId ? props.sessionId : undefined
        const barFound = S.src ? locateSrc(S.src, S.label, panelSessionId) : null
        const barPos = S.status === "playing" ? clockPos() : S.position
        const barDur = S.duration || (S.src ? durations.get(S.src) : 0) || 0
        const barPlayInfo = S.status === "playing" ? "Pause" : S.status === "paused" ? "Resume" : "Play"
        const bottomBar = S.src
          ? [
              ui.frame({ direction: "col", w: "full", gap: 8, pad: 10, fill: "surface-1", radius: 10 }, [
                ui.row({ gap: 8, align: "center", w: "full" }, [
                  seekBarNode(view, S.scrubbing ? S.scrubPos : barPos, barDur, { key: "bar-seek", grow: 1 }),
                  ui.text(fmt(barPos) + " / " + fmt(barDur), { w: 76, size: 12, tabular: true, color: "text-weak" }),
                ]),
                ui.row({ gap: 8, align: "center", wrap: true, w: "full", justify: "between" }, [
                  ui.row({ gap: 8, align: "center" }, [
                    tip(barPlayInfo + (S.label ? " · " + S.label : ""), ui.iconButton({
                      icon: S.status === "playing" ? "pause" : "play", label: barPlayInfo, size: "small", variant: "ghost",
                      pressed: S.status === "playing", disabled: S.status === "loading",
                      onPress: view.Handler(() => playPauseCurrent()),
                    })),
                    tip("Prev", ui.iconButton({ icon: "arrow-left", label: "Prev", size: "small", variant: "ghost", disabled: S.playlist.length < 2, onPress: view.Handler(() => playAt(S.index - 1, S.playlist)) })),
                    tip("Next", ui.iconButton({ icon: "arrow-right", label: "Next", size: "small", variant: "ghost", disabled: S.playlist.length < 2, onPress: view.Handler(() => playAt(S.index + 1, S.playlist)) })),
                    tip("Stop", ui.iconButton({ icon: "stop", label: "Stop", size: "small", variant: "ghost", disabled: !(S.status === "playing" || S.status === "paused"), onPress: view.Handler(() => stop()) })),
                    tip("Show player · " + S.label, ui.iconButton({
                      icon: "arrow-up-right", label: "Show player", size: "small", variant: "ghost", disabled: !barFound,
                      onPress: view.Handler(() => {
                        const hit = locateSrc(S.src, S.label, panelSessionId)
                        if (!hit) { ConsoleSvc.Error("small-audio: jump-to-player: no message found for " + S.src); return }
                        jumpToPlayer(hit)
                      }),
                    })),
                  ]),
                  ui.row({ gap: 8, align: "center" }, [
                    tip(S.loop ? "Loop: on" : "Loop: off", ui.iconButton({ icon: "loop", label: "Loop", size: "small", variant: S.loop ? "primary" : "ghost", pressed: S.loop, onPress: view.Handler(() => { S.loop = !S.loop; fire() }) })),
                    ...(S.playlist.length > 1 ? [tip(S.autoplay ? "Auto-next: on" : "Auto-next: off", ui.iconButton({ icon: "chevron-double-right", label: "Auto-next", size: "small", variant: S.autoplay ? "primary" : "ghost", pressed: S.autoplay, onPress: view.Handler(() => { S.autoplay = !S.autoplay; fire() }) }))] : []),
                    tip(S.muted ? "Unmute" : "Mute", ui.iconButton({ icon: S.muted ? "volume-off" : "volume-on", label: S.muted ? "Unmute" : "Mute", size: "small", variant: "ghost", pressed: S.muted, onPress: view.Handler(() => toggleMute()) })),
                    ui.slider({
                      key: "bar-volume", w: 90,
                      value: Math.round((S.muted ? 0 : S.volume) * 100),
                      min: 0, max: 100, step: 1, size: "small",
                      onChange: view.Handler((ev) => {
                        if (ev && typeof ev.numberValue !== "number") return
                        setVolume(ev.numberValue / 100)
                      }),
                    }),
                  ]),
                ]),
                ...(S.status === "error" ? [ui.text(S.error || "playback failed", { size: 12, color: "status-danger" })] : []),
              ]),
            ]
          : []
        const visibleItems = libFavOnly ? favItems : items
        const visibleRows = visibleItems.map((item, i) => rowFor(item, i, visibleItems, true))
        if (!visibleItems.length) {
          return ui.col({ gap: 8, pad: 12, w: "full", h: "full" }, [
            header,
            ...pinnedSection,
            ui.text(
              libLoading ? "Scanning workspace…"
                : libFavOnly ? "No favorites yet — star a song to add it here."
                : "No audio files found in this workspace.",
              { size: 12, color: "text-weak" },
            ),
            ui.box({ grow: 1 }, []),
            ...bottomBar,
          ])
        }
        return ui.col({ gap: 6, pad: 10, w: "full", h: "full" }, [
          header,
          ...pinnedSection,
          ui.col({ gap: 6, w: "full", grow: 1, shrink: true, minH: 0, scrollY: true }, visibleRows),
          ...bottomBar,
        ])
      })
    },
  })

  ctx.AddCodeBlock({
    id: "audio",
    languages: ["audio", "music", "player"],
    render: (view, props) => {
      const { items, loop, autoplay } = parse(props.code)
      if (!items.length) return null
      return renderPlayer(view, items, { loop, autoplay })
    },
  })

  ctx.AddFileViewer({
    id: "audio-file",
    title: "Audio player",
    extensions: Object.keys(MIME),
    render: (view, props) => {
      let src = String(props.path || "")
      if (!src || /^https?:\/\//i.test(src)) return null
      if (!src.startsWith("/") && props.directory) {
        src = String(props.directory).replace(/\/$/, "") + "/" + src.replace(/^\.\//, "")
      }
      return renderPlayer(view, [{ label: basename(src), src }], {})
    },
  })

  // Play/Pause button only, in the session.header slot (end of the session
  // header, before the usage numbers). Render the bare button with NO
  // full-width wrapper: this slot is an inline spot, and a w:"full" row
  // here expands to swallow the header, squeezing the title/usage out.
  // Hidden until a track is loaded.
  ctx.AddSlot({
    id: "transport",
    at: "session.header",
    render: (view, props) => {
      if (!S.src) return null
      const sessionId = props && props.sessionId ? props.sessionId : undefined
      const found = locateSrc(S.src, S.label, sessionId)
      const msgId = found ? found.sessionId + "/" + found.messageId : ""
      const key = ["transport", changed.Version(), S.status, S.src, msgId].join("|")
      return view.Memo("transport", key, () =>
        ui.frame({ direction: "row", gap: 4, align: "center", fill: "surface-1", radius: 8, px: 4, py: 3 }, [
          tip((S.status === "playing" ? "Pause" : S.status === "paused" ? "Resume" : "Play") + " · " + S.label, ui.iconButton({
            icon: S.status === "playing" ? "pause" : "play",
            label: S.status === "playing" ? "Pause" : S.status === "paused" ? "Resume" : "Play",
            size: "small",
            variant: "ghost",
            disabled: S.status === "loading",
            onPress: view.Handler(() => playPauseCurrent()),
          })),
          found ? tip("Show player · " + S.label, ui.iconButton({
            icon: "arrow-up-right",
            label: "Show player",
            size: "small",
            variant: "ghost",
            onPress: view.Handler(() => {
              const hit = locateSrc(S.src, S.label, sessionId)
              if (!hit) {
                ConsoleSvc.Error(`small-audio: jump-to-player: no message found for ${S.src} in any open tab`)
                return
              }
              jumpToPlayer(hit)
            }),
          })) : sidebarToggleButton(view),
        ]),
      )
    },
  })

  try {
    ctx.Disposing.Connect(() => { safe(() => Audio.Stop()); cleanupSlice() })
  } catch (err) {}
})
