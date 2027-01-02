import { join } from "node:path";
import {
  type Blocker,
  type IStorage,
  type NodeRun,
  parseJson,
  parseYaml,
  type RunRef,
  readIfExists,
  readState,
  runDirOf,
  type State,
} from "@yok/sdk";
import { isRunLive } from "@yok/sdk/internal";
import * as z from "zod";
import { type WorkflowNode, WorkflowSchema } from "./workflow/types.ts";

const BAR_CELLS = 10;
const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const YELLOW = "\x1b[33m";
const RESET = "\x1b[0m";

// Claude sends `used_percentage: null` early in a session, so every field is nullish.
const StatuslineInputSchema = z.looseObject({
  model: z.looseObject({ display_name: z.string().nullish() }).nullish(),
  context_window: z.looseObject({ used_percentage: z.number().nullish() }).nullish(),
});
type StatuslineInput = z.infer<typeof StatuslineInputSchema>;

type Workflow = Readonly<{ total: number; stages: ReadonlyMap<string, string> }>;

const paint = (color: string, text: string): string => `${color}${text}${RESET}`;

const TMUX_STYLES: Readonly<Record<string, string>> = {
  [GREEN]: "#[fg=green]",
  [RED]: "#[fg=red]",
  [YELLOW]: "#[fg=yellow]",
  [RESET]: "#[default]",
};

// tmux's status bar shows color codes as text, so its line carries tmux styles instead; a literal
// # would start a style, so it is doubled.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches terminal color codes
const COLOR_CODE = /\x1b\[\d+m/g;
export const toTmuxStyles = (line: string): string =>
  line.replaceAll("#", "##").replace(COLOR_CODE, (code) => TMUX_STYLES[code] ?? "");

const parseInput = (stdin: string): StatuslineInput => {
  const json = parseJson(stdin);
  const parsed = StatuslineInputSchema.safeParse(json.ok ? json.value : {});
  return parsed.success ? parsed.data : {};
};

// The node lists a node holds, keyed as the run's state keys their runs: under the container's id.
// An include's nodes live in another file, so they get no stage label.
const listChildren = (node: WorkflowNode): readonly (readonly WorkflowNode[])[] => {
  if (node.type === "loop" || node.type === "parallel" || node.type === "group") {
    return [node.nodes];
  }
  if (node.type !== "switch") return [];
  return [...node.cases.map((c) => c.nodes), ...(node.default === undefined ? [] : [node.default])];
};

const collectStages = (
  nodes: readonly WorkflowNode[],
  parents: readonly string[],
): [string, string][] =>
  nodes.flatMap((node) => {
    const path = [...parents, node.id];
    const own: [string, string][] =
      node.type === "agent" && node.stage !== undefined ? [[path.join("/"), node.stage]] : [];
    return [...own, ...listChildren(node).flatMap((children) => collectStages(children, path))];
  });

const readWorkflow = async (runDir: string): Promise<Workflow | null> => {
  const path = join(runDir, "workflow.yaml");
  const text = await readIfExists(path);
  if (text === null) return null;
  const yaml = parseYaml(text, path);
  const parsed = WorkflowSchema.safeParse(yaml.ok ? yaml.value : null);
  if (!parsed.success) return null;
  return { total: parsed.data.nodes.length, stages: new Map(collectStages(parsed.data.nodes, [])) };
};

// The running node and every container above it, outermost first.
type Running = readonly (readonly [string, NodeRun])[];

const findRunning = (nodes: Readonly<Record<string, NodeRun>>): Running => {
  const entry = Object.entries(nodes).find(([, run]) => run.status === "running");
  if (entry === undefined) return [];
  return [entry, ...findRunning(entry[1].nodes ?? {})];
};

const nodeLabel = (running: Running, workflow: Workflow | null): string => {
  const path = running.map(([id]) => id);
  const id = path.at(-1);
  const stage = workflow?.stages.get(path.join("/"));
  const label = running
    .map(([part, run]) => (run.iteration === undefined ? part : `${part} #${run.iteration}`))
    .join(" › ");
  return stage === undefined || stage === id ? label : `${label} (stage ${stage})`;
};

const progressBar = (done: number, total: number): string => {
  const filled = Math.min(BAR_CELLS, Math.round((done / total) * BAR_CELLS));
  return `[${"▓".repeat(filled)}${"░".repeat(BAR_CELLS - filled)}] ${done}/${total}`;
};

const elapsed = (startedAt: string, now: number): string => {
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
};

const clockOf = (iso: string): string =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });

const FINISHED: Readonly<Record<string, string>> = {
  completed: paint(GREEN, "✓ completed"),
  failed: paint(RED, "✗ failed"),
  cancelled: paint(RED, "✗ cancelled"),
};

// Phrased around the words the screen checks look for, such as "limit".
const blockedText = (blocker: Blocker): string => {
  if (blocker.reason === "question") return "needs your answer";
  if (blocker.reason === "usage-limit") return `paused until ${clockOf(blocker.details.resumeAt)}`;
  if (blocker.reason === "api-error")
    return `API error, retrying at ${clockOf(blocker.details.resumeAt)}`;
  if (blocker.reason === "approval")
    return `approve ${blocker.details.file.slice("artifacts/".length)}`;
  if (blocker.reason === "trigger") return "Waiting for merge";
  if (blocker.reason === "run-request") return "wants to start a run";
  return blocker.reason === "stuck" ? "stuck" : "agent error";
};

const runPart = (state: State, running: Running, workflow: Workflow | null): string[] => {
  const finished = FINISHED[state.status];
  if (finished !== undefined) return [`▸ ${finished}`];
  const newest = state.blockers.at(-1);
  if (newest !== undefined) return [`▸ ${paint(YELLOW, `⏸ ${blockedText(newest)}`)}`];
  if (running.length === 0) return [];
  return [`▸ ${paint(GREEN, nodeLabel(running, workflow))}`];
};

const trailing = (
  state: State,
  running: Running,
  input: StatuslineInput,
  now: number,
): string[] => {
  const startedAt = running.at(-1)?.[1].startedAt;
  const showElapsed = isRunLive(state.status) && startedAt;
  const percentage = input.context_window?.used_percentage;
  return [
    ...(showElapsed ? [elapsed(showElapsed, now)] : []),
    ...(input.model?.display_name ? [input.model.display_name] : []),
    ...(percentage == null ? [] : [`ctx ${Math.round(percentage)}%`]),
  ];
};

// The line Claude Code shows for a yok run session. Reads the run's saved state without a
// lock and never writes; the caller prints it.
export const renderStatusline = async (
  storage: IStorage,
  stdin: string,
  run: RunRef | undefined,
): Promise<string> => {
  if (run === undefined) return "yok · starting";
  const runDir = runDirOf(run.cwd, run.name);
  const [state, workflow] = await Promise.all([
    readState(run, storage).catch(() => null),
    readWorkflow(runDir).catch(() => null),
  ]);
  const head = `yok ${run.name}`;
  if (state === null) return head;
  const running = findRunning(state.nodeRuns);
  const done = Object.values(state.nodeRuns).filter((node) => node.status !== "running").length;
  const total = workflow?.total ?? 0;
  const progress = total === 0 ? [] : [progressBar(done, total)];
  const first = [head, ...runPart(state, running, workflow), ...progress].join(" ");
  return [first, ...trailing(state, running, parseInput(stdin), Date.now())].join(" · ");
};
