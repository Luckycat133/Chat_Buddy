# Chat Buddy Web
先读 [README](README.md) 和 [迁移契约](WEB_TO_IOS_MIGRATION.md)。Web 聚焦关键修复与 iOS 迁移。产品行为先读 [Web 技能](.agents/skills/chat-buddy-web-demo-development/SKILL.md)，其他按[路由](.agents/SKILLS.md)选择。

## 验证
提交结果前跑受影响单测、`npm run lint`、`npm run build`（dist/）。`npm run test` 用 Vitest + jsdom，`npm run test:e2e` 用 Playwright 自动复用或启动服务，`npm run dev` 在 http://localhost:5173，提示词回归用 `npm run prompt:bench`。区分迁移设计、Mock、真实浏览器往返与 iOS 导入证据。

## 边界
- src/core/ 的 ChatEngine、AIPipeline、PresenceService 等供 iOS 迁移及纯 JS 测试，禁引 React。
- LocalStorage 的 chat-buddy: 放轻配置，IndexedDB 放聊天、文档和媒体。改模型要保持旧库、导出与迁移可读。
- VITE_* 会打包进客户端，变量及源码禁放密钥。TailwindCSS 4 用 CSS-first，勿增 v3 配置；设计令牌与主题变量位于 `src/styles/tokens.css` 与 `src/styles/themes.css`。

[架构、API 与测试](docs/agent-reference.md) · [SessionStart 边界](.codex/hooks/README.md)
