# opencode-small-audio

A playable music player for OpenCode/Rune chat. Write an ` ```audio ` block and the
small-audio GUI plugin renders a compact player with full transport controls —
plus a session-header play/pause + jump-back pill, and a per-song details/lyrics
dialog.

## Install

Copy this folder into your OpenCode plugins directory:

```sh
git clone https://github.com/queiul3d/opencode-small-audio
cp -R opencode-small-audio ~/.config/opencode/plugins/small-audio
```

(or into `<project>/.opencode/plugins/small-audio` for a project-local install).
Then approve **Small Audio** in Settings › Extensions › Plugins when prompted.
Changes to the plugin files require re-approval (approval is tied to the file hash)
and a reload from the same page.

## Usage

One track per line; `@`-directives after a track attach song info to it:

````text
```audio
# loop
![Midnight Radio](/absolute/path/to/music/midnight-radio.flac)
@artist Linka
@genre Lo-fi
@mood Cozy, late-night
@lyrics
first line of the song
second line of the song
![Summer Drive](/absolute/path/to/music/summer-drive.flac)
```
````

- `# loop` — repeat the current track. `# autoplay` — advance to the next track.
- Info keys: `@artist @album @genre @mood @year @bpm @key @notes`, and `@lyrics`
  (following lines until the next `@directive` or track line).
- Each row's ⓘ button opens that song's details/lyrics dialog.
- Opening an audio file in the file panel shows the same player. Supported
  formats include flac, mp3, wav, ogg/oga/opus, m4a/m4b, aac, aiff, webm, wma,
  mka, ape, dsf/dff — formats the host player can't take directly are
  transcoded to FLAC via ffmpeg on the fly, so any ffmpeg-readable file plays
  (and seeks).

## Features

- Play/pause, prev/next, stop, seek bar with clock, ±position tracking,
  volume + mute, loop, autoplay-next — all icon buttons with hover tooltips.
- Header transport pill (session header slot): play/pause icon plus a
  jump-back button that scrolls/highlights the current song's player block,
  even across tabs.
- Per-song details dialog (metadata + lyrics) from the ⓘ button on each row.
- Seek works even on hosts without the native 1.23 seek API: it falls back to
  restarting playback from an `ffmpeg -ss` slice. Durations are probed with
  `afinfo`/`ffprobe` because the host reports `0` for byte-started clips.

## Requirements

- OpenCode Desktop (GUI plugin contract 1.22+; 1.23 enables native seek/rate).
- `ffmpeg`/`ffprobe` on PATH for the seek fallback and duration probing on
  non-macOS/non-`afinfo` setups (`afinfo` ships with macOS).
- Local files are read via `cat` into `PlayBytesAsync` (32 MiB limit); tracks
  larger than that fall back to workspace-confined file playback.

## License

MIT
