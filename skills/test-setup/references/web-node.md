# JavaScript and TypeScript

## Contents

- Unit tests: what to pick
- E2e tests: what to pick
- Set up Vitest
- Set up Playwright
- Set up e2e for an API or a command line
- Traps

## Unit tests: what to pick

| The package | Pick | Why |
|---|---|---|
| React Native or Expo | Jest, with the preset its version documents (`jest-expo` for Expo) | Metro's transforms and native mocks are only maintained for Jest |
| Runs on Bun and has no Vite, Next.js or other bundler | `bun test` | built in: no dependency and no config |
| Angular | the runner `ng test` uses in its version | the CLI owns the config |
| Has Jest configured with working transforms, but no tests | Jest | the hard part is done; moving gains little |
| Everything else: Vite, Next.js, Node API, command line, library | Vitest | reads TypeScript and ES modules with no transform setup, and shares the Vite config when there is one |

Alternatives to offer beside Vitest: Jest, when the team's other repositories use it; `node:test`,
for a library that wants no dependencies.

**Components:** add Testing Library for the UI framework and `jsdom`. Query by role and label. Next.js
async server components do not render in jsdom: e2e covers those.

**Network:** fake at the network with MSW, once a test needs it. Leave it out of the setup.

## E2e tests: what to pick

| The surface | Pick | Why |
|---|---|---|
| Web pages | Playwright | starts the app itself, waits for elements by itself, runs three browser engines, and yok's qa stage can record its runs |
| An HTTP API with no pages | the unit runner, as a second project, calling the running server | no browser needed, and one tool to learn |
| A command line | the unit runner, as a second project, running the built command | the same |
| React Native or Expo app | Maestro | one flow file drives iOS and Android; mark it unguided |

Alternative to offer beside Playwright: Cypress, when the team already writes it.

The commands below are written for npm. Use the project's own package manager in their place.

## Set up Vitest

1. Install `vitest`. For components also `jsdom`, `@testing-library/react` (or the one for the UI
   framework), `@testing-library/user-event` and `@testing-library/jest-dom`.
2. Write `vitest.config.ts`. With a `vite.config.ts`, merge it so aliases and plugins are shared:

   ```ts
   import { defineConfig, mergeConfig } from "vitest/config";
   import viteConfig from "./vite.config";

   export default mergeConfig(
     viteConfig,
     defineConfig({
       test: {
         environment: "jsdom",
         include: ["src/**/*.test.{ts,tsx}"],
         setupFiles: ["./vitest.setup.ts"],
         restoreMocks: true,
       },
     }),
   );
   ```

   When `vite.config.ts` exports a function, call it inside `defineConfig((env) => mergeConfig(viteConfig(env), ...))`.
   Without a Vite config, use `defineConfig` alone; a package with no components leaves out
   `environment` and `setupFiles`.
3. For components, write `vitest.setup.ts`:

   ```ts
   import "@testing-library/jest-dom/vitest";
   import { cleanup } from "@testing-library/react";
   import { afterEach } from "vitest";

   // Testing Library only cleans up by itself when the runner's globals are on.
   afterEach(cleanup);
   ```

4. Make sure the `include` of `tsconfig.json` covers the tests, the configs and `vitest.setup.ts`.
5. Script: `"test": "vitest run"`. One file: `npx vitest run {FILE}`.

## Set up Playwright

1. Install `@playwright/test` and, when the project lacks it, `@types/node` for its Node version, since
   the config reads `process.env`. Then install the browser: `npx playwright install chromium` (about 100 MB; on
   Linux CI add `--with-deps`).
2. Write `playwright.config.ts`. Use the project's own build and start commands:

   ```ts
   import { defineConfig, devices } from "@playwright/test";

   const port = Number(process.env.E2E_PORT ?? 4173);
   const baseURL = `http://127.0.0.1:${port}`;

   export default defineConfig({
     testDir: "e2e",
     testMatch: "**/*.e2e.ts",
     timeout: 30_000,
     expect: { timeout: 5_000 },
     fullyParallel: true,
     forbidOnly: Boolean(process.env.CI),
     retries: 0,
     use: { baseURL, trace: "retain-on-failure", screenshot: "only-on-failure" },
     projects: [{ name: "chromium", use: devices["Desktop Chrome"] }],
     webServer: {
       command: `npm run build && npx vite preview --host 127.0.0.1 --port ${port} --strictPort`,
       url: baseURL,
       timeout: 60_000,
       reuseExistingServer: false,
     },
   });
   ```

   - The port comes from `E2E_PORT`, so two checkouts can run at once. Playwright loads this file again
     in every worker: choose a free port before the command starts, never inside the config.
   - `reuseExistingServer: false` keeps a run from testing a server that was already open.
   - Start with Chromium. Add `firefox` and `webkit` when the team supports them and wants the time.
3. Script, which takes a free port first:

   ```json
   "test:e2e": "E2E_PORT=$(node -e \"const s=require('net').createServer().listen(0,()=>{console.log(s.address().port);s.close()})\") playwright test"
   ```

   One file: `npm run test:e2e -- {FILE}`.
4. Add `e2e` and `playwright.config.ts` to the `include` of `tsconfig.json`.
5. Ignore `test-results/` and `playwright-report/`.

**A backend the pages need:** `webServer` takes a list. Start it there too, pointed at a database made
for the run. Playwright starts `webServer` before its `globalSetup`, so a database must be up before
the command: write one script that starts it, runs Playwright and stops it.

## Set up e2e for an API or a command line

Make the runner's config two projects, so each kind runs alone:

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    restoreMocks: true,
    projects: [
      { extends: true, test: { name: "unit", include: ["src/**/*.test.ts"] } },
      {
        extends: true,
        test: { name: "e2e", include: ["e2e/**/*.e2e.ts"], globalSetup: ["./e2e/start-app.ts"], testTimeout: 30_000 },
      },
    ],
  },
});
```

`e2e/start-app.ts` exports a function that:

1. takes a free port by listening on port 0 and closing;
2. starts the app's real entry point with `spawn`, the port in its environment;
3. asks its health route every 100 ms for at most 20 seconds, and throws at once when the process
   exits;
4. hands the address to the tests with `project.provide("baseUrl", baseUrl)`, read there with
   `inject("baseUrl")` and typed by declaring `ProvidedContext` in module `vitest`;
5. returns a function that stops the app.

A command line needs no `globalSetup`: a shared helper runs the built command in a temporary folder
with a temporary home, and returns its exit code and output. When the environment variable
`E2E_TERMINAL_DIR` is set, the helper also writes a transcript. For its format, load yok's `tdd` skill
and read its `references/hermetic-e2e.md`; only a command line needs it.

Scripts: `"test": "vitest run --project unit"`, `"test:e2e": "vitest run --project e2e"`.

## Traps

- **Vite may warn about `configLoader: 'native'`** on the `"./vite.config"` import. The warning breaks
  nothing. Adding `.ts` to the import silences it only where `tsconfig.json` sets
  `allowImportingTsExtensions`.
- **The typecheck breaks on `toBeInTheDocument`** when `vitest.setup.ts` is outside `tsconfig.json`'s
  `include`. The tests still pass, so only the typecheck shows it.
- **Both runners pick up each other's files** when both use `*.test.ts`. The `*.e2e.ts` name and the two
  `include` patterns above keep them apart.
- **Node is too old.** Vitest, jsdom and jest-dom each need a recent Node, and not the same one. Check
  `npm view NAME engines.node` for each against the project's version, and install the newest major
  that fits.
- **A monorepo** gets its config and scripts in the package that has the tests, not at the root, and
  one root script that runs them all through the workspace tool it already has.
