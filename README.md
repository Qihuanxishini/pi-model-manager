# pi-model-manager

[English](./README.en.md) · 简体中文

[![Pi](https://img.shields.io/badge/Pi-%3E%3D1.12.0%20%3C2-6f42c1)](https://github.com/earendil-works/pi)
[![License](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](./LICENSE)
[![npm](https://img.shields.io/npm/v/pi-model-manager?color=2f81f7)](https://www.npmjs.com/package/pi-model-manager)

一个面向 [Pi](https://github.com/earendil-works/pi) 的 TUI 模型与接入管理扩展。它以 Pi 原生 `models.json` 为模型配置的唯一权威来源，并提供接入/模型编辑、请求头身份、代理和协议兼容配置。

> 本扩展要求 Pi `>=1.12.0 <2`，Node.js `22.x >=22.21.0` 或 `>=24.5.0`。Windows 配置锁需要 PowerShell 7（`pwsh`）。代理不支持 Bun。

## 操作窗口

`/model-manager` 使用居中浮层，浏览、字段输入、选择和确认都在同一个窗口内完成。

| 区域 | 内容 |
| --- | --- |
| 顶部 | 当前页面路径与未保存标记 |
| 全宽列表 | 接入、模型或配置字段；始终只有一个操作列表 |
| 底部 | 当前项详情或操作结果，以及本页快捷键 |

窗口最多 128 列、32 行。首页短列表按内容收拢，长列表按可用高度滚动。表格展示接入 ID、名称、协议、模型数、认证和代理；名称与 ID 相同时显示 `—`。宽屏把 Base URL 放在表格里，底部显示请求头配置和认证头；窄屏把地址移到底部，逐步收起次要列和快捷键提示。按 `?` 查看完整详情和可用快捷键，未显示的快捷键仍可用。

矮屏会压缩详情。调整终端大小保留草稿和搜索，不重新拉取模型。配色跟随 Pi 主题：整行背景标出当前项，标题、选中项及快捷键加粗，未保存、成功和错误分别使用语义色。实际字号由终端设置控制。

接入设置分为「基础连接」「认证与请求头」和「代理设置」。OpenAI Chat 的「协议兼容」在「基础连接」中，Responses 另有「自动会话交接」分组。

左右键调整枚举、开关和数值预设；文本通过原生 Input 在原行编辑，请求头 JSON 使用同窗原生多行 Editor。新建接入时，Base URL 按 `Enter` 后从空白输入开始；编辑已保存接入时保留原地址。取消输入不改动草稿。API key 默认脱敏，在该行按 `←` / `→` 切换显示／隐藏，离开编辑页后重新隐藏；显示的是保存的配置值，不解析环境变量或执行命令。`Enter` 输入新值替换，留空保留；清除密钥使用独立字段操作。代理地址编辑从空白开始，留空保留，不回显已保存的代理凭据。

保存后留在当前字段。落盘成功但 registry 或 runtime 刷新失败时，明确提示已保存及刷新警告，草稿仍转为已保存状态，可继续编辑或执行 `/reload` 重试激活。离开编辑页直接放弃上次保存后的修改，不弹确认，也不自动保存。接入独立保存，不要求先配置模型；拉取失败、返回空列表或删除最后一个模型，都不会删除已保存的接入。

## 功能

- 在 `/model-manager` TUI 中新增、编辑和删除接入与模型。
- 界面默认使用简体中文；可在主面板按 `L` 切换为 English，语言选择会持久保存。
- 原生支持 `openai-completions`、`openai-responses`、`anthropic-messages` 和 `google-generative-ai`。
- 为 OpenAI Chat 接入提供标准 Pi 默认行为与 `system` role 兼容模式。
- 从兼容接入点拉取模型 ID，也可手动填写模型。
- 配置上下文窗口、最大输出、图片输入和 Thinking。
- 支持 Anthropic Adaptive Thinking 与 Legacy Thinking。
- 所有协议统一开放 `minimal / low / medium / high / xhigh / max`，按用户选择的同名档位发送（协议需要时调整大小写）；不按模型 ID 或已有 `thinkingLevelMap` 限制，是否支持由接入点判断。
- 为 OpenAI Responses 模型选择标准、Fast（`priority`）或 Ultrafast（`ultrafast`）速度档位。
- 为 OpenAI Responses 接入按固定次数或随机区间自动交接未完成的任务，由当前模型在新 Pi 会话中继续。
- 为每个接入单独配置直连或 HTTP(S) 代理。
- 提供自动推荐、禁用、Claude Code、Codex、Antigravity CLI 和自定义请求头模式。
- API key 支持字面值、`$ENV_VAR` / `${ENV_VAR}` 和 Pi 的 `!command` 引用。
- 使用跨进程锁与可恢复双文件事务持久化配置，并在保存后重新注册受管理的 Provider。

## 安装

### 从 GitHub 安装（当前推荐）

```bash
pi install git:github.com/Qihuanxishini/pi-model-manager
```

也可以先临时试用，不写入 Pi 的包配置：

```bash
pi -e git:github.com/Qihuanxishini/pi-model-manager
```

更新 Git 安装的扩展：

```bash
pi update --extensions
```

### 从 npm 安装

`pi-model-manager` 已发布为公开 npm 包：

```bash
pi install npm:pi-model-manager
```

## 快速开始

1. 启动 Pi TUI。
2. 执行：

   ```text
   /model-manager
   ```

3. 使用方向键和当前页面的快捷键操作：

   | 按键 | 操作 |
   | --- | --- |
   | `↑` / `↓` | 选择接入、模型、字段或选项 |
   | `←` / `→` | 调整枚举、开关或数值预设；API key 行切换显隐；输入时只移动光标 |
   | `Tab` | 搜索中切换输入／列表；请求头行编辑中切换名称／值 |
   | `Enter` | 进入或编辑；完成编辑／选择只更新草稿，不保存；添加请求头时先从名称进入值，再完成该行 |
   | `Ctrl+S` | 连同正在输入的内容或当前选项，校验并保存整个对象，留在编辑页 |
   | `Ctrl+Enter` | 完成多行 JSON 编辑，写入对象草稿 |
   | `/` | 进入当前列表的搜索输入 |
   | `PgUp` / `PgDn` | 按可见行翻页；长确认信息中滚动说明 |
   | `?` | 查看完整字段说明或结果信息 |
   | `Esc` | 逐层取消编辑／选择、清空搜索；编辑页直接放弃未保存修改并返回，主列表中退出 |
   | `N` / `E` / `D` / `H` / `L` | 接入列表：新建接入／编辑接入／删除接入／请求头库／选择语言 |
   | `A` / `E` / `D` | 模型列表：添加模型／编辑接入／删除模型 |
   | `N` / `D` | 请求头列表：新建／删除自定义配置；内置配置按 `Enter` 查看 |
   | `C` | 内置请求头详情：复制为自定义配置 |
   | `A` / `D` / `T` / `J` | 请求头编辑：添加字段／删除当前字段／套用模板／批量 JSON |

   字母快捷键不区分大小写，输入文本或搜索时仅作为普通字符。`Home` / `End` 跳到列表首尾，输入时仍移动光标。保存过的接入表单也可按 `A` 添加模型。

4. 新建接入时填写连接配置，按 `Ctrl+S` 保存。随后按 `A` 添加模型，会自动拉取并打开接入点模型列表；按 `Esc` 可取消拉取或退出选择，回到表单手填 ID，也可以返回后稍后再添加。

编辑接入、模型和请求头配置时，只有 `Ctrl+S` 才保存；输入框、多行 JSON、字段选项、接入点模型列表和模板选择中均可直接使用。`Enter` 只将输入或选择放入草稿。离开编辑页（包括跳到添加模型）会直接放弃上次保存后的修改，不弹确认，也不自动保存；未保存的新对象不会创建。字段输入中按 `Esc` 只取消当前字段，再按一次才离开编辑页。

未完成的字段输入也会显示“未保存”。接入级变更的影响范围在页内提示，保存不再二次确认；保存成功显示“已保存”，失败保留输入并显示错误。已落盘但后续同步有警告时，会明确显示已保存及警告，完整信息可按 `?` 查看。删除已保存的接入、模型或请求头配置仍需单独确认，`Ctrl+S` 不会确认删除；语言选择仍立即生效。

保存会更新并启用模型，但不会强制切换当前会话正在使用的模型。

## 配置模型

### 接入配置

每个接入可以配置：

- API 协议与 Base URL
- API key 与认证头行为
- 请求头身份
- 接入级 HTTP(S) 代理
- 零个或多个模型

按 `A` 添加模型时自动拉取；编辑已有模型时不自动请求，仍可选择“接入点模型列表”主动拉取。发现流程设置 10 秒超时并支持 `Esc` 取消；但 Pi 当前同步执行 `!command` 认证／请求头命令，执行期间超时与取消可能延迟生效，因此不保证包含命令执行在内的总耗时上限。列表与聊天使用同一 API 根地址和配置的认证信息，错误会区分认证失败、接口不存在、限流和接入点异常。失败、空结果或取消后留在添加表单，仍可手动输入模型 ID；不会自动重试。

Base URL 表示 API 根地址，再追加协议端点。例如 Anthropic 的 `https://gw.example.com/xxx` 请求 `/xxx/messages`，模型列表请求 `/xxx/models`。在接入编辑器中输入地址或切换协议时，只填域名会按协议补 `/v1`（OpenAI / Anthropic）或 `/v1beta`（Gemini，包括自定义中转域名）。Gemini 会将末尾完整路径段 `/v1` 转为 `/v1beta`；从 Gemini 切回 OpenAI / Anthropic 时，末尾 `/v1beta` 转为 `/v1`。域名、端口和路径前缀保留，其他显式路径（如 `/custom`、`/v1alpha`、`/v2`）不改写。

转换后的地址会立即显示在表单中，保存后统一用于聊天和模型列表。此版本转换只发生在上述配置操作中，不自动迁移未编辑的存量地址，也不改写模型级独立地址或未接管的原生接入。Base URL 不支持查询参数（`?`）、片段（`#`）或内嵌认证；SDK 正常生成的请求参数不受影响。

Anthropic 标准端点在写入 `models.json` 时转换为 Pi 原生 SDK 所需形式，因此未加载扩展时也能使用；自定义版本路径通过 `state.json` 私有标记衔接，依赖扩展的发送适配。代理开关只改变传输路线，最终端点、业务请求头和 payload 保持一致；代理失败会报错。

代理出站使用 Node 的请求级 ProxyAgent。每次聊天和每次模型发现各自拥有独立的代理操作作用域；模型发现的分页和同一次操作内的顺序重试可复用连接，取消一个操作不会影响同一接入上的其它操作。操作结束或取消时会销毁该作用域的 Agent 并中止 CONNECT／接入点 TLS 建连；会话关闭还会回收所有仍在途的代理作用域。

### Responses 自动会话交接

在 `/model-manager` → 编辑接入 → 自动会话交接 → 交接模式中，按 `← / →` 选择固定次数（默认 80）或随机次数（默认 75～90），按 `Enter` 编辑，`Ctrl+S` 保存。仅用于受管的 `openai-responses` 接入，默认关闭。次数为 1～999999 的整数，随机区间包含两端。**更改默认值不会覆盖已保存的次数。** 已启用旧版会话 ID 轮换的接入沿用原次数，改为自动新建会话并发送交接摘要。

- 在有交互界面的主会话中，按每个接入实际发出的 HTTP 请求计数，含已发送后失败、取消和内部重试的请求，不含后台调用和子代理。交接阈值看普通请求数；累计用量另含摘要请求。每个会话首次请求时确定该接入的目标，重启或 `/reload` 后保留进度。
- **任务还在执行**：等本轮工具结束，在下一次请求中请模型提交摘要。交接成功后直接在新会话继续。阈值是触发点，不是硬上限。
- **已答完或等你确认**：在本轮收尾时单独请求一次摘要，保留当前界面，等你提交下一条普通文本才切换，不主动续答。等待期间有新工具结果或子代理回信时，切换前最多重做一次摘要；若仍有变化则放回暂存文本。就绪状态只在内存中保留，切换模型、档位、分支、重启或 `/reload` 后失效。
- **网关请求上限**可选，留空关闭，须大于固定阈值或随机区间上限。例如设为 100，累计用到 95 次时会警告，在本轮工具结束后优先准备摘要。专用摘要轮只允许调用 `session_handoff`；无法安全交接时暂停自动继续，保留原会话。用满 100 次后不再向该接入发送计入上限的请求（含重试）。这是本地计数，不是网关返回的余额。
- 连续交接时，提示词要求模型根据用户更正更新旧摘要，保留有效约束、决策依据和验证结果，区分未完成工作与已放弃的方案。摘要本身不提供新授权。
- 成功时由 Pi 新建会话，恢复原模型和推理档位，把标明来源的摘要作为首条消息自动发送。旧对话和工具记录不重放，可用 `/resume` 回看。默认会话头和 `prompt_cache_key`（若发送）随新会话变化；显式请求头和其他插件的覆盖或删除仍优先。
- 终端在输入框上方显示进度和暂存条数。交接时可继续打字；按 `Enter` 提交的普通文本按顺序合并，在新会话首轮随摘要一起送达。没发送的草稿留在输入框。摘要默认折叠，按 `Ctrl+O` 展开（跟随 Pi 的工具展开键）。
- 按 `Esc` 取消交接。切换被否决或专用摘要失败时，暂存文本放回原输入框，不自动发送；若 Pi 已开始替换会话，则停止自动续接，将暂存文本放回新输入框。暂存仅在内存中，不含图片和命令。
- 对已观察到的手动 `!`、`!!` 命令，等待 Pi 记录执行结果后才切换；两分钟内无法确认则放弃本次交接，后续仍等命令结束。进入切换检查后新输入的命令留在输入框，交接后需自行执行。
- 使用 `pi-subagents` 时，普通异步任务由它在同一进程内接管；活跃的工作流、脱离的前台任务或无法确认的状态会暂缓交接。切换提示由 `pi-subagents` 控制。若需无人值守，可在它的 `~/.pi/agent/extensions/subagent/config.json` 中设置 `"sessionSwitch": { "promptTimeoutMs": 3000, "timeoutAnswer": "take" }`，手动切换也会受此设置影响。
- `pi-subagents` 接管选择框中，有文字时 `Enter` 暂存消息；空输入时 `Enter` 确认当前选项（默认留在原会话），上下键仍可选项。

| 命令 | 作用 |
| --- | --- |
| `/model-manager-session-rotation` | 查看分支交接次数、当前接入的请求进度和就绪状态。随机目标未抽取时显示范围；设置上限后单列网关累计用量。终端浮窗 5 秒后关闭，按 Esc 或 Enter 可提前关闭。 |
| `/model-manager-session-rotation-clean` | 确认后清理其他会话中 30 天未更新的交接记录。 |
| `/model-manager-session-rotation-clean all` | 确认后清理所有会话的交接记录，包括当前会话。 |

每次新会话收到交接摘要，当前分支的交接次数加一。计数随摘要保存在本地，不发给模型。手动分支继承已有摘要，不额外加一；遇到没有计数的旧摘要时显示「至少 N 次」。

交互式主会话打开时，自动清理其他会话中超过 **3 天**未更新的请求计数。长会话在上次检查满 24 小时后的下一轮再检查。自动和手动清理都跳过正在请求的记录，不删除聊天、交接次数或配置。只改网关上限不重置进度。清理或变更阈值、模式后，下次主请求重新计数，不改变当前会话 ID，也不重置网关额度。

### Chat 协议兼容

当 API 协议为 `openai-completions`（OpenAI Chat）时，接入编辑器会显示「协议兼容」。用 `←` / `→` 切换，或按 `Enter` 查看完整说明；该设置作用于接入内的所有模型。

| 模式 | 保存行为 | 使用场景 |
| --- | --- | --- |
| 标准 · Pi 默认 | 移除 `compat.supportsDeveloperRole` 覆写，保留 Pi 对端点的默认兼容判断 | 常规 Chat 接入 |
| 兼容 · system | 写入 `compat.supportsDeveloperRole: false`；reasoning 模型的系统提示词使用 `system` role | 中转不能正确处理 `developer` role，导致系统提示词或人设失效 |

优先使用「标准 · Pi 默认」。只有确认接入需要 `system` role 时才选择「兼容 · system」；切换回标准会恢复 Pi 的默认判断。

### 模型能力

模型编辑器支持：

- 显示名称
- 图片输入（仅文本或文本 + 图片）
- Thinking 开关
- Anthropic Adaptive/Legacy Thinking 协议
- OpenAI Responses 标准 / Fast / Ultrafast 速度档位
- Context window 与最大输出 token

数值支持十进制 `K` / `M`；沿用小于 1000 的无单位输入按 K 解释的简写约定。已有小于 1000 的值会以明确单位回填（如 `512` → `0.512K`），直接确认不会改变原值。

#### Responses 速度档位

当接入已由插件接管且 API 协议为 `openai-responses` 时，模型编辑器会显示 **Fast mode**。未接管时隐藏该项并提示先保存接入配置。用 `←` / `→` 循环切换三档，或按 `Enter` 查看完整说明；模型列表也会显示所选档位。英文界面对应 Standard / Fast / Ultrafast。

| 档位 | 请求行为 |
| --- | --- |
| 标准 | 默认选项；不主动注入 `service_tier`，沿用接入点默认策略 |
| Fast | 注入 `service_tier: "priority"` |
| Ultrafast | 注入 `service_tier: "ultrafast"` |

请求中已有显式 `service_tier` 时，扩展不会覆盖。标准档不等于强制发送 `service_tier: "default"`；切换回标准也不会删除调用方显式设置的值。已有 Fast 配置继续保留为 `priority`。

Fast 和 Ultrafast 需要接入点、账号及模型支持，可能产生额外费用。扩展只负责请求参数注入，不检测接入点最终执行或计费的档位；请以接入点响应及账单为准。

## 请求头模式

当前 Pi 的扩展请求钩子未暴露虚拟模型路由后的实际目标。通过 `pi-virtual` 路由时，基于当前选择的内置请求头及 payload 增强可能不生效；需要这些增强时请直接选择对应的物理模型。

| 模式 | 行为 |
| --- | --- |
| 自动推荐 | Anthropic Messages 使用 Claude Code；OpenAI Completions/Responses 使用 Codex；Google Gemini 使用 Antigravity CLI |
| 不添加 | 不添加扩展管理的客户端身份请求头 |
| Claude Code | 使用内置 Claude Code 兼容请求头，并为 Anthropic 请求补充必要的兼容 metadata |
| Codex | 使用内置 Codex Rust CLI 兼容请求头 |
| Antigravity CLI | 使用内置 Antigravity CLI 身份请求头，保留当前 Gemini 接口与认证配置 |
| 自定义 | 使用在请求头管理中创建的可复用名称／值配置 |

内置画像位于 `presets/builtin-client-headers.ts`，不包含认证信息。选择内置时仅保存所选配置，发送请求时直接使用插件定义；更新插件并 `/reload` 即使用新版字段。Claude Code 的稳定身份字段来自真实客户端本地捕获；Codex 的 `codex_cli_rs` 与 Antigravity 的 `antigravity/cli` 画像以 [codex-proxy-rs](https://github.com/zyycn/codex-proxy-rs) 为参考，版本分别核对官方 npm 稳定版与 Antigravity CLI 发布清单。

Antigravity CLI 配置仅提供客户端身份 UA，不接入其 OAuth、Cloud Code 专用端点或请求体封装。Gemini 接入选择“自动推荐”时默认使用该配置；显式选择“不添加”或自定义配置时仍按原选择生效。

这些值只用于兼容需要识别客户端身份的 API 中转，不代替 API key。公开仓库和 npm 包**不包含请求捕获工具、用户抓包、认证头或本机状态**。如果内置值不适合你的服务，请关闭身份头或创建自定义请求头。

自定义请求头会拒绝认证类敏感字段；认证信息应放在接入的 API key 配置中。

管理页常驻显示只读的 ClaudeCode、Codex 和 Antigravity CLI，按 `Enter` 查看字段，按 `C` 复制为自定义配置。也可新建自定义配置后用 `T` 套用内置模板。复制后保存为独立内容，不跟随插件更新。
请求头管理以配置名称为主列，显示字段数与引用接入数（包括零模型接入）；窄屏将 ID 移到详情。按 `N` 新建空白配置，ID 自动生成且可修改。按 `A` 后依次输入请求头名称、`Enter`、值、`Enter`；已有字段按 `Enter` 编辑值，`Tab` 切换名称和值。`D` 仅删除选中的请求头字段，`T` 套用模板，`J` 编辑完整 JSON，所有操作先修改同一份草稿，`Ctrl+S` 保存。名称按大小写不敏感检查冲突，非法字段保留输入并显示错误。套用模板直接替换草稿中的全部请求头，不另行确认；`Enter` 只应用到草稿，`Ctrl+S` 应用并保存整套配置。删除整套配置前列出受影响接入，确认后恢复自动推荐。

显式原生请求头覆盖内置模板；选择自定义请求头时，自定义值拥有最终优先级。同名字段按大小写不敏感方式合并。自定义 `anthropic-beta` 清单完整保留，Adaptive Thinking 不会修改它。

`models.json` 不保存内置身份头副本；不加载扩展时，原生读取路径不会获得这些内置头。手动填写的请求头和自定义配置仍会保存。插件会记录自定义配置生成的字段，以便在更新或删除配置时同步。

## 配置文件

| 路径 | 用途 |
| --- | --- |
| `~/.pi/agent/models.json` | Pi 原生接入与模型定义；模型配置的唯一权威来源 |
| `~/.pi/agent/extensions/pi-model-manager/state.json` | 请求头选择、自定义请求头、代理开关、Responses 速度档位与交接规则、Anthropic 自定义端点标记等私有元数据 |
| `~/.pi/agent/extensions/pi-model-manager/session-rotation.sqlite` | 按需创建。每个会话与接入组合只保留当前进度和临时在途标记，不保存历史 ID 列表或对话内容。 |

扩展只会为明确受管理的 Provider 生成请求头、代理和动态注册配置。所有权由 `state.json` 的受管理 ID 与 `models.json` Provider 节点中的 `piModelManager.managed` 标记共同确认，防止已删除的 Provider ID 在日后被同名原生配置复用时遭到插件接管。没有这些所有权信息的原生 Provider 保持未管理，其已有 Header 和未知原生字段不会因保存其它配置而被改写；Pi 内置 Provider 不在本扩展中提供编辑或删除入口。

插件自身的配置写入由跨进程锁串行化，`enabledModels` 还同时遵守 Pi 的 `proper-lockfile` 锁；`models.json` 与 `state.json` 通过事务意图文件在中断后恢复，读取方不会采用事务进行中的半完成组合。外部编辑器不受这些锁约束，因此保存前仍会校验内容签名；检测到外部修改时会取消保存而不是覆盖。

配置锁记录 PID 和系统进程创建时间，以识别 PID 复用；不会按持锁时长强行回收。查询失败时不抢占可能活跃的锁，自身身份无法确认时拒绝持锁写入。Windows 使用 `pwsh`，Linux 使用 `/proc`，macOS 使用 `/bin/ps`；当前进程的身份在进程内缓存。

受管推理模型的存量 `thinkingLevelMap`（包括对应 `modelOverrides`）会在启动或保存时同步为完整同名映射，避免宿主用磁盘旧限制覆盖运行时目录；未接管接入保持不变。保存后的目录刷新只读取本地配置，不触发服务商网络刷新。

本版只支持 v6 格式的 `state.json`。如果仍在使用旧版配置，请先备份 `models.json` 和 `state.json`，再用支持自动升级的旧版插件将配置升级到 v6。不要只改版本号。

## 密钥与安全

Pi 扩展以当前用户权限运行并拥有完整系统访问能力。安装任何第三方扩展前都应审阅源码。

推荐通过环境变量或命令引用 API key，避免把密钥明文写入 `models.json`：

```text
$OPENAI_API_KEY
${ANTHROPIC_API_KEY}
!your-secret-command
```

其他注意事项：

- 自定义请求头不是保存认证凭据的位置。
- 启用代理后，该接入的请求会经过你填写的代理地址。
- 拉取模型列表会向所配置的接入点地址发起网络请求。
- 仓库忽略 `state.json`、运行日志、请求捕获数据和其他机器专属文件。

## 兼容性

| 组件 | 要求 |
| --- | --- |
| `@earendil-works/pi-coding-agent` | `>=1.12.0 <2` |
| `@earendil-works/pi-ai` | `>=1.12.0 <2` |
| `@earendil-works/pi-tui` | `>=1.12.0 <2` |
| 运行模式 | `/model-manager` 需要 Pi TUI |

默认 TUI 文案为简体中文；可在主面板按 `L` 切换为 English。

## 本地开发

```bash
git clone https://github.com/Qihuanxishini/pi-model-manager.git
cd pi-model-manager
npm install
pi -e .
```

扩展由 Pi 直接加载 TypeScript 入口，不需要单独构建步骤。开发时请勿提交 `state.json`、`bootstrap-meta.json`、`node_modules` 或任何请求捕获数据。

测试分为替身测试和真实宿主测试，当前真实宿主验证基线为 Pi `1.12.0`：

```bash
npm test
PI_TEST_RUNTIME_ROOT="/path/to/node_modules/@earendil-works/pi-coding-agent" npm run test:runtime
```

`npm test` 使用测试替身，并跳过真实宿主用例；`test:runtime` 只运行 `tests/*-wire.test.ts`，包括完整内置接入目录保护与协议转发检查。`PI_TEST_RUNTIME_ROOT` 指向已安装的 Pi 包目录，Windows Git Bash 下使用 `C:/...` 形式。这些测试使用本地响应与虚拟凭据，不调用外部模型服务。

宿主提供的包在 `peerDependencies` 中声明支持范围，与上方兼容性表一致；运行时仍复用 Pi 提供的模块。

验证公开包内容：

```bash
npm pack --dry-run
```

## 问题反馈

请通过 [GitHub Issues](https://github.com/Qihuanxishini/pi-model-manager/issues) 提交可复现的问题。报告配置问题时，请删除 API key、认证头、代理凭据和私有 endpoint。

## 友情链接

* [Linux DO](https://linux.do)

## 许可证

本项目采用 [GNU Affero General Public License v3.0 only](./LICENSE)。分发修改版本时必须公开对应源码、继续使用 AGPL-3.0，并明确标注改动；修改版不得冒充官方发行。详见 [NOTICE](./NOTICE)。
