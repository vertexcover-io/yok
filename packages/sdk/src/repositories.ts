import type * as z from "zod";
import type {
  AuditAwaitingOutcome,
  AuditFixPatch,
  AuditName,
  AuditPendingWork,
  AuditRecord,
  AuditReport,
  AuditResult,
  AuditResultEvent,
  AuditResultEventDraft,
  AuditRun,
  AuditRunFilter,
  AuditStart,
} from "./audits.ts";
import type { AgentReply, Comment, ImportedComment, RunState } from "./comments.ts";
import type { Event, EventSchema, Result, State } from "./contracts.ts";
import type { CommentDraft } from "./events.ts";
import type { Project, RunDraft, RunSession, WorkflowRun } from "./registry.ts";
import type { Fire, Trigger, TriggerDraft } from "./triggers.ts";
import type { ApiToken, User, UserEntry } from "./users.ts";

// What a GitHub sign-in learns of the person, and the token it was granted.
export type GitHubSignIn = Readonly<{
  id: number;
  login: string;
  name: string;
  email: string;
  token: string;
}>;

// A person's account at another service: github, slack, and later others. providerId is the
// service's permanent id for the person; a token is kept only for a service yok acts through.
export type UserAccount = Readonly<{
  provider: string;
  providerId: string;
  username?: string;
  token?: string;
}>;

export interface IUserRepository {
  list(): Promise<readonly UserEntry[]>;
  find(id: string): Promise<User | undefined>;
  findByAccount(provider: string, providerId: string): Promise<UserEntry | undefined>;
  saveGitHubUser(input: GitHubSignIn): Promise<UserEntry>;
  addUserAccount(userId: string, account: UserAccount): Promise<void>;
  removeUserAccount(userId: string, provider: string): Promise<void>;
  // Stamps the time a sign-in was refused and deletes the user's CLI tokens in the same write, or
  // clears the stamp with null.
  setAccessRevokedAt(userId: string, at: string | null): Promise<void>;
  // Only the SHA-256 of a CLI token is stored, never the token. Undefined, storing nothing, while
  // the user's access is ended.
  createToken(userId: string, name: string, tokenHash: string): Promise<ApiToken | undefined>;
  findToken(tokenHash: string): Promise<ApiToken | undefined>;
  // oldest first
  listTokens(userId: string): Promise<readonly ApiToken[]>;
  // false when the user has no such token
  deleteToken(userId: string, tokenId: string): Promise<boolean>;
  // Writes last-used only when it was never set or is over 5 minutes old, so a busy CLI does not
  // write on every call.
  touchToken(tokenId: string, at: Date): Promise<void>;
  // Only for `yok import-files`: stores the user under its old id. Deleted with that command.
  importUser(id: string, user: ImportedUser): Promise<Result<void>>;
}

// A user as users.json held it, for `yok import-files`.
export type ImportedUser = Readonly<{
  name: string;
  email: string;
  github?: Readonly<{ id: number; login: string; token?: string | undefined }> | undefined;
  slack?: string | undefined;
}>;

export interface IRunRepository {
  findRun(runId: string): Promise<WorkflowRun | undefined>;
  // every project's runs with that name, newest first
  findRunsByName(name: string): Promise<readonly WorkflowRun[]>;
  listRuns(): Promise<readonly WorkflowRun[]>;
  // rejects when run.project has no row: a project removed meanwhile keeps no new run
  addRun(run: RunDraft): Promise<void>;
  // its events and artifact rows go with it
  removeRun(runId: string): Promise<void>;
  initRun(runId: string, name: string, state: State): Promise<Result<void>>;
  // undoes initRun: the name, state and events go, so init can run again
  releaseRun(runId: string): Promise<void>;
  setTerminal(runId: string, terminal: string): Promise<void>;
  linkSession(runId: string, session: RunSession): Promise<void>;
  // In seq order. When afterSeq is given, only the events with a higher seq: storing an event
  // relies on this, so an implementation must not return the whole log instead.
  readEvents(runId: string, afterSeq?: number): Promise<readonly Event[]>;
  readEvent(runId: string, eventId: string): Promise<Event | undefined>;
  // null before init
  readState(runId: string): Promise<State | null>;
  appendEvent(runId: string, input: AppendInput): Promise<Appended>;
  // Only for `yok import-files`: the run, its state and its events as an older yok kept them.
  // Fails when the run id is stored, or with initRun's message when the project holds the name.
  importRun(input: ImportedRun): Promise<Result<void>>;
}

export type ImportedRun = Readonly<{
  run: RunDraft;
  state: State | null;
  events: readonly Event[];
}>;

// exists: the event id was stored already, and that event comes back. conflict: another writer
// stored an event since the caller read, so nothing was written.
export type Appended =
  | Readonly<{ kind: "stored"; event: Event }>
  | Readonly<{ kind: "exists"; event: Event }>
  | Readonly<{ kind: "conflict" }>;

// expectedSeq is the run's last stored seq that the caller folded its state from; the append is
// a conflict when the run's last seq is anything else.
export type AppendInput = Readonly<{ event: Event; state: State | null; expectedSeq: number }>;

export interface IProjectRepository {
  list(): Promise<Readonly<Record<string, Project>>>;
  find(name: string): Promise<Project | undefined>;
  // the project at FOLDER, added for the server when there is none
  findOrAddFolder(folder: string): Promise<string>;
  add(name: string, project: Project): Promise<Result<void>>;
  // false when there is no such project; rejects while a run row still points at it
  remove(name: string): Promise<boolean>;
}

// A draft once the server has turned its place into an artifacts row: null for the whole run.
export type StoredDraft = Omit<CommentDraft, "place"> & Readonly<{ artifactId: string | null }>;

// Who wrote a comment or a reply from the page, and whether the run was going then.
export type CommentAuthor = Readonly<{ userId?: string | undefined; runState: RunState }>;

// Ids run c1, c2, … within a run, one past the highest stored. Each write reads and writes in one
// transaction, so the server and an orchestrate command can change a run's comments at once.
export interface ICommentRepository {
  list(runId: string): Promise<readonly Comment[]>;
  add(
    runId: string,
    drafts: readonly StoredDraft[],
    by: CommentAuthor,
  ): Promise<readonly Comment[]>;
  addUserReply(
    runId: string,
    id: string,
    text: string,
    by: CommentAuthor,
  ): Promise<Result<Comment>>;
  // refuses a reply with no text
  reply(runId: string, id: string, reply: AgentReply): Promise<Result<Comment>>;
  // marks the comments still open as typed now, and returns them; one whose thread grew since stays
  // as it was
  markDelivered(runId: string, delivered: readonly Comment[]): Promise<readonly Comment[]>;
  // the runs holding an agent comment still sent or delivered
  listRunsWithOpenAgentComments(): Promise<readonly string[]>;
  // Only for `yok import-files`: keeps the old comment ids, skipping one already stored; each goes
  // on its file's newest artifacts row, made when there is none.
  importComments(runId: string, comments: readonly ImportedComment[]): Promise<void>;
}

// One row of the artifacts table: a file or link a step delivered.
export type ArtifactRow = Readonly<{
  id: string;
  runId: string;
  nodeRunId: string | null;
  type: string | null;
  name: string | null;
  // a file, relative to the run folder
  path: string | null;
  // or a link, such as a pull request
  url: string | null;
  // null until an artifact.updated event names the row; the reader checks its shape
  metadata: unknown;
  createdAt: string;
}>;

export interface IArtifactRepository {
  // the run's rows, oldest first
  list(runId: string): Promise<readonly ArtifactRow[]>;
  // The newest row for the path, or a new one with no step when the run has none for it.
  ensureForPath(runId: string, path: string): Promise<ArtifactRow>;
}

export interface ITriggerRepository {
  list(): Promise<readonly Trigger[]>;
  find(project: string, name: string): Promise<Trigger | undefined>;
  // Adds the trigger, or updates the one with the same project, name and workflow (keeping its
  // id and createdAt). Refused when, in the same project, the name belongs to another workflow or
  // the workflow to another name; the error is the trigger it clashes with.
  save(draft: TriggerDraft): Promise<Result<Trigger, Trigger>>;
  remove(id: string): Promise<boolean>;
  // False, and nothing written, if the trigger was removed or its schedule changed since read.
  setNextFireAt(trigger: Trigger, nextFireAt: string): Promise<boolean>;
  // Stores nothing for a trigger removed meanwhile: its fire log went with it.
  appendFire(fire: Fire): Promise<void>;
  // The last LIMIT fires, in the order they were appended.
  readFires(triggerId: string, limit: number): Promise<readonly Fire[]>;
  // Only for `yok import-files`: stores the trigger under its old id; fails when that id is stored.
  importTrigger(trigger: Trigger): Promise<Result<void>>;
}

export type EventDraft = Omit<z.input<typeof EventSchema>, "schemaVersion" | "seq">;

export interface IAuditRepository {
  // Stores the audit run as running, or sets the one this run already holds back to running with
  // this period and commits, keeping its id. Refused, naming the run, when another run holds the
  // project, audit and period. Rejects when the run or the project has no row.
  start(start: AuditStart): Promise<Result<AuditRun>>;
  // Sets the status and makes the audit run's metrics and results exactly the listed ones, but
  // keeps an unlisted result that has events. Refused, with nothing written, for an unknown audit
  // run or a result id that does not start with `AUDIT_RUN_ID:`.
  finish(auditRunId: string, report: AuditReport): Promise<Result<AuditRun>>;
  // newest period first
  list(project: string, audit: AuditName, filter?: AuditRunFilter): Promise<readonly AuditRun[]>;
  read(auditRunId: string): Promise<AuditRecord | undefined>;
  // Appends a click or a run start with a new id and the current time. Append-only: there is no
  // update or delete. Rejects when the result or startedRunId has no row.
  addEvent(draft: AuditResultEventDraft): Promise<AuditResultEvent>;
  // the result's newest click (accepted, rejected or undone); undefined before the first click
  decision(resultId: string): Promise<AuditResultEvent | undefined>;
  // the result's newest apply_started or revert_started; undefined before yok starts a run
  run(resultId: string): Promise<AuditResultEvent | undefined>;
  // Merges commit, pr or error into the result's fix and stamps fix.at with the current time,
  // keeping summary, diff and prompt; a commit or pr drops an earlier error, an error keeps the
  // commit. clear removes commit, pr, error and at. Refused for an unknown result or one with no fix.
  setFix(resultId: string, patch: AuditFixPatch): Promise<Result<AuditResult>>;
  // The project's results whose newest click still owes work, oldest click first: accepted with
  // no commit (apply), or undone with a commit (revert). Not listed once yok wrote the matching
  // apply_started or revert_started after that click, or once an error was written at or after
  // it. A result with no fix is never listed.
  pendingWork(project: string): Promise<readonly AuditPendingWork[]>;
  // The project's results whose newest run start has no outcome written since, oldest start
  // first: no commit, pr or error stamped at or after it, and for a revert the commit still there.
  // Clicks made since are listed too; the caller decides what they mean.
  awaitingOutcome(project: string): Promise<readonly AuditAwaitingOutcome[]>;
}

export interface IStorage {
  users: IUserRepository;
  runs: IRunRepository;
  projects: IProjectRepository;
  comments: ICommentRepository;
  artifacts: IArtifactRepository;
  triggers: ITriggerRepository;
  audits: IAuditRepository;
  close(): Promise<void>;
}
