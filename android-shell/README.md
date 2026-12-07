# Float 小手机 · 安卓壳（FloatShell）

一个极薄的安卓 App 壳：全屏 WebView 直接加载你自己的线上站点，外加一个**不依赖 Google 服务**的
离线推送长连接。目标用户：安卓机上收不到 Web Push 的用户
（国行机无 GMS、或所在网络到不了 Google 推送服务器）。

## 它解决什么

| 能力 | 网页版（安卓 Chrome） | 安卓壳 |
| --- | --- | --- |
| 页面功能 | ✅ | ✅ 完全一致（加载同一网页） |
| 离线推送 | 依赖 FCM（需 GMS + 能连 Google） | ✅ 自建 Supabase Realtime 长连接，无 GMS 也能收 |
| 网页更新 | 自动 | ✅ 同样自动（壳只是浏览器，部署即生效） |

推送链路：`push-generate` 边缘函数生成完离线消息后，除了发 Web Push，
还会向 Supabase Realtime 的个人频道 `shellpush:<userId>` 广播一份；
壳内前台服务保持一条 WebSocket 长连接订阅该频道，收到即弹系统通知。
设置页的「测试」按钮走同一条链路，可直接验证。

## 一键构建（GitHub Actions）

仓库已带工作流 `.github/workflows/android-shell.yml`：

1. 在仓库 **Settings → Secrets and variables → Actions → Variables** 新建
   `SHELL_SITE_URL`，值为你的 HTTPS 站点地址。手动运行工作流时也可以临时填写
   `site_url`，它会覆盖仓库变量。
2. GitHub 仓库页 → **Actions** → **Build Android Shell APK** → **Run workflow**。
   （改动 `android-shell/**` 并推到 main 也会自动触发。）
3. 跑完后在该次运行的 **Artifacts** 里下载：
   - `float-shell-debug` —— debug 签名，**下载即可直接安装**，日常自用选这个；
   - `float-shell-release` —— 未配置签名密钥时是未签名包（装不了），配置后是正式签名包。

### 正式签名（可选，想长期分发再做）

本地生成一个密钥库（一次性）：

```bash
keytool -genkeypair -v -keystore shell.keystore -alias floatshell \
  -keyalg RSA -keysize 2048 -validity 10000
base64 -w0 shell.keystore   # 得到一长串 base64
```

在仓库 **Settings → Secrets and variables → Actions** 添加四个 Secret：

| Secret | 内容 |
| --- | --- |
| `SHELL_KEYSTORE_BASE64` | 上面 base64 输出 |
| `SHELL_KEYSTORE_PASSWORD` | 密钥库密码 |
| `SHELL_KEY_ALIAS` | `floatshell`（或你起的别名） |
| `SHELL_KEY_PASSWORD` | 密钥密码 |

之后每次构建的 release 包即为已签名版。注意：debug 包和 release 包
签名不同，互相覆盖安装前要先卸载旧的。

## 安装与首次设置

1. 把 APK 传到手机（微信文件传输助手 / 网盘 / 数据线均可），点开安装，
   系统提示「未知来源」时允许本次安装。
2. 打开 App → 正常登录账号。
3. 允许**通知权限**（首次启动会弹）。
4. 保活（收推送的关键，尤其国产 ROM）：
   - 系统设置里把「小手机」加入**电池优化白名单 / 无限制后台**；
   - 允许**自启动**（小米/华为/OPPO/vivo 在各自的手机管家里）;
   - 最近任务里把它**锁定**（下拉卡片 → 锁），避免一键清理杀掉。
5. 通知栏会有一条「小手机 · 后台连接」的常驻小通知——这是长连接保活的
   代价。不想看到可以长按它 → 把「后台连接」这个通知渠道关掉显示，
   **不要关「角色消息」渠道**。

设置 → 离线推送里点「测试」：杀掉后台，约 6 秒后应收到系统通知即为连通。

## 数据存放与迁移

壳内网页数据（聊天记录、角色等）存在 App 自己的 WebView 沙箱里，
和手机浏览器**不互通**。从浏览器搬家：

- 浏览器里 设置 → 数据管理 → **导出备份**，壳里同一入口**导入**；
- 或两边都登录同一账号，用**云端备份**过渡。

卸载 App 会清掉壳内数据，卸载前记得先导出或云备份。

## 更新模型

- **网页功能更新**：零成本。壳加载的是线上站点，Netlify 一部署，壳里即刻生效。
- **APK 更新**：只有改壳本身（推送逻辑、原生能力）才需要重新构建安装，预期很少。

## 实现速览

```
android-shell/
├── app/src/main/java/app/floatphone/shell/
│   ├── MainActivity.kt   # 全屏 WebView：站内导航/外链/文件选择/下载/返回键
│   ├── PushService.kt    # 前台服务：借 WebView Cookie 取配置 → WS 长连接订阅 shellpush:<userId>
│   └── BootReceiver.kt   # 开机自启
└── ...gradle 工程
```

- 壳的 UA 追加了 ` FloatShell/<版本>`，网页可借 `window.AndroidShell`
  或 UA 识别壳环境；桥上有 `getVersion()` / `openAppSettings()` /
  `requestIgnoreBatteryOptimization()` 三个方法。
- 推送服务首次连上后会向站点注册一条合成订阅（endpoint `shell:<userId>`），
  用途是让离线消息排期的「账号已订阅」门控放行；服务端对它只做
  Realtime 广播，不做 Web Push 投递。
- 壳内设置页的「离线推送」开关由壳自动接管（显示为已开启且不可关），
  Web Push 在 WebView 里本来就不可用。

## 服务端前提

- Supabase 项目已按 `docs/push-supabase.sql` 配好离线推送（pg_cron + 边缘函数）。
- `supabase/functions/push-generate/index.ts` 需要是包含 shellpush 广播的最新版
  （改动后需重新部署边缘函数）。
- Realtime 广播用 service key 直接调 HTTP API，无需额外建表或改配置。

## 手机本体控制（可选，需用户主动授权）

设置 → Connections → **手机本体控制** 可进入能力面板。此功能只在 Android 壳内可用：

1. 点「前往开启无障碍服务」，由 Android 打开系统无障碍设置。
2. 用户自行选择并开启「Float 手机操作服务」；Float 不会自行打开或绕过系统授权。
3. 返回 Float 后刷新状态，即可读取当前窗口的可访问文字，并使用返回、主页、多任务、通知栏和快捷设置等系统动作。

当前原生桥接能力：

- `isAccessibilityEnabled()` / `openAccessibilitySettings()`：检查授权状态、打开系统设置。
- `getScreenSnapshot()`：读取当前窗口可访问的控件文本、描述、包名、控件类型和屏幕坐标；跳过密码字段，最多返回 300 个节点。
- `tap(x, y)` / `swipe(...)` / `typeText(text)`：执行点击、滑动和向当前焦点输入框写入文字。
- `globalAction(action)`：返回、主页、多任务、通知栏、快捷设置、锁屏。
- `launchApp(packageName)`：启动已安装应用，不读取其私有数据库或沙箱文件。

注意：无障碍服务是高权限能力。屏幕文字可能包含私人消息；不要把读取结果发送给不可信服务。Android 的系统开关可以随时关闭此服务。当前版本提供的是基础原生桥和设置面板，尚未把所有文件、联系人、相册、日历权限接入，也尚未实现屏幕图像采集（MediaProjection）。网页端的普通浏览器不会获得这些能力。

## 本地 UI APK（开发中的独立安装模式）

开发分支新增了一个与线上 WebView 壳并存的本地 UI 构建路径：

- `npm run build:android-local-ui`：临时隔离 Next.js 服务端路由和独立网页路由，只导出根页面及其导入的原版 Float React 组件/CSS，并把静态资源复制到 `android-shell/app/src/local/assets`。
- `gradle -p android-shell -PfloatLocalUi=true assembleDebug`：把这些资源打进 APK，通过 AndroidX WebViewAssetLoader 的本地 HTTPS-style origin 启动 `index.html`。
- 本地模式不要求 `SHELL_SITE_URL`，也不会加载 Float 网站首页；原来的 hosted 模式仍然保留。

**当前阶段是 UI 本地化验证，不是完整功能迁移完成。** 本地 APK 构建会启用项目已有的 self-hosted local-user 模式，因此启动界面不会请求线上 `/api/auth/me`，也不会要求网站账号登录；本地用户标识为 `local_user`。但 Next.js API 路由在本地静态构建中被隔离，因此在线 AI 代理、生图代理、推送、OAuth、在线大厅等依赖站点 API 的能力仍未接回，部分需要服务端的操作会暂时不可用。不要把此原型当作功能完整的正式版。IndexedDB 也会因应用 origin 改变而成为新的本地存储空间，正式迁移前必须实现备份/导入，不能假定网页旧数据会自动出现。

GitHub Actions 会产出 `float-local-ui-debug` 测试 artifact。它用于验证 APK 能否不访问 Float 网站就启动原版界面；下一阶段再逐项接回在线能力和数据迁移。

