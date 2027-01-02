# Chat Buddy Web

> **Status: Maintenance Mode**
>
> This web version receives critical fixes and migration work only. New product
> development is moving to [Chat_Buddy_iOS](https://github.com/Luckycat133/Chat_Buddy_iOS).
> Before moving devices or testing the iOS importer, export a JSON backup from
> Settings. See [WEB_TO_IOS_MIGRATION.md](WEB_TO_IOS_MIGRATION.md).
>
> **API-key warning:** this is a browser application. Any `VITE_*_API_KEY`
> supplied at build time is embedded in the public JavaScript bundle. Public
> deployments must use a server-side proxy or require each user to enter their own
> key at runtime.
>
> **Historical review (2026-08-13):** the security, data-integrity, CI, and UI/UX remediation was
> verified through a real OpenRouter Agent/persona conversation on 2026-08-13 in the [comprehensive review](docs/archive/CODE_REVIEW_REPORT_2026-08-11.md).


<div align="center">

![Version](https://img.shields.io/badge/version-0.5.12-blue.svg)
![License](https://img.shields.io/badge/license-MIT-green.svg)
![React](https://img.shields.io/badge/React-19+-61DAFB.svg)
[![CI](https://github.com/Luckycat133/Chat_Buddy/actions/workflows/ci.yml/badge.svg)](https://github.com/Luckycat133/Chat_Buddy/actions/workflows/ci.yml)
![Core Coverage](https://img.shields.io/badge/core%20lines-88.86%25-success.svg)
[![llms.txt](https://img.shields.io/badge/llms.txt-standard-blue.svg)](llms.txt)

**AI Chat Companion**

A modern, responsive AI chat application featuring multiple personalities, anime characters, group chats, and bilingual support.

[English](README.md) | [中文](README.zh-CN.md) | [llms.txt](llms.txt) | [llms-full.txt](llms-full.txt)

</div>

Maintenance 0.5.12 cancels HTTP retries promptly and preserves the final upstream response body.

---

## Table of Contents

- [Features](#features)
- [Getting Started](#getting-started)
- [Usage Guide](#usage-guide)
- [Architecture](#architecture)
- [AI & LLM Documentation (llms.txt)](#ai--llm-documentation-llmstxt)
- [Contributing](#contributing)
- [Changelog](#changelog)

---

## Features

Maintenance 0.5.10 shares keyboard trapping across dialogs and keeps Shift+Tab
inside a newly opened dialog, including when the dialog container has focus.

Version 0.5.9 requires Web Crypto `randomUUID()` for new shared identifiers; use the supported Node runtime and HTTPS or localhost in browsers. Existing saved IDs remain readable.

Maintenance update 0.5.8 fixes Mermaid labels and moves ELK layout off the UI
thread. Dependency updates and local validation are described in the
[development guide](docs/DEVELOPMENT.md#mermaid-and-validation-maintenance).


### 🤖 AI Friend System
- **13 Unique AI Personas**: 5 original characters + 8 anime characters
- Each persona has distinct personality traits, speaking styles, and interests
- Works with OpenRouter, DeepSeek, OpenAI, and other OpenAI-compatible APIs

### 🎌 Anime Characters
Meet your favorite anime characters:
- **Hatsune Miku** - Cheerful virtual idol
- **Rem** - Devoted maid from Re:Zero
- **Rin Tohsaka** - Tsundere magus from Fate
- **Naruto Uzumaki** - Determined ninja
- **L** - Genius detective from Death Note
- **Zero Two** - Mysterious darling
- **Asuna** - Brave swordswoman from SAO
- **Gojo Satoru** - The strongest from Jujutsu Kaisen

### 💬 Group Chat
- Create groups with multiple AIs
- AIs interact with you and each other
- Customize AI capabilities per group

### 🌍 Bilingual Support
- Seamless English/Chinese interface switching
- All UI elements, documentation, and AI responses support both languages

### 🎨 Modern UI
- "Macaroon Orange" theme with WeChat-inspired design
- Smooth animations and responsive layout
- Works on desktop and mobile

### 💾 Local Storage
- Chats and settings saved in browser
- No account required
- Privacy-focused design

### 🤖 Smart AI Features (v0.2.1)
- Multi-message: AI can send consecutive messages like real users
- Typing indicators: See when AI is "typing"
- Proactive messaging: AI may reach out on their own
- WeChat-style time display

### 📸 Moments Enhancements (v0.2.4)
- **AI Dynamic Posts**: AI friends post daily life updates based on their location and personality
- **Smart Interactions**: AI intelligently comments on and likes your posts
- **WeChat-style Features**: Location tags, privacy settings, and cover photos
- **Emoji Reactions**: React to posts with 😂❤️👍🔥😮😢

### ☁️ Cloud Session Tools
- **Active sessions**: View device summaries, creation time, and last activity; revoke sessions other than the current one.
- **Local chat search**: Filter cached conversations and friends by name or friend note from the chat-list search entry.
- **Today’s calendar**: View today’s events in Settings when the calendar capability is connected; otherwise follow the connection prompt.

---

## Getting Started

### Prerequisites

| Requirement | Version |
|-------------|---------|
| Node.js | `^22.13.0` or `>=24.0.0` |
| npm | v7+ |
| DeepSeek API Key | Optional, for AI responses |

### Installation

```bash
# 1. Clone the repository
git clone https://github.com/Luckycat133/Chat_Buddy.git
cd Chat_Buddy

# 2. Install dependencies
npm install

# 3. Configure environment
# Copy .env.example to .env and edit
cp .env.example .env
# Edit .env with your API settings

# 4. Start development server
npm run dev
```

> **Package manager:** `npm` (`package-lock.json`) is the sole supported package manager for this repository (`pnpm` lockfiles were removed).

### Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | Start Vite web development server |
| `npm run dev:server` | Start Fastify cloud runtime server in watch mode |
| `npm run build` | Build production web bundle (`vite build`) |
| `npm run build:server` | Compile cloud server TypeScript into `dist/server` |
| `npm run lint` | Run ESLint across the repository |
| `npm run typecheck` | Run TypeScript type checks (`tsc --noEmit`) |
| `npm test` | Run Vitest unit & server test suite (`vitest run`; CI uses `npm run test:coverage`) |
| `npm run test:e2e` | Run Playwright E2E suite |
| `npm run prompt:bench` | Run prompt regression benchmark |

### Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `VITE_AI_API_URL` | Optional (proxy/Settings) | API Base URL (e.g., `https://api.deepseek.com`) |
| `VITE_AI_API_KEY` | Optional (proxy/Settings) | Client build-time API key (prefer server proxy or runtime `sessionStorage`) |
| `VITE_AI_MODEL` | Optional | Model name (default: `nvidia/nemotron-3-ultra-550b-a55b:free`) |

> **Provider setup**: the default preset uses OpenRouter with one fixed free model. Other OpenAI-compatible endpoints can be configured manually. Runtime keys entered in Settings live in `sessionStorage` only; build-time `VITE_*` secrets are still embedded in the client bundle, so production deployments should use a server-side proxy.

---

## Usage Guide

### Creating a Chat

1. Click the **"+"** button or navigate to "New Chat"
2. Select one or more AI friends
3. For group chats, optionally set a group name
4. Click "Create Chat" to start

### Chatting

1. Type your message in the input field
2. Press Enter or click Send
3. AIs will respond based on their personality and context
4. In a group, one eligible AI responds to each user turn to avoid model fan-out

### Request Budget

- A normal persona or Agent reply uses one request to the configured text model. There are no automatic model fallbacks or hidden retries.
- Explicit tools are precomputed when their arguments are unambiguous. If the model must infer tool arguments, the visible function-calling flow may use two text-model requests: choose the tool, then explain the verified result.
- Conversation titles, durable-memory capture, Moments background activity, quizzes, idiom games, palettes, and deterministic math run locally with zero model requests. Up to eight independently extracted durable facts are injected when relevant instead of replaying an extra model-generated summary.
- An explicit Scholar search uses one Tavily retrieval plus one text-model synthesis. Explicit image generation uses one MiniMax image request and no text-model request.
- Text-to-speech runs only after the user clicks Read Aloud (up to 400 characters; code blocks are skipped). The current cloud speech service or configured legacy MiniMax service receives that excerpt; exact responses are cached in memory within their account/source scope. Stop, conversation exit, or a replaced account cancels local playback; it does not promise to undo a provider request already received. The old duration-only voice markers have no recording; Web does not record or send new voice messages.
- Provider errors remain visible with a manual Retry action instead of spending another request automatically.
- Request efficiency never comes from discarding the user's task: the latest input is preserved, up to 48 recent messages / 100,000 characters are available, and output ceilings range from 1,600 to 6,144 tokens according to the task.
- `npm run prompt:bench` guards those capability contracts. The current specialist prompts intentionally use about 146 more estimated tokens (+11.5%) for stronger Coder/Sensei instructions; savings come from request fan-out and irrelevant per-turn sections, not from weakening the answer.
- Task Agents and personas stream answers into one in-place message. Requests to the fixed Nemotron model use OpenRouter `reasoning.effort: "none"` with reasoning excluded because live validation showed optional extended reasoning could consume the completion budget; normal inference and function calling remain enabled.
- If an upstream response reaches its length limit, the completed text stays visible with an explicit truncation notice. For math tools, the exact local result and symbolic form remain authoritative even when provider synthesis is unusable. The app never spends a hidden retry.

### Settings

- **Presentation preferences**: system or explicit UI language, independent AI language, theme and color settings update the browser after a confirmed save or portable preference import. The older backup format is retained.
- **Browser-local stickers**: favorite common/AI stickers without sending; recently used stickers update only after a confirmed local queue receipt, with old IDs and backups retained.
- **Browser-local friends**: groups, remarks and stars are browser-local; remarks require Save, and group changes preserve existing metadata and old backup records. Hosted Contacts is separate.
- **Browser-local profile**: nickname, signature and avatar are saved together only when Save confirms. This profile is not your hosted account; existing avatar bytes or references stay in the Web backup.
- **Language**: Switch between English and Chinese
- **Theme**: Macaroon Orange (default)
- **Help**: View FAQ and usage tips
- **About**: Check version and changelog

---

## Architecture

> See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for architectural details, or browse the full [documentation index](docs/README.md).

### Tech Stack

- Frontend: React 19, Vite
- Styling: TailwindCSS
- State: Clean Architecture (ChatEngine + Context)
- AI: one configured OpenRouter/OpenAI-compatible text model; Tavily and MiniMax only for explicit search/media actions
- Storage: LocalStorage (settings) + IndexedDB (chats, documents, and media)
- Cloud operations: authenticated Fastify routes backed by Postgres, with active-session revocation and calendar-read authorization

### Project Structure

```
src/
├── core/               # Domain logic (pure JS)
│   └── chat/
├── services/           # Infrastructure (API, Storage)
├── features/           # Feature modules
│   ├── chat/
│   └── moments/
├── providers/          # Context composition
├── components/         # Shared UI
└── pages/              # Routes
```

### Data Flow

```mermaid
graph LR
    A[User] --> B[ChatComposer]
    B --> C[ChatEngine]
    C --> D[AIPipeline]
    D --> E[AI API]
    E --> D
    D --> C
    C --> F[Storage]
    C --> G[UI]
```

---

## AI & LLM Documentation (llms.txt)

Chat Buddy supports Generative Engine Optimization (GEO) and complies with the [llmstxt.org](https://llmstxt.org) standard for AI search engines, agents, and LLMs (e.g., Perplexity, Cursor, Copilot, ChatGPT):

- **[llms.txt](llms.txt)**: Concise machine-readable summary, architecture patterns, key feature inventory, and frequently asked questions for LLM search indexing.
- **[llms-full.txt](llms-full.txt)**: Complete, contiguous technical manual, detailed Clean Architecture specifications, data schemas, complete persona catalogs, and setup instructions.

---

## Contributing

We welcome contributions! Please follow these guidelines:

### How to Contribute

1. **Fork** the repository
2. Create a **feature branch**: `git checkout -b feature/amazing-feature`
3. **Commit** your changes: `git commit -m 'Add amazing feature'`
4. **Push** to the branch: `git push origin feature/amazing-feature`
5. Open a **Pull Request**

### Code Style

- Use ESLint for JavaScript/JSX linting
- Follow React best practices
- Write meaningful commit messages
- Add bilingual support for new UI text

### Reporting Issues

- Use GitHub Issues
- Include steps to reproduce
- Provide browser and OS information

---

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for full version history (latest documented milestone: **v0.5.12**; `package.json` is at `0.5.12`).

### Recent Updates
- ☁️ **Cloud Runtime & Session Management (`v0.5.0`–`v0.5.2`)**: Fastify 5 + Postgres/Drizzle backend skeleton, shared Zod contracts, Moments cloud sync, device/session revocation, bundle secret scanning, and `llms.txt` GEO docs
- 🖼️ **Immersive Background System**: 20+ AI-generated backgrounds for each persona
- 🌙 **Dark Mode Overhaul**: Complete CSS variable system with glass effects
- 📱 **iOS 26 Style**: Refined border-radius and subtle animations
- 🎨 **Per-Chat Backgrounds**: Custom background for each conversation
- 🧠 **Specialized AI Agents**: 6 task-focused assistants (Coder, Muse, Scholar, etc.)
- 🛡️ **Authorized Tool Calling**: deny-by-default persona tool allowlists; arbitrary browser code execution is disabled
- 📸 Enhanced AI Moments with dynamic posting and smart comments
- 📍 Location tags and visibility settings (Public/Private/etc.)
- 💬 Reply threads and emoji reactions in Moments
- 👥 Moments/Timeline with AI auto-posting
- 👫 Friends management with groups
- 🎯 Daily Check-in and Achievements
- 🧧 Red Packet and Gift system
- 🎮 Rock-Paper-Scissors mini game
- 😊 Emoji picker with 8 categories

---

## License

MIT License - see [LICENSE](LICENSE) for details.

---

<div align="center">

**Made with ❤️ for anime fans and AI enthusiasts**

[⬆ Back to Top](#chat-buddy-web)

</div>

0.5.11: ws 8.23.1 / cross-spawn 7.1.2 security maintenance.

Browser modal keyboard behavior uses a single topmost focus/scroll owner; global app shortcuts do not navigate through a modal or IME composition. Escape restores a still-connected opener and preserves the existing dialog actions.

Browser-local social rewards use committed ledger receipts and share the backup maintenance permit; check-in day keys remain UTC, and incompatible retained records are not silently overwritten.

Browser-local Moments now use committed draft, publication and interaction receipts, coordinate with backup maintenance, and do not replay restored history as new simulated engagement.

Local group details and poll creation now use one guarded local save-queue receipt, including the ordinary activity marker; unavailable older ballots remain retained without writable controls.

Local chat snapshots now distinguish enqueue receipts from native transaction completion, retain unsaved edits for explicit persistence retry, and honor the authoritative older or explicitly empty archive on reload.

The local Sensei learning report reads both the actual tool-owned learner
record and the separate historical report without merging or rescanning
chat history. The concept catalog shows the built-in bilingual labels and
keeps custom concepts local. Local learning writes use confirmed storage
receipts and cooperate with backup maintenance; full Web backups retain the
effective historical learner record under a compatible portable key.
