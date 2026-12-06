/**
 * Discovery + reactive store for local coding-agent sessions.
 *
 * Each agent CLI (Claude Code, Codex, OpenCode, Pi, Hermes) plugs in through an `AgentAdapter`
 * that owns its own on-disk format, status semantics and resume command —
 * see `src/store/agent-adapters/`. This module only holds the shared shape
 * and merges every adapter's sessions into one sorted, watched list.
 */

import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";

import chokidar from "chokidar";
import { createSignal } from "solid-js";

import {
  linkHerdrSessions,
  type HerdrLink,
  type HerdrSnapshot,
  type HerdrSource,
} from "~/store/herdr";

/** Threshold: session untouched longer than this is "archived" (won't show in compact list). */
export const DORMANT_AFTER_MS = 7 * 86_400 * 1000;

export type AgentProvider = "claude-code" | "codex" | "opencode" | "pi" | "hermes";

/** Two-letter harness badge + display name, per provider. */
export const HARNESS: Record<AgentProvider, { code: string; name: string }> = {
  "claude-code": { code: "cc", name: "Claude Code" },
  codex: { code: "cx", name: "Codex" },
  opencode: { code: "oc", name: "OpenCode" },
  pi: { code: "pi", name: "Pi" },
  hermes: { code: "hm", name: "Hermes" },
};

/** Agents-zone filter: every harness, or just one. */
export type AgentsFilter = "all" | AgentProvider;

export type AgentStatus =
  /** Waiting for you (permission/question) — known only via herdr. */
  | "live-blocked"
  | "live-busy"
  /** Finished its turn, not looked at yet — known only via herdr. */
  | "live-done"
  | "live-idle"
  /** Looks busy, but stopped updating — the process likely crashed. */
  | "stale"
  | "dormant"
  | "archived";

export interface AgentSession {
  provider: AgentProvider;
  sessionId: string;
  /** File (or database) the session was read from. */
  sourcePath: string;
  cwd: string;
  cwdShort: string;
  status: AgentStatus;
  lastActivityMs: number;
  customTitle?: string;
  aiTitle?: string;
  displayName: string;
  messageCount: number;
  toolCount: number;
  lastUser?: string;
  lastAssistant?: string;
  gitBranch?: string;
  /** Model id as the agent recorded it (latest turn), e.g. `claude-opus-5`. */
  model?: string;
  /** Shell command that resumes this session when run from `cwd`. */
  resumeCommand: string;
  /** Same, as argv (`[binary, ...args]`) — for launchers that start the agent directly. */
  resumeArgv: string[];
  /** Set when the session is open in a herdr pane. */
  herdr?: HerdrLink;
  /**
   * Position in the list (newest first). Set by the store: last activity for
   * closed sessions, last state change for live ones — see withSortKeys.
   */
  sortKeyMs?: number;
}

/** One agent CLI's session source. */
export interface AgentAdapter {
  provider: AgentProvider;
  /** Files/directories whose changes should trigger a refresh. */
  watchPaths(): string[];
  /** Full scan. Must not throw — a missing install yields `[]`. */
  discover(now: number): AgentSession[];
}

/** Last 3 path parts with leading ellipsis when path is long. Keeps the path's own separator. */
export function cwdShort(cwd: string): string {
  const parts = cwd.split(/[\\/]/).filter((p) => p.length > 0);
  if (parts.length >= 4) {
    const sep = cwd.includes("/") ? "/" : "\\";
    return "…" + parts.slice(-3).join(sep);
  }
  return cwd;
}

/**
 * Compact model label for tight rows: drops the provider prefix, the
 * `claude-` family prefix, date stamps and context-window suffixes.
 *   `claude-opus-5[1m]` → `opus-5` · `anthropic/claude-sonnet-4-5-20250929` → `sonnet-4-5`
 */
export function shortModel(raw: string | undefined): string | undefined {
  if (!raw || raw.startsWith("<")) return undefined; // e.g. Claude's "<synthetic>"
  const m = (raw.split("/").pop() ?? raw)
    .replace(/\[[^\]]*\]$/, "")
    .replace(/^claude-/, "")
    .replace(/-\d{8}$/, "");
  return m || undefined;
}

/** Apply the Agents-zone harness filter. Keeps the store's sort order. */
export function filterSessions(arr: AgentSession[], filter: AgentsFilter): AgentSession[] {
  return filter === "all" ? arr : arr.filter((s) => s.provider === filter);
}

/** Compact human-readable age; under a minute reads `now` (no ticking seconds). */
export function formatAge(ts: number, now: number): string {
  if (!ts) return "—";
  const delta = (now - ts) / 1000;
  if (delta < 60) return "now";
  if (delta < 3600) return `${Math.floor(delta / 60)}m`;
  if (delta < 86_400) return `${Math.floor(delta / 3600)}h`;
  return `${Math.floor(delta / 86_400)}d`;
}

const STATUS_RANK: Record<AgentStatus, number> = {
  "live-blocked": 0,
  "live-busy": 1,
  "live-done": 2,
  "live-idle": 3,
  "stale": 4,
  "dormant": 5,
  "archived": 6,
};

/** Is the agent process running (as far as we can tell)? */
export function isLive(status: AgentStatus): boolean {
  return status.startsWith("live-");
}

/**
 * Most recently active first; status only breaks ties. Archived sessions
 * always go last — the dashboard strip hides them and relies on that to keep
 * cursor indices aligned with the full list.
 */
export function sortSessions(arr: AgentSession[]): AgentSession[] {
  const key = (s: AgentSession) => s.sortKeyMs ?? s.lastActivityMs;
  return arr.slice().sort((a, b) => {
    const archived = Number(a.status === "archived") - Number(b.status === "archived");
    if (archived !== 0) return archived;
    const recency = key(b) - key(a);
    if (recency !== 0) return recency;
    return STATUS_RANK[a.status] - STATUS_RANK[b.status];
  });
}

export interface StateMemory {
  status: AgentStatus;
  since: number;
}

/**
 * Sort keys that don't churn. A working agent writes its session file all
 * the time; sorting by that made rows swap on every write. Live sessions are
 * keyed by their last activity *as of their last state change* — they move
 * once when they start or finish (both write), not on every write — and
 * closed ones by their last activity. Using activity rather than the wall
 * clock means a "change" that is only new information (herdr answering after
 * the first scan) doesn't reshuffle the list.
 * `memory` carries state across refreshes (keyed by provider + session id).
 */
export function withSortKeys(
  sessions: AgentSession[],
  memory: Map<string, StateMemory>,
): AgentSession[] {
  const seen = new Set<string>();
  const out = sessions.map((s) => {
    const id = `${s.provider}:${s.sessionId}`;
    seen.add(id);
    const prev = memory.get(id);
    const since = prev && prev.status === s.status ? prev.since : s.lastActivityMs;
    memory.set(id, { status: s.status, since });
    return { ...s, sortKeyMs: isLive(s.status) ? since : s.lastActivityMs };
  });
  for (const id of memory.keys()) if (!seen.has(id)) memory.delete(id);
  return out;
}

// ─── Reactive store ─────────────────────────────────────────────────────────

export interface AgentsStore {
  sessions: () => AgentSession[];
  /** Latest herdr snapshot (undefined without herdr). */
  herdr: () => HerdrSnapshot | undefined;
  refresh: () => void;
  dispose: () => Promise<void>;
}

const DEBOUNCE_MS = 200;
/** Cap on debounce deferral, so a session streaming non-stop still refreshes. */
const DEBOUNCE_MAX_WAIT_MS = 1000;
/**
 * The watcher ignores paths that don't exist yet (agent installed, or first
 * session started, after tuiboard launched) — poll for them this often.
 */
const MISSING_PATH_POLL_MS = 5000;

/**
 * Reactive store of local agent sessions. Watches every adapter's paths and,
 * on a change, re-scans only the adapter that owns the changed path (short
 * debounce). Initial scan is eager.
 */
export function createAgentsStore(
  adapters: AgentAdapter[],
  {
    missingPathPollMs = MISSING_PATH_POLL_MS,
    herdr,
  }: { missingPathPollMs?: number; herdr?: HerdrSource } = {},
): AgentsStore {
  const [sessions, setSessions] = createSignal<AgentSession[]>([]);
  const byAdapter = new Map<AgentAdapter, AgentSession[]>();

  function scan(adapter: AgentAdapter, now: number): void {
    try {
      byAdapter.set(adapter, adapter.discover(now));
    } catch {
      // One broken adapter must not blank out the others; keep its last list.
    }
  }

  const stateMemory = new Map<string, StateMemory>();
  function publish(): void {
    const all = [...byAdapter.values()].flat();
    const linked = linkHerdrSessions(all, herdr?.snapshot());
    setSessions(sortSessions(withSortKeys(linked, stateMemory)));
  }
  herdr?.onChange(publish);

  function refresh(): void {
    const now = Date.now();
    for (const adapter of adapters) scan(adapter, now);
    publish();
  }

  refresh();

  const watched = adapters.flatMap((adapter) =>
    adapter.watchPaths().map((p) => ({ root: resolve(p), adapter })),
  );
  const owners = (path: string) => {
    const abs = resolve(path);
    return new Set(
      watched
        .filter((w) => abs === w.root || abs.startsWith(w.root + sep))
        .map((w) => w.adapter),
    );
  };

  const pending = new Set<AgentAdapter>();
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let firstPendingAt = 0;
  const flush = () => {
    debounceTimer = undefined;
    const now = Date.now();
    for (const adapter of pending) scan(adapter, now);
    pending.clear();
    publish();
  };
  const onChange = (path: string) => {
    const hit = owners(path);
    if (hit.size === 0) return;
    for (const adapter of hit) pending.add(adapter);
    const now = Date.now();
    if (debounceTimer) clearTimeout(debounceTimer);
    else firstPendingAt = now;
    const wait = Math.min(DEBOUNCE_MS, firstPendingAt + DEBOUNCE_MAX_WAIT_MS - now);
    debounceTimer = setTimeout(flush, Math.max(0, wait));
  };

  const roots = [...new Set(watched.map((w) => w.root))];
  const watcher = chokidar.watch(
    roots.filter((r) => existsSync(r)),
    { ignoreInitial: true, depth: 3 },
  );
  watcher.on("add", onChange);
  watcher.on("addDir", onChange);
  watcher.on("change", onChange);
  watcher.on("unlink", onChange);

  let missing = roots.filter((r) => !existsSync(r));
  const missingPoll = setInterval(() => {
    const appeared = missing.filter((r) => existsSync(r));
    if (appeared.length === 0) return;
    missing = missing.filter((r) => !appeared.includes(r));
    watcher.add(appeared);
    for (const root of appeared) onChange(root);
    if (missing.length === 0) clearInterval(missingPoll);
  }, missingPathPollMs);
  missingPoll.unref?.();
  if (missing.length === 0) clearInterval(missingPoll);

  async function dispose() {
    if (debounceTimer) clearTimeout(debounceTimer);
    clearInterval(missingPoll);
    herdr?.dispose();
    await watcher.close();
  }

  return { sessions, herdr: () => herdr?.snapshot(), refresh, dispose };
}
