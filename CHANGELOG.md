# Changes

The lines under a version are shown to people before they agree to the update.

## 1.10.0

- VidGrab-Setup.exe installs everything with one click, without Python or ffmpeg on the computer, and shows how to add the extension. It works over an older installation too.
- The helper also starts for people whose user name has letters such as ğ or ş in it.
- Saving a video as MP3 no longer deletes the MP4 of the same video in the same folder.
- Removing one copy of VidGrab no longer switches off another copy on the same computer.

## 1.9.0

- File type, in the menu, the popup and the settings: MP4, MKV (VLC turns the subtitles on automatically), or MP4 with hardcoded subtitles, which show in every player and on phones.
- The progress bar shows the steps: picture, sound, joining, subtitles. When a busy site makes VidGrab wait, it says so and counts down.
- The progress of videos whose sound comes separately no longer starts at 85%, and it never runs backwards.

## 1.8.3

- Pressing download twice no longer starts the same video twice. The two spoiled each other's file.
- When a busy site refuses a piece of the video, VidGrab waits and asks again instead of giving up at once.
- A video whose sound is incomplete is no longer saved as finished. If a few seconds are missing, it says so.
- Subtitles are also recognised where the site does not say that they are subtitles.

## 1.8.1

- Videos from sites that send the sound separately are no longer silent. You get the language that was playing.
- Every video from such a stream is checked for sound. If there is none to be found, the downloads window says so.
- Subtitles that the player shows are put into the MP4 by themselves. They can be turned off, or set to a language, in the settings.

## 1.8.0

- New design for the popup, the downloads window, the settings and the menu on videos, dark and light.
- Every download has its own buttons, so the wrong one can no longer be removed. Removing can be undone.
- "Clear finished" leaves failed downloads alone.
- Settings have a page of their own. The version and "Check for updates" are always at the bottom of the popup.
- A playlist is one entry with its own progress that unfolds. "Pause all" and "Resume all" are new.
- The sizes shown are those of the files you will get.

## 1.7.0

- Subtitles: choose a language in the menu and it is put into the MP4. Automatic ones are marked as such.
- Playlists, channels and posts with several videos: "Choose from the whole list…" lets you pick which to download.
- Lists are saved in a folder of their own, numbered, two at a time. What is already there is skipped.
- A download with missing pieces is reported again instead of being saved as if it were complete.

## 1.6.0

- Updates of VidGrab and yt-dlp are offered first. Nothing is installed until you press Update.
- Updates are signed. One that was tampered with, or that does not start on your computer, is refused.
- Every error has a code, and the log has the details. "Copy error report" puts them on the clipboard.
- Web pages can no longer read your download folder from the menu or press the download button themselves.
- Chrome: tabs that were already open get the download button without a reload.

## 1.5.0

- Works in Chrome, Edge and Brave.
