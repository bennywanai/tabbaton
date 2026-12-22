# TabBaton 0.1.0

AI 和你共用的浏览器。它跑在 Mac 上，AI 通过 MCP 操作，你在手机上实时看画面、随时接管，密码存在加密的密码库里，AI 看不到。

[官网](https://bennywanai.github.io/tabbaton/) · [使用说明](https://bennywanai.github.io/tabbaton/guide.html)

早期版本：自动测试和 iPhone 模拟器测试已通过，真手机上的通知还没有验证过。

## 安装

需要 macOS、Google Chrome、Node.js 24 以上；手机和 Mac 登录同一个 Tailscale。

```bash
git clone https://github.com/bennywanai/tabbaton.git
cd tabbaton
npm install
npm run tabbaton -- install
tailscale serve --bg --https=8443 http://127.0.0.1:47900
npm run tabbaton -- pair
```

1. `install` 把服务装到后台，登录 Mac 后自动运行。
2. `tailscale serve` 给手机端加上 HTTPS，只有你 Tailscale 里的设备能访问。
3. `pair` 显示网址二维码和配对码。iPhone 先用 Safari 打开网址，“分享 → 添加到主屏幕”，再从主屏幕打开输入配对码，这样才能收到通知。
4. 第一次配对后，在手机上设置主密码。主密码不会保存，忘了就找不回来。

## 接入 AI

```bash
npm run tabbaton -- agent Claude
```

它会显示 Claude Code 和 Codex 的接入命令。每个 AI 单独加一次，可以在手机的“设置”里分别移除。

| 工具 | 用途 |
|---|---|
| `browser_tabs` `browser_open` `browser_close` `browser_navigate` | 管理标签页 |
| `browser_snapshot` `browser_screenshot` `browser_console` `browser_evaluate` | 看页面、调试 |
| `browser_click` `browser_type` `browser_select` `browser_press` `browser_scroll` `browser_wait` `browser_dialog` `browser_view` | 操作页面 |
| `browser_login` | 用保存的账号登录，首次使用要你在手机上同意 |
| `browser_handoff` `browser_wait_for_user` | 请你动手，等你交还 |

## 接管规则

- 你接管后，AI 对这个标签页的操作都会被拒绝，直到你点“交还 AI”。
- AI 15 秒内动过的标签页，要先点“接管”才能碰，避免误触。
- 手机断开 1 分钟后自动交还；有交接任务没做完时不会。

## 安全设计

- **两个端口都只监听本机。** 47900 给手机（经 Tailscale），47901 给 AI。不要转发 47901。
- **浏览器不开调试端口**，本机其他程序不能直接连上去控制。
- **密码库**：主密码经 scrypt 派生密钥，AES-256-GCM 加密，网站和用户名也加密。服务重启后自动锁定，在手机上解锁。
- **填密码**：只填进完全相同的网址（`www.` 除外），子域名、别站的 iframe、注册页都不填。检查网址和填入在同一步完成。
- **对 AI 隐藏密码**：你的密码还在页面上时，AI 不能执行脚本；密码以明文显示时不能截图；给 AI 的文字会抹掉密码。
- **新手机配对**：设过主密码后，光有配对码不够，还要输入主密码。

**挡不住的情况**：有终端权限的 AI 和你是同一个系统用户，理论上能读取 Chrome 资料目录里的登录状态，或修改这个服务的代码。这里防的是 AI 在正常使用中接触到密码，不是防恶意程序。

## 第一版没有的

上传文件、验证器动态码、通行密钥、多台电脑、原生 App。Mac 休眠时用不了。Google 等网站可能拒绝在这种浏览器里登录。

## 命令与数据

`npm run tabbaton -- status | pair | agent <名字> | install | uninstall | start`

数据在 `~/Library/Application Support/TabBaton`：`state.json`（设置和加密的密码库）、`chrome/`（登录状态）、`downloads/`、`server.log`。

## 开发

```bash
npm run typecheck
npm test
```

测试会启动临时的 Chrome，用完即删，不碰正式数据。

| 文件 | 内容 |
|---|---|
| `src/cdp.ts` | 通过管道控制 Chrome |
| `src/browser.ts` | 标签页、画面、触摸、AI 的动作 |
| `src/page-lib.ts` | 注入网页的读取、定位、填写代码 |
| `src/app.ts` | 接管、交接、登录审批、配对、通知 |
| `src/vault.ts` | 密码库 |
| `src/mcp.ts` | AI 工具 |
| `src/server.ts` | 两个端口的服务 |
| `public/` | 手机网页端 |
| `docs/` | 官网和使用说明，纯静态文件 |

## 许可

[MIT](LICENSE)
