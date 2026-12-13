# png2svg.sh

Generate a logo PNG from a design brief or upload an existing PNG. VTracer turns the image into SVG paths. Open the resulting vector in Penpot from the studio or download both formats.

## Run locally

Use Node.js 22 or newer.

```sh
npm ci
npm start
npm test
node src/cli.js logo.png logo.svg
```

The studio runs at http://localhost:8080. The CLI writes SVG paths without overwriting an existing file.

## Generation

The studio tries c0mpute image generation, followed by Claude and Codex when their keys are available. The fallbacks design bounded, flat-color logo geometry and rasterize it to PNG before tracing. The UI reports the provider that supplied the result. Set the optional app secrets `PNG2SVG_C0MPUTE_KEY`, `PNG2SVG_CLAUDE_KEY`, and `PNG2SVG_CODEX_KEY`, or enter your own provider keys for a request. `PNG2SVG_CLAUDE_MODEL` and `PNG2SVG_CODEX_MODEL` override the default models.

Credentials entered in the web studio are used for the request in memory. Generated files are held in memory for ten minutes. Upload tracing works without a provider account. A logo generation can be billed by the selected provider.

## Penpot

Open a design file in Penpot and choose **MCP → Connect**. Copy the session ID, then enter it and your Penpot MCP key under **Open in Penpot**. The studio traces the PNG locally and asks Penpot to insert the SVG as an editable group. For a private installation you can also set `PNG2SVG_PENPOT_KEY` in the app environment.

## Agent tools

The MCP server exposes `convert_png_to_svg`, `generate_logo`, `get_logo`, and `send_logo_to_penpot`. PNG inputs and outputs use standard base64. Generation returns a job ID that the client polls with `get_logo`.

```sh
codex mcp add png2svg --url https://png2svg.sh/mcp
codex mcp add png2svg-local -- node /absolute/path/to/png2svg.sh/src/stdio.js
```

## Deploy

The c0mpute manifest binds the app to `png2svg.sh`. Deploy from an authorized c0mpute owner identity, then point the domain at the gateway and set its `_c0mpute-app` TXT to `app=<app_id>`.

```sh
c0mpute apps deploy .
curl -fsS https://png2svg.sh/health
```
