<h1><img src="docs/banner.png" alt="Captain" /></h1>

English · [简体中文](README.zh-CN.md) · [Documentation](https://captain.udp.re)

Captain solves captchas in real browsers. You post a task to its HTTP API, Chromium opens the challenge, a decision model says what is in the picture, and you get the token back.

It is a research project. Run it only against [systems you own or have permission to test](#responsible-use).

| Captcha | Service | Accepted by the server | Median | Model cost per 1,000 |
|---|---|:-:|:-:|:-:|
| <img src="site/public/logos/recaptcha.svg" alt="" width="20" height="20" /> reCAPTCHA v2 image grids | `recaptcha-v2` | 48 of 50 | 15.9 s | $0.055 |
| <img src="site/public/logos/geetest.png" alt="" width="20" height="20" /> GeeTest v4 slide | `geetest-v4-slider` | 48 of 50 | 12.3 s | $0.027 |
| <img src="site/public/logos/cloudflare.svg" alt="" width="20" height="20" /> Cloudflare challenge | `cloudflare` | 3 of 3 | 9.8 s | No model |

reCAPTCHA and GeeTest ran on public demo pages with `d1.3-ultra`, 10 at a time in Docker, with one residential proxy per task. Cloudflare is only a first check: three tasks in a row on one public demo page, without a proxy. Another service, `geetest-v4-slider-analysis`, works from a saved image without a browser.

## Quick start

**macOS and Linux**

```sh
curl -fsSL https://captain.udp.re/install.sh | sh
```

**Windows (PowerShell)**

```powershell
irm https://captain.udp.re/install.ps1 | iex
```

Captain runs in Docker, so have [Docker](https://docs.docker.com/get-started/get-docker/) installed and running first. The installer sets up Captain in `~/.captain`, builds its image, which takes a few minutes, and adds Node.js if you do not have version 22 or newer.

Open a new terminal and start the API:

```sh
captain start
```

Then open http://127.0.0.1:8787/panel/, sign in with the username and password the installer showed you, and save your [OpenRouter](https://openrouter.ai/settings/keys) key on the Models page. You can watch the browsers at http://127.0.0.1:6080/vnc.html.

In a second terminal, solve GeeTest's public demo. On macOS and Linux:

```sh
curl -s -X POST 'http://127.0.0.1:8787/v1/tasks?wait=60' \
  -H 'content-type: application/json' \
  -d '{"type":"geetest-v4-slider","captchaId":"54088bb07d2df3c46b79f80300b0abbe","domain":"gt4.geetest.com"}'
```

In PowerShell:

```powershell
Invoke-RestMethod -Method Post 'http://127.0.0.1:8787/v1/tasks?wait=60' `
  -ContentType 'application/json' `
  -Body '{"type":"geetest-v4-slider","captchaId":"54088bb07d2df3c46b79f80300b0abbe","domain":"gt4.geetest.com"}'
```

The answer looks like this, with your token in it:

```json
{ "id": "tsk_…", "status": "success", "token": "…", "estimatedCost": 0.00003, "latency": 12300 }
```

If `status` is `pending`, the task is still running: ask again at `/v1/tasks/<id>`. For `fail` or `error`, see [Troubleshooting](https://captain.udp.re/guides/troubleshooting/).

### Commands

| Command | What it does |
|---|---|
| `captain start` | Runs the API |
| `captain password` | Sets a new random panel password |
| `captain update` | Installs the latest version |
| `captain autoupdate off` | Stops automatic updates, which are on by default. `on` turns them back on |
| `captain version` | Shows the installed version |

While it runs, Captain checks for updates every 6 hours and restarts only after 10 idle minutes. To remove it, delete its `captain-app` images in Docker and the `~/.captain` folder, and take its `bin` folder out of your `PATH`.

### With Docker Compose

In a copy of this repository, create a `.env` file with your model settings and a random `CAPTAIN_API_TOKEN`, then run:

```sh
npm run install:service
```

Requests now need the header `Authorization: Bearer <token>`. You can watch the browsers at http://127.0.0.1:6080/vnc.html.

### From source

With Node.js 22 or newer and a `.env` file in your copy of this repository:

```sh
npm install
npx patchright install chromium
npm run build
node --env-file=.env dist/apps/api.js
```

## Web panel

<picture><source media="(prefers-color-scheme: dark)" srcset="site/public/panel/overview-dark.webp" /><img src="site/public/panel/overview-light.webp" alt="Panel overview with the success count, runs over time and success by captcha" /></picture>

Captain comes with a [web panel](https://captain.udp.re/guides/panel/). It shows results, speed and cost, keeps a log of every run, turns captchas on and off, picks a model for each one, sets a proxy and creates API keys.

<picture><source media="(prefers-color-scheme: dark)" srcset="site/public/panel/logs-dark.webp" /><img src="site/public/panel/logs-light.webp" alt="Log of finished runs" width="49%" /></picture>
<picture><source media="(prefers-color-scheme: dark)" srcset="site/public/panel/challenges-dark.webp" /><img src="site/public/panel/challenges-light.webp" alt="A switch for each captcha type" width="49%" /></picture>

The screenshots show sample data, not benchmark results.

## Models

Captain works with decision models that accept images, through OpenRouter, Liquid's API or [open weights on your machine](https://captain.udp.re/guides/models/#run-open-weights-locally). These are the best results from 25 live reCAPTCHA tasks per model on OpenRouter:

| Model | Accepted | Cost per 1,000 |
|---|:-:|:-:|
| `liquid/d1.3` | 25 of 25 | $0.044 |
| `liquid/d1.3-ultra` | 25 of 25 | $0.11 |
| `cloudflare/clef-flash` | 24 of 25 | $0.15 |
| `typesafe/jev-1.14` | 24 of 25 | $0.33 |

[All model results](https://captain.udp.re/models/)

## Documentation

- [Quick start](https://captain.udp.re/start/quickstart/)
- [How it works](https://captain.udp.re/start/how-it-works/)
- [API reference](https://captain.udp.re/guides/api/) and [configuration](https://captain.udp.re/guides/configuration/)
- [Troubleshooting](https://captain.udp.re/guides/troubleshooting/)
- [Security](https://captain.udp.re/guides/security/): read this before you expose the API
- [Contributing](https://captain.udp.re/project/contributing/): benchmark a model or add a captcha
- [Lab log](docs/results.md): every measurement, including the failures

## Limits

- Only public demo pages were tested. Other sites may be stricter.
- Captchas start refusing an address after repeated attempts. On reCAPTCHA that took 9 to 17.
- Tasks are kept in memory, so a restart loses them.

## Responsible use

Captchas protect sites from abuse. Run Captain only on systems you own, systems you have permission to test, or demo pages that vendors publish for testing.

## License

[Apache-2.0](LICENSE). Model weights are not included and have their own licenses.
