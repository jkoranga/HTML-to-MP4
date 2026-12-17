# HTML to MP4

Browser converter at https://html-to-mp4-pi.vercel.app/ with a local Codex MCP adapter. The original eleven project files were recovered from the production Vercel deployment and verified against its file hashes.

## Web app

Use Node.js 22 or newer. Run `npm ci && npm run build` at the project root. Serve the web folder on localhost or deploy from the root using vercel.json. The build copies the MP4 muxer into web. The MCP code stays outside the public folder.

## Connect Codex locally

Install Google Chrome. From the repository root on macOS or Linux:

```sh
npm ci
npm run build
npm ci --prefix mcp
mkdir -p media
codex mcp add html-to-mp4 -- node "$PWD/mcp/server.mjs" "$PWD/media"
codex mcp list
```

For Linux Chromium substitute this registration command:

```sh
codex mcp add html-to-mp4 --env CHROME_PATH=/usr/bin/chromium -- node "$PWD/mcp/server.mjs" "$PWD/media"
```

For long renders add `tool_timeout_sec = 1800` inside the existing `[mcp_servers.html-to-mp4]` table in ~/.codex/config.toml. Start a fresh Codex session on the same machine. No HTTP endpoint or Vercel secret is required.

Place a trusted standalone Canvas animation and its matching sound mix in media. Expose window.renderFrame(seconds) and window.durationSeconds in the HTML. Draw captions in the canvas. The adapter uses the first supported animation and the app's MP4 export. External libraries must be bundled. Network requests for automatic transcription are blocked in this mode. Use the web app for automatic SRT. The audio file should match the timeline duration.

Example Codex request:

> Use html-to-mp4 render_video with html Studio.html, audio Mix.mp3, resolution 1080, fps 30 and aspectRatio 9:16. Return the generated MP4 path.

Resolution strings are 480, 720 or 1080. FPS strings are 30 or 60. Aspect ratios are auto, 9:16 or 16:9. Defaults are 1080, 30 and portrait. The output is a new UUID-named file in media. Keep that directory dedicated to trusted projects. The server runs locally over stdio, launches a fresh sandboxed browser, and requires a system that permits Chrome sandboxing and WebCodecs. Do not run untrusted HTML.

## Test

With a short test clip and Chrome installed:

```sh
node mcp/smoke.mjs media Studio.html Mix.mp3
```

This starts an MCP client and requests a 480p render. Set CHROME_PATH for Chromium. Check the resulting streams with ffprobe. Codec selection depends on the browser. For H.264 video with Opus audio, create a more widely compatible copy:

```sh
ffmpeg -i input.mp4 -c:v copy -c:a aac -b:a 160k -movflags +faststart compatible.mp4
```

## Hosted MCP for ChatGPT and Codex

[Connect MCP](https://html-to-mp4-pi.vercel.app/#connect) • [Video preview](https://html-to-mp4-pi.vercel.app/#preview)

Use https://html-to-mp4-pi.vercel.app/api/mcp with Streamable HTTP, no authentication. In ChatGPT web, use Settings → Apps → Advanced settings → Developer mode if your account allows it, then create an app with the endpoint. In Codex run:

    codex mcp add html-to-mp4-web --url https://html-to-mp4-pi.vercel.app/api/mcp

The hosted tools are stateless. open_video_player opens local file selection or previews a public HTTPS MP4/WebM. prepare_video takes small standalone HTML and returns a preview or converter link. Links encode the source in a compressed fragment (24,000 character payload limit). Never include credentials or confidential content. The service receives the tool input and does not store projects. The viewer reviews and accepts a link before loading scripts or media. Rendering and audio selection stay in the browser. Use the local adapter for unattended rendering.
