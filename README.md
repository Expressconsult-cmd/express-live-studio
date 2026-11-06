# EXPRESS LIVE STUDIO

Browser live studio: camera/screen/media sources, 6 layouts, scenes, banners, ticker, slate with countdown,
guest invites (WebRTC), local recording, and multi-destination RTMP streaming via an FFmpeg relay.

## Run locally
    npm install
    STUDIO_SECRET=pick-a-secret npm start
    open http://localhost:3000/studio.html?key=pick-a-secret
Requires Node 18+ and `ffmpeg` on PATH. Camera/mic work on localhost; elsewhere you need HTTPS.

## Deploy with HTTPS (Docker)
    cp .env.example .env   # set STUDIO_SECRET and DOMAIN
    docker compose --env-file .env up -d --build
Open https://YOUR_DOMAIN/studio.html?key=YOUR_SECRET

## Screens
- **Home**: create a Live stream or Recording; Reusable studios; Upcoming / Past broadcasts with scheduling.
- **Create dialog**: source (studio or pre-recorded), reusable studio, destinations, title, description, thumbnail, orientation (landscape / portrait / square), schedule.
- **Destinations**: YouTube, Facebook, LinkedIn, X, Twitch, Instagram Live, Kick, Vimeo, Brightcove, Hopin or any RTMP server, connected with a stream key.
- **Studio**: stage with layouts and scenes, source strip, right panel (Comments, Banners, Brand, Stream, Recordings), bottom bar (Mute, Camera, Settings, Share screen, Present, Invite, Leave).

## Not included
Signing in with a Google/Facebook/Twitch account needs an OAuth app registered with each platform; the UI says so, and stream keys cover every platform.

## Browser source (like OBS)
Studio > Present > Browser source. Enter a page URL (stream alerts, a chat widget, a countdown page, any website), pick a size and frame rate, and keep "Transparent background" on for overlays. The page is rendered by headless Chromium **on your server** and sent to the studio as frames, so it behaves like any other source: put it on stage, reorder it, record it, stream it.
- Needs the server, `STUDIO_SECRET`, and Chromium (the Docker image includes it; otherwise install it or set `CHROMIUM_PATH`).
- Page audio is not captured. Interaction (clicking inside the page) is not supported, only display and reload.
- Bandwidth: transparent sources send PNG frames (about 0.3 to 1 MB each when the page changes); non-transparent use JPEG. Identical frames are skipped, and 10 to 15 fps is plenty for widgets. Host the server close to you.
- Limits: `BROWSER_SOURCE_MAX` (default 3) pages at once. Each page runs in its own isolated browser context.
- Safety: only the host with the secret can start one. The address you enter must be public (localhost, private networks, link-local and cloud metadata addresses are refused). Redirects and resources the page itself loads are not filtered, so only add pages you trust, and run the server on a network without sensitive internal services. `BROWSER_SOURCE_ALLOW_PRIVATE=1` lifts the address check for local development only.

## Overlay layout
Pick the Overlay layout (last icon in the layout row). The first source on stage is the base; every other source on stage is drawn on top of it, in tray order (use the left arrow to change order). For each overlay layer choose Full screen or a corner/center position, its size and its opacity. Browser sources and images default to full screen (so transparent overlays line up with the base); cameras, screens and videos default to a small bottom-right window.

## Use
1. Add a camera, screen or media file; put sources on stage; pick a layout.
2. "+ Invite guests" copies a link. Guests land backstage; click "Add to stage".
3. Destinations tab: enable YouTube/Facebook/Twitch and paste the stream key (or a full RTMP URL), then Go Live.
Hotkeys: 1-9 scenes, L layout, R record, M mute.

## Limits (be aware)
- Guests connect peer to peer to the host's browser, so about 4-6 guests is realistic. More needs an SFU (LiveKit/mediasoup).
- Guests behind strict NATs need a TURN server (set TURN_* in .env).
- The relay streams from the host's open browser tab; keep it in the foreground.
- Guests hear only the host's mic, not each other.

## Studio mode, banners, overlays, backgrounds
- **Normal / Studio mode** toggle (under the stage): Studio mode shows Preview on the left, transitions in the middle (Cut, Fade, Fade to black, Slide, T-bar, quick transitions you can add or edit) and Program (live) on the right. Hotkey `t` runs the transition.
- **Camera Adjust** (sliders icon on a source): Fit, Fill, Stretch, Original size, zoom, move, rotate, flip, crop.
- **Banners, Overlays, Backgrounds** tabs: click to send live / toggle, right-click or the three dots to edit, duplicate, reset or delete. Upload PNG overlays and image backgrounds. With nothing on stage only the background shows.
- **Speaker background** (in a camera's Adjust): green screen works fully offline. Remove/blur background loads MediaPipe from cdn.jsdelivr.net and needs internet access in the browser; if it cannot load, the camera shows normally.

## Stream quality
Choose 1080p/720p/480p/360p as the maximum. With **Auto-adjust** on, the studio starts at 720p, steps down when the upload backlog grows and steps back up after 20 steady seconds (with a back-off after each drop), even while live. Each change starts a new WebM segment; the server re-encodes each segment and keeps one continuous RTMP connection to the platform, so there is a short stall (about a second) and a resolution change, not a disconnect. Some platforms may react to resolution changes.

## Church keys (for sharing the studio with many churches)
- Set `ADMIN_PASSWORD` in `.env`. Open `https://your-domain/admin`, sign in, type a church name and press **Generate key**.
- The key (looks like `ELS-XXXXX-XXXXX-XXXXX-XXXXX`) is shown once, with a ready message and link to send. Only a hash is stored (in the `els_data` Docker volume, `keys.json`), so a lost key is replaced with **Reset key**.
- Per church you can set max quality (360p to 1080p), max destinations (1 to 6), whether Browser Source is allowed, and an expiry date. The server enforces these (bitrate, resolution and destination count), not just the page.
- **Disable**, **Reset key**, **Delete** or an expired date cut off any live stream from that key straight away. A new stream from the same key replaces the old one.
- `MAX_STREAMS` caps simultaneous streams on the server; extra churches are told the studio is busy. The admin page shows live streams, CPU load and free memory.
- `STUDIO_SECRET` (optional) is an owner key that always works with no limits.
- Back up with the **Download backup** button on the admin page (and the `els_data` volume).
- Guest links need no key. Only the host does.
