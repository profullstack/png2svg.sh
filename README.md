# png2svg.sh

Generate a logo PNG from a design brief or upload an existing PNG. VTracer turns the image into SVG paths. Open the resulting vector in Penpot from the studio or download both formats.

## Run locally

Use Node.js 22.13 or newer.

```sh
npm ci
npm start
npm test
node src/cli.js logo.png logo.svg
```

The studio runs at http://localhost:8080. The CLI writes SVG paths without overwriting an existing file.

## Generation

Sign in with CoinPay to use the studio's c0mpute key if your CoinPay account is authorized. c0mpute's Z-Image-Turbo renders the PNG, which the studio checks and traces to SVG. Claude and Codex remain optional fallbacks when their keys are available. The UI reports the provider and diffusion model that supplied the result.

Set the optional sealed app secrets `C0MPUTE_API_KEY`, `PNG2SVG_CLAUDE_KEY`, and `PNG2SVG_CODEX_KEY`, or enter your own provider keys for a request. `PNG2SVG_CLAUDE_MODEL` and `PNG2SVG_CODEX_MODEL` override the fallback models. The studio sends PNG uploads up to 10 MB in chunks sized for the c0mpute gateway.

### Paid uploads and history

Guests can trace PNGs up to 10 MB. Signed-in users can pay $1 per file to trace PNGs up to 50 MB through CoinPay. The studio checks payment with CoinPay before opening a larger upload. Uploads bind to the selected PNG's size and SHA-256 digest.

Seal `COINPAY_BUSINESS_ID`, `COINPAY_API_KEY`, and `COINPAY_WEBHOOK_SECRET` and register the `api/coinpay/webhook` path under `STUDIO_PUBLIC_URL`. Checkout uses USDC on Solana. Orders, payment status, and finished SVGs are stored in `STUDIO_DB` on the c0mpute state volume and follow the signed-in CoinPay account across devices. In-progress uploads can be retried with the same PNG after signing in again.

Credentials entered in the web studio are used for the request in memory. When c0mpute queues a logo for an image worker, keep the studio tab or CLI running to collect the result. Finished files are held in memory for 20 minutes. Upload tracing works without a provider account. A logo generation can be billed by the selected provider.

### Public share links

Choose **Share publicly** on a result to create a link anyone can open to preview the artwork and download the original PNG and the SVG. The studio stores shared files in `STUDIO_DB` so links survive app restarts. Large PNG downloads use chunks to fit through the c0mpute gateway.

## CoinPay sign-in

The browser uses OAuth 2.1 with S256 PKCE, state, and a verified OpenID Connect token. The CLI prints a CoinPay verification link and device code, which also works over SSH.

```sh
npm install -g https://github.com/profullstack/png2svg.sh.git
png2svg login
png2svg whoami
png2svg generate "An interlocking geometric symbol for a CRM" logo.svg
png2svg logout
```

Register a confidential CoinPay web client for `<STUDIO_PUBLIC_URL>auth/coinpay/callback` and a public device client with the device-code grant. Set `COINPAY_OAUTH_CLIENT_ID`, `COINPAY_OAUTH_CLIENT_SECRET`, and `COINPAY_CLI_CLIENT_ID` as app secrets. Set `COINPAY_ALLOWED_SUBS` to the comma-separated CoinPay subject IDs approved to use the studio's shared providers. SQLite sessions are stored at `STUDIO_DB` on the c0mpute state volume.

## Penpot

Open a design file in Penpot and choose **MCP → Connect**. Copy the session ID, then enter it and your Penpot MCP key under **Open in Penpot**. The studio traces the PNG locally and asks Penpot to insert the SVG as an editable group. For a private installation you can also set `PNG2SVG_PENPOT_KEY` in the app environment.

## Agent tools

The MCP server exposes `convert_png_to_svg`, `generate_logo`, `get_logo`, and `send_logo_to_penpot`. PNG inputs and outputs use standard base64. Generation returns a job ID that the client polls with `get_logo`.

```sh
codex mcp add png2svg --url https://png2svg.sh/mcp
codex mcp add png2svg-local -- node /absolute/path/to/png2svg.sh/src/stdio.js
```

## Deploy

The GitHub Actions `test` workflow deploys `master` to the existing c0mpute app `20b5ebce4210049be676` after the studio tests and container check pass. It verifies the gateway endpoint and `https://png2svg.sh/health`.

The apex A record points at the Vienna c0mpute gateway. Keep the `_c0mpute-app.png2svg.sh` TXT record set to `app=20b5ebce4210049be676`. Install `deploy/nginx-png2svg.conf` on that gateway with a Certbot webroot certificate for the apex and `www`. Nginx terminates HTTPS and passes the original host to the local c0mpute gateway on port 7777. CoinPay's browser callback is `https://png2svg.sh/auth/coinpay/callback`.

The deploy job connects to the host that already owns the app. Install `deploy/png2svg-ci-deploy` as an executable there and use its absolute path as the forced command for a dedicated SSH public key in `authorized_keys` with the `restrict` option. The helper accepts the current `master` SHA and deploys with the host's c0mpute machine key and existing sealed app environment.

Store the dedicated private SSH key as the `C0MPUTE_DEPLOY_SSH_KEY` Actions secret. Set the Actions variables `C0MPUTE_DEPLOY_SSH_TARGET` to the SSH user and host, `C0MPUTE_DEPLOY_SSH_PORT` to the port, `C0MPUTE_DEPLOY_KNOWN_HOSTS` to the verified host key entry, and `C0MPUTE_DEPLOY_ENABLED` to `true`. To deploy on demand, run **test** on `master` in GitHub Actions.

To deploy manually from the c0mpute owner environment:

```sh
c0mpute apps deploy . --key machine
curl -fsS https://png2svg.sh/health
```
