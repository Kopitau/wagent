<h1 align="center">Wagent</h1>

<p align="center">
  <strong>Local-First Multi-Agent Coding Control Plane, Personal Digital Twin, Multi-Bot IM Platform & Research Workbench</strong>
</p>

<p align="center">
  本地优先的多智能体编程控制台 · 个人数字分身 · 多 Bot 即时通讯平台（Telegram / 飞书） · 深度阅读与研究知识库
</p>

<p align="center">
  <a href="https://github.com/Kopitau/wagent/releases"><strong>Releases / 下载安装包</strong></a> ·
  <a href="#core-capabilities--核心能力">核心能力</a> ·
  <a href="#architecture-overview--模块结构">模块结构</a> ·
  <a href="#quick-start--快速开始">快速开始</a> ·
  <a href="#development--packaging--本地开发与打包">开发与打包</a> ·
  <a href="./docs/README.md">Docs</a>
</p>

---

**Wagent** 是基于开源项目 [T3 Code](https://github.com/pingdotgg/t3code)（MIT License）深度演进的本地优先 AI 工作台。它不仅保留了 T3 Code 强大的多模型、多 CLI 编程智能体编排能力，还扩展为一个集成了 **独立 Wagent 数字分身窗口**、**多 Bot 编排与 IM 通道（Telegram / 飞书）**、**定时与 Webhook 例程（Routines）**、**多 Bot 群聊协作（GroupRoom）** 以及 **Research Library / DeepRead 深度阅读知识库** 的一体化个人与团队智能体系统。

> **Upstream & Trademark Notice**: Wagent is an independent, unofficial project built on top of the MIT-licensed source code of T3 Code (`pingdotgg/t3code`), and is not affiliated with or endorsed by T3 Tools, Inc. See [License & Attribution](#license--attribution).

---

## Core Capabilities / 核心能力

### 1. Multi-Agent Coding Control Plane（多智能体编程控制台）

- **统一驾驭主流本地 Coding Agents**：原生支持 Claude Code、Codex、Cursor、OpenCode、Grok Build、Antigravity、Kiro、Pi、Muse Code、fx 以及任意 [ACP](./docs/user/providers-acp.md) 智能体，直接使用你已登录的本地订阅，不转售 Token。
- **单线程多模型切换与协作**：同一任务中自由切换模型，支持 Worktree 隔离开发、Diff 审阅、提交与 PR 工作流。
- **跨端与远程访问**：一套本地服务同时服务桌面端、Web 端与移动端，支持局域网、Tailscale 与 `--public-url` 配对访问。

### 2. Wagent Standalone Window & Personal Digital Twin（个人数字分身）

- **独立桌面窗口（Wagent Window）**：与代码开发主窗口分离的专属数字分身工作区（默认隔离在 `~/Wagent`）。
- **ApprovalHub 安全审批**：任何删除或高危命令默认暂停并等待 Owner 明确确认。
- **多源文档转换与 MCP 工具箱**：支持通过 `wkb` 将网页、微信公众号、Bilibili、YouTube 或本地文档一键导出为 Markdown / PDF，并向外部智能体暴露 Wagent MCP 工具。

### 3. Bot Mode（多 Bot 编排 · IM 通道 · 例程 · 群聊协作）

- **多 Bot 注册与独立记忆**：通过 `BotRegistry` 与 `MemoryStore` 为每个 Bot 配置独立人设、长期记忆（`MEMORY.md`）、按日归档笔记、独立技能集（`SkillStore`）与密钥隔离。
- **双执行引擎**：
  - **Direct API Engine**：直连 OpenAI 兼容 / DeepSeek / 自定义推理接口，支持流式输出与多轮工具调用。
  - **T3 Provider Bridge**：将本地 T3 Coding Agents 桥接为 Bot 后端，赋予 Bot 严格受限的代码与浏览器能力。
- **IM 即时通讯接入（Telegram & 飞书 / Lark）**：
  - 单实例租约锁（`ChannelLeaseLock`）避免重复消费；配对与访问白名单（`PairingStore`）保障安全。
  - Telegram 流式进度回复、飞书流式交互卡片（Card Streamer）、以及话题/群组线程绑定（`TopicBindingsStore`）。
- **Routines 自动化例程**：支持 Cron 定时、签名校验 Webhook 与手动触发，配合 Intel 情报任务与 Fail-Closed 级联清理账本。
- **严格隔离的 Coding / Browser 能力**：为每个 Bot 强制执行独立的 MCP / RPC / Auth 权限策略与隔离的 Server Browser Profile。
- **Multi-Bot 协作（Handoff & GroupRoom）**：支持 Bot 间结构化交接（`BotHandoff`）以及带严格轮次与 Token 预算控制的多 Bot 讨论室（`GroupRoom`，请求前 UTF-8 字节保守上界校验 + 保守 Usage 结算）。

### 4. Research Library & DeepRead Workbench（研究知识库与深度阅读）

- **全格式资料收录**：支持笔记、网页、公众号文章、PDF、EPUB、视频，内置 SSRF 防护、URL 去重与中英文全文检索。
- **RSS / arXiv 自动订阅与每日预算控制**：定时拉取研究动态并自动归档。
- **DeepRead 深度阅读工作台**：段落级笔记、高亮、疑难点（Muddiest Point）标记、双路 AI 阅读卡片摘要，以及与 `wkb` 知识库的双向同步与项目复盘沉淀（Work Harvest）。

---

## Architecture Overview / 模块结构

```text
.
├── apps/
│   ├── desktop/              # Electron 桌面端（主窗口 + 独立 Wagent 窗口 + 应用内更新）
│   ├── server/               # 服务端核心（Orchestration V2、Wagent/Bot/Routine 服务、MCP、WebSocket/HTTP）
│   └── web/                  # 前端工作台（Coding UI、Wagent Window、Bot 管理面板、DeepRead 深度阅读）
├── packages/
│   ├── wagent-bridge/        # Bot Mode 核心引擎（ChannelManager、Telegram/飞书、DirectApi、Memory/Skills、GroupRoom）
│   ├── research-library/     # 研究知识库、PDF/EPUB 提取、RSS/arXiv 订阅、DeepRead 管线
│   ├── wkb-bridge/           # 知识库文档转换与同步桥接
│   ├── contracts/            # 跨端共享 Schema、RPC 契约与权限定义
│   ├── client-runtime/       # 客户端状态同步与 RPC Runtime
│   └── provider-* / shared/  # 多模型 Provider 适配与公共基础设施
├── native/resource-monitor/  # Rust 原生系统资源监控侧车
└── scripts/                  # 跨平台桌面端构建与打包脚本（macOS DMG/ZIP & Windows Portable ZIP）
```

---

## Quick Start / 快速开始

### 下载桌面端安装包（推荐）

前往 [GitHub Releases](https://github.com/Kopitau/wagent/releases) 下载对应平台版本：

| 平台                       | 安装包                           | 说明                                                                                            |
| -------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------- |
| **macOS (Apple Silicon)**  | `T3-Code-*-arm64.dmg`            | 拖拽安装；后续可通过应用内更新自动拉取 `*-arm64.zip`                                            |
| **Windows (x64 Portable)** | `T3-Code-*-win-x64-portable.zip` | **免安装绿色版**，解压至任意可写目录运行即可，无需管理员权限，支持应用内一键更新与 SHA-256 校验 |

### 配置至少一个本地智能体或 Direct API

- **本地 Coding Agent**：安装并登录任意支持的 CLI（例如 [Claude Code](https://claude.com/product/claude-code) 或 [Codex CLI](https://developers.openai.com/codex/cli)），详见 [Provider Setup](./docs/user/install.md#providers)。
- **Bot Mode Direct API / IM 通道**：打开独立 Wagent 窗口 → **Bots** 页面，即可配置 Bot 模型、API Key、Skills、Routines、Telegram / 飞书通道及 GroupRoom 协作室。

---

## Development & Packaging / 本地开发与打包

### 环境要求

- Node.js `26.13.1`（推荐使用 [vite-plus (`vp`)](https://viteplus.dev/) 与 `pnpm@12.14.0`）
- 打包原生桌面端还需 Rust/Cargo（用于构建 `native/resource-monitor`）以及对应平台工具链（macOS Xcode CLT / Windows Visual Studio Build Tools）

### 常用命令

```bash
# 安装依赖
pnpm install

# 启动开发环境（Server + Web）
pnpm dev

# 启动桌面端开发环境
pnpm dev:desktop

# 类型检查 / 代码规范 / 死代码检查
pnpm typecheck
pnpm lint
pnpm knip:check

# 运行测试
pnpm test
```

### 桌面端打包

```bash
# 构建桌面端前端、服务端与 Electron Bundle
vp run build:desktop:bundle

# 打包 macOS Apple Silicon (DMG + 自动更新 ZIP)
vp run dist:desktop:dmg:arm64

# 打包 Windows x64 免安装绿色版 (Portable ZIP)
vp run dist:desktop:win:portable
```

GitHub Actions 工作流 [`.github/workflows/wagent-release.yml`](./.github/workflows/wagent-release.yml) 支持推送 `v*` 标签或手动 `workflow_dispatch` 自动构建并发布 macOS arm64 与 Windows x64 Portable Release。

---

## Documentation / 文档

- [安装与首次运行](./docs/user/install.md)
- [远程访问与移动配对](./docs/user/remote-access.md)
- [权限模式与安全边界](./docs/user/permission-modes.md)
- [Git 与 Source Control](./docs/user/source-control.md)
- [通过 MCP 连接外部智能体](./docs/user/outside-agents.md)
- [开发手册](./docs/operations/00_development.md) · [架构概览](./docs/internals/01_architecture.md) · [全部文档目录](./docs/README.md)

---

## License & Attribution

- 本仓库源代码基于 [MIT License](./LICENSE) 开源。
- 本项目基于 [pingdotgg/t3code](https://github.com/pingdotgg/t3code) 的 MIT 开源代码构建，属于独立的非官方衍生项目，与 T3 Tools, Inc. 无任何官方关联或背书。关于上游商标说明请参阅 [TRADEMARK.md](./TRADEMARK.md)。
