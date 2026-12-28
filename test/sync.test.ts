import { describe, expect, it } from "vitest";
import { DeskError } from "../src/desk";
import { LinearClientError } from "../src/linear";
import { backoffMs, runSync } from "../src/sync";
import type { RunSyncDeps, SyncFailureLogEvent } from "../src/sync";
import {
  FakeDesk,
  FakeLinear,
  MemoryStore,
  collectLogs,
  makeConfig,
  makeTicket,
  thread,
} from "./fakes";

interface TestDeps extends RunSyncDeps {
  desk: FakeDesk;
  linear: FakeLinear;
  store: MemoryStore;
}

function setup(
  overrides: Partial<Pick<RunSyncDeps, "config" | "log">> = {},
  nowMs = Date.parse("2026-01-02T00:00:00.000Z"),
): TestDeps {
  return {
    config: overrides.config ?? makeConfig(),
    desk: new FakeDesk(),
    linear: new FakeLinear(),
    store: new MemoryStore(),
    now: () => nowMs,
    log: overrides.log,
  };
}

function seedFirstEmail(deps: TestDeps, ticket = makeTicket()): void {
  deps.desk.tickets = [ticket];
  deps.desk.threadsByTicket.set(ticket.id, [thread()]);
}

describe("runSync", () => {
  it("processes the same ticket twice without creating a duplicate issue", async () => {
    const deps = setup();
    seedFirstEmail(deps);
    const desk = deps.desk as FakeDesk;
    const linear = deps.linear as FakeLinear;
    const store = deps.store as MemoryStore;

    const first = await runSync(deps);
    const second = await runSync(deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(linear.issues).toHaveLength(1);
    expect(linear.comments).toHaveLength(0);
    expect(store.states.size).toBe(1);
    const state = await store.getTicketState("ticket-1");
    expect(state?.copiedThreadIds).toEqual(["thread-1"]);
    expect(desk.listThreadsCalls.length).toBeGreaterThan(0);
  });

  it("creates one comment per new reply and does not duplicate it on later runs", async () => {
    const deps = setup();
    const ticket = makeTicket();
    seedFirstEmail(deps, ticket);
    const desk = deps.desk as FakeDesk;
    const linear = deps.linear as FakeLinear;
    const store = deps.store as MemoryStore;

    await runSync(deps);
    const reply = thread({
      id: "thread-2",
      plainText: "Client follow-up",
      createdTime: "2026-01-01T11:00:00.000Z",
    });
    const updated = {
      ...ticket,
      modifiedTime: "2026-01-01T11:00:00.000Z",
      threadCount: 2,
    };
    desk.tickets = [updated];
    desk.threadsByTicket.set(ticket.id, [thread(), reply]);
    desk.fullContent.set(reply.id, reply);

    const second = await runSync(deps);
    const third = await runSync(deps);

    expect(second.ok).toBe(true);
    expect(third.ok).toBe(true);
    expect(linear.issues).toHaveLength(1);
    expect(linear.comments).toHaveLength(1);
    expect(linear.comments[0]?.issueId).toBe(linear.issues[0]?.id);
    expect(linear.comments[0]?.body).toContain("**Client**");
    expect(linear.comments[0]?.body).toContain("Client follow-up");
    expect((await store.getTicketState(ticket.id))?.copiedThreadIds).toEqual([
      "thread-1",
      "thread-2",
    ]);
  });

  it("ignores tickets created before SYNC_START_AT", async () => {
    const deps = setup();
    const ticket = makeTicket({
      createdTime: "2025-12-31T23:59:59.999Z",
      modifiedTime: "2026-01-01T00:00:00.000Z",
    });
    seedFirstEmail(deps, ticket);
    const linear = deps.linear as FakeLinear;
    const store = deps.store as MemoryStore;

    const result = await runSync(deps);

    expect(result.discovered).toBe(0);
    expect(result.processed).toBe(0);
    expect(linear.routes).toHaveLength(0);
    expect(linear.issues).toHaveLength(0);
    expect(store.enqueued).toHaveLength(0);
    expect(store.queue.size).toBe(0);
  });

  it("routes an unknown client to triage with no project or assignee", async () => {
    const deps = setup();
    const ticket = makeTicket({ accountName: undefined, accountId: "account-1" });
    const desk = deps.desk as FakeDesk;
    desk.accounts.set("account-1", { id: "account-1", accountName: "Unknown Client" });
    seedFirstEmail(deps, ticket);
    const linear = deps.linear as FakeLinear;

    await runSync(deps);

    expect(linear.routes).toEqual([
      {
        teamId: "team-triage",
        projectId: null,
        assignToProjectLead: false,
        useTriageState: true,
      },
    ]);
    expect(linear.issues).toHaveLength(1);
    expect(linear.issues[0]?.settings).toEqual({
      teamId: "team-triage",
      projectId: null,
      projectName: null,
      assigneeId: null,
      stateId: "state-triage",
    });
    expect(linear.issues[0]?.description).toContain("Client: Unknown Client");
  });

  it("in dry-run mode only reads and logs a safe event with no writes", async () => {
    const logs = collectLogs();
    const deps = setup({
      config: makeConfig({ dryRun: true }),
      log: logs.log,
    });
    seedFirstEmail(deps);
    const desk = deps.desk as FakeDesk;
    const linear = deps.linear as FakeLinear;
    const store = deps.store as MemoryStore;

    const result = await runSync(deps);

    expect(result).toMatchObject({
      ok: true,
      dryRun: true,
      discovered: 1,
      processed: 1,
      failed: 0,
      remaining: 0,
    });
    expect(logs.events).toEqual([
      { event: "debug_client_map_keys", clientKeys: ["Known Client"] },
      { event: "debug_recent_account_names", accountNames: ["Known Client"] },
      {
        ticketNumber: "1001",
        action: "create_issue",
        projectId: "project-known",
        assigneeId: "lead-1",
        priority: 2,
        accountName: "Known Client",
        matchedBy: "Known Client",
        projectName: "Known Project",
      },
    ]);
    expect(linear.issues).toHaveLength(0);
    expect(linear.comments).toHaveLength(0);
    expect(desk.listThreadsCalls).toHaveLength(0);
    expect(desk.fullContentCalls).toHaveLength(0);
    expect(store.writes).toEqual([]);
    expect(store.enqueued).toHaveLength(0);
    expect(store.states.size).toBe(0);
    expect(store.queue.size).toBe(0);
    expect(await store.getLastScanAt()).toBeNull();
  });

  it("logs temporary dry-run debug names once and unmatched routing fields per ticket", async () => {
    const logs = collectLogs();
    const deps = setup({
      config: makeConfig({
        dryRun: true,
        clientMap: new Map([
          ["Known Client", { teamId: "team-known", projectId: "project-known" }],
          ["Second Client", { teamId: "team-second", projectId: "project-second" }],
        ]),
      }),
      log: logs.log,
    });
    const desk = deps.desk as FakeDesk;
    const known = makeTicket({ id: "ticket-1", ticketNumber: "1001", accountName: "Known Client" });
    const duplicate = makeTicket({
      id: "ticket-2",
      ticketNumber: "1002",
      accountName: "Known Client",
      createdTime: "2026-01-01T10:05:00.000Z",
    });
    const lookedUp = makeTicket({
      id: "ticket-3",
      ticketNumber: "1003",
      accountName: undefined,
      accountId: "account-1",
      createdTime: "2026-01-01T10:10:00.000Z",
    });
    desk.accounts.set("account-1", { id: "account-1", accountName: "Unknown Client" });
    desk.tickets = [known, duplicate, lookedUp];

    const result = await runSync(deps);

    expect(result.ok).toBe(true);
    const debugEvents = logs.events.filter((entry) => "event" in entry);
    expect(debugEvents).toEqual([
      { event: "debug_client_map_keys", clientKeys: ["Known Client", "Second Client"] },
      { event: "debug_recent_account_names", accountNames: ["Known Client", "Unknown Client"] },
    ]);
    const serializedDebug = JSON.stringify(debugEvents);
    expect(serializedDebug).not.toContain("team-known");
    expect(serializedDebug).not.toContain("team-second");
    expect(serializedDebug).not.toContain("project-known");
    expect(serializedDebug).not.toContain("project-second");
    expect(serializedDebug).not.toContain("account-1");
    expect(serializedDebug).not.toContain("ticket-1");

    const ticketEvents = logs.events.filter((entry) => !("event" in entry));
    expect(ticketEvents).toEqual([
      {
        ticketNumber: "1001",
        action: "create_issue",
        projectId: "project-known",
        assigneeId: "lead-1",
        priority: 2,
        accountName: "Known Client",
        matchedBy: "Known Client",
        projectName: "Known Project",
      },
      {
        ticketNumber: "1002",
        action: "create_issue",
        projectId: "project-known",
        assigneeId: "lead-1",
        priority: 2,
        accountName: "Known Client",
        matchedBy: "Known Client",
        projectName: "Known Project",
      },
      {
        ticketNumber: "1003",
        action: "create_issue",
        projectId: null,
        assigneeId: null,
        priority: 2,
        accountName: "Unknown Client",
        matchedBy: null,
        projectName: null,
      },
    ]);
  });

  it("does not emit temporary dry-run debug events in live mode", async () => {
    const logs = collectLogs();
    const deps = setup({ config: makeConfig({ dryRun: false }), log: logs.log });
    seedFirstEmail(deps);

    await runSync(deps);

    expect(logs.events).toEqual([]);
  });

  it("keeps a failed ticket queued with backoff and succeeds on retry", async () => {
    const startMs = Date.parse("2026-01-02T00:00:00.000Z");
    let nowMs = startMs;
    const deps = setup({}, nowMs);
    deps.now = () => nowMs;
    seedFirstEmail(deps);
    const linear = deps.linear as FakeLinear;
    const store = deps.store as MemoryStore;
    linear.issueError = new LinearClientError("fake upstream body", {
      status: 500,
      retryable: true,
    });

    const failed = await runSync(deps);

    expect(failed.ok).toBe(false);
    expect(failed.processed).toBe(0);
    expect(failed.failed).toBe(1);
    expect(failed.remaining).toBe(1);
    expect(failed.stoppedEarly).toBe(true);
    expect(failed.errorType).toBe("LinearHttp500");
    const queued = store.queue.get("ticket-1");
    expect(queued?.attempts).toBe(1);
    expect(queued?.nextAttemptAt).toBe(startMs + 60_000);
    expect(queued?.lastError).toBe("LinearHttp500");
    expect(store.states.size).toBe(0);
    expect(linear.issues).toHaveLength(0);

    linear.issueError = undefined;
    nowMs = startMs + 30_000;
    const waiting = await runSync(deps);
    expect(waiting.processed).toBe(0);
    expect(waiting.remaining).toBe(1);
    expect(linear.issues).toHaveLength(0);

    nowMs = startMs + 60_000;
    const retried = await runSync(deps);
    expect(retried.ok).toBe(true);
    expect(retried.processed).toBe(1);
    expect(retried.remaining).toBe(0);
    expect(linear.issues).toHaveLength(1);
    expect(store.queue.size).toBe(0);
    expect(store.states.size).toBe(1);
  });

  it("skips draft, private, forwarded, and team threads when agent replies are off", async () => {
    const deps = setup();
    const ticket = makeTicket();
    deps.desk.tickets = [ticket];
    deps.desk.threadsByTicket.set(ticket.id, [
      thread({ id: "thread-1", plainText: "Original client email" }),
      thread({ id: "thread-2", plainText: "Draft text", status: "DRAFT" }),
      thread({ id: "thread-3", plainText: "Private text", isPrivate: true }),
      thread({ id: "thread-4", plainText: "Forwarded text", isForward: true }),
      thread({
        id: "thread-5",
        plainText: "Agent reply",
        author: { type: "AGENT" },
      }),
    ]);
    const linear = deps.linear as FakeLinear;
    const store = deps.store as MemoryStore;

    await runSync(deps);

    expect(linear.issues).toHaveLength(1);
    expect(linear.comments).toHaveLength(0);
    expect(linear.issues[0]?.description).toContain("Original client email");
    expect(linear.issues[0]?.description).not.toContain("Draft text");
    expect(linear.issues[0]?.description).not.toContain("Private text");
    expect(linear.issues[0]?.description).not.toContain("Forwarded text");
    expect(linear.issues[0]?.description).not.toContain("Agent reply");
    expect((await store.getTicketState(ticket.id))?.copiedThreadIds).toEqual([
      "thread-1",
    ]);
  });

  it("adds team replies as comments when SYNC_AGENT_REPLIES is true", async () => {
    const deps = setup({ config: makeConfig({ syncAgentReplies: true }) });
    const ticket = makeTicket();
    const agentReply = thread({
      id: "thread-2",
      plainText: "Agent reply",
      author: { type: "AGENT" },
      createdTime: "2026-01-01T11:00:00.000Z",
    });
    deps.desk.tickets = [ticket];
    deps.desk.threadsByTicket.set(ticket.id, [thread(), agentReply]);
    deps.desk.fullContent.set(agentReply.id, agentReply);
    const linear = deps.linear as FakeLinear;

    await runSync(deps);

    expect(linear.issues).toHaveLength(1);
    expect(linear.comments).toHaveLength(1);
    expect(linear.comments[0]?.body).toContain("**Team**");
    expect(linear.comments[0]?.body).toContain("Agent reply");
  });

  it("caps retry backoff at one hour", () => {
    expect(backoffMs(1)).toBe(60_000);
    expect(backoffMs(2)).toBe(120_000);
    expect(backoffMs(20)).toBe(60 * 60_000);
  });

  it("logs sanitized failure details and why a live run stopped early", async () => {
    const logs = collectLogs();
    const config = makeConfig({ dryRun: false });
    const deps = setup({ config, log: logs.log });
    seedFirstEmail(deps);
    const linear = deps.linear as FakeLinear;
    linear.issueError = new LinearClientError(
      `Request failed for client.name@example.com Bearer abc.def token=${config.linearApiKey} ${"x".repeat(400)}`,
      { status: 429, retryable: true },
    );

    const result = await runSync(deps);

    expect(result.ok).toBe(false);
    expect(result.stoppedEarly).toBe(true);
    expect(result.stopReason).toBe("LinearHttp429");
    const failures = logs.events.filter(
      (entry): entry is SyncFailureLogEvent =>
        "event" in entry && entry.event === "sync_failure",
    );
    expect(failures).toHaveLength(1);
    const failure = failures[0];
    expect(failure).toMatchObject({
      event: "sync_failure",
      dryRun: false,
      step: "ensure_issue",
      ticketNumber: "1001",
      errorName: "LinearClientError",
      status: 429,
    });
    const message = failure?.message ?? "";
    expect(message.length).toBeLessThanOrEqual(300);
    expect(message).toContain("[email]");
    expect(message).toContain("Bearer [token]");
    expect(message).toContain("token=[token]");
    expect(message).not.toContain("client.name@example.com");
    expect(message).not.toContain("abc.def");
    expect(message).not.toContain(config.linearApiKey);
  });

  it("logs the step when adding a reply comment fails", async () => {
    const logs = collectLogs();
    const deps = setup({ config: makeConfig({ dryRun: false }), log: logs.log });
    const ticket = makeTicket();
    seedFirstEmail(deps, ticket);
    const linear = deps.linear as FakeLinear;
    const store = deps.store as MemoryStore;
    await runSync(deps);
    store.seedState(
      ticket.id,
      { issueId: "issue-1", copiedThreadIds: ["thread-1"], lastSeenChange: "old" },
      ticket,
    );
    const reply = thread({
      id: "thread-2",
      plainText: "Client follow-up",
      createdTime: "2026-01-01T11:00:00.000Z",
    });
    deps.desk.tickets = [{ ...ticket, modifiedTime: "2026-01-01T11:00:00.000Z" }];
    deps.desk.threadsByTicket.set(ticket.id, [thread(), reply]);
    deps.desk.fullContent.set(reply.id, reply);
    linear.commentError = new LinearClientError("Linear request failed status 422", {
      status: 422,
      retryable: false,
    });

    const result = await runSync(deps);

    expect(result.stoppedEarly).toBe(false);
    expect(result.stopReason).toBeUndefined();
    const failure = logs.events.find(
      (entry): entry is SyncFailureLogEvent =>
        "event" in entry && entry.event === "sync_failure",
    );
    expect(failure).toMatchObject({
      step: "ensure_comment",
      ticketNumber: "1001",
      errorName: "LinearClientError",
      status: 422,
      message: "Linear request failed status 422",
    });
  });

  it("does not stop the run when one ticket has a local Zoho response error", async () => {
    const logs = collectLogs();
    const deps = setup({ config: makeConfig({ dryRun: false }), log: logs.log });
    const first = makeTicket({ id: "ticket-1", ticketNumber: "1001" });
    const second = makeTicket({ id: "ticket-2", ticketNumber: "1002" });
    const firstThread = thread({ id: "thread-a", plainText: "First email" });
    const secondThread = thread({ id: "thread-b", plainText: "Second email" });
    deps.desk.tickets = [first, second];
    deps.desk.threadsByTicket.set(first.id, [firstThread]);
    deps.desk.threadsByTicket.set(second.id, [secondThread]);
    deps.desk.fullContentErrors.set(
      firstThread.id,
      new DeskError("Unexpected Zoho thread response"),
    );
    const linear = deps.linear as FakeLinear;
    const store = deps.store as MemoryStore;

    const result = await runSync(deps);

    expect(result.ok).toBe(false);
    expect(result.failed).toBe(1);
    expect(result.processed).toBe(1);
    expect(result.remaining).toBe(1);
    expect(result.stoppedEarly).toBe(false);
    expect(result.stopReason).toBeUndefined();
    expect(linear.issues).toHaveLength(1);
    expect(store.queue.has(first.id)).toBe(true);
    expect(store.queue.has(second.id)).toBe(false);
    const failure = logs.events.find(
      (entry): entry is SyncFailureLogEvent =>
        "event" in entry && entry.event === "sync_failure",
    );
    expect(failure).toMatchObject({
      step: "get_thread_full_content",
      ticketNumber: "1001",
      errorName: "DeskError",
      status: null,
      message: "Unexpected Zoho thread response",
    });
  });

  it("stops early on retryable Zoho network errors", async () => {
    const deps = setup({ config: makeConfig({ dryRun: false }) });
    seedFirstEmail(deps);
    deps.desk.fullContentErrors.set(
      "thread-1",
      new DeskError("Zoho request failed", { retryable: true }),
    );

    const result = await runSync(deps);

    expect(result.ok).toBe(false);
    expect(result.failed).toBe(1);
    expect(result.stoppedEarly).toBe(true);
    expect(result.stopReason).toBe("ZohoRequestFailed");
  });

  it("logs sanitized dry-run preview failures", async () => {
    const logs = collectLogs();
    const deps = setup({ config: makeConfig({ dryRun: true }), log: logs.log });
    seedFirstEmail(deps);
    const linear = deps.linear as FakeLinear;
    linear.resolveIssueSettings = async () => {
      throw new Error("Lookup failed for user@example.com");
    };

    const result = await runSync(deps);

    expect(result.stoppedEarly).toBe(false);
    const failure = logs.events.find(
      (entry): entry is SyncFailureLogEvent =>
        "event" in entry && entry.event === "sync_failure",
    );
    expect(failure).toMatchObject({
      dryRun: true,
      step: "resolve_issue_settings",
      ticketNumber: "1001",
      errorName: "Error",
      status: null,
      message: "Lookup failed for [email]",
    });
  });
});
