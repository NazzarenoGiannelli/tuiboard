/**
 * Hermes Agent (NousResearch) adapter for the agents store.
 *
 * Reads (read-only):
 *   $HERMES_STATE_DB (tuiboard's own override), else $HERMES_HOME/state.db,
 *   else ~/.hermes/state.db — SQLite, WAL mode
 *     sessions            one row per segment of a conversation (see below)
 *     messages            plain-text transcript, one row per message
 *     session_turn_leases one row per in-flight turn (conversation_id, expires_at)
 *
 * A conversation spans several `sessions` rows. Hermes's pickers list roots,
 * branch children and reset children (a reset starts a new conversation) and
 * hide the rest: subagent runs, tool sessions and compression continuations.
 * A `/compress` seals the current row (`end_reason = 'compression'`) and
 * continues in a child, so the live row is the deepest continuation — this
 * adapter projects such a chain onto its tip, following the same step order as
 * `_CHAIN_STEP_SQL`: a sealed continuation first, then an open one, then the
 * freshest, newest, highest id. `session_turn_leases` is keyed by the top of
 * that chain, not the tip.
 *
 * Liveness: unlike OpenCode/Pi, Hermes keeps a real signal. While a turn runs
 * it holds a lease row, renews `expires_at` well before it lapses and deletes
 * the row when the turn ends. An unexpired lease means the turn is running;
 * an expired one means nothing renewed it. An idle TUI waiting for input still
 * can't be told apart from a closed one, so Hermes sessions are never
 * `live-idle`.
 *
 * Timestamps are unix seconds and Hermes tolerates garbage in them, so every
 * value is checked against the epoch window before it is trusted: one corrupt
 * cell must not produce a `NaN` recency that silently sorts a row to the end.
 */

import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  DORMANT_AFTER_MS,
  cwdShort,
  type AgentAdapter,
  type AgentSession,
  type AgentStatus,
} from "~/store/agents";

/** Sources no human picker lists: worker and tool plumbing, not conversations. */
const INTERNAL_SOURCES = new Set(["kanban", "tool", "oneshot"]);

/** Parents that ended at a reset boundary: their child is a new conversation. */
const RESET_END_REASONS = new Set([
  "session_reset",
  "session_switch",
  "idle",
  "daily",
  "suspended",
  "resume_pending_expired",
]);

/**
 * Seconds in [0, 4.2e9] (~year 2103) are the only epochs Hermes trusts; a TEXT
 * cell or a milliseconds value sneaking into a seconds column is not one.
 */
const MAX_EPOCH_S = 4_200_000_000;

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return p;
}

export function defaultHermesDbPath(env: Record<string, string | undefined> = process.env): string {
  if (env.HERMES_STATE_DB) return expandHome(env.HERMES_STATE_DB);
  if (env.HERMES_HOME) return join(expandHome(env.HERMES_HOME), "state.db");
  // Hermes uses the platform data dir on Windows; elsewhere it lives under $HOME.
  if (process.platform === "win32" && env.LOCALAPPDATA) {
    return join(env.LOCALAPPDATA, "hermes", "state.db");
  }
  return join(homedir(), ".hermes", "state.db");
}

export function classifyHermesStatus(
  now: number,
  lastActivityMs: number,
  leaseExpiresAt: number | undefined,
  archived: boolean,
): AgentStatus {
  if (archived) return "archived";
  // A turn that is running right now outranks the age of the conversation: a
  // long-lived session last touched months ago and resumed today is busy.
  if (leaseExpiresAt !== undefined && leaseExpiresAt > now) return "live-busy";
  if (now - lastActivityMs > DORMANT_AFTER_MS) return "archived";
  // Hermes renews a lease well before it lapses and deletes it on a clean
  // finish, so one that is still here but expired lost its holder mid-turn.
  if (leaseExpiresAt !== undefined) return "stale";
  return "dormant";
}

interface SessionRow {
  id: string;
  parent_session_id: string | null;
  session_key: string | null;
  hidden: number | null;
  source: string | null;
  model: string | null;
  model_config: string | null;
  cwd: string | null;
  git_branch: string | null;
  title: string | null;
  display_name: string | null;
  end_reason: string | null;
  started_at: number | null;
  ended_at: number | null;
  last_activity_at: number | null;
  message_count: number | null;
  tool_call_count: number | null;
  archived: number | null;
  auto_archived: number | null;
}

interface Markers {
  branchedFrom?: string;
  resetFrom?: string;
  delegateFrom?: string;
}

function markersOf(row: SessionRow): Markers {
  if (!row.model_config) return {};
  try {
    const config = JSON.parse(row.model_config);
    const out: Markers = {};
    if (typeof config?._branched_from === "string") out.branchedFrom = config._branched_from;
    if (typeof config?._reset_from === "string") out.resetFrom = config._reset_from;
    if (typeof config?._delegate_from === "string") out.delegateFrom = config._delegate_from;
    return out;
  } catch {
    return {};
  }
}

/** Unix seconds → unix milliseconds, or undefined for a value Hermes wouldn't trust. */
function toMs(seconds: unknown): number | undefined {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return undefined;
  if (seconds < 0 || seconds > MAX_EPOCH_S) return undefined;
  return Math.round(seconds * 1000);
}

/** First non-empty line of a message, trimmed and capped for a row title. */
function firstLine(text: string | undefined): string | undefined {
  return text
    ?.split("\n")
    .find((l) => l.trim().length > 0)
    ?.trim()
    .slice(0, 60);
}

/**
 * Compact id for an untitled row: `local-<64 hex>` shows its first 8 hex,
 * classic `YYYYMMDD_HHMMSS_<hex>` its trailing hex (the date part is shared by
 * every session of that day).
 */
function shortId(id: string): string {
  const bare = id.startsWith("local-") ? id.slice("local-".length) : id;
  const tail = bare.includes("_") ? bare.slice(bare.lastIndexOf("_") + 1) : bare;
  return tail.slice(0, 8) || id.slice(0, 8);
}

interface Chain {
  /** Rows from the listed row down to its live tip. */
  rows: SessionRow[];
  tip: SessionRow;
}

export function readHermesSessions(dbPath: string, now: number): AgentSession[] {
  if (!existsSync(dbPath)) return [];
  let db: Database | undefined;
  try {
    // A zero-byte file opens fine and throws on the first query ("database
    // disk image is malformed"), so guard both.
    if (statSync(dbPath).size === 0) return [];
    db = new Database(dbPath, { readonly: true });

    const rows = db
      .query<SessionRow, []>(
        `SELECT id, parent_session_id, session_key, hidden, source, model, model_config,
                cwd, git_branch, title, display_name, end_reason, started_at, ended_at,
                last_activity_at, message_count, tool_call_count, archived, auto_archived
           FROM sessions`,
      )
      .all();
    // Hidden rows still belong to their conversation's chain, so the graph is
    // built from every row; `hidden` only removes a row from the output.
    const byId = new Map(rows.map((r) => [r.id, r]));
    const markers = new Map(rows.map((r) => [r.id, markersOf(r)]));
    const markerOf = (row: SessionRow): Markers => markers.get(row.id) ?? {};

    // Newest message per session: `last_activity_at` is a rate-limited
    // heartbeat, so a newer message is newer activity than the heartbeat says.
    const newestMessage = new Map<string, number>();
    const messageRows = db
      .query<{ session_id: string; ts: number | null }, []>(
        `SELECT session_id, MAX(timestamp) AS ts FROM messages GROUP BY session_id`,
      )
      .all();
    for (const m of messageRows) {
      const ts = toMs(m.ts);
      if (ts !== undefined) newestMessage.set(m.session_id, ts);
    }

    /** Hermes's `_sql_session_last_active`: freshest of heartbeat, message, start. */
    const freshest = (row: SessionRow): number =>
      Math.max(
        toMs(row.last_activity_at) ?? 0,
        newestMessage.get(row.id) ?? 0,
        toMs(row.started_at) ?? 0,
      );

    /** `_RESET_CHILD_SQL`: the stable marker, or the same-key legacy fallback. */
    const isResetChild = (row: SessionRow): boolean => {
      if (markerOf(row).resetFrom) return true;
      const parent = row.parent_session_id ? byId.get(row.parent_session_id) : undefined;
      return Boolean(
        parent &&
          RESET_END_REASONS.has(parent.end_reason ?? "") &&
          row.session_key &&
          row.session_key === parent.session_key,
      );
    };

    /**
     * One forward step of the compression chain (`_CHAIN_STEP_SQL`): a fork is
     * a separate conversation, so a marker of any kind ends the chain here.
     */
    const isStraightContinuation = (row: SessionRow): boolean => {
      const markers = markerOf(row);
      return (
        row.source !== "tool" &&
        !markers.branchedFrom &&
        !markers.delegateFrom &&
        !isResetChild(row)
      );
    };

    /** Next segment of the same conversation, in Hermes's own preference order. */
    const nextContinuation = (row: SessionRow): SessionRow | undefined => {
      if (row.end_reason !== "compression") return undefined;
      const kids = rows.filter(
        (k) => k.parent_session_id === row.id && isStraightContinuation(k),
      );
      if (kids.length === 0) return undefined;
      const rank = (k: SessionRow) =>
        k.end_reason === "compression" ? 0 : k.ended_at == null ? 1 : 2;
      return kids.reduce((best, k) => {
        const [rb, rk] = [rank(best), rank(k)];
        if (rk !== rb) return rk < rb ? k : best;
        const [fb, fk] = [freshest(best), freshest(k)];
        if (fk !== fb) return fk > fb ? k : best;
        const [sb, sk] = [toMs(best.started_at) ?? 0, toMs(k.started_at) ?? 0];
        if (sk !== sb) return sk > sb ? k : best;
        return k.id > best.id ? k : best;
      });
    };

    const chainOf = (root: SessionRow): Chain => {
      const chain: SessionRow[] = [root];
      const seen = new Set([root.id]);
      let current = root;
      for (;;) {
        const next = nextContinuation(current);
        if (!next || seen.has(next.id)) break;
        seen.add(next.id);
        chain.push(next);
        current = next;
      }
      return { rows: chain, tip: chain[chain.length - 1] as SessionRow };
    };

    /** The lease key: the top of the compression chain this row belongs to. */
    const leaseKey = (row: SessionRow): string => {
      let current = row;
      const seen = new Set([row.id]);
      for (;;) {
        const parentId = current.parent_session_id;
        if (!parentId || seen.has(parentId)) break;
        const parent = byId.get(parentId);
        if (!parent || parent.end_reason !== "compression") break;
        if (!isStraightContinuation(current)) break;
        seen.add(parentId);
        current = parent;
      }
      return current.id;
    };

    // A lease table is the newest part of the schema: on an older install its
    // absence costs the liveness signal, not every session.
    const leases = new Map<string, number>();
    try {
      const leaseRows = db
        .query<{ conversation_id: string | null; expires_at: number | null }, []>(
          `SELECT conversation_id, expires_at FROM session_turn_leases`,
        )
        .all();
      for (const lease of leaseRows) {
        const expiresAt = toMs(lease.expires_at);
        if (lease.conversation_id && expiresAt !== undefined) {
          leases.set(lease.conversation_id, expiresAt);
        }
      }
    } catch {
      // No lease table: every session reads as dormant, which is the old truth.
    }

    // `_LISTABLE_CHILD_SQL`: a root, a branch child or a reset child. Anything
    // else with a parent (subagent run, compression continuation) stays out.
    const isListable = (row: SessionRow): boolean => {
      const parent = row.parent_session_id
        ? byId.get(row.parent_session_id)
        : undefined;
      if (!parent) {
        // A root, or an orphan whose parent was pruned: Hermes lists neither
        // an orphan nor a deleted conversation, and so lists only true roots.
        return row.parent_session_id === null;
      }
      const branchChild =
        markerOf(row).branchedFrom !== undefined ||
        (parent.end_reason === "branched" &&
          (toMs(row.started_at) ?? 0) >= (toMs(parent.ended_at) ?? 0));
      return branchChild || isResetChild(row);
    };

    const listed = rows.filter(
      (row) =>
        row.hidden !== 1 &&
        isListable(row) &&
        !INTERNAL_SOURCES.has(row.source ?? "") &&
        row.source !== "subagent" &&
        !markerOf(row).delegateFrom,
    );
    const chains = listed.map(chainOf);
    // A row can be both listable (a marker makes it a fork) and a tip of its
    // parent's chain; keep the projected conversation once.
    const claimed = new Set(chains.filter((c) => c.rows.length > 1).map((c) => c.tip.id));
    const uniqueChains = chains.filter(
      (c) => c.rows.length > 1 || !claimed.has(c.tip.id),
    );

    const lastUserText = db.query<{ content: string }, [string]>(
      `SELECT content FROM messages
        WHERE session_id = ? AND role = 'user' AND active = 1 AND content IS NOT NULL
        ORDER BY timestamp DESC, id DESC LIMIT 1`,
    );
    const lastAssistantText = db.query<{ content: string }, [string]>(
      `SELECT content FROM messages
        WHERE session_id = ? AND role = 'assistant' AND active = 1 AND content IS NOT NULL
        ORDER BY timestamp DESC, id DESC LIMIT 1`,
    );

    return uniqueChains.map(({ rows: chain, tip }) => {
      const lastUser = lastUserText.get(tip.id)?.content;
      const lastAssistant = lastAssistantText.get(tip.id)?.content;
      // The title travels root → tip after the rotation commits; a cut-off
      // publish leaves it on the sealed row, so walk up for it.
      const title = [...chain]
        .reverse()
        .map((r) => r.title?.trim() ?? "")
        .find((t) => t.length > 0) ?? "";
      const label = title || tip.display_name?.trim() || "";
      const promptLine = firstLine(lastUser);
      const id8 = shortId(tip.id);
      const displayName = label
        ? label.slice(0, 60)
        : promptLine
          ? `${promptLine} · ${id8}`
          : id8;
      const cwd = tip.cwd ?? "";
      const lastActivityMs = chain.reduce((newest, row) => Math.max(newest, freshest(row)), 0);
      const archived = Boolean(tip.archived) || Boolean(tip.auto_archived);
      return {
        provider: "hermes",
        sessionId: tip.id,
        sourcePath: dbPath,
        cwd,
        cwdShort: cwdShort(cwd),
        status: classifyHermesStatus(now, lastActivityMs, leases.get(leaseKey(tip)), archived),
        lastActivityMs,
        displayName,
        messageCount: tip.message_count ?? 0,
        toolCount: tip.tool_call_count ?? 0,
        lastUser,
        lastAssistant,
        gitBranch: tip.git_branch ?? undefined,
        model: tip.model ?? undefined,
        resumeCommand: `hermes --resume ${tip.id}`,
        resumeArgv: ["hermes", "--resume", tip.id],
      } satisfies AgentSession;
    });
  } catch {
    // Corrupt, locked or older-schema file: no sessions, never a crash — the
    // adapter contract allows exactly this and the store keeps the rest alive.
    return [];
  } finally {
    db?.close();
  }
}

export function createHermesAdapter(dbPath = defaultHermesDbPath()): AgentAdapter {
  return {
    provider: "hermes",
    // Hermes commits to the WAL; the main file only changes on checkpoint.
    watchPaths: () => [dbPath, `${dbPath}-wal`],
    discover: (now) => readHermesSessions(dbPath, now),
  };
}
