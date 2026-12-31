# PinK 开发工具

首页提供 PinK 自助打包。开发者可以选择分支和平台，查看进度并下载最近 7 天的安装包。另两个工具用于 macOS 签名与公证、SUD 日志解密。

## 🚀 功能特性

- **PinK 自助打包**：网页和 AI 共用打包队列，支持 Windows、macOS 或双平台。
- **自动识别**：自动扫描上传文件中的 Mach-O 二进制文件（如 `.dylib`, `.node`, 可执行文件等）。
- **批量签名**：调用 `codesign` 对识别出的所有二进制文件进行强制签名。
- **自动化公证**：集成 Apple `notarytool`，自动打包并上传至 Apple 服务器进行公证。
- **实时反馈**：通过 Socket.io 在网页端同步显示详细的处理日志。
- **一键下载**：处理完成后自动生成压缩包供用户下载。
- **SUD 日志解密**：上传单个加密日志返回文本；上传 ZIP 批量解密，返回保留目录和文件名的 ZIP。
- **AI / 脚本调用**：通过 HTTP 上传并直接下载签名或解密结果，网页提供可复制给 AI 的完整说明。

## 📋 环境要求

- **操作系统**：必须在 **macOS** 运行（签名工具链依赖 `codesign` 和 `xcrun`）。
- **开发工具**：需安装 **Xcode命令行工具** (`xcode-select --install`)。
- **Runtime**：Node.js 22.12+（现有签名模块通过 `require` 加载 ESM 依赖）。
- **日志解密工具**：项目内置 `bin/sud-log-parser-arm64`，适用于 Apple Silicon macOS。其他架构需自行提供兼容的解密工具，并通过 `SUD_LOG_PARSER_PATH` 设置绝对路径。

## 🛠️ 快速开始

### 1. 安装依赖

```bash
npm install
```

### 2. 配置环境变量

在根目录的 `.env` 中配置签名身份。网页和 HTTP 接口默认使用 SUD。「雅基签名」沿用 `APPLE_*` 配置。仅使用 PinK 自助打包或日志解密无需填写这些变量。

```env
# SUD（默认，profile=sud）
SUD_APPLE_DEVELOPER_ID="Developer ID Application: SUD 公司名称 (SUDTeamID)"
SUD_APPLE_ID=your-sud-apple-id@example.com
SUD_APPLE_PASSWORD=your-sud-app-specific-password
SUD_APPLE_TEAM_ID=SUDTeamID

# 雅基签名（profile=legacy）
APPLE_DEVELOPER_ID="Developer ID Application: XXX (YYY)"
APPLE_ID=your-apple-id@email.com
APPLE_PASSWORD=your-app-specific-password
APPLE_TEAM_ID=YourTeamID
```

> [!TIP]
> 每套身份都要在服务账号的钥匙串中安装对应证书和私钥。运行 `security find-identity -v -p codesigning` 查看签名身份。仅签名时只需对应的开发者签名身份，雅基签名仍兼容 `CODESIGN_IDENTITY`。公证另需同一套 Apple ID、App 专用密码和 Team ID。修改配置后重启服务。

升级时请注意，未指定身份的旧脚本也会改用 SUD。需要继续使用雅基证书的脚本请显式传入 `profile=legacy`。服务不会在两套配置间自动回退或混用凭据。

### 3. 运行服务

```bash
# 开发模式 (配合 nodemon)
npm run dev

# 生产运行
npm start
```

访问地址：`http://localhost:3000`

三个工具有独立路由，支持直接访问、刷新和浏览器前进后退。

- `/build`：PinK 自助打包。
- `/sign`：macOS 签名与公证。
- `/logs`：SUD 日志解密及 AI 接口说明。
- `/`：默认跳转到 `/build`。

## PinK 自助打包

在运行 web-sign 的机器上安装 GitHub CLI，确保**运行 Node 服务的系统账号**能从 PATH 调用 `gh`。登录账号需要读取 PinK 仓库分支、文件和 Actions 日志，以及触发工作流的权限。可以先做只读检查。

```bash
gh auth status
gh api repos/SUD-GLOBAL/PinK/actions/workflows/pink-release-ext.yml --jq .state
```

服务仅供可信内网使用。能访问打包接口的人可以通过服务器账号触发构建，工作流会使用发布机上的签名、上传和通知配置。请限制访问范围，并确保只有可信人员能往可打包分支写入代码。Team 只用于标注归属。

### 使用与队列

1. 在 `/build` 选择分支。列表只包含当前提交有 `.github/workflows/pink-release-ext.yml` 的分支，缓存 5 分钟，也可以手动刷新。
2. 默认选择 `main` 和双平台，使用 `minified` 构建。苹果公证默认关闭，保留签名。单独选择 Windows 时不能启用公证。填写 Team 后，队列和历史都会显示归属。
3. 提交后可关闭页面。服务按入队顺序逐个触发，每个双平台请求只占一位。最多 10 个任务等待，正在打包的任务另计。直接在 GitHub 启动的 Ext 任务也会显示，服务会等它们结束再派发。直接从 GitHub 发起的操作不受本地限额控制。
4. 服务按分支名触发原工作流。派发前如果发现分支已更新或删除，会停止该任务并提示重新选择。校验和触发之间仍有短暂时间差，最终提交以 Actions 返回的 SHA 为准。
5. 有活跃任务或页面访问时，服务约每 20 秒同步运行状态。页面按实际构建 Job 分别计时。最近 7 天的安装包按完成时间倒序排列，每页 10 组，同一次运行的各平台归在一起。某个平台失败时，另一个成功平台的安装包仍可下载。
6. 点击任务右侧的「×」，核对分支、Team 和平台。等待 5 秒后点击「确认取消」，也可以点击「保留任务」或按 Esc 退出。排队任务立即移除，已派发任务会请求停止本次运行的所有未完成平台，等远端结束再放行下一单。确认期间如果任务从排队转为执行，需要重新确认。

队列由内网用户共享。能访问本工具的用户均可取消通过本工具提交的任务，包括其他 Team 的任务。直接在 GitHub 启动或重跑的任务只展示状态。服务账号需要有取消工作流的权限。

用单个 Node 进程启动，避免多个服务同时派发。Node 22.12 需要 `--experimental-sqlite`，仓库的 npm 脚本已包含此参数。SQLite 默认保存在项目根目录的 `builds.sqlite`，可通过 `PINK_BUILD_DB` 指定持久化文件路径，父目录需可写。重启后继续处理队列和已关联的 GitHub Run。派发途中丢失响应的任务标为 `unknown`，先检查 GitHub 是否已创建运行，再决定是否重新提交。

成功的构建 Job 会从日志中提取 HTTPS 地址，用户下载直接访问 CDN。链接提取失败时约 5 分钟后再试。手动重跑时会识别新的 Job，复用未变的下载地址。同步时清理超过 7 天的已结束构建。

### 测试通过后给 DMG 补公证

在未公证的 DMG 旁点击「补公证」，核对版本、提交和文件名。等待 5 秒后点击「确认补公证」。**预计需要 40–50 分钟**，提交后可关闭网页。回到同一条打包记录即可查看当前阶段和耗时。

服务下载这次构建生成的原始 DMG，验证 Developer ID 签名、SUD 团队和文件标识，再把文件提交给 Apple。整个过程不重新打包、签名、装订票据或覆盖 CDN 文件，下载地址和文件内容保持不变，文件名仍含 `-unnotarized`。Apple 通过后页面显示「DMG 已公证」。首次打开时 Mac 需要联网查询公证票据，离线时仍可能遇到验证提示。详见 [Apple 公证说明](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)。

部署在能运行 `xcrun notarytool` 的 Mac 上，在服务端 `.env` 中填写以下三项并重启。已有 SUD 配置可直接复用。补公证无需签名私钥。请仅向有权提交公证的内网用户开放此服务。

```env
SUD_APPLE_ID=Apple账号
SUD_APPLE_PASSWORD=App专用密码
SUD_APPLE_TEAM_ID=签署该DMG的团队ID
```

同一时间只下载和上传一份 DMG，单个文件最大 2 GiB，提交结束后删除临时文件。Apple 审核期间可以提交其他包。请保留 SQLite 文件，其中按原始 URL 单独保存补公证记录。重启后服务会继续查询已拿到提交编号的任务。若提交时中断且未拿到编号，管理员需用 `xcrun notarytool history` 核对，避免重复上传。

### 打包 HTTP 接口

网页的「让 AI 直接调用」会根据选项和访问地址生成说明。以下只读命令分别查询分支和最近 7 天的第 1 页。

```bash
curl -fsS http://localhost:3000/api/builds/branches
curl -fsS 'http://localhost:3000/api/builds?days=7&page=1'
```

列表响应包含 `running`、`queue`、`history`、`page`、`pages`、`pageSize`、`total`、`lastSync` 和 `error`。首次同步时 `lastSync` 为 0，请稍后再查。任务中的 `jobs.windows` 和 `jobs.macos` 分别包含状态、起止时间和 `downloads`。

分支和打包任务的 `committedAt` 表示对应 SHA 的提交时间，任务的 `completedAt` 表示打包完成时间。页面按浏览器本地时区显示，鼠标悬停可查看完整时间。GitHub 未提供提交时间时，页面会省略该时间。

下面的 POST **会发起真实打包**。请求体为 JSON，参数都可省略。平台支持 `both`、`windows`、`macos`，Team 最多 32 个字符。每次新任务生成一个请求标识，同一次请求超时重试时沿用原标识。

```bash
key=$(uuidgen)
curl --fail-with-body -H 'Content-Type: application/json' -H "Idempotency-Key: $key" \
  -d '{"branch":"main","platform":"both","notarize":false,"team":"QA"}' \
  http://localhost:3000/api/builds
```

成功受理返回 `202` 和任务 `id`。每 20 秒查询 `GET /api/builds/{id}`，`position` 从 1 开始，未排队时为 0。状态从 `queued` 进入 `dispatching` 和 `running`，结束状态为 `success`、`failed`、`cancelled` 或 `unknown`。如果成功平台的 `downloads` 尚为空，稍后再查询链接。

取消分两步，均使用 `application/json`。先向 `POST /api/builds/{id}/cancel/prepare` 发送 `{}`，核对返回的 `task` 并向用户二次确认。获得确认且经过 `waitMs`（5000 毫秒）后，向 `POST /api/builds/{id}/cancel` 发送 `{"token":"上一步返回的值"}`。确认令牌限当前任务使用一次，2 分钟过期。返回 200 表示已从队列移除，202 表示正在取消，状态为 `cancelling` 时继续查询直到结束。

错误信息在 `error.code` 和 `error.message`。参数错误返回 400，相同请求标识提交不同参数或取消确认无效返回 409，排队已满返回 `429 QUEUE_FULL`。GitHub 同步异常时保留队列和已有记录，暂停派发，恢复后继续。

### DMG 补公证 HTTP 接口（供 AI 和脚本使用）

1. 从打包列表或详情选择 `jobs.macos.canNotarize` 为 `true` 的记录。向 `POST /api/builds/{构建 id}/notarize/prepare` 发送 `{}`。服务只使用该记录的 DMG，不接受自定义地址。
2. 展示返回的 `task` 中的分支、版本、提交、Team 及 `dmg` 地址，说明会提交给 Apple，预计需要 **40–50 分钟**，原链接不变，离线验证可能受限。必须向用户二次确认，未得到明确同意时停止。
3. 得到确认且已等待 `waitMs`（5000 毫秒）后，向 `POST /api/builds/{构建 id}/notarize` 发送 `{"token":"准备步骤返回的值"}`。两个 POST 均用 `application/json`。令牌单次有效，2 分钟过期，包发生变化需重新确认。响应超时先查询原构建的 `jobs.macos.notarization`，不要重复提交。
4. 收到 202 后，用响应中的补公证任务 `id` 每 30 秒查询 `GET /api/builds/notarizations/{补公证任务 id}`。用 `startedAt` 和 `completedAt` 计算耗时，后者为空时使用当前时间。进行中的状态依次为 `downloading`、`verifying`、`submitting`、`processing`。只有 `accepted` 表示成功，返回原 `url`。遇到 `failed` 或 `unknown` 时停止并报告 `message`。失败后可以重新确认，结果不明时请管理员核对。

## macOS 签名与公证使用指南

1. **上传文件**：将包含 macOS 二进制文件的 `.zip` 压缩包或单个二进制文件上传。
2. **选择签名身份**：选择 SUD（默认）或雅基签名，再按需勾选签名、公证和执行权限。公证与签名使用同一套身份。
3. **开始处理**：点击“处理并生成 ZIP 下载文件”，在页面下方的日志窗口观察进度。
4. **下载结果**：看到“Process completed successfully!”提示后，点击下载链接获取处理后的文件。

## 签名 HTTP 接口（供 AI 和脚本使用）

`POST /api/sign` 接收一个 `multipart/form-data` 文件字段 `file`。单个二进制直接上传，多个文件或 `.app` 目录先打包为 ZIP。接口复用网页使用的 `processBinaries`、解压和打包逻辑，直接等待处理结束并返回 ZIP，不需要 Socket.io。原有网页的实时日志流程仍使用 `/upload` 和 Socket.io，保留兼容。

四个可选参数均放在 URL 查询字符串中。文件仍通过 multipart 的 `file` 字段上传。

- `profile` 仅支持 `sud`（默认）和 `legacy`（雅基签名）。无效值返回 `400 INVALID_OPTIONS`，所选身份缺少必要配置返回 `503 SIGN_PROFILE_NOT_CONFIGURED`。
- `sign`、`notarize`、`addExecPermission` 均只接受 `true` 或 `false`，省略时默认 `true`。公证必须同时开启签名。

```bash
# 仅签名，不公证；部署新版服务后可使用内网地址
curl --fail-with-body --max-time 7200 \
  -F 'file=@/path/to/input.zip' \
  'http://192.168.60.64:3000/api/sign?profile=sud&sign=true&notarize=false&addExecPermission=true' \
  -o processed.zip
```

成功返回 `200 application/zip`，响应体就是结果 ZIP，下载文件名在 `Content-Disposition`。失败返回非 2xx 和 `{"error":{"code":"...","message":"..."}}`。先检查 curl 退出码，失败输出可能是错误 JSON。未发现二进制、签名/公证失败或签名验证警告都会返回 `422`，不返回成功 ZIP。

上传最多 1 GiB，ZIP 解压后最多 2 GiB、目录项最多 100000 个。签名 HTTP 接口同时处理一个请求，忙时返回 `503 BUSY` 和 `Retry-After: 30`。上传超时为 10 分钟，公证可能长时间等待；反向代理需放宽请求体大小和响应超时。断线会取消后续处理并终止正在执行的签名/公证命令，不支持任务恢复，不应自动重复提交。

签名证书、Apple 账号和凭据在服务器配置，调用方无需传入。开启公证会将待公证内容提交 Apple。输入与输出在系统临时目录 `web-sign-api-*` 内隔离，请求结束后清理；进程强制退出的遗留目录可在停服后清理。

`/sign` 页面提供「让 AI 直接调用 · 签名接口说明」，按当前访问地址和勾选项生成请求示例，可直接复制给 AI。调用方需要能访问服务所在内网。

## SUD 日志解密

打开 `/logs`（或点击「SUD 日志解密」），拖入或多选日志/ZIP 文件。列表支持继续添加和移除文件，点击解密按钮后逐个处理，每个文件都有独立的下载链接。失败文件可重试，已成功的文件不会重复处理。下载链接仅在当前页面有效，请在离开或刷新前保存结果。解密无需配置 Apple 签名凭据。

- 单日志：返回 `decrypt_原文件名` 的 UTF-8 文本。
- ZIP：返回 `原压缩包名_decrypted.zip`，内部保留原目录和文件名，仅包含解密后的日志。不同目录下同名日志分别处理。
- ZIP 中的 `.DS_Store`、`__MACOSX`、`._*` 会忽略；其余普通文件均作为日志处理。
- 拖入多个文件时，各自发起独立请求，单个失败不影响其余文件。一个 ZIP 内任意日志解密失败则该 ZIP 失败，错误中标明文件路径，不会返回部分成功的 ZIP。工具即使退出码为 0，若报告解码错误或生成空结果，也视为失败。

上传最多 **100 MiB**；ZIP 最多 **200 个日志 / 1000 个目录项**，单个日志最多 **100 MiB**，解压后合计与解密结果合计各最多 **256 MiB**。不接受嵌套 ZIP、密码 ZIP、符号链接和不安全路径。

同时最多处理 2 个请求；单个日志最多处理 2 分钟，整个请求最多 5 分钟。输入、输出存放于独立系统临时目录，请求完成、失败或连接中断后清理，不创建公开下载链接。进程被强制终止时可能遗留系统临时目录下的 `web-sign-log-*`，停服后可清理。服务仅供可信内网使用；API 沿用站点的访问方式，未新增身份认证。

### HTTP 接口（供 AI 和脚本使用）

`POST /api/logs/decrypt`

请求体为 `multipart/form-data`，每次只提供一个名为 `file` 的文件字段。多个日志需要独立结果时逐个发起请求；需要一个批量结果包时先打成 ZIP。网页多文件拖拽也使用逐个请求的方式。无需 Socket.io、会话 ID 或轮询；客户端应自动生成 `Content-Type` 的 boundary。

下面以现有内网地址为例，**部署新版服务后**可用：

```bash
# 单个日志
curl --fail-with-body --max-time 360 \
  -F 'file=@/path/to/input.txt' \
  'http://192.168.60.64:3000/api/logs/decrypt' \
  -o decrypted.txt

# 多个日志先打成 ZIP，再上传
curl --fail-with-body --max-time 360 \
  -F 'file=@/path/to/logs.zip' \
  'http://192.168.60.64:3000/api/logs/decrypt' \
  -o decrypted-logs.zip
```

检查 curl 退出码，只有为 0 才将输出当作解密结果；失败时输出文件可能保存了错误 JSON。调用方需要能访问服务所在内网，云端 AI 无法访问时应由用户在可访问的机器执行命令。

成功返回 `200`，响应体就是文件：单日志 `text/plain; charset=utf-8`，ZIP 为 `application/zip`。`Content-Disposition` 提供下载文件名，`X-Log-Count` 提供日志数量，响应禁止缓存。

失败返回非 2xx 和 JSON，例如：

```json
{
  "error": {
    "code": "DECRYPT_FAILED",
    "message": "日志包含无法解密的数据，请确认日志格式和完整性。",
    "file": "device-a/session.txt"
  }
}
```

`file` 为可选字段。常见状态：`400` 请求或 ZIP 格式错误，`413` 超限，`422` 无效日志/解密失败，`503` 忙碌或工具不可用，`408/504` 取消或超时。`503 BUSY` 带 `Retry-After: 10`；上传途中超时或断线可能直接关闭连接。

网页中的「让 AI 直接调用」会按当前访问地址生成说明，并支持 HTTP 内网页面上的复制操作。

### 部署与验证

部署时需一并更新源码、`public/`、依赖锁文件和 `bin/sud-log-parser-arm64`，运行 `npm ci` 后重启 Node 服务。确保二进制有执行权限：

```bash
chmod +x bin/sud-log-parser-arm64
# 可选：在 .env 指向另一份兼容工具
# SUD_LOG_PARSER_PATH=/absolute/path/to/sud-log-parser-arm64
npm start
```

若经过反向代理，需允许 100 MiB 的文件加 multipart 开销，并将读取超时设置为至少 360 秒。

```bash
# 接口回归（使用可控的模拟解密器，无需私有日志）
npm test

# 额外验证真实二进制：只读取指定日志前 64 KiB 中的前 20 行
SUD_LOG_TEST_FILE=/absolute/path/to/sample.txt npm test
```

真实测试比较单文件、双日志 ZIP 与命令行直接解密的结果，原始日志与解密内容不写入仓库。其余测试覆盖中文文件名、格式错误、无效日志、超时、上传限制、ZIP 路径校验和断线清理。

## ⚠️ 注意事项

- **网络环境**：公证过程需要与 Apple 服务器通信，请确保服务器网络畅通。
- **权限**：确保运行进程的用户有权限访问相关的钥匙串 (Keychain)。
- **文件夹说明**：
    - `uploads/`: 存放上传的原始文件（处理后可手动清理）。
    - `output/`: 存放签名/公证后的 ZIP 包。

## 📄 开源协议

MIT
