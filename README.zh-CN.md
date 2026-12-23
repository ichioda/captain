<h1><img src="docs/banner.png" alt="Captain" /></h1>

[English](README.md) · 简体中文 · [文档](https://captain.udp.re/zh-cn/)

Captain 在真实浏览器中求解验证码。你向 HTTP API 提交任务，Chromium 打开题目，决策模型判断图中有什么，最后返回 token。

这是一个研究项目，只能在[你拥有或获准测试的系统](#负责任地使用)上运行。

| 验证码 | 服务 | 服务器接受 | 中位耗时 | 每千次模型成本 |
|---|---|:-:|:-:|:-:|
| <img src="site/public/logos/recaptcha.svg" alt="" width="20" height="20" /> reCAPTCHA v2 图片网格 | `recaptcha-v2` | 48/50 | 15.9 s | $0.055 |
| <img src="site/public/logos/geetest.png" alt="" width="20" height="20" /> GeeTest v4 滑块 | `geetest-v4-slider` | 48/50 | 12.3 s | $0.027 |
| <img src="site/public/logos/cloudflare.svg" alt="" width="20" height="20" /> Cloudflare 质询 | `cloudflare` | 3/3 | 9.8 s | 不使用模型 |

reCAPTCHA 和 GeeTest 使用 `d1.3-ultra`，在公开演示页面上测试，Docker 中 10 个并发，每个任务使用一个住宅代理。Cloudflare 只是一次小规模测试：在一个公开演示页面上依次运行三个任务，未使用代理。另一个服务 `geetest-v4-slider-analysis` 直接分析保存的图片，不需要浏览器。

## 快速开始

**macOS 和 Linux**

```sh
curl -fsSL https://captain.udp.re/install.sh | sh
```

**Windows（PowerShell）**

```powershell
irm https://captain.udp.re/install.ps1 | iex
```

Captain 在 Docker 中运行，请先安装并启动 [Docker](https://docs.docker.com/get-started/get-docker/)。安装程序把 Captain 安装到 `~/.captain` 并构建镜像（需要几分钟）；如果没有 Node.js 22 或更新版本，也会一并下载。

打开新的终端并启动 API：

```sh
captain start
```

然后打开 http://127.0.0.1:8787/panel/，用安装程序显示的用户名和密码登录，并在 Models 页面保存 [OpenRouter](https://openrouter.ai/settings/keys) 密钥。可以在 http://127.0.0.1:6080/vnc.html 观看浏览器。

在另一个终端中求解 GeeTest 的公开演示。macOS 和 Linux：

```sh
curl -s -X POST 'http://127.0.0.1:8787/v1/tasks?wait=60' \
  -H 'content-type: application/json' \
  -d '{"type":"geetest-v4-slider","captchaId":"54088bb07d2df3c46b79f80300b0abbe","domain":"gt4.geetest.com"}'
```

PowerShell：

```powershell
Invoke-RestMethod -Method Post 'http://127.0.0.1:8787/v1/tasks?wait=60' `
  -ContentType 'application/json' `
  -Body '{"type":"geetest-v4-slider","captchaId":"54088bb07d2df3c46b79f80300b0abbe","domain":"gt4.geetest.com"}'
```

返回结果如下，其中包含你的 token：

```json
{ "id": "tsk_…", "status": "success", "token": "…", "estimatedCost": 0.00003, "latency": 12300 }
```

如果 `status` 是 `pending`，说明任务仍在运行，请稍后查询 `/v1/tasks/<id>`。如果是 `fail` 或 `error`，请参阅[故障排查](https://captain.udp.re/zh-cn/guides/troubleshooting/)。

### 命令

| 命令 | 作用 |
|---|---|
| `captain start` | 运行 API |
| `captain password` | 重新生成随机的面板密码 |
| `captain update` | 安装最新版本 |
| `captain autoupdate off` | 关闭自动更新（默认开启），用 `on` 重新开启 |
| `captain version` | 显示已安装的版本 |

运行期间，Captain 每 6 小时检查一次更新，并且只在空闲 10 分钟后重启。要移除 Captain，请在 Docker 中删除 `captain-app` 镜像，删除 `~/.captain` 文件夹，并从 `PATH` 中去掉它的 `bin` 目录。

### 使用 Docker Compose

在本仓库的副本中创建 `.env` 文件，写入模型配置和随机的 `CAPTAIN_API_TOKEN`，然后运行：

```sh
npm run install:service
```

此后请求需要带上 `Authorization: Bearer <token>`。可以在 http://127.0.0.1:6080/vnc.html 观看浏览器。

### 从源码运行

需要 Node.js 22 或更新版本，并在本仓库的副本中准备好 `.env` 文件：

```sh
npm install
npx patchright install chromium
npm run build
node --env-file=.env dist/apps/api.js
```

## Web 面板

<picture><source media="(prefers-color-scheme: dark)" srcset="site/public/panel/overview-dark.webp" /><img src="site/public/panel/overview-light.webp" alt="面板首页：成功次数、运行趋势和各验证码的成功率" /></picture>

Captain 自带 [Web 面板](https://captain.udp.re/zh-cn/guides/panel/)，可以查看结果、速度、成本和每次运行的日志，开关验证码类型并为其选择模型，设置代理并创建 API 密钥。

<picture><source media="(prefers-color-scheme: dark)" srcset="site/public/panel/logs-dark.webp" /><img src="site/public/panel/logs-light.webp" alt="已完成运行的日志" width="49%" /></picture>
<picture><source media="(prefers-color-scheme: dark)" srcset="site/public/panel/challenges-dark.webp" /><img src="site/public/panel/challenges-light.webp" alt="每种验证码都有一个开关" width="49%" /></picture>

截图使用示例数据，不是基准测试结果。

## 模型

Captain 支持能接收图片的决策模型，可通过 OpenRouter、Liquid API 或[本机上的开放权重](https://captain.udp.re/zh-cn/guides/models/#在本机运行开放权重)使用。以下是 OpenRouter 上每个模型 25 次 reCAPTCHA 实时测试中的最佳结果：

| 模型 | 服务器接受 | 每千次成本 |
|---|:-:|:-:|
| `liquid/d1.3` | 25/25 | $0.044 |
| `liquid/d1.3-ultra` | 25/25 | $0.11 |
| `cloudflare/clef-flash` | 24/25 | $0.15 |
| `typesafe/jev-1.14` | 24/25 | $0.33 |

[全部模型测试结果](https://captain.udp.re/zh-cn/models/)

## 文档

- [快速开始](https://captain.udp.re/zh-cn/start/quickstart/)
- [工作原理](https://captain.udp.re/zh-cn/start/how-it-works/)
- [API 参考](https://captain.udp.re/zh-cn/guides/api/)和[配置](https://captain.udp.re/zh-cn/guides/configuration/)
- [故障排查](https://captain.udp.re/zh-cn/guides/troubleshooting/)
- [安全](https://captain.udp.re/zh-cn/guides/security/)：对外开放 API 之前必读
- [参与贡献](https://captain.udp.re/zh-cn/project/contributing/)：测试模型或添加验证码
- [实验日志](docs/results.md)（英文）：所有测量结果，包括失败情况

## 限制

- 只在公开演示页面上测试过，其他站点可能更严格。
- 同一地址反复尝试后，验证码会拒绝出题。在 reCAPTCHA 上，这发生在 9 到 17 次之后。
- 任务只保存在内存中，重启后会丢失。

## 负责任地使用

验证码保护站点免受滥用。只能在你拥有的系统、获准测试的系统，或厂商为测试而公开的演示页面上运行 Captain。

## 许可证

[Apache-2.0](LICENSE)。模型权重不包含在内，并有各自的许可证。
