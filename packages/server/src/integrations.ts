import { existsSync } from "node:fs";
import { type Exec, loadEnv, loadStartConfig, processEnv, readBitbucketAuth } from "@yok/sdk";
import type { User } from "@yok/sdk/internal";
import { Hono } from "hono";
import { html, raw } from "hono/html";
import type { Vars } from "./api.ts";
import type { IdentityDeps } from "./identity.ts";
import { framePage } from "./page-frame.ts";
import { homeEnvPath } from "./protocol.ts";

// as: the account's name, or null when none is known
export type ServiceState = Readonly<{ connected: boolean; as: string | null }>;
export type Integrations = Readonly<Record<"github" | "bitbucket" | "slack", ServiceState>>;
export type IntegrationDeps = IdentityDeps & Readonly<{ exec: Exec }>;

// The same env a run of the project would post to Slack with.
const canPostToSlack = async (path: string): Promise<boolean> => {
  const checkout = await loadStartConfig(null, path);
  if (!checkout.ok || checkout.value.config.notifier?.enabled !== true) return false;
  const env = await loadEnv(checkout.value, { env: {}, agent: "claude" }, path);
  return env.ok && Boolean({ ...processEnv(), ...env.value }.SLACK_BOT_TOKEN);
};

const isAnyTrue = async (checks: readonly Promise<boolean>[]): Promise<boolean> =>
  (await Promise.all(checks)).includes(true);

// Reads only whether each key is set. No key's value leaves this function.
export const readIntegrations = async (
  deps: IntegrationDeps,
  user: User | null,
): Promise<Integrations> => {
  const projects = Object.values(await deps.storage.projects.list());
  const paths = projects.map(({ path }) => path).filter((path) => existsSync(path));
  // The home stands in for a project, so its own .env counts before the first project is added.
  const bitbucket = {
    connected: await isAnyTrue(
      [deps.home, ...paths].map(
        async (path) => (await readBitbucketAuth(path, deps.home)) !== null,
      ),
    ),
    as: null,
  };
  if (user !== null) {
    const { github } = user.accounts;
    return {
      github: { connected: github?.token !== undefined, as: github?.login ?? null },
      bitbucket,
      // Slack gives yok the member id alone, which means nothing to its owner
      slack: { connected: user.slack !== undefined, as: null },
    };
  }
  // It prints the token, so only its exit code is read.
  const { code } = await deps.exec("gh", ["auth", "token"], deps.home);
  return {
    github: { connected: code === 0, as: null },
    bitbucket,
    slack: { connected: await isAnyTrue(paths.map(canPostToSlack)), as: null },
  };
};

const STYLE = `.table li { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 24px; padding: 18px 20px; }
.table li:has([open]) { align-items: flex-start; }
.service { flex: 1 1 300px; min-width: 0; display: flex; flex-direction: column; gap: 3px; color: var(--muted); }
.service h2 { color: var(--fg); }
.state { flex: 0 1 220px; min-width: 0; }
.state .mark { white-space: normal; overflow-wrap: anywhere; }
.act { flex: 0 0 130px; display: flex; align-items: center; min-height: 38px; }
.act form { margin: 0; }
summary { display: flex; align-items: center; min-height: 38px; cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
/* Opened, the words take the width of the last two columns. */
.act p { width: 374px; margin: 4px 0 0 -244px; font-size: 14px; color: var(--muted); overflow-wrap: anywhere; }
.act code { font-family: var(--mono); font-size: 13px; color: var(--fg); }
@media (max-width: 760px) {
  .act:has([open]) { flex: 1 1 100%; }
  .act p { width: auto; margin-left: 0; }
  summary { min-height: 44px; }
}`;

type Html = ReturnType<typeof html>;

// The same marks page-shared.ts draws for done and none; the browser's code cannot load here.
const MARKS = {
  done: '<path d="M3 8.6l3.2 3.2L13 4.8"/>',
  none: '<circle cx="8" cy="8" r="5.6"/>',
} as const;

const stateMark = ({ connected, as }: ServiceState): Html => {
  const state = connected ? "done" : "none";
  const words = as === null ? "Connected" : `Connected as ${as}`;
  return html`<span class="mark" data-state="${state}"><svg viewBox="0 0 16 16" aria-hidden="true">${raw(MARKS[state])}</svg>${connected ? words : "Not connected"}</span>`;
};

const howTo = (words: Html): Html =>
  html`<details><summary class="link">How to connect</summary><p>${words}</p></details>`;

const disconnect = (action: string, service: string): Html =>
  html`<form method="post" action="${action}"><button class="button" aria-label="Disconnect ${service}">Disconnect</button></form>`;

// With no sign-in the keys live in the person's own files, so there is nothing for yok to
// disconnect: a connected row still says how to connect, which is also how to change a key.
const githubAction = ({ connected }: ServiceState, user: User | null): Html => {
  if (user === null) return howTo(html`Run <code>gh auth login</code> on this machine.`);
  return connected
    ? disconnect("/integrations/github/disconnect", "GitHub")
    : html`<a class="button" href="/auth/github?next=%2Fintegrations" aria-label="Connect GitHub">Connect</a>`;
};

const slackAction = ({ connected }: ServiceState, user: User | null): Html => {
  if (user === null) {
    return howTo(
      html`Put <code>SLACK_BOT_TOKEN</code> and <code>SLACK_CHANNEL_ID</code> in a project's <code>.env</code>, and <code>notifier: { type: slack }</code> in its <code>orchestrate.config.yaml</code>.`,
    );
  }
  return connected
    ? disconnect("/integrations/slack/unlink", "Slack")
    : howTo(
        html`Type <code>@yok login</code> in the yok Slack channel, and open the link it sends.`,
      );
};

const bitbucketAction = (home: string): Html =>
  howTo(
    html`Put <code>BITBUCKET_EMAIL</code> and <code>BITBUCKET_API_TOKEN</code> in <code>${homeEnvPath(home)}</code>, or in a project's <code>.env</code>.`,
  );

type Row = Readonly<{ service: string; does: string; state: ServiceState; action: Html }>;

const serviceRow = ({ service, does, state, action }: Row): Html => html`<li>
<div class="service"><h2>${service}</h2><span>${does}</span></div>
<div class="state">${stateMark(state)}</div>
<div class="act">${action}</div></li>`;

export const integrationsPage = (
  { github, bitbucket, slack }: Integrations,
  { user, gated, home }: Readonly<{ user: User | null; gated: boolean; home: string }>,
): Html =>
  framePage({
    title: "Integrations",
    item: "integrations",
    gated,
    style: STYLE,
    body: html`<div class="table"><ul>${[
      {
        service: "GitHub",
        does: "Opens and merges pull requests as you.",
        state: github,
        action: githubAction(github, user),
      },
      {
        service: "Bitbucket",
        does: "Opens pull requests and answers comments.",
        state: bitbucket,
        action: bitbucketAction(home),
      },
      {
        service: "Slack",
        does: "Sends you updates, and starts runs from @yok.",
        state: slack,
        action: slackAction(slack, user),
      },
    ].map(serviceRow)}</ul></div>`,
  });

// Mounted at / by createRoot, behind the host guard and requireCaller. The routes that connect
// and disconnect sit with the sign-in they change, in identity.ts.
export const integrationRoutes = (deps: IntegrationDeps) =>
  new Hono<{ Variables: Vars }>().get("/integrations", async (c) => {
    const user = c.get("caller")?.user ?? null;
    const { gated, home } = deps;
    return c.html(integrationsPage(await readIntegrations(deps, user), { user, gated, home }));
  });
