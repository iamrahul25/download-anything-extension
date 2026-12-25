# Download Anything

A Chrome / Edge / Brave extension for downloading videos and songs.

- **YouTube** (`www.youtube.com`, `music.youtube.com`): **MP3 only** or **Video + MP3**,
  **Whole video** or **Pick a part** (mark where the clip starts and ends, preview it, download only that part).
- **Instagram reels**: a **Download reel** button on any open reel, as **Video**, **Audio (MP3)** or **Both**.
- **Twitter / X videos**: a **Download video** button when a post's video is on screen, as **Video**, **Audio (MP3)** or **Both**.
- **Paste a link**: paste a YouTube, Instagram or Twitter/X link in the toolbar popup and download it.

## How it works

Browsers can't download and convert YouTube streams by themselves, so the
extension uses a small helper program on your PC (a Chrome "native messaging
host"). The browser starts the helper only when needed. The helper uses
[yt-dlp](https://github.com/yt-dlp/yt-dlp) to download and
[ffmpeg](https://ffmpeg.org) to cut the clip and make the MP3.

```
YouTube / Instagram / X page, or popup ──▶ extension background ──native messaging──▶ host/yt_host.py ──▶ yt-dlp + ffmpeg
```

Files are saved to `Downloads\YouTube Downloads` (named like
`Song Title [1m05s-1m45s].mp3`), `Downloads\Instagram Downloads`
(named like `Video by user [DgvENhohMuK].mp4`) and `Downloads\Twitter Downloads`
(named like `User - post text [2130577323279716352].mp4`).

For Instagram, the extension hands your Instagram login cookies to the helper
for that one download (written to a temp file, deleted afterwards), because
Instagram only gives the sound track to logged-in visitors. For Twitter/X, public
videos are downloaded without your login; your X cookies are handed over the same
way but only used if X refuses (age-restricted or protected posts).

## Setup (once)

You need **Python 3**, **ffmpeg** and **Node.js** (or Deno). The installer checks
for all three, offers to install ffmpeg with winget, and installs yt-dlp.

1. Load the extension:
   - Open `chrome://extensions` (or `edge://extensions`), turn on **Developer mode**.
   - Click **Load unpacked** and pick this project folder (the one with `manifest.json`).
   - The extension ID will be `ohbkempmmiojhmobgaddennkfabibimn` (fixed by the `key` in `manifest.json`).
2. Install the helper. In PowerShell:

   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\all-projects\download-anything-extension\host\install.ps1
   ```

3. Click the reload icon on the extension's card in `chrome://extensions`, then refresh any open YouTube, Instagram and X tabs.

To save somewhere else, run the installer with `-DownloadDir "D:\Music"`.

## Using it

**Instagram:** open a reel (in the Reels tab, a profile, or the feed). Click
**Download reel** at the bottom right, pick Video, Audio or Both, and click **Download**.
You need to be logged in to Instagram in this browser.

**Twitter / X:** scroll to a video in the feed, or open the post. Click
**Download video** at the bottom right, pick Video, Audio or Both, and click **Download**.
If a post has several videos, all of them are saved; open one full size to get just that one.

**Paste a link:** click the toolbar icon, paste a YouTube, Instagram or Twitter/X link (a
copied link is filled in for you), choose the format and click **Download**.

**YouTube:**

1. Open a YouTube video. A red **Download** button appears at the bottom right.
2. Choose **Whole video** or **Pick a part**.
3. For a part, any of these work:
   - Drag the two handles on the timeline (the video seeks as you drag, so you can see/hear the spot).
   - Play the video and click **Set to now**, or press **`[`** for the start and **`]`** for the end.
   - Type times like `1:23` or `1:23.5`.
   - Focus a handle and use ← / → to nudge it by 0.1s (Shift: 1s).

   The selected part is also highlighted on YouTube's own progress bar.
   **Play clip** plays exactly the selection (tick **Loop** to repeat it).
4. Pick **MP3 only** or **Video + MP3**, and the quality.
5. Click **Download**. Progress shows in the panel and in the toolbar popup;
   **Show in folder** opens the file when it's done.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| "One-time setup needed" | Run `host\install.ps1` (step 2) and reload the extension. |
| Downloads fail with "Sign in to confirm you're not a bot" or "format not available" | YouTube changes often: update yt-dlp with `python -m pip install -U "yt-dlp[default]"`. |
| Instagram reel saves without sound, or fails | Make sure you're logged in to Instagram in this browser, then try again. |
| "X wouldn't share this video" | The post is age-restricted or protected: log in to X in this browser, then try again. |
| Need details on a failure | See `host\host.log`. |
| Remove the helper | `powershell -ExecutionPolicy Bypass -File host\uninstall.ps1` |

## Notes

- MP3 clips are cut exactly: the helper downloads the audio track and cuts it while encoding.
- Video clips are re-encoded around the cut points so they start on the exact frame chosen.
  This takes a little longer than a whole-video download.
- Only download videos you have the rights to. Downloading may be against YouTube's, Instagram's and X's Terms of Service.

## Files

```
manifest.json      MV3 manifest (fixed key → fixed extension ID)
background.js      service worker: talks to the helper, tracks downloads
content.js         the panel on YouTube pages (clip picker, format, progress)
page-button.js     the Download button on Instagram and Twitter/X
popup.html/.js     toolbar popup: paste a link, helper status, recent downloads
host/
  yt_host.py       the helper (native messaging host) using yt-dlp + ffmpeg
  install.ps1      registers the helper with Chrome/Edge/Brave/Chromium
  uninstall.ps1    removes the registration
```
