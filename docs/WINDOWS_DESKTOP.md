# Pi-Go Windows 桌面端安装与测试

适用于 Windows 10 / 11 x64。桌面端可以连接已有的远程 Host，也可以在本机运行 Host 和 Pi。

## 开始前

- 桌面界面需要 [Microsoft Edge WebView2 Evergreen Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。如需离线使用，先在 Windows 上安装该运行时。
- **仅连接远程 Host** 时，Windows 客户端无需 Node.js、npm 或 Pi。
- **在本机运行 Host** 时，直接点击安装 Host 或 Pi 即可。首次补齐依赖需要联网或提前准备离线包。桌面端会优先复用可用的 Node.js、npm、Git 和 Bash，无需管理员权限。
- 对已有配置做首次生产测试时，先备份用户目录下的 `.config\pi-go`、`.pi\agent` 和 `.pi-go\runtime`。它们可能包含密钥，勿放入共享工作区。使用单独的 Windows 测试账户可以隔离配置、已配对设备和运行时。
- 测试包未做 Windows 代码签名。请核对来源和 SHA-256，遵守本机的应用执行策略。

**免安装版** 请将 ZIP 完整解压到同一目录，保留 `pi-go-desktop.exe` 旁的 `WebView2Loader.dll`，再启动 EXE。直接在压缩包内双击可能导致加载失败。

**安装版** 可直接运行 `*-setup.exe`。安装程序会检查 WebView2，缺失时可能需要联网。安装版和免安装版共用同一用户的运行环境，请勿同时启动。

**升级桌面端后**，已安装的本机 Host 会保留。即便版本号相同，也请在「设置 → 本机 Host 与 Pi 内核」核对构建标识。需要使用随桌面端提供的 Host 时，等现有任务结束，停止 Host，选择「重新安装内置 Host」，确认显示「与内置包一致」后再启动。Relay 提供的构建可能与内置包不同，差异本身不代表版本较旧。

## 在本机运行

1. 首次打开桌面端时，点击「配置本机 Host 与 Pi」，也可以从「设置 → 本机 Host 与 Pi 内核」进入。新机器上显示「待配置」是正常的。
2. 点击「安装内置 Host」。桌面端会先检测、下载和校验缺少的依赖。内置 Host 随应用打包，无需发布或从公共 npm 下载 `@pi-go/host`。
3. 已检测到可用的 Pi 时可以继续。否则，携带完整离线包时点击「离线安装 Pi 内核 v1.12.0」，普通安装点击「一键安装 Pi 内核」。高级选项中的「安装指定版本」使用当前 npm 源，例如 `@earendil-works/pi-coding-agent@1.12.0`。托管安装会在临时目录运行 `pi --version`，核对包信息和指定版本。启动失败或版本不符时保留原安装。
4. 点击「启动本机 Host」，待状态变成运行中，再点击「直连本机」。全新配置下可将 Relay 地址和密钥都留空。直连使用 `127.0.0.1`，无需复制链接。
5. 点击「浏览主机目录」，选择一个独立测试项目，添加为工作区。可使用包含中文、空格、`&`、`%` 的目录。配置模型并发送一条无副作用的测试消息，例如「只回复连接成功，不要调用工具或修改文件」。使用真实模型可能产生费用。
6. 收到回复后再发送一条消息，确认连续对话正常。等待任务结束，再停止并重新启动 Host，检查是否恢复已配对设备、工作区和会话历史。退出桌面端会停止它启动的 Host 及其子进程。下次打开应用时，如果当前选中本机直连，点击「启动并重连」即可沿用已绑定的端口和设备身份。需要更改启动选项时，点击「管理本机 Host 与 Pi」。

**已有环境** 中，两项留空会沿用 Host 已保存的 Relay 配置和启动环境变量。直连本机仅决定当前客户端的连接路径。若要禁用同一 Relay 内的设备信任同步，可在启动前设置 `PI_GO_FLEET_DEVICE_SYNC=0`。若只想隔离本次实验，推荐使用单独账户。

### 确认 Host 使用的 Pi

「本机 Host 与 Pi 内核」管理桌面托管版。若曾通过「关于与更新」或 Relay 更新宿主机 Pi，Host 可能另有一份托管安装。直连本机后回到此页，若两者不同，可查看新会话使用的版本和路径，点击「管理宿主机 Pi 内核」进入对应的更新页。

默认命令为 `pi` 时，Host 按顺序查找宿主机托管版、桌面托管版、`PI_BIN` 和系统 PATH。手动设置的 `piCommand` 优先于这些选项。更新后可用新会话验证，已启动的会话进程可能仍在使用原版本。

在桌面端和「关于与更新」中，普通更新沿用检测到的 npm 包名。新安装默认使用 `@earendil-works/pi-coding-agent`。若现有版本来自 `@mariozechner/pi-coding-agent`，想改用新版包名，请展开高级选项并填写完整的包名和版本或标签。

### 自动配置和离线安装

在「设置 → 数据管理」可查看当前连接宿主机的存储用量。已创建 `%USERPROFILE%\.pi-go\runtime` 的机器会单列「桌面端 Host、Pi 与依赖」，包括托管安装和保留的下载包。连接远程 Host 时，显示的是远程机器的数据。统计按可读文件的字节数相加，排除目录中的符号链接和重复归类的子目录。文件系统的压缩、硬链接和簇大小可能使实际占用不同。

Host 和 Pi 可以按任意顺序安装。安装器会检查 Node.js 22.19.0 及以上、可用的 npm、Git 2.23 及以上和 Bash。缺少 Node.js 或 npm 时安装 Node.js 24.22.3 及其内置 npm，缺少 Git 或 Bash 时安装 Git for Windows 的 MinGit 2.56.1.2。工具保存在 `%USERPROFILE%\.pi-go\runtime\deps`，仅添加到桌面端启动的子进程环境。无需重启或修改系统 PATH，单独打开 PowerShell 时可能找不到这些命令。

如果已安装便携版 Git，即使 PATH 中只有 Git 的 `cmd` 目录，桌面端也会查找同一安装目录下的 `bin\bash.exe` 和 `usr\bin\bash.exe`。启动本机 Host 时会让 Pi 能找到可用的 Bash，避免误用 Windows 自带的 WSL 启动器。已在 Pi 中指定 `shellPath` 的用户仍以自己的设置为准。

安装器使用 Windows 自带的 `curl.exe` 通过 HTTPS 下载依赖。网络受限时，在另一台设备下载下表中的原始文件并放入 `%USERPROFILE%\.pi-go\runtime\downloads`（可自行创建），或放在桌面端 EXE 旁的 `dependencies` 子目录。保留原文件名，无需解压。下表适用于本版本 x64 桌面端，其他架构或版本请查看对应构建的 [依赖清单和 SHA-256](../desktop/src-tauri/src/dependencies/packages.json)。

| 依赖 | Windows x64 原始文件 |
| --- | --- |
| Node.js 和 npm | [node-v24.22.3-win-x64.zip](https://nodejs.org/dist/v24.22.3/node-v24.22.3-win-x64.zip) |
| Git 和 Bash | [MinGit-2.56.1.2-64-bit.zip](https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-2.56.1.2-64-bit.zip) |
| 已启用 Pi 的 `grep` 工具 | [ripgrep-16.0.0-x86_64-pc-windows-msvc.zip](https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-x86_64-pc-windows-msvc.zip) |
| 已启用 Pi 的 `find` 工具 | [fd-v10.5.2-x86_64-pc-windows-msvc.zip](https://github.com/sharkdp/fd/releases/download/v10.5.2/fd-v10.5.2-x86_64-pc-windows-msvc.zip) |

内容搜索 `grep` 和文件搜索 `find` 默认关闭。安装器根据当前 Pi 用户目录中 `settings.json` 的 `defaultTools` 判断是否需要 `rg` 或 `fd`。如果 Pi 用户目录的 `bin` 中已有同名程序，Pi 会优先使用它。无法启动时请检查提示中的路径，桌面端会保留该文件。

如果安装后才需要搜索，请直连此桌面端启动的本机 Host，在「Pi 配置」开启对应工具并保存。桌面端会自动补齐所需的搜索程序，不重启 Host。启用「离线启动模式」后，这一步只使用本机命令或离线包。缺少文件时，补回文件后可在原页点击「补齐搜索工具」。

远程 Host 的保存操作和其他设备推送的配置不会触发本机下载。若直接编辑了 Pi 设置文件，可在「本机 Host 与 Pi 内核」依次点击「重新检测」和「补齐依赖」。

无论来源，安装器都会核对 SHA-256 并在临时目录验证工具能否启动，成功后才替换对应工具。失败时可在「最近一次安装/更新输出」查看原因，修复网络或替换损坏的离线包后重试。已就绪的工具会继续复用。

#### 包含 Pi 的完整离线包

完整离线包包含上表的原始文件和 `pi-1.12.0` 目录。解压后保留 EXE 旁的 `dependencies` 目录。如果使用安装版，也可将该目录中的内容复制到 `%USERPROFILE%\.pi-go\runtime\downloads`，然后重新打开「本机 Host 与 Pi 内核」。离线包不包含 WebView2 或模型服务。

安装器逐个文件查找，先检查用户目录里的 `downloads`，再检查 EXE 旁的 `dependencies`。如果某份文件不完整或校验失败，会尝试另一个位置的副本，原文件保持不变。两个目录里的文件可以互补。离线安装找不到通过校验的必需文件时，请根据安装输出中的路径补齐后重试。

初次安装会优先显示检测到的离线版本。此入口仅安装托管版，逐个按应用内置清单核对 npm 原始压缩包的 SHA-512，再使用临时缓存执行 `npm ci --offline --ignore-scripts`。缺件或校验失败时会停止，修复离线包后即可重试。已安装同版本或更早版本时也可以从高级选项启动离线安装。要在线更新，点击「检查」或手动指定包和版本。全局安装、自定义包和其他 Pi 版本使用当前 npm 源。

需要自行准备离线包时，在有网络、Node.js、pnpm 和 curl 的机器上，从仓库根目录运行以下命令。

```powershell
pnpm --filter @pi-go/desktop prepare:offline --target windows-x86_64
```

复制生成的 `desktop/build/dependencies` 目录即可。添加 `--pi-only` 只准备 Pi 自身的压缩包。准备工具会复用通过校验的现有文件，发现不匹配的文件时会停止。移走对应的损坏文件后可重新运行命令。整个流程无需发布 npm 包。

#### 失败与重试

如果原有 Host 的文件仍在，但 Node.js 已被移除，设置页会保留已安装的版本、构建号和路径。点击「补齐依赖」恢复运行环境后即可启动，无需重新安装 Host。

托管安装会把 Host 或 Pi 写入独立的本地 npm 项目并创建命令入口。即使个人 npm 默认设置了全局安装、工作区模式、关闭命令入口、试运行或仅生成锁文件，托管安装也会实际安装到临时目录。在线安装仍采用你的镜像源和代理。Pi-Go 不会改写 `.npmrc`。

若 Git 或 Bash 配置失败，基础聊天仍可使用，改动面板、分支切换或 Bash 工具可能受限。已有 Node.js 22 及以上、缺少 npm 且无法下载依赖时，仍可安装内置 Host。恢复网络或放好离线包后，点击「本机运行环境」下的「补齐依赖」即可单独重试。已就绪的工具、Host 和 Pi 均会保留。

如果下载停滞，可在「本机运行环境」点击「取消安装」。等待环境重新检测完毕后即可重试。此前已配置好的依赖会保留，尚未替换的 Host 和 Pi 会继续使用原版本。已经开始的目录替换会执行完毕。高级选项中的 npm 全局安装会直接修改全局目录，因此不提供取消按钮。

选择全局安装时，「最近一次安装/更新输出」会列出 npm 全局目录下的 Pi 版本和命令路径。上方「本机 Pi 内核」仍显示桌面端实际选用的版本。如果已有托管版，它会继续优先使用。要更新托管版，请关闭全局安装选项。

托管安装中途退出后，再次进入「本机 Host 与 Pi 内核」会检查上次安装，清理本版本留下的未完成下载。如果替换时旧版已移走、新版尚未放好，会先恢复旧版。其他窗口正在安装时，请等它结束再重试。

## 桌面验收清单

建议在独立测试工作区使用无敏感内容的样本。连接真实模型时，工具读取的文件内容和图片可能发往供应商。

| 操作 | 应看到的结果 |
| --- | --- |
| 用中文输入法选词并按回车，完成输入后再发送 | 选词时不误发，连续回车不会中断刚开始的回复。 |
| 点击回形针选择一个 TXT，再把 ZIP 拖入输入框，最后粘贴一张 PNG 截图 | 出现三项附件，均可移除。切换工作区后不会把这份草稿带到其他工作区。 |
| 用支持图片的模型读取 TXT 并描述截图 | 普通文件通过宿主机路径读取，图片作为图片输入。ZIP 等文件能否解析取决于本机工具。 |
| 打开「设置 → 使用统计」，点击模型图例，再切换 Token、费用和调用 | 当前宿主机的用量会单独显示，所选模型保持不变。一次提问可能触发多次模型调用。费用以 Pi 记录的美元估值为准，实际扣费请核对供应商账单。 |
| 同时打开两台客户端，回复过程中断开一台的网络再恢复 | 等待自动重连，确认补齐回复并且没有重复的用户消息。若显示结果待确认，先检查历史和工作区再重试。 |
| 打开「对话详情 → 改动」，在有大量变更的测试仓库跳页并展开文件 | 每页最多 60 个文件，展开时读取单个差异。只有一个改动时自动展开。点击「统计本页行数」后显示当前页的增删行数。 |
| 展开一个差异较长的文件，输入页码并按回车 | 每页最多 180 行、32,000 个 UTF-16 码元。超长单行可能分到多页。「复制本页」只复制当前片段。 |
| 暂存文件后继续编辑，在「改动」中展开标有「部分暂存」的文件 | 默认显示相对最近一次提交的合计差异。切换「已暂存」或「未暂存」时才读取对应差异，即使两次改动互相抵消也可分别查看。列表行数仍按合计差异统计。 |
| 在「对话详情 → 文件」进入大型目录，跳页、筛选并刷新 | 每页最多 120 项。Host 在 45 秒内复用未变化的目录索引，最多保留 4 份，合计上限 12 MiB。文件大小等信息按当前页重新读取。手动刷新会重新扫描目录。 |
| 在「选择工作区目录」中浏览含有大量子目录的文件夹 | 每页最多显示 60 个子文件夹。可以按名称跨页筛选、刷新或输入完整路径。旧版 Host 返回全部子文件夹时，客户端会在本地分页。 |
| 打开「对话详情 → 分支」，搜索分支名或最近一次提交的标题 | 本地分支、远程跟踪分支独立分页，每页最多 30 个。展开远程列表或搜索时才获取远程分支的明细。搜索使用本机 Git 已知的引用，不会连接远程仓库。 |
| 回复完成后退出应用并再次打开 | 本机 Host 停止，重启 Host 后恢复历史。尚未发送的草稿只在当前页面保留。 |

首次打开改动页时，Git 仍需扫描工作区来确定文件总数。多个客户端同时查看同一工作区时，即使页码或筛选条件不同，也能共享正在生成的索引。Host 最多缓存 4 份文件名与状态列表，索引数据合计上限为 24 MiB，每份保留 90 秒。列表超过一页时，可以输入文件名或相对路径跨页筛选，重命名前的路径也能匹配。每页共用相同的路径前缀以减少索引占用。超出缓存容量时仍可分页和跨页筛选，翻页需要重新扫描。此时输入筛选词后请按回车或点击「筛选」，避免输入过程中反复扫描。

单文件的多页差异保留 90 秒，最多保留 4 份，缓存预算为 3 MiB。翻页时读取同一份预览。要查看刚保存的修改，可以收起后重新展开，或刷新改动列表。预览过期时，当前页仍可阅读，点「重新读取」从最新内容的第一页开始。Git 差异输出最多读取 160 KiB，未跟踪文件最多读取 128 KiB，超出时界面会提示。

分支页单独缓存最多 4 份索引，索引数据合计上限为 12 MiB，每份保留 90 秒。分支列表过大时，翻页和筛选会重新读取引用。旧版 Host 最多返回 40 个远程分支。

切换成功后，面板先显示新的当前分支，再刷新列表。如果刷新失败，点「刷新分支」即可重新读取，无需再切换一次。

外部工具修改文件或分支后，可点右上角的刷新按钮更新列表。面板打开时，Pi 完成回复也会触发刷新。使用远程 Host 时请同步更新 Host 和客户端。

单个附件上限 20 MiB，一条消息最多 8 个、总计 40 MiB，其中图片合计最多 12 MiB。支持任意扩展名的普通文件。上传内容存放在 Host 配置目录的 `attachments` 下，默认是 `%USERPROFILE%\.config\pi-go\attachments`。临时上传闲置 30 分钟后过期，已提交文件从首次上传起保留 7 天。Pi 的会话记录可能另存图片和工具输出。重用旧附件前会验证原件是否仍有效。

## 设置和界面偏好

设置首页按「主机与连接」「模型与对话」「界面与交互」「工作区与数据」分组。右上角可搜索「测试连接」「Token」「Git」等关键词。字号、动效和运行中发消息的方式可以直接选择。它们和主题、配色、步骤折叠偏好保存在当前设备，清空应用数据后会恢复默认值。

进入需要保存的页面后，可用右上角按钮或 Ctrl+S 保存。按 Esc 返回，未保存的改动会先提示确认。

## 更新桌面端

在「设置 → 关于与更新」查看构建号、更新包大小和下载服务器。Windows 默认使用 WebView2 的网络连接下载清单和安装包。下载和校验完成后再点「安装并重启」。使用 Pi-Go 的 NSIS 安装包时会进入安装流程，原有免安装目录不会被覆盖。

遇到旧版的 `exit code: 28` 表示安装包下载超时。首次升级可手动安装新版桌面端。新版会自动重试两次，仍未完成时可点「重试下载」。保持应用打开，支持续传的 Relay 可从上次写入的位置继续。重启应用或更新包变更后需重新下载。

HTTP 404 表示下载地址没有对应的安装包，请检查反向代理路径和 Relay 发布目录。SHA-256 校验失败时不要启动安装包，请核对清单、实际文件和代理缓存。只有清单、大小和校验值匹配的文件才能安装。

## 让 Pi 读取另一个会话

在左侧会话菜单里点「复制会话 ID」，或在右侧「概览」里点会话 ID 旁的「复制」。到同一宿主机的另一个会话里粘贴并发送。只发 ID 就可以，也可以附上想接着做的事。

请先更新 Host，并启用 Pi 的扩展和读取工具。支持工具调用的模型可以按 ID 查找会话，读取的用户和助手正文会进入当前对话的模型上下文。

右侧「概览」的自定义按钮可以添加、移除或重排组件。拖动手柄或选中手柄后按 ↑ 和 ↓ 即可排序，布局保存在当前设备上。

## 通过自托管 Relay 连接

1. 在目标 Host 所在机器上确认它已注册到预期的 Relay。若要注册当前 Windows 机器，先停止本机 Host，在高级选项同时填入完整的 Relay 地址和对应的 `RELAY_SECRET`，再启动。更换地址需要重新提供密钥。启动成功只代表本地服务就绪，请另行核对 `relayConnected`。
2. 在目标 Host 上运行 `pi-go pair` 获取一次性配对链接。若使用桌面端内置 Host，可以在该 Windows 账户的 PowerShell 中执行下方命令。
3. 在客户端选择「通过链接连接宿主机」，或打开「设置 → 自托管 Relay → 链接直连」。粘贴包含 `#pair=` 和后面全部内容的链接，核对目标后点击「连接」或回车。链接自带中继地址、路径和宿主机身份，客户端无需注册密钥。
4. 关闭再打开客户端，确认能恢复绑定。用另一台客户端测试消息同步和撤销授权时，请确认允许配对的设备范围。

```powershell
$runtime = "$env:USERPROFILE\.pi-go\runtime"
$node = if (Test-Path "$runtime\deps\node\node.exe") { "$runtime\deps\node\node.exe" } else { "node.exe" }
& $node "$runtime\host\packages\host\dist\cli.js" pair --ttl 90
```

在「设置 → 自托管 Relay」中修改默认地址后，可以先点「测试连接」。测试会验证指定地址的中继握手，支持反向代理的路径前缀，不会绑定主机或替换当前连接。要更换某台已绑定主机的地址，请展开该主机的连接地址，确认后点「连接并保存」。

链接只提供给要绑定的设备。若使用自定义配置路径或监听端口，PowerShell 会话应与目标 Host 使用相同的 `PIGO_CONFIG_DIR` 和 `PI_GO_LISTEN_PORT`。

Host 安装源与运行时注册地址单独设置。只有打开「从自托管 Relay 安装 Host」才会请求指定源。未发布清单（HTTP 404）时使用内置包，下载或校验失败时保留原安装。仅信任自己管理的更新源。曾经通过 Relay 更新过的 Host 可能优先运行已激活的版本，可用上述 CLI 的 `update status` 查看。

## 快速排查

默认端口是 7788。若高级选项指定了其他端口，请相应替换下方端口号。

```powershell
# 仅在临时 PowerShell 窗口中使用桌面端的托管工具
$deps = "$env:USERPROFILE\.pi-go\runtime\deps"
$env:Path = "$deps\node;$deps\git\cmd;$deps\git\usr\bin;$env:Path"
node.exe --version
npm.cmd --version
git.exe --version
Get-NetTCPConnection -LocalPort 7788 -State Listen -ErrorAction SilentlyContinue
Invoke-RestMethod 'http://127.0.0.1:7788/healthz' | Select-Object ok, relayConnected, trustedDevices, workspaces
```

| 现象 | 检查项 |
| --- | --- |
| 窗口无法启动或空白 | 确认 WebView2 正常，免安装包中的 DLL 与 EXE 保持同目录且来自同一版本。 |
| 启动提示端口占用 | 确认已有服务的归属，或在高级选项更换监听端口。 |
| 启动提示某个 JSON 文件格式异常或不可读 | 在 `%USERPROFILE%\.config\pi-go` 或自定义 `PIGO_CONFIG_DIR` 中找到该文件。先备份原件，检查权限与磁盘状态，必要时从自己的备份恢复。不要清空配置或设备记录。修复后可直接重新启动，错误提示会随重试清除。 |
| 本地已启动但无法远程配对 | 直连时 `relayConnected` 可为 `false`。走 Relay 时应为 `true`，检查目标地址、证书、注册密钥和代理的 WebSocket 转发。 |
| 配对提示 `HOST_ID_MISMATCH` | 检查端口对应的进程、当前 Windows 账户和配置目录。不要覆盖已有的身份文件。 |
| 没有统计或附件入口不可用 | 核对当前选中的 Host 和版本。检查是否已安装新版内置 Host、是否存在优先启动的旧版更新。 |
| 图片发送失败 | 检查「禁止向模型发送图片」和当前模型的图片能力。仅上传普通文件不需要视觉模型。 |
| 能配对但不能发消息 | 核对 Pi 版本、工作区权限和模型配置。托管 Pi 无需在全局 PATH 中出现。 |
| 中文用户目录下 Pi 报 `No bash shell found` | 桌面端会尝试使用 Windows 短路径解决命令查找时的编码问题。若系统不提供可用短路径，可将 Pi 的 `shellPath` 设为实际的 Bash 绝对路径，例如 `C:/Users/用户名/.pi-go/runtime/deps/git/usr/bin/bash.exe`。已有的自定义 Shell 设置优先。 |
| 升级后本机直连不可用 | 先核对 Host 正在使用的版本和更新记录。旧 Host 可能还不支持桌面直连。 |

## 从源码构建

Windows 本机构建需要当前稳定版 Rust 的 MSVC 工具链、Visual Studio 的 C++ 桌面开发组件、Windows SDK、WebView2、Node.js 和 pnpm 10。以下命令在仓库根目录运行。

```powershell
pnpm install --frozen-lockfile
pnpm --filter @pi-go/desktop tauri:build --bundles nsis
```

Windows 原生安装包输出在 `desktop/src-tauri/target/release/bundle/nsis/`。在配置了 Rust `x86_64-pc-windows-gnullvm` 目标、LLVM-MinGW、Cargo 链接器和 NSIS 3 的 Linux 主机上，可运行 `pnpm --filter @pi-go/desktop tauri:build:windows-gnu`，该命令额外打包交叉编译所需的 WebView2 加载器。

```sh
pnpm build
pnpm typecheck
pnpm test
node --import tsx scripts/check-desktop.mjs
```

上述联调脚本使用本机临时 Relay 和 Host，无需生产凭据。如果已安装 Pi，可在 PowerShell 中额外验证真实会话启动。检查只读取新会话状态，不会请求模型生成。

```powershell
$env:REQUIRE_REAL_PI = "1"
node --import tsx scripts/check-desktop.mjs
```

已安装 Chromium、Chrome 或 Edge 时，可使用 `pnpm check:web` 单独测试网页。在非默认路径安装时设置 `PI_GO_CHROMIUM`。下面两项使用已安装的 Pi 与临时本地模型服务，后者还需要浏览器。可用 `PI_BIN` 指定 Pi 可执行文件。

```powershell
pnpm check:attachments
pnpm check:attachments --large
pnpm check:live-chat
```

运行 Rust 集成测试前，先运行 `pnpm --filter @pi-go/desktop run prepare:build`，再在 `desktop/src-tauri` 下运行 `cargo test --locked --features bundled-host`。测试需要可用的 Node.js、npm 和 curl。

准备好 Node.js 和 MinGit 的原始依赖包后，可额外运行第一项隔离安装测试。第二项测试需要 ripgrep 和 fd 的原始包。测试使用临时目录，覆盖 Git 包损坏、重试、工具复用和含特殊字符的路径。

```powershell
$env:PI_GO_DEPENDENCY_ARCHIVES = "$env:USERPROFILE\.pi-go\runtime\downloads"
cargo test --locked --features bundled-host bootstrap_and_reuse -- --ignored
cargo test --locked --features bundled-host provision_and_reuse_search_tools -- --ignored
```
