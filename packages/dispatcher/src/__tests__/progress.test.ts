/** The one comment that shows how far the work on a ticket is. */
import { describe, expect, test } from "bun:test";
import { progressOf } from "../progress";
import type { Event, Job } from "../store";

const job = (state: Job["state"]): Job =>
  ({ id: 1, ticket: "ENG-1", state, runs: 1, pull: 9 }) as unknown as Job;
const ev = (run: string | null, step: string, status: Event["status"], data = {}): Event => ({
  ...{ run_id: run, step, status, data, at: 0 },
});

describe("how far the work is", () => {
  test("of a go that sent no agent shows where CI is, and no empty list of steps", () => {
    // It carried on the pull request of a run before it: only CI judged it again.
    const events = [ev("r-2", "run", "started")];
    const link = "https://forge.example/pulls/9";
    expect(progressOf(job("full_ci"), events, null, link)).toBe(
      `**Progress (attempt 1):** The full CI run is in progress.\n\n- Full CI run: in progress\n\nPull request: ${link}\n\nThis comment updates automatically as the work moves along.`.replace(
        " (attempt 1)",
        "",
      ),
    );
    expect(progressOf(job("in_review"), events, null, link)).toContain("- Full CI run: done");
    const blocked = (reason: string) => ({ ...job("blocked"), reason }) as Job;
    expect(progressOf(blocked("CI is still red after 240 minutes"), events, null, link)).toContain(
      "- Full CI run: failed",
    );
    expect(
      progressOf(blocked("A file that is guarded was changed."), events, null, link),
    ).not.toContain("Full CI run");
  });

  test("ended, says only what it came to: no steps of its last run, and nothing updates", () => {
    const events = [
      ...["clone", "plan"].map((s) => ev("r-3", s, "done")),
      ev("r-3", "implement", "failed"),
    ];
    const link = "https://forge.example/pulls/9";
    expect(progressOf(job("done"), events, null, link)).toBe(
      `**Progress:** Merged. The work on this ticket is finished.\n\nPull request: ${link}`,
    );
    expect(progressOf(job("closed"), events, null, link)).toBe(
      `**Progress:** Work on this ticket has ended.\n\nPull request: ${link}`,
    );
    // Stopped, it may go on: where it stopped is still shown.
    expect(progressOf(job("blocked"), events, null, link)).toContain("- Making the change: failed");
  });

  test("is nothing before a run has begun", () => {
    expect(progressOf(job("queued"), [ev(null, "proposal", "note")])).toBeNull();
  });

  test("names each phase as done, at work or failed, in order, and only those begun", () => {
    const said = progressOf(job("running"), [
      ...["clone", "toolchain", "workspace"].map((s) => ev("r-1", s, "done")),
      ev("r-1", "plan", "done"),
      ev("r-1", "implement", "started"),
    ]);
    expect(said).toBe(
      "**Progress:** An agent is working on it now.\n\n- Setting up the repo and tools: done\n- Planning the change: done\n- Making the change: in progress\n\nThis comment updates automatically as the work moves along.",
    );
  });

  test("goes by the last word of a step, and by the last run", () => {
    const said = progressOf(job("follow_up"), [
      ev("r-1", "plan", "failed"),
      ev("r-1", "review", "failed"),
      ev("r-2", "plan", "started"),
      ev("r-2", "plan", "done"),
      ev("r-2", "review", "failed"),
    ]);
    expect(said).toContain("**Progress (attempt 2):**");
    expect(said).toContain("- Planning the change: done\n- Reviewing the change: failed");
  });

  test("links the pull request, and says where CI and review are", () => {
    const events = [
      ev("r-1", "pr", "done", { url: "https://forge.example/pulls/9" }),
      ev("r-1", "promote", "done"),
    ];
    expect(progressOf(job("full_ci"), events)).toContain("The full CI run is in progress.");
    expect(progressOf(job("full_ci"), events)).toContain(
      "Pull request: https://forge.example/pulls/9",
    );
    expect(progressOf(job("in_review"), events)).toContain("ready for someone to review and merge");
    expect(progressOf(job("done"), events)).toContain("Merged.");
  });

  describe("the full CI run", () => {
    const out = [ev("r-1", "pr", "done"), ev("r-1", "promote", "done")];
    const state = (to: Job["state"]) => ev(null, "state", "note", { state: to });
    const line = (state: Job["state"], reason: string | null, events: Event[]) =>
      progressOf({ ...job(state), reason } as Job, events)
        ?.split("\n")
        .find((l) => l.startsWith("- Full CI run:"));

    test("is at work while it runs, and done once it is green", () => {
      expect(progressOf(job("full_ci"), out)).toContain(
        "- Marking the pull request ready for full CI: done\n- Full CI run: in progress",
      );
      expect(line("in_review", null, [...out, state("in_review")])).toBe("- Full CI run: done");
    });

    test("failed only when CI sent it back after this run, whether to a fix or to a person", () => {
      const red = [...out, state("follow_up")];
      expect(line("follow_up", "CI failed: Quality", red)).toBe("- Full CI run: failed");
      const stuck = [...out, state("blocked")];
      expect(
        line(
          "blocked",
          "CI failed again for a reason that isn't caused by the change: Build.",
          stuck,
        ),
      ).toBe("- Full CI run: failed");
      // Stopped because CI took too long or never began: that is no red.
      expect(
        line("blocked", "No CI run with test jobs started for abc within 30 minutes.", stuck),
      ).toBeUndefined();
      expect(
        line("blocked", "CI hasn't finished after 240 minutes. Still waiting on: X.", stuck),
      ).toBeUndefined();
      // A person's review, or a stop for another reason, says nothing of CI.
      expect(line("follow_up", "alice asked for changes", red)).toBeUndefined();
      expect(line("blocked", "The guard refused it.", stuck)).toBeUndefined();
    });

    test("of a fix run is not taken for failed when a crash's recovery records the same state again", () => {
      const again = [...out, state("follow_up"), ev("r-2", "promote", "done"), state("follow_up")];
      expect(line("follow_up", "CI failed: Quality", again)).toBe("- Full CI run: in progress");
    });

    test("of a fix run that is out of draft is at work, not the failure before it", () => {
      const again = [
        ...out,
        state("follow_up"),
        ev("r-2", "pr", "done"),
        ev("r-2", "promote", "done"),
      ];
      expect(line("follow_up", "CI failed: Quality", again)).toBe("- Full CI run: in progress");
      // Before the fix run is out of draft there is no run of its commit to speak of.
      expect(
        line("follow_up", "CI failed: Quality", [
          ...out,
          state("follow_up"),
          ev("r-2", "pr", "started"),
        ]),
      ).toBeUndefined();
    });

    test("is not said before the pull request is out of draft", () => {
      expect(line("full_ci", null, [ev("r-1", "pr", "done")])).toBeUndefined();
    });
  });

  test("of one that is merged and waits for an answer says so, and where", () => {
    const said = progressOf(job("done"), [ev("r-1", "pr", "done")], {
      key: "ENG-9",
      url: "https://linear.example/ENG-9",
    });
    expect(said).toContain(
      "Merged. This ticket stays open until [ENG-9](https://linear.example/ENG-9) is answered",
    );
  });
});
