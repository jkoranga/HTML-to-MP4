# HTML to MP4

Browser converter at https://html-to-mp4-pi.vercel.app/ with a local Codex MCP adapter. The original eleven project files were recovered from the production Vercel deployment and verified against its file hashes.

## Web app

Use Node.js 22 or newer. Run `npm ci && npm run build` at the project root. Serve the web folder on localhost or deploy from the root using vercel.json. The build copies the MP4 muxer into web. The MCP code stays outside the public folder.

Supported sources include:
- Embedded `<video>` elements
- `<canvas>` animations (`window.videoExport`, `drawFrame`/`renderFrame`/`renderAt`/`seekTo`, stepped `requestAnimationFrame`, and virtualized `setTimeout`/`setInterval` timers)
- Arbitrary standalone **HTML / CSS `@keyframes` / SVG / DOM** documents (auto-detected as `Full HTML page (DOM / CSS)` with editable duration and SVG `<foreignObject>` rasterization)

Export options include `Balanced`, `Fast` (realtime encoder), and `High quality` presets, plus an optional toggle to skip automatic Whisper SRT generation for faster renders with voice-over.

## Connect Codex and Claude locally

Install Google Chrome. From the repository root on macOS or Linux:

```sh
npm ci
npm run build
npm ci --prefix mcp
mkdir -p media
# Codex CLI:
codex mcp add html-to-mp4 -- node "$PWD/mcp/server.mjs" "$PWD/media"
# Claude Code CLI:
claude mcp add html-to-mp4 -- node "$PWD/mcp/server.mjs" "$PWD/media"
```

For Linux Chromium substitute this registration command:

```sh
codex mcp add html-to-mp4 --env CHROME_PATH=/usr/bin/chromium -- node "$PWD/mcp/server.mjs" "$PWD/media"
```

For long renders add `tool_timeout_sec = 1800` inside the existing `[mcp_servers.html-to-mp4]` table in ~/.codex/config.toml. Start a fresh Codex or Claude session on the same machine. No HTTP endpoint or Vercel secret is required.

Place a trusted standalone HTML file (Canvas, Video, or CSS/SVG/DOM animation) and its optional sound mix in media. For Canvas timelines, expose `window.renderFrame(seconds)` and `window.durationSeconds`. External libraries must be bundled. Network requests for automatic transcription are blocked in local MCP mode. Use the web app for automatic SRT. The audio file should match the timeline duration.

Example Codex or Claude request:

> Use html-to-mp4 render_video with html Studio.html, audio Mix.mp3, resolution 1080, fps 30, aspectRatio 9:16 and speedPreset balanced. Return the generated MP4 path.

Resolution strings are `480`, `720` or `1080`. FPS strings are `30` or `60`. Aspect ratios are `auto`, `9:16` or `16:9`. Speed presets are `balanced`, `fast` or `quality`. Optional `durationSeconds` sets the length for DOM/HTML animations. The output is a new UUID-named file in media. Keep that directory dedicated to trusted projects. The server runs locally over stdio, launches a fresh sandboxed browser, and requires a system that permits Chrome sandboxing and WebCodecs. Do not run untrusted HTML.

## Test

With a short test clip and Chrome installed:

```sh
node mcp/smoke.mjs media Studio.html Mix.mp3
```

This starts an MCP client and requests a 480p render. Set CHROME_PATH for Chromium. Check the resulting streams with ffprobe. Codec selection depends on the browser. For H.264 video with Opus audio, create a more widely compatible copy:

```sh
ffmpeg -i input.mp4 -c:v copy -c:a aac -b:a 160k -movflags +faststart compatible.mp4
```

## Hosted MCP for ChatGPT, Claude and Codex

[Connect AI Tools](https://html-to-mp4-pi.vercel.app/#connect) • [Video preview](https://html-to-mp4-pi.vercel.app/#preview)

Use `https://html-to-mp4-pi.vercel.app/api/mcp` with Streamable HTTP, no authentication (CORS enabled for ChatGPT and Claude web origins). Open the **Connect AI** tab on the site for copy-paste configs for Codex CLI, Claude Code, Claude Desktop (`claude_desktop_config.json`), ChatGPT Web, and Cursor.

- **Codex CLI:** `codex mcp add html-to-mp4-web --url https://html-to-mp4-pi.vercel.app/api/mcp`
- **Claude Code:** `claude mcp add --transport http html-to-mp4-web https://html-to-mp4-pi.vercel.app/api/mcp`

The hosted tools are stateless. `open_video_player` opens local file selection or previews a public HTTPS MP4/WebM. `prepare_video` takes small standalone HTML and returns a preview or converter link. Links encode the source in a compressed fragment (24,000 character payload limit). Never include credentials or confidential content. The service receives the tool input and does not store projects. The viewer reviews and accepts a link before loading scripts or media. Rendering and audio selection stay in the browser. Use the local adapter for unattended rendering.


## YouTube publishing

Open [YouTube upload](https://html-to-mp4-pi.vercel.app/#youtube). It accepts finished MP4s and the converter's latest render. Import a Peeksembly YouTube.txt file or JSON with titles, description, hashtags and tags. The first title is selected by default. Replace it or choose another option before uploading.

### Connect your channel

1. In Google Cloud, enable YouTube Data API v3. Configure the consent screen and add the account as a test user if the OAuth app is in Testing.
2. Create an OAuth client of type Web application. Add `https://html-to-mp4-pi.vercel.app` to its authorized JavaScript origins. For local testing, also add the exact localhost origin and port.
3. The production site supplies the public client ID. For a custom origin, paste only the public client ID into Google OAuth setup on the upload page. Choose Connect YouTube, consent to upload and channel-read access, and check the channel name. Keep the client secret in Google Cloud. This browser flow does not use it.
4. Select the audience and upload destination. Private is the initial default. Local draft saves metadata to this browser. Unlisted and Publish now use the corresponding YouTube API visibility. Schedule public release accepts a future date and time in the browser's local timezone; the video uploads privately with YouTube `publishAt` and YouTube publishes it at that time. YouTube Studio drafts are not exposed by the upload API.
5. Select an MP4 or use the latest render and confirm upload. To automate one upload, arm it from the YouTube page and then render from Home in the same tab. The stored metadata and channel are shown before arming. A reload clears the armed upload. Keep the tab open.

For a related video, enter its 11-character ID to add a watch link to the description. YouTube does not expose the Shorts Related video selector through the Data API; open the uploaded Short in Studio to set that control. For a playlist, renew Google access to grant playlist permission, load the saved channel's playlists, and select one before upload. The app adds the video to it after YouTube confirms the upload. Playlist selection is a browser action and is unavailable to the private-only worker key.

For a temporary connection, OAuth tokens are held in browser memory and expire. The browser sends the video directly to Google using a resumable upload URL. Video, OAuth token and upload session URL never go through Vercel or the hosted MCP. The current uploader sends the video in one PUT, so an interrupted transfer may require a retry. Check YouTube Studio before retrying an ambiguous failure.

YouTube may restrict videos from unaudited API projects to Private, including requests for Public or Unlisted. This can require a YouTube API compliance audit, separate from OAuth consent verification. The app displays the visibility returned by YouTube.

### MCP handoff

The existing Streamable HTTP endpoint exposes `prepare_youtube_upload`. Request a recommended title first, up to two alternates, a description, hashtags and tags. It returns a browser link that fills metadata. Use public-safe text because the link contains it. Sign-in, file selection and upload approval remain on the upload page. Refresh or reconnect the MCP client if its cached tool list predates the update.

### Duplicate protection and receipts

Every upload now has an episode manifest. Before an upload starts, the client calculates the MP4 SHA-256 hash and assigns an episode ID (by default `ep-<first-16-hash-characters>`). Saved-channel uploads send the episode ID and hash to the server. The server compares them with the channel's private manifest and blocks a matching episode ID, MP4 hash, or normalized title with HTTP 409. The browser also checks its local receipt registry before temporary or saved uploads.

After YouTube confirms the final chunk, the server appends a non-secret receipt to the channel manifest. The browser offers `YouTube-Receipt.json` for download and keeps a bounded local receipt registry. The local MCP worker writes `YouTube-Receipt.json` beside the uploaded MP4. A receipt contains the episode ID, SHA-256 hash, title, channel ID, visibility, audience, upload timestamp, video ID, and Studio URL; it never contains OAuth credentials or worker keys.

Duplicate checks are deliberately non-idempotent: if a transfer times out, check YouTube Studio and the receipt manifest before retrying. A temporary browser connection can only compare against receipts stored in that browser; saved-channel uploads use the server-side manifest.

## Persistent private uploads

The saved-channel path on [YouTube upload](https://html-to-mp4-pi.vercel.app/#youtube) uses the Vercel function at `/api/youtube`. The earlier temporary connection still works separately. In the saved channel's browser, you can choose Private, Unlisted, Publish now, or Schedule public release. Automation worker keys continue to accept **private uploads only**, so an existing key cannot publish a video. A private video is visible in Studio and can be edited there. It is not a native Studio draft.

### Production setup

1. Enable YouTube Data API v3 for the existing Google web client. In [Google Auth Platform](https://console.cloud.google.com/auth/clients) add the exact authorized redirect URI `https://html-to-mp4-pi.vercel.app/api/youtube`. Keep the existing JavaScript origin. During Testing add the account that controls the intended channel as a test user.
2. Connect a private Vercel Blob store to Production with `BLOB_READ_WRITE_TOKEN`. Generate a random 32-byte hex `YOUTUBE_ENCRYPTION_KEY` once and keep it Sensitive in Production. Changing the key invalidates every connection and requires a plan to remove old encrypted records.
3. Store the matching Google web client secret in `YOUTUBE_CLIENT_SECRET` as a Sensitive Production variable and redeploy. Never put credentials in the public web folder, MCP arguments, metadata, screenshots, or chat. This implementation is pinned to the production hostname and client ID.
4. Before selecting a file, choose **Connect for private uploads**. Sign in to the Google account controlling the intended channel, select the correct channel in Google, and grant both upload and read permissions. Confirm the displayed name, logo and channel ID. Reconnecting the same channel replaces its prior connection and invalidates older keys. Save any render before leaving for Google.
5. Choose a file or arm the next render. Review the title, description, hashtags, tags and audience. The default audience is “No, it’s not made for kids”. Approve the upload once and keep the tab open. The upload panel updates every second and displays the confirmed visibility, video ID and Studio link after YouTube accepts the upload. Check Studio before retrying a lost response.

To skip the Arm button for future renders, choose **Enable for future renders** on the YouTube upload page and approve once. The browser remembers permission for the saved channel. New renders use the current title, description, hashtags, tags and audience. Each upload is private. Choose Local draft to pause or **Turn off automatic uploads** to remove permission. Keep the tab open while files transfer.

Google's External Testing mode typically expires refresh tokens for these scopes after seven days. For longer-lived use, switch the consent app to Production and complete Google verification where required. Google can still expire or revoke grants. Authorize again if prompted.

### Automating local renders

In the saved-channel panel, **Copy automation key** is optional. Store the key as `YOUTUBE_UPLOAD_KEY` in the trusted local MCP process's secret environment. In Codex, allow that environment variable through with `env_vars = ["YOUTUBE_UPLOAD_KEY"]` in the existing local MCP server table. Restart that server and refresh tools. No worker key is needed for ordinary browser uploads.

1. Call `saved_youtube_channel` to see the target. Review the channel and settings with the owner before upload.
2. Render with `render_video` or place a finished MP4 inside the configured media directory.
3. Call `upload_private_video` with the relative MP4 filename in `file`, a stable `episodeId`, the verified `channelId`, `title`, `description`, arrays `tags` and `hashtags`, and optional `audience` of `general` or `kids`. The default is `general`. The worker calculates the MP4 SHA-256 before upload. Compatible MCP clients can request upload progress notifications. Do not retry automatically on uncertainty. The public hosted MCP only prepares metadata and cannot use a saved connection.

The backend uses OAuth authorization code flow with PKCE and cookie-bound state. A private Blob holds one AES-256-GCM encrypted refresh credential and channel profile per connected channel. Browser sessions are Secure, HttpOnly cookies. Browser sessions and worker keys last up to one year. Google can still revoke or expire the underlying refresh token; for uninterrupted long-term automation, set the OAuth consent app to Production rather than External Testing. Disconnect to revoke Google access and delete the record. A worker key can read the bound channel and start private uploads, so treat it as a secret. Keys cannot create other keys or disconnect channels.

For each upload, the server renews access and checks the channel ID against Google. Vercel relays 2 MiB chunks to a YouTube resumable session without storing the video in Blob. Transfers expire after 55 minutes and require a running client. This path uses Vercel bandwidth, function calls and private storage reads. A server acceptance result verifies channel and visibility, not completion of YouTube processing.

### Test before release

Run `npm ci`, `npm ci --prefix mcp`, `npm run build`, `node test/youtube.test.mjs` and `node test/mcp-tools.mjs` on Node 22 or later. For the offline UI check, run `node test/saved-ui.mjs` with Chromium installed and optionally pass a local MP4 path. All test network requests are mocked.
