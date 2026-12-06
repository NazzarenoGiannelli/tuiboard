import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  classifyHermesStatus,
  defaultHermesDbPath,
  readHermesSessions,
} from "./hermes";

const now = 1_700_000_000_000;
const seconds = (ms: number) => ms / 1000;
const minutes = (n: number) => n * 60_000;
const days = (n: number) => n * 86_400_000;

describe("classifyHermesStatus", () => {
  it("is live-busy while a turn holds an unexpired lease", () => {
    expect(classifyHermesStatus(now, now - minutes(2), now + minutes(1), false)).toBe("live-busy");
  });

  it("is stale when a lease expired without being renewed (killed process)", () => {
    expect(classifyHermesStatus(now, now - minutes(2), now - 1, false)).toBe("stale");
  });

  it("is dormant when no lease is held", () => {
    expect(classifyHermesStatus(now, now - minutes(2), undefined, false)).toBe("dormant");
  });

  it("is archived when Hermes archived it", () => {
    expect(classifyHermesStatus(now, now, undefined, true)).toBe("archived");
  });

  it("is archived after 7 days even without an archived flag", () => {
    expect(classifyHermesStatus(now, now - days(10), undefined, false)).toBe("archived");
  });

  it("reports a running turn as busy however old the conversation is", () => {
    // A resumed conversation touched weeks ago: the lease outranks the age,
    // and an expired one on that same row still reads archived, not stale.
    expect(classifyHermesStatus(now, now - days(30), now + minutes(1), false)).toBe("live-busy");
    expect(classifyHermesStatus(now, now - days(30), now - 1, false)).toBe("archived");
  });
});

describe("readHermesSessions", () => {
  let dir: string;
  let dbPath: string;

  // Subset of the Hermes schema the adapter reads. `sessions` really is the
  // shape: one row per segment, `model_config` JSON carrying the fork markers.
  function seed(fn: (db: Database) => void) {
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        parent_session_id TEXT,
        session_key TEXT,
        hidden INTEGER NOT NULL DEFAULT 0,
        source TEXT,
        model TEXT,
        model_config TEXT,
        cwd TEXT,
        git_branch TEXT,
        title TEXT,
        display_name TEXT,
        end_reason TEXT,
        started_at REAL,
        ended_at REAL,
        last_activity_at REAL,
        message_count INTEGER,
        tool_call_count INTEGER,
        archived INTEGER,
        auto_archived INTEGER
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        content TEXT,
        timestamp REAL
      );
      CREATE TABLE session_turn_leases (
        conversation_id TEXT PRIMARY KEY,
        expires_at REAL NOT NULL
      );
    `);
    fn(db);
    db.close();
  }

  interface SessionOpts {
    parent?: string;
    hidden?: number;
    source?: string;
    model?: string | null;
    config?: Record<string, string> | null;
    cwd?: string | null;
    branch?: string | null;
    title?: string | null;
    displayName?: string | null;
    endReason?: string | null;
    started?: number;
    ended?: number | null;
    lastActivity?: number | null;
    messages?: number;
    tools?: number;
    archived?: number;
    autoArchived?: number;
  }

  function addSession(db: Database, id: string, opts: SessionOpts = {}) {
    db.run(
      `INSERT INTO sessions (id, parent_session_id, hidden, source, model, model_config, cwd,
         git_branch, title, display_name, end_reason, started_at, ended_at, last_activity_at,
         message_count, tool_call_count, archived, auto_archived)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        opts.parent ?? null,
        opts.hidden ?? 0,
        opts.source ?? "cli",
        opts.model === undefined ? "hermes-4" : opts.model,
        opts.config === undefined || opts.config === null ? null : JSON.stringify(opts.config),
        opts.cwd === undefined ? "/home/u/code/app" : opts.cwd,
        opts.branch === undefined ? "main" : opts.branch,
        opts.title === undefined ? "Fix the build" : opts.title,
        opts.displayName ?? null,
        opts.endReason ?? null,
        seconds(opts.started ?? now - minutes(5)),
        opts.ended == null ? null : seconds(opts.ended),
        opts.lastActivity === undefined
          ? seconds(now - minutes(5))
          : opts.lastActivity == null
            ? null
            : seconds(opts.lastActivity),
        opts.messages ?? 4,
        opts.tools ?? 2,
        opts.archived ?? 0,
        opts.autoArchived ?? 0,
      ],
    );
  }

  function addMessage(
    db: Database,
    sessionId: string,
    role: string,
    timestampMs: number,
    content: string | null,
    active = 1,
  ) {
    db.run(
      `INSERT INTO messages (session_id, role, active, content, timestamp)
       VALUES (?, ?, ?, ?, ?)`,
      [sessionId, role, active, content, seconds(timestampMs)],
    );
  }

  function addLease(db: Database, sessionId: string, expiresMs: number) {
    db.run(
      `INSERT INTO session_turn_leases (conversation_id, expires_at) VALUES (?, ?)`,
      [sessionId, seconds(expiresMs)],
    );
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tuiboard-hermes-"));
    dbPath = join(dir, "state.db");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("returns [] when Hermes isn't installed", () => {
    expect(readHermesSessions(join(dir, "missing.db"), now)).toEqual([]);
  });

  it("returns [] for a zero-byte or corrupt state.db instead of throwing", () => {
    writeFileSync(dbPath, "");
    expect(readHermesSessions(dbPath, now)).toEqual([]);
    writeFileSync(dbPath, "this is not a database");
    expect(readHermesSessions(dbPath, now)).toEqual([]);
  });

  it("maps a session and its transcript", () => {
    const t = now - minutes(5);
    const id = "local-0123456789abcdef";
    seed((db) => {
      addSession(db, id, {
        started: t - minutes(1),
        ended: t + 30_000,
        lastActivity: t + minutes(1),
        title: "Fix the build",
        model: "hermes-4",
        branch: "fix/build",
        cwd: "/home/u/code/app",
        messages: 4,
        tools: 2,
      });
      addMessage(db, id, "user", t, "fix the build");
      addMessage(db, id, "assistant", t + 1_000, "Build fixed.");
      // Inactive and NULL-content rows must not win the "last message" query.
      addMessage(db, id, "assistant", t + 2_000, "ignored", 0);
      addMessage(db, id, "user", t + 3_000, null);
    });

    const sessions = readHermesSessions(dbPath, now);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      provider: "hermes",
      sessionId: id,
      sourcePath: dbPath,
      cwd: "/home/u/code/app",
      cwdShort: "…u/code/app",
      status: "dormant",
      lastActivityMs: t + minutes(1),
      displayName: "Fix the build",
      messageCount: 4,
      toolCount: 2,
      lastUser: "fix the build",
      lastAssistant: "Build fixed.",
      gitBranch: "fix/build",
      model: "hermes-4",
      resumeCommand: `hermes --resume ${id}`,
      resumeArgv: ["hermes", "--resume", id],
    });
  });

  it("projects a compressed conversation onto its live tip", () => {
    const root = "local-0123456789abcdef";
    const tip = "local-fedcba9876543210";
    const t = now - minutes(1);
    seed((db) => {
      addSession(db, root, { title: "Old title", endReason: "compression", messages: 90 });
      addSession(db, tip, {
        parent: root,
        title: null,
        endReason: null,
        messages: 12,
        tools: 5,
        started: t,
        lastActivity: t,
      });
      // The title is carried root → tip after the publish, so it can lag.
      addLease(db, root, now + minutes(1));
      addMessage(db, tip, "user", t, "carry on from the summary");
    });

    const sessions = readHermesSessions(dbPath, now);
    expect(sessions).toHaveLength(1);
    // The tip is what people are looking at: its id, counts and lease.
    expect(sessions[0]).toMatchObject({
      sessionId: tip,
      displayName: "Old title",
      messageCount: 12,
      toolCount: 5,
      status: "live-busy",
      lastUser: "carry on from the summary",
    });
  });

  it("carries cwd, model and branch up from a blank tip", () => {
    // A rotation moves the conversation's fields onto the tip; when that
    // publish is cut off, the tip's own columns are still empty and the row
    // must not lose its directory (the resume command is useless without it).
    seed((db) => {
      addSession(db, "local-old", {
        endReason: "compression",
        cwd: "/home/u/code/app",
        model: "hermes-4",
        branch: "feat/x",
      });
      addSession(db, "local-new", {
        parent: "local-old",
        cwd: null,
        model: null,
        branch: null,
      });
    });

    const [s] = readHermesSessions(dbPath, now);
    expect(s).toMatchObject({
      sessionId: "local-new",
      cwd: "/home/u/code/app",
      model: "hermes-4",
      gitBranch: "feat/x",
    });
  });

  it("lists sessions on an install with no messages table or newer columns", () => {
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, parent_session_id TEXT, session_key TEXT,
        hidden INTEGER NOT NULL DEFAULT 0, source TEXT, model TEXT, model_config TEXT,
        cwd TEXT, git_branch TEXT, title TEXT, display_name TEXT, end_reason TEXT,
        started_at REAL, ended_at REAL, last_activity_at REAL,
        message_count INTEGER, tool_call_count INTEGER
      );
    `);
    db.run(
      `INSERT INTO sessions (id, parent_session_id, hidden, source, title, started_at, last_activity_at)
       VALUES (?, NULL, 0, 'cli', ?, ?, ?)`,
      ["local-bare", "No transcript table", seconds(now - minutes(5)), seconds(now - minutes(5))],
    );
    db.close();

    const sessions = readHermesSessions(dbPath, now);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.lastActivityMs).toBe(now - minutes(5));
  });

  it("keeps branch and reset children as their own conversations", () => {
    seed((db) => {
      addSession(db, "local-root", { title: "Root", endReason: "branched" });
      addSession(db, "local-branch", {
        parent: "local-root",
        title: "The other way",
        config: { _branched_from: "local-root" },
      });
      addSession(db, "local-reset", {
        parent: "local-root",
        title: "After the reset",
        config: { _reset_from: "local-root" },
      });
      // A continuation marker naming some other row is inherited, not a fork:
      // this one is still the same conversation as its parent.
      addSession(db, "local-inherited", {
        parent: "local-branch",
        title: "Inherited marker",
        config: { _branched_from: "local-somewhere-else" },
      });
    });

    const ids = readHermesSessions(dbPath, now).map((s) => s.sessionId);
    expect(ids.sort()).toEqual(["local-branch", "local-inherited", "local-reset", "local-root"]);
  });

  it("hides subagent runs, delegate children and worker sessions", () => {
    seed((db) => {
      addSession(db, "local-main");
      addSession(db, "local-sub", { parent: "local-main", source: "subagent" });
      addSession(db, "local-delegated", {
        parent: "local-main",
        config: { _delegate_from: "local-main" },
      });
      for (const source of ["kanban", "tool", "oneshot"]) {
        addSession(db, `local-${source}`, { source });
      }
      addSession(db, "local-hidden", { hidden: 1 });
    });

    expect(readHermesSessions(dbPath, now).map((s) => s.sessionId)).toEqual(["local-main"]);
  });

  it("falls back to the first prompt line and an id that is unique per day", () => {
    const t = now - minutes(2);
    const id = "20250305_091523_a1b2c3d4";
    seed((db) => {
      addSession(db, id, { title: null, lastActivity: t });
      addMessage(db, id, "user", t, "\nrun the migrations\nthen report");
    });

    const [s] = readHermesSessions(dbPath, now);
    expect(s?.displayName).toBe("run the migrations · a1b2c3d4");
    expect(s?.lastUser).toBe("\nrun the migrations\nthen report");
  });

  it("treats a NULL cwd as empty", () => {
    seed((db) => addSession(db, "local-1", { cwd: null }));
    const [s] = readHermesSessions(dbPath, now);
    expect(s?.cwd).toBe("");
    expect(s?.cwdShort).toBe("");
  });

  it("takes the newest of heartbeat, last message and start", () => {
    const t = now - minutes(3);
    seed((db) => {
      // ended_at is a tidy-up stamp, not activity: Hermes ignores it here.
      addSession(db, "local-ended", {
        lastActivity: null,
        ended: now - 30_000,
        started: now - minutes(10),
      });
      addSession(db, "local-started", {
        lastActivity: null,
        ended: null,
        started: t,
      });
      // last_activity_at is rate-limited (~60 s), so a newer message wins.
      addSession(db, "local-message", {
        lastActivity: now - minutes(10),
        started: now - minutes(10),
      });
      addMessage(db, "local-message", "user", now - 30_000, "just asked");
    });

    const byId = new Map(readHermesSessions(dbPath, now).map((s) => [s.sessionId, s]));
    expect(byId.get("local-ended")?.lastActivityMs).toBe(now - minutes(10));
    expect(byId.get("local-started")?.lastActivityMs).toBe(t);
    expect(byId.get("local-message")?.lastActivityMs).toBe(now - 30_000);
  });

  it("ignores a corrupt timestamp instead of poisoning the recency", () => {
    seed((db) => {
      addSession(db, "local-garbage", {
        started: now - days(9),
        lastActivity: now - days(9),
      });
      // A TEXT cell in a REAL column: MAX() picks it, and NaN would sort the
      // row to the end of every list.
      db.run(
        `INSERT INTO messages (session_id, role, active, content, timestamp)
         VALUES ('local-garbage', 'user', 1, 'hi', 'not-a-timestamp')`,
      );
    });

    const [s] = readHermesSessions(dbPath, now);
    expect(Number.isFinite(s?.lastActivityMs)).toBe(true);
    expect(s?.lastActivityMs).toBe(now - days(9));
    expect(s?.status).toBe("archived");
  });

  it("prefers an open continuation over a newer closed sibling", () => {
    const root = "local-root-id";
    seed((db) => {
      addSession(db, root, { endReason: "compression", ended: now - minutes(20) });
      // Same conversation, still open, started first.
      addSession(db, "local-open", {
        parent: root,
        title: "The live one",
        endReason: null,
        ended: null,
        started: now - minutes(18),
        messages: 3,
      });
      // Sealed sibling that started later: Hermes ranks it below the open one.
      addSession(db, "local-sealed", {
        parent: root,
        title: "The sealed one",
        endReason: "ws_orphan_reap",
        ended: now - minutes(1),
        started: now - minutes(2),
        messages: 2,
      });
    });

    const sessions = readHermesSessions(dbPath, now);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ sessionId: "local-open", messageCount: 3 });
  });

  it("walks a chain through a hidden middle segment", () => {
    const root = "local-root-id";
    seed((db) => {
      addSession(db, root, { endReason: "compression", hidden: 0 });
      addSession(db, "local-mid", {
        parent: root,
        endReason: "compression",
        hidden: 1,
        title: "Middle",
      });
      addSession(db, "local-tip", { parent: "local-mid", title: null });
    });

    const sessions = readHermesSessions(dbPath, now);
    expect(sessions.map((s) => s.sessionId)).toEqual(["local-tip"]);
    // The title is carried down the chain even from a hidden segment.
    expect(sessions[0]?.displayName).toBe("Middle");
  });

  it("hides a row whose parent is gone, like Hermes does", () => {
    seed((db) => {
      addSession(db, "local-orphan", { parent: "local-deleted-long-ago" });
    });

    expect(readHermesSessions(dbPath, now)).toEqual([]);
  });

  it("keeps a marked fork whose parent row was swept", () => {
    // Pruning deletes a root and leaves its /branch child behind; the marker
    // still says it is a conversation of its own, and Hermes keeps listing it.
    seed((db) => {
      addSession(db, "local-fork", {
        parent: "local-swept",
        title: "The other way",
        config: { _branched_from: "local-swept" },
      });
      addSession(db, "local-reset-fork", { parent: "local-swept", config: { _reset_from: "local-swept" } });
    });

    expect(readHermesSessions(dbPath, now).map((s) => s.sessionId).sort()).toEqual([
      "local-fork",
      "local-reset-fork",
    ]);
  });

  it("names an untitled conversation after its first prompt, not its last", () => {
    const t = now - minutes(4);
    seed((db) => {
      addSession(db, "local-unnamed", { title: null });
      addMessage(db, "local-unnamed", "user", t, "the opening ask");
      addMessage(db, "local-unnamed", "user", t + minutes(1), "a later follow-up");
      // A tool row with empty content must not shadow a real reply.
      addMessage(db, "local-unnamed", "assistant", t + minutes(2), "");
      addMessage(db, "local-unnamed", "assistant", t + minutes(3), "the real answer");
    });

    const [s] = readHermesSessions(dbPath, now);
    expect(s?.displayName).toBe("the opening ask · unnamed");
    expect(s?.lastUser).toBe("a later follow-up");
    expect(s?.lastAssistant).toBe("the real answer");
  });

  it("uses an unexpired lease as busy and an expired one as stale", () => {
    seed((db) => {
      addSession(db, "local-busy", { lastActivity: now - minutes(1) });
      addSession(db, "local-dead", { lastActivity: now - minutes(1) });
      addLease(db, "local-busy", now + minutes(1));
      addLease(db, "local-dead", now - 1_000);
    });

    const byId = new Map(readHermesSessions(dbPath, now).map((s) => [s.sessionId, s]));
    expect(byId.get("local-busy")?.status).toBe("live-busy");
    expect(byId.get("local-dead")?.status).toBe("stale");
  });

  it("marks sessions archived by flag, auto-archive or age", () => {
    seed((db) => {
      addSession(db, "local-flag", { archived: 1 });
      addSession(db, "local-auto", { autoArchived: 1 });
      addSession(db, "local-old", { started: now - days(8), lastActivity: now - days(8) });
    });

    const byId = new Map(readHermesSessions(dbPath, now).map((s) => [s.sessionId, s]));
    expect(byId.get("local-flag")?.status).toBe("archived");
    expect(byId.get("local-auto")?.status).toBe("archived");
    expect(byId.get("local-old")?.status).toBe("archived");
  });
});

describe("defaultHermesDbPath", () => {
  it("prefers $HERMES_STATE_DB and expands a leading ~", () => {
    expect(
      defaultHermesDbPath({ HERMES_STATE_DB: "~/custom/state.db", HERMES_HOME: "/elsewhere" }),
    ).toBe(join(homedir(), "custom", "state.db"));
    expect(defaultHermesDbPath({ HERMES_STATE_DB: "/var/lib/hermes/state.db" })).toBe(
      "/var/lib/hermes/state.db",
    );
  });

  it("falls back to $HERMES_HOME/state.db", () => {
    expect(defaultHermesDbPath({ HERMES_HOME: "/srv/hermes" })).toBe(
      join("/srv/hermes", "state.db"),
    );
  });

  it("defaults to ~/.hermes/state.db", () => {
    expect(defaultHermesDbPath({})).toBe(join(homedir(), ".hermes", "state.db"));
  });
});
