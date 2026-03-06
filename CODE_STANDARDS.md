# Code Standards & CTO Audit Notes

This document summarizes the project’s code standards, what’s in place, and what to improve for a CTO/audit review.

---

## What’s in place (good)

| Area | Status | Notes |
|------|--------|--------|
| **TypeScript** | ✅ | Strict mode in `tsconfig.app.json`: `strict`, `noUnusedLocals`, `noUnusedParameters`, `noFallthroughCasesInSwitch`. |
| **ESLint** | ✅ | Flat config in `eslint.config.js`: `@eslint/js` recommended, `typescript-eslint` recommended, `react-hooks`, `react-refresh`. |
| **Secrets** | ✅ | `.env` is in `.gitignore`. API keys loaded only via `dotenv` on the server; frontend uses `VITE_*` only where needed. |
| **Docs** | ✅ | `ARCHITECTURE.md` describes structure, APIs, caching, env vars. |
| **React** | ✅ | No components declared inside render (SRS accordion uses `SRSSectionHeader` / `SRSSectionBody` defined at module scope). |
| **Scripts** | ✅ | `npm run lint`, `npm run lint:fix`, `npm run typecheck` for CI and local checks. |

---

## Recommended before / after audit

1. **Run checks in CI**  
   - `npm run typecheck`  
   - `npm run lint`  
   - `npm run build`  

2. **Fix remaining lint issues**  
   - Run: `npm run lint`  
   - Main categories: **no-empty** (empty `catch` blocks), **@typescript-eslint/no-explicit-any** (replace `any` with proper types), **@typescript-eslint/no-unused-vars** (remove or use the variable).  
   - Optional: add Prettier and `format` script for consistent formatting.

3. **Keep `.env` out of version control**  
   - `.env` is gitignored. Use `.env.example` (no real keys) for onboarding. Never commit keys.

4. **ChatBot.tsx size**  
   - Single large file (~3300+ lines). Consider splitting by feature (e.g. SRS card, case studies, voice UI) into smaller components or hooks for maintainability.

5. **Backend**  
   - `server.js` is JavaScript. For consistency you could migrate to TypeScript later; not required for the audit.

---

## Commands reference

```bash
npm run lint        # Lint src (fail on warnings)
npm run lint:fix    # Lint and auto-fix where possible
npm run typecheck   # TypeScript check without emit
npm run build       # Production build
```

---

## Summary

Standards are in good shape for an audit: TypeScript strict, ESLint with recommended and React rules, no components-in-render, secrets handled via env only, and lint/typecheck scripts available. Addressing the remaining lint errors (empty catches, `any`, unused vars) and optionally adding Prettier and splitting `ChatBot.tsx` will strengthen the report.
