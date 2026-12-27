# Chat Buddy Documentation

Navigation index for all documentation in `docs/`. For project overview, quick start, and scripts, see the root [README.md](../README.md) ([简体中文](../README.zh-CN.md)).

## Core Architecture & Guides

- [ARCHITECTURE.md](ARCHITECTURE.md) — Clean Architecture layers, data flow, and storage model (English & 中文)
- [agent-reference.md](agent-reference.md) — Agent architecture, core modules, patterns, and testing guide
- [DEVELOPMENT.md](DEVELOPMENT.md) — Local development setup and workflow (English & 中文)
- [API.md](API.md) — AI provider proxy architecture and client API reference
- [DEPLOYMENT.md](DEPLOYMENT.md) — Local and production deployment guide
- [SECURITY.md](SECURITY.md) — Security policy, data handling, and client-side privacy boundaries

## Cloud Runtime & Acceptance Evidence

- [CLOUD_RUNTIME_ACCEPTANCE.md](CLOUD_RUNTIME_ACCEPTANCE.md) — Cloud runtime acceptance checks (2026-11-15)
- [CLOUD_MIGRATIONS.md](CLOUD_MIGRATIONS.md) — Cloud Postgres/Drizzle migrations and local R5 acceptance (2026-11-15)
- [CLOUD_AUTH_ACCOUNT_DELETION.md](CLOUD_AUTH_ACCOUNT_DELETION.md) — Cloud authentication, session revocation, and account deletion evidence (A25)

## Testing, QA & Code Review Reports

- [TEST_COVERAGE_ANALYSIS.md](TEST_COVERAGE_ANALYSIS.md) — Current test coverage strategy and layered verification results
- [TEST_IMPLEMENTATION_GUIDE.md](TEST_IMPLEMENTATION_GUIDE.md) — Test suite implementation guide (中文)
- [TEST_COVERAGE_REPORT.md](archive/TEST_COVERAGE_REPORT.md) — Historical coverage baseline snapshot (2026-02-08; superseded by `TEST_COVERAGE_ANALYSIS.md`)
- [CODE_REVIEW_REPORT_2026-08-11.md](archive/CODE_REVIEW_REPORT_2026-08-11.md) — Comprehensive code and UI/UX review report (2026-08-11, fix verified 2026-08-13, 中文)
- [CODE_REVIEW_AND_FIX_REPORT_2026-05-15.md](archive/CODE_REVIEW_AND_FIX_REPORT_2026-05-15.md) — Code review and fix summary (2026-05-15, 中文)
- [DELIVERY_REPORT.md](archive/DELIVERY_REPORT.md) — Code review and fix final delivery report (2026-05-15, 中文)
- [TEST_VERIFICATION_REPORT_2026-05-15.md](archive/TEST_VERIFICATION_REPORT_2026-05-15.md) — Unit and multi-browser test verification report (2026-05-15, 中文)
- [UX_QA_REPORT_2026-05-01.md](archive/UX_QA_REPORT_2026-05-01.md) — Page-by-page UX QA report (2026-05-01)
- [Chat and agent QA screenshots](qa/screenshots/)
- [UAT-TEST-REPORT-2026-04-25.md](archive/UAT-TEST-REPORT-2026-04-25.md) — UAT test report for v0.3.3 (2026-04-25, 中文)
- [CODE_REVIEW_REPORT_2026-03-29.md](archive/CODE_REVIEW_REPORT_2026-03-29.md) — Multi-agent code review report for v0.3.3 (2026-03-29, 中文)

## Feature Design & Planning Specs

### Agent & Social Experience (`superpowers/specs/`)

- [superpowers/specs/2026-08-14-agent-social-experience-design.md](superpowers/specs/2026-08-14-agent-social-experience-design.md) — Agent, virtual persona, and autonomous social experience design handoff (2026-08-14, 中文)

### UI/UX Optimization v0.5 (`UI_UX_Optimization_v0_5/`)

- [ALIGNMENT_UI_UX_Optimization_v0_5.md](UI_UX_Optimization_v0_5/ALIGNMENT_UI_UX_Optimization_v0_5.md) — Baseline alignment and visual constraints (中文)
- [CONSENSUS_UI_UX_Optimization_v0_5.md](UI_UX_Optimization_v0_5/CONSENSUS_UI_UX_Optimization_v0_5.md) — Confirmed requirements and acceptance criteria (中文)
- [DESIGN_UI_UX_Optimization_v0_5.md](UI_UX_Optimization_v0_5/DESIGN_UI_UX_Optimization_v0_5.md) — UI/UX architecture adjustments (中文)
- [TASK_UI_UX_Optimization_v0_5.md](UI_UX_Optimization_v0_5/TASK_UI_UX_Optimization_v0_5.md) — Atomic implementation task breakdown (中文)
- [ACCEPTANCE_UI_UX_Optimization_v0_5.md](UI_UX_Optimization_v0_5/ACCEPTANCE_UI_UX_Optimization_v0_5.md) — Verification checklist (中文)

### T10 Social & Interaction Features (`T10_Social_Interaction/`)

- [CONSENSUS_T10_Social_Interaction.md](T10_Social_Interaction/CONSENSUS_T10_Social_Interaction.md) — Phase 3 social features confirmed scope for v0.2.6 (中文)
- [DESIGN_T10_Social_Interaction.md](T10_Social_Interaction/DESIGN_T10_Social_Interaction.md) — Phase 3 architecture design (中文)
- [TASK_T10_Social_Interaction.md](T10_Social_Interaction/TASK_T10_Social_Interaction.md) — Phase 3 atomic task breakdown (中文)
