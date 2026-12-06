import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import type { Config } from "~/config/loader";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { STATUS_FILE_MAX_BYTES, createTuiStore, isoAddDays, isoToday } from "./index";

describe("test runner smoke", () => {
  it("can run a trivial assertion", () => {
    expect(1 + 1).toBe(2);
  });
});

/** Builds a minimal config with no boards — enough to exercise pure UI actions. */
function emptyConfig(overrides: Partial<Config> = {}): Config {
  return {
    root: process.cwd(),
    loaded: false,
    boards: [],
    assignees: [],
    doneColumn: "Done",
    archiveColumn: "Archive",
    resumeTerminal: "auto",
    resumeShell: "auto",
    statusIndicators: "symbols",
    copyResumeCommand: 'cd "{cwd}" && claude --resume {sessionId}',
    zones: { planner: "on", agenda: "on", agents: "on" },
    updateCheck: true,
    ...overrides,
  };
}

describe("UI activeZone", () => {
  it("defaults to 'board' on a fresh store", () => {
    const store = createTuiStore({ config: emptyConfig() });
    expect(store.state.ui.activeZone).toBe("board");
  });

  it("setActiveZone updates the zone", () => {
    const store = createTuiStore({ config: emptyConfig() });
    store.setActiveZone("planner");
    expect(store.state.ui.activeZone).toBe("planner");
    store.setActiveZone("timeline");
    expect(store.state.ui.activeZone).toBe("timeline");
  });

  it("setActiveZone('planner') resets row to 0", () => {
    const store = createTuiStore({ config: emptyConfig() });
    store.setCursor(0, 7);
    store.setActiveZone("planner");
    expect(store.state.ui.row).toBe(0);
  });
});

describe("UI visibleZones", () => {
  it("defaults to all four zones visible", () => {
    const store = createTuiStore({ config: emptyConfig() });
    expect(store.state.ui.visibleZones).toEqual({
      planner: true,
      board: true,
      timeline: true,
      agents: true,
    });
  });

  it("setZoneVisible flips one zone without touching others", () => {
    const store = createTuiStore({ config: emptyConfig() });
    store.setZoneVisible("timeline", false);
    expect(store.state.ui.visibleZones.timeline).toBe(false);
    expect(store.state.ui.visibleZones.planner).toBe(true);
    expect(store.state.ui.visibleZones.board).toBe(true);
    expect(store.state.ui.visibleZones.agents).toBe(true);
  });

  it("setZoneVisible('board', false) is ignored — board is load-bearing", () => {
    const store = createTuiStore({ config: emptyConfig() });
    store.setZoneVisible("board", false);
    expect(store.state.ui.visibleZones.board).toBe(true);
  });

  it("hiding the active zone moves activeZone to 'board'", () => {
    const store = createTuiStore({ config: emptyConfig() });
    store.setActiveZone("timeline");
    store.setZoneVisible("timeline", false);
    expect(store.state.ui.activeZone).toBe("board");
  });
});

describe("UI cycleActiveZone", () => {
  it("cycles through all visible zones in fixed order", () => {
    const store = createTuiStore({ config: emptyConfig() });
    store.setActiveZone("planner");
    store.cycleActiveZone();
    expect(store.state.ui.activeZone).toBe("board");
    store.cycleActiveZone();
    expect(store.state.ui.activeZone).toBe("timeline");
    store.cycleActiveZone();
    expect(store.state.ui.activeZone).toBe("agents");
    store.cycleActiveZone();
    expect(store.state.ui.activeZone).toBe("planner"); // wrap
  });

  it("skips hidden zones", () => {
    const store = createTuiStore({ config: emptyConfig() });
    store.setZoneVisible("timeline", false);
    store.setActiveZone("board");
    store.cycleActiveZone();
    expect(store.state.ui.activeZone).toBe("agents"); // timeline skipped
  });

  it("is a no-op when only one zone is visible (board only)", () => {
    const store = createTuiStore({ config: emptyConfig() });
    store.setZoneVisible("planner", false);
    store.setZoneVisible("timeline", false);
    store.setZoneVisible("agents", false);
    store.cycleActiveZone();
    expect(store.state.ui.activeZone).toBe("board");
  });
});

describe("isoAddDays", () => {
  it("adds and subtracts days", () => {
    expect(isoAddDays("2026-05-30", 1)).toBe("2026-05-31");
    expect(isoAddDays("2026-05-30", -1)).toBe("2026-05-29");
    expect(isoAddDays("2026-05-30", 0)).toBe("2026-05-30");
  });

  it("rolls over month and year boundaries", () => {
    expect(isoAddDays("2026-05-31", 1)).toBe("2026-06-01");
    expect(isoAddDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(isoAddDays("2026-03-01", -1)).toBe("2026-02-28");
  });
});

describe("Agenda day navigation", () => {
  it("defaults to today (offset 0)", () => {
    const store = createTuiStore({ config: emptyConfig() });
    expect(store.state.ui.agendaOffset).toBe(0);
    expect(store.agendaDate()).toBe(isoToday());
  });

  it("shifts the viewed day and reflects it in agendaDate()", () => {
    const store = createTuiStore({ config: emptyConfig() });
    store.shiftAgendaDay(1);
    expect(store.state.ui.agendaOffset).toBe(1);
    expect(store.agendaDate()).toBe(isoAddDays(isoToday(), 1));
    store.shiftAgendaDay(-3);
    expect(store.state.ui.agendaOffset).toBe(-2);
  });

  it("resets to today and clamps to ±365", () => {
    const store = createTuiStore({ config: emptyConfig() });
    store.shiftAgendaDay(1000);
    expect(store.state.ui.agendaOffset).toBe(365);
    store.resetAgendaDay();
    expect(store.state.ui.agendaOffset).toBe(0);
    store.shiftAgendaDay(-1000);
    expect(store.state.ui.agendaOffset).toBe(-365);
  });

  it("resets the timeline cursor when changing day", () => {
    const store = createTuiStore({ config: emptyConfig() });
    store.setCursor(0, 5);
    store.shiftAgendaDay(1);
    expect(store.state.ui.row).toBe(0);
  });
});

describe("zones config", () => {
  it("enables and shows all zones by default", () => {
    const s = createTuiStore({ config: emptyConfig() });
    expect(s.state.ui.enabledZones).toEqual({ board: true, planner: true, timeline: true, agents: true });
    expect(s.state.ui.visibleZones).toEqual({ board: true, planner: true, timeline: true, agents: true });
  });

  it("disables a zone set to off (never enabled, never visible)", () => {
    const s = createTuiStore({
      config: emptyConfig({ zones: { planner: "on", agenda: "off", agents: "off" } }),
    });
    expect(s.state.ui.enabledZones.timeline).toBe(false);
    expect(s.state.ui.enabledZones.agents).toBe(false);
    expect(s.state.ui.visibleZones.timeline).toBe(false);
    expect(s.state.ui.visibleZones.agents).toBe(false);
  });

  it("a hidden zone is enabled but not visible at start; F-key reveals it", () => {
    const s = createTuiStore({
      config: emptyConfig({ zones: { planner: "hidden", agenda: "on", agents: "on" } }),
    });
    expect(s.state.ui.enabledZones.planner).toBe(true);
    expect(s.state.ui.visibleZones.planner).toBe(false);
    s.toggleZoneDesired("planner");
    expect(s.state.ui.visibleZones.planner).toBe(true);
  });

  it("F-key toggle is a no-op on a disabled zone", () => {
    const s = createTuiStore({
      config: emptyConfig({ zones: { planner: "on", agenda: "off", agents: "on" } }),
    });
    s.toggleZoneDesired("timeline");
    expect(s.state.ui.visibleZones.timeline).toBe(false);
  });

  it("Shift-Tab cycle skips disabled zones", () => {
    const s = createTuiStore({
      config: emptyConfig({ zones: { planner: "on", agenda: "off", agents: "off" } }),
    });
    s.setActiveZone("board");
    s.cycleActiveZone();
    expect(s.state.ui.activeZone).toBe("planner");
    s.cycleActiveZone();
    expect(s.state.ui.activeZone).toBe("board"); // timeline + agents skipped
  });

  it("responsive fits never force-show a disabled zone", () => {
    const s = createTuiStore({
      config: emptyConfig({ zones: { planner: "on", agenda: "off", agents: "on" } }),
    });
    s.applyResponsiveFits({ planner: true, timeline: true, agents: true });
    expect(s.state.ui.visibleZones.timeline).toBe(false); // disabled stays off
    expect(s.state.ui.visibleZones.agents).toBe(true);
  });

  it("responsive hides a zone that doesn't fit; it returns when it fits again", () => {
    const s = createTuiStore({ config: emptyConfig() });
    s.applyResponsiveFits({ planner: true, timeline: false, agents: true });
    expect(s.state.ui.visibleZones.timeline).toBe(false);
    s.applyResponsiveFits({ planner: true, timeline: true, agents: true });
    expect(s.state.ui.visibleZones.timeline).toBe(true);
  });
});

describe("single-pane mode", () => {
  /** A store at a width where nothing but the board fits. */
  function narrowStore() {
    const store = createTuiStore({ config: emptyConfig() });
    store.applyResponsiveFits(
      { planner: false, timeline: false, agents: false },
      { narrow: true },
    );
    return store;
  }

  it("keeps cycling zones even when none of them fit", () => {
    // The defect this mode exists to fix: cycleActiveZone used to filter on
    // visibleZones, so a narrow terminal left one candidate and Shift-Tab
    // silently did nothing.
    const store = narrowStore();
    const seen = new Set<string>();
    for (let i = 0; i < 4; i++) {
      store.cycleActiveZone();
      seen.add(store.state.ui.activeZone);
    }
    expect(seen.size).toBeGreaterThan(1);
    expect(seen.has("planner")).toBe(true);
  });

  it("does not move the user when the window narrows", () => {
    const store = createTuiStore({ config: emptyConfig() });
    store.setActiveZone("planner");

    // Exactly how app.tsx calls it: one shot, so the order of the two can
    // never be got wrong.
    store.applyResponsiveFits(
      { planner: false, timeline: false, agents: false },
      { narrow: true },
    );

    expect(store.state.ui.activeZone).toBe("planner");
    expect(store.singlePane()).toBe(true);
  });

  it("still parks focus on the board when a zone is hidden at full width", () => {
    // Outside single-pane the old rule stands: a zone that is not drawn must
    // not keep the cursor.
    const store = createTuiStore({ config: emptyConfig() });
    store.setActiveZone("planner");
    store.applyResponsiveFits({ planner: false });
    expect(store.state.ui.activeZone).toBe("board");
  });

  it("is entered by `z` as well as by width", () => {
    const store = createTuiStore({ config: emptyConfig() });
    expect(store.singlePane()).toBe(false);
    store.toggleZoom();
    expect(store.singlePane()).toBe(true);
  });

  it("refuses to zoom out of a narrow terminal — there is nothing else to show", () => {
    const store = narrowStore();
    store.toggleZoom();
    expect(store.singlePane()).toBe(true);
    expect(store.state.ui.banner?.text).toContain("Nothing else fits");
  });
});

describe("UI helpScroll", () => {
  it("defaults to 0 on a fresh store", () => {
    const store = createTuiStore({ config: emptyConfig() });
    expect(store.state.ui.helpScroll).toBe(0);
  });

  it("setHelpScroll sets the offset and clamps the lower bound at 0", () => {
    const store = createTuiStore({ config: emptyConfig() });
    store.setHelpScroll(5);
    expect(store.state.ui.helpScroll).toBe(5);
    store.setHelpScroll(-3);
    expect(store.state.ui.helpScroll).toBe(0);
  });

  it("opening the help modal resets helpScroll to 0", () => {
    const store = createTuiStore({ config: emptyConfig() });
    store.setHelpScroll(7);
    store.openModal({ kind: "help" });
    expect(store.state.ui.helpScroll).toBe(0);
  });

  it("the status file scrolls from the top each time it opens", () => {
    const store = createTuiStore({ config: emptyConfig() });
    store.setStatusScroll(-2);
    expect(store.state.ui.statusScroll).toBe(0);
    store.setStatusScroll(12);
    expect(store.state.ui.statusScroll).toBe(12);
    store.openModal({ kind: "status-file" });
    expect(store.state.ui.statusScroll).toBe(0);
  });
});

describe("Agents harness filter", () => {
  it("cycles all → cc → cx → oc → pi → hm → all and resets the cursor", () => {
    const store = createTuiStore({ config: emptyConfig() });
    store.setCursor(0, 3);
    expect(store.state.ui.agentsFilter).toBe("all");
    expect(store.cycleAgentsFilter()).toBe("claude-code");
    expect(store.state.ui.row).toBe(0);
    expect(store.cycleAgentsFilter()).toBe("codex");
    expect(store.cycleAgentsFilter()).toBe("opencode");
    expect(store.cycleAgentsFilter()).toBe("pi");
    expect(store.cycleAgentsFilter()).toBe("hermes");
    expect(store.cycleAgentsFilter()).toBe("all");
  });

  it("agentSessions only returns the filtered harness", () => {
    const store = createTuiStore({ config: emptyConfig() });
    store.cycleAgentsFilter(); // claude-code
    expect(store.agentSessions().every((s) => s.provider === "claude-code")).toBe(true);
    store.cycleAgentsFilter(); // codex
    expect(store.agentSessions().every((s) => s.provider === "codex")).toBe(true);
  });
});

describe("Shift+T — overdue to today (#79)", () => {
  it("moves overdue tasks and drops the blocks that belonged to their old day", () => {
    const dir = mkdtempSync(join(tmpdir(), "tb-reset-"));
    const path = join(dir, "board.md");
    const past = isoAddDays(isoToday(), -3);
    writeFileSync(
      path,
      `## Todo\n\n- [ ] Late with a block ⌚ 09:30-11:00 ⏳ ${past}\n` +
        `- [ ] Late, no block ⏳ ${past}\n` +
        `- [ ] Today already ⌚ 14:00-15:00 ⏳ ${isoToday()}\n` +
        `- [x] Done and late ⏳ ${past}\n`,
    );
    const store = createTuiStore({ config: emptyConfig({ boards: [{ path }] }) });
    try {
      expect(store.resetAllOverdueToToday()).toEqual({ tasks: 2, blocks: 1 });
      const task = (i: number) => store.getTask({ boardPath: path, columnIndex: 0, taskIndex: i })!;
      expect(task(0).scheduled).toBe(isoToday());
      expect(task(0).timeBlock).toBeUndefined();
      expect(task(1).scheduled).toBe(isoToday());
      // Already today: untouched, block and all.
      expect(task(2).timeBlock).toEqual({ startMin: 840, endMin: 900 });
      // Done tasks are left where they are.
      expect(task(3).scheduled).toBe(past);
    } finally {
      store.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports nothing to do on a board with no overdue tasks", () => {
    const store = createTuiStore({ config: emptyConfig() });
    expect(store.resetAllOverdueToToday()).toEqual({ tasks: 0, blocks: 0 });
    store.dispose();
  });
});

describe("arm mode (#73)", () => {
  function withBoard(run: (store: ReturnType<typeof createTuiStore>, path: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), "tb-arm-"));
    const path = join(dir, "board.md");
    writeFileSync(path, "## Todo\n\n- [ ] Write the report ⏳ 2026-09-20\n- [ ] Call back\n");
    const store = createTuiStore({ config: emptyConfig({ boards: [{ path }] }) });
    try {
      run(store, path);
    } finally {
      store.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("remembers where c was pressed and hands it back on leave", () => {
    withBoard((store, path) => {
      store.setActiveZone("planner");
      store.setCursor(0, 3);
      store.startArmMode({ boardPath: path, columnIndex: 0, taskIndex: 0 });
      expect(store.state.ui.armMode).toBe(true);
      store.setActiveZone("timeline");
      expect(store.leaveArmMode(true)).toEqual({ zone: "planner", boardIndex: 0, col: 0, row: 3 });
      expect(store.state.ui.armMode).toBe(false);
      expect(store.state.ui.armedTimelineRef).toBeUndefined();
      expect(store.state.ui.armOrigin).toBeUndefined();
    });
  });

  it("confirm keeps the placement, cancel puts the task back", () => {
    withBoard((store, path) => {
      const ref = { boardPath: path, columnIndex: 0, taskIndex: 0 };
      store.startArmMode(ref);
      store.setScheduled(ref, "2026-09-21");
      store.setTimeBlock(ref, { startMin: 600, endMin: 720 });
      store.leaveArmMode(false);
      expect(store.getTask(ref)!.scheduled).toBe("2026-09-20");
      expect(store.getTask(ref)!.timeBlock).toBeUndefined();

      store.startArmMode(ref);
      store.setTimeBlock(ref, { startMin: 600, endMin: 720 });
      store.leaveArmMode(true);
      expect(store.getTask(ref)!.timeBlock).toEqual({ startMin: 600, endMin: 720 });
    });
  });

  it("cancel only undoes the task that is armed now", () => {
    withBoard((store, path) => {
      const first = { boardPath: path, columnIndex: 0, taskIndex: 0 };
      const second = { boardPath: path, columnIndex: 0, taskIndex: 1 };
      store.startArmMode(first);
      store.setTimeBlock(first, { startMin: 540, endMin: 600 });
      store.armTimeline(second); // arm mode: clicking the next task
      store.setTimeBlock(second, { startMin: 600, endMin: 660 });
      store.leaveArmMode(false);
      expect(store.getTask(first)!.timeBlock).toEqual({ startMin: 540, endMin: 600 });
      expect(store.getTask(second)!.timeBlock).toBeUndefined();
    });
  });
});

describe("status file", () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "tuiboard-status-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const storeFor = (statusFilePath?: string) =>
    createTuiStore({ config: emptyConfig({ statusFilePath }) });

  it("is undefined when nothing is configured", () => {
    expect(storeFor().statusFile()).toBeUndefined();
  });

  it("reads the body without frontmatter", () => {
    const path = join(dir, "status.md");
    writeFileSync(path, "---\ndate: 2026-09-20\n---\n\nDue cose oggi.\n");
    const view = storeFor(path).statusFile()!;
    expect(view.body).toBe("Due cose oggi.");
    expect(view.path).toBe(path);
    expect(view.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(view.missing).toBeUndefined();
  });

  it("reports a configured file that isn't there, instead of throwing", () => {
    const path = join(dir, "never-written.md");
    const view = storeFor(path).statusFile()!;
    expect(view.missing).toBe(path);
    expect(view.body).toBeUndefined();
    expect(view.updatedAt).toBeUndefined();
  });

  it("reads an empty file as an empty body, not as missing", () => {
    const path = join(dir, "empty.md");
    writeFileSync(path, "");
    const view = storeFor(path).statusFile()!;
    expect(view.body).toBe("");
    expect(view.missing).toBeUndefined();
  });

  it("cuts a file too large to be prose", () => {
    const path = join(dir, "huge.md");
    writeFileSync(path, "x".repeat(STATUS_FILE_MAX_BYTES + 5_000));
    const view = storeFor(path).statusFile()!;
    expect(view.truncated).toBe(true);
    expect(view.body!.length).toBe(STATUS_FILE_MAX_BYTES);
  });
});

describe("moving a task to another day drops its time block", () => {
  const START = { startMin: 570, endMin: 630 }; // 09:30-10:30

  function withBoard(run: (store: ReturnType<typeof createTuiStore>, path: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), "tb-move-"));
    const path = join(dir, "board.md");
    writeFileSync(
      path,
      "## Todo\n\n- [ ] With a block ⌚ 09:30-10:30 ⏳ 2026-09-20\n- [ ] Second block ⌚ 11:00-12:00 ⏳ 2026-09-20\n- [ ] No block ⏳ 2026-09-20\n",
    );
    const store = createTuiStore({ config: emptyConfig({ boards: [{ path }] }) });
    try {
      run(store, path);
    } finally {
      store.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const refAt = (path: string, taskIndex: number) => ({ boardPath: path, columnIndex: 0, taskIndex });

  it("drops the block on another day, and reports it", () => {
    withBoard((store, path) => {
      const ref = refAt(path, 0);
      expect(store.getTask(ref)!.timeBlock).toEqual(START);
      expect(store.setScheduled(ref, "2026-09-21")).toBe(true);
      expect(store.getTask(ref)!.scheduled).toBe("2026-09-21");
      expect(store.getTask(ref)!.timeBlock).toBeUndefined();
    });
  });

  it("keeps the block when the day does not change, and on a task without one", () => {
    withBoard((store, path) => {
      expect(store.setScheduled(refAt(path, 0), "2026-09-20")).toBe(false);
      expect(store.getTask(refAt(path, 0))!.timeBlock).toEqual(START);
      expect(store.setScheduled(refAt(path, 2), "2026-09-21")).toBe(false);
    });
  });

  it("clearing the date drops the block too", () => {
    withBoard((store, path) => {
      expect(store.setScheduled(refAt(path, 0), undefined)).toBe(true);
      expect(store.getTask(refAt(path, 0))!.scheduled).toBe(undefined);
      expect(store.getTask(refAt(path, 0))!.timeBlock).toBeUndefined();
    });
  });

  it("keepTimeBlock is for callers that place the day and the block together", () => {
    withBoard((store, path) => {
      expect(store.setScheduled(refAt(path, 0), "2026-09-21", { keepTimeBlock: true })).toBe(false);
      expect(store.getTask(refAt(path, 0))).toMatchObject({ scheduled: "2026-09-21", timeBlock: START });
    });
  });

  it("undo brings back the day and the block together", () => {
    withBoard((store, path) => {
      store.setScheduled(refAt(path, 0), "2026-09-21");
      store.undo();
      expect(store.getTask(refAt(path, 0))).toMatchObject({ scheduled: "2026-09-20", timeBlock: START });
    });
  });

  it("scheduleMarkedOr covers the marked tasks and counts them", () => {
    withBoard((store, path) => {
      store.toggleMark(refAt(path, 0));
      store.toggleMark(refAt(path, 1));
      expect(store.scheduleMarkedOr(refAt(path, 2), "2026-09-21", "tomorrow")).toBe(2);
      expect(store.getTask(refAt(path, 0))!.scheduled).toBe("2026-09-21");
      expect(store.getTask(refAt(path, 0))!.timeBlock).toBeUndefined();
      expect(store.getTask(refAt(path, 1))!.scheduled).toBe("2026-09-21");
      expect(store.getTask(refAt(path, 1))!.timeBlock).toBeUndefined();
      expect(store.getTask(refAt(path, 2))!.scheduled).toBe("2026-09-20"); // marked ones only
    });
  });

  it("cancelling arm mode still puts the original day and block back", () => {
    withBoard((store, path) => {
      const ref = refAt(path, 0);
      store.startArmMode(ref);
      store.setScheduled(ref, "2026-09-21"); // drops the block
      store.setTimeBlock(ref, { startMin: 840, endMin: 900 });
      store.leaveArmMode(false);
      expect(store.getTask(ref)).toMatchObject({ scheduled: "2026-09-20", timeBlock: START });
    });
  });
});
