# Delivery evidence protocol

Keep these evidence levels separate: **implemented**, **tested at a named layer**, **full scenario accepted**, and **deployed/live verified**. A stub, schema, source comment, mocked response, successful HTTP status, or green job title cannot promote a feature to the next level.

For every status change, record the commit, source entrypoint and callers, assertion/fixture, command or CI run URL, environment/model mode, result including skips, and remaining gap. Distinguish a historical Actions run from a check executed in the current session. Update DELIVERY_STATUS and ROADMAP together; do not copy old counts to a new commit.

The reviewed CI has 67 passing Vitest files / 863 tests. Its P0 Playwright artifact has 96 passes and 4 skips: 24 API-level tests repeated across four configured projects, with A01 skipped in all four. Several named scenarios only assert dev-signin success. This is not A01-A25 product acceptance or cross-browser UI proof. Coverage was not generated in that run. See the ledger for exact scope and evidence.

For a release gate, missing runtime infrastructure must fail rather than silently skip required scenarios. Assert the social consequence, not just a token, 2xx response, or test name. Preserve useful domain tests while replacing shallow acceptance checks. Do not weaken ACCEPTANCE.md to fit current code.

Use `npm ci` and `package-lock.json`; do not restore a second package-manager lock incidentally. Report scoped CI lint separately from `npm run lint`. Treat `npm run db:migrate`, all-SQL CI bootstrapping, and PGlite setup as different paths until their schema equivalence and upgrade behavior are proven.
