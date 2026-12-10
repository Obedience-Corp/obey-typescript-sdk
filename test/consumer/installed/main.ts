// This independent consumer exercises only an installed Obey binary and the packed SDK.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import {
  type Capabilities,
  isObeyError,
  ObeyClient,
  type ObeyError,
  type ObeyEvent,
  type Session,
  type SessionOptions,
  type SessionRef,
  type TurnRef,
  toJSONSafe,
} from "@obedience-corp/obey-sdk";
import { type OwnedDaemon, startDaemon } from "./daemon.ts";
import { ANSWER, CompletionFixture, FIXTURE_KEY, MODEL, Plan, PROVIDER, serve } from "./fixture.ts";

const run = promisify(execFile);
const TIMER_OWNER = "sdk-installed:main";
const TIMER_PROMPT = "installed fixture timer prompt";

interface Options {
  readonly binary: string;
  readonly camp: string;
  readonly workdir: string;
  readonly evidence: string;
  readonly timeoutMs: number;
  readonly requirePersistent: boolean;
}

interface SessionInfo {
  readonly id: string;
  readonly campaign_id: string;
  readonly status?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly turn_count?: number;
}

interface Report {
  success: boolean;
  error?: string;
  obey_version?: string;
  status_version?: string;
  protocols?: Capabilities["protocols"];
  daemon_features?: Record<string, boolean>;
  run_protocol?: number;
  run_session?: SessionRef;
  run_cleanup?: string;
  live_events: string;
  live_events_error_code?: string;
  persistent: string;
  persistent_error_code?: string;
  persistent_ref?: TurnRef;
  session_ids_before?: string[];
  session_ids_after?: string[];
  timers: string;
  timer_detail?: Record<string, unknown>;
  approve: string;
  approval?: { call_id: string; tool_name: string };
  cancel: string;
  cancel_status?: string;
  provider_requests: number;
  daemon_unavailable_code?: string;
  no_auto_start: boolean;
}

class Probe {
  readonly opts: Options;
  readonly binary: string;
  readonly config: string;
  readonly socket: string;
  readonly fixture = new CompletionFixture();
  readonly report: Report;
  readonly signal: AbortSignal;

  constructor(opts: Options, binary: string, runtime: string, report: Report, signal: AbortSignal) {
    this.opts = opts;
    this.binary = binary;
    this.config = join(runtime, "daemon.yaml");
    this.socket = join(runtime, "daemon.sock");
    this.report = report;
    this.signal = signal;
  }

  client(camp = this.opts.camp): ObeyClient {
    return new ObeyClient(this.binary, {
      camp,
      cwd: this.opts.workdir,
      socket: this.socket,
      env: { OBEY_CONFIG: this.config },
    });
  }

  async command(binary: string, args: readonly string[], signal = this.signal): Promise<string> {
    try {
      const { stdout } = await run(binary, args, {
        env: { ...process.env, OBEY_CONFIG: this.config },
        signal,
        maxBuffer: 16 << 20,
      });
      return stdout;
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr ?? "";
      throw new Error(`installed command failed: ${(error as Error).message}: ${stderr.trim()}`);
    }
  }

  cli(args: readonly string[], signal = this.signal): Promise<string> {
    return this.command(this.binary, ["--socket", this.socket, ...args], signal);
  }

  async writeConfig(endpoint: string): Promise<void> {
    const config = {
      data_dir: join(dirname(this.config), "daemon-data"),
      campaigns: [this.opts.workdir],
      grpc: { enabled: true, socket: this.socket },
      features: { enable_chat_surfaces: true },
      network: { enabled: false },
      watcher: { enabled: false },
      auto_commits: { enabled: false },
      providers: {
        [PROVIDER]: {
          type: "openai",
          enabled: true,
          api_key: FIXTURE_KEY,
          base_url: endpoint,
          default_model: MODEL,
        },
      },
      // Obey 0.6.0+ refuses a request whose context window it cannot know; the fixture model is not in its table.
      compaction: { enabled: true, window_overrides: { [MODEL]: 32768 } },
    };
    // JSON is a strict subset of YAML, accepted by the public configuration loader.
    await writeJSON(this.config, config);
  }

  async ready(daemon: OwnedDaemon): Promise<void> {
    for (;;) {
      if (daemon.exited) {
        throw new Error("fixture daemon exited before readiness");
      }
      try {
        await this.cli(
          ["session", "list", "--campaign", this.opts.camp, "--all", "--json"],
          AbortSignal.any([this.signal, AbortSignal.timeout(1000)]),
        );
        return;
      } catch {
        this.signal.throwIfAborted();
        await sleep(100);
      }
    }
  }

  async sessions(camp: string, name: string): Promise<SessionInfo[]> {
    const raw = await this.cli(["session", "list", "--campaign", camp, "--all", "--json"]);
    const rows = JSON.parse(raw) as unknown;
    if (!Array.isArray(rows)) {
      throw new Error("session list must be a top-level JSON array");
    }
    for (const row of rows as SessionInfo[]) {
      if (!row.id || !row.campaign_id) {
        throw new Error("session list lacks scope");
      }
    }
    await writeFile(join(this.opts.evidence, name), raw, { mode: 0o600 });
    return rows as SessionInfo[];
  }

  async stopped(ref: SessionRef, turns: number, name: string): Promise<void> {
    const raw = await this.cli([
      "session",
      "info",
      ref.sessionId,
      "--campaign",
      ref.campId,
      "--json",
    ]);
    const s = (JSON.parse(raw) as { session?: SessionInfo }).session;
    if (
      s === undefined ||
      s.id !== ref.sessionId ||
      s.campaign_id !== ref.campId ||
      s.status !== "SESSION_STATUS_STOPPED" ||
      s.provider !== PROVIDER ||
      s.model !== MODEL ||
      (s.turn_count ?? 0) !== turns
    ) {
      throw new Error("exact session STOPPED readback assertion failed");
    }
    await writeFile(join(this.opts.evidence, name), raw, { mode: 0o600 });
  }

  async discovery(client: ObeyClient): Promise<void> {
    let before = this.fixture.catalogCount();
    const providers = await client.providers({ signal: this.signal });
    if (this.fixture.catalogCount() !== before || this.fixture.count() !== 0) {
      throw new Error("provider inventory contacted a provider endpoint");
    }
    const profile = providers.providers.find((p) => p.id === PROVIDER);
    if (
      profile === undefined ||
      profile.type !== "openai" ||
      !profile.enabled ||
      profile.defaultModel !== MODEL ||
      profile.health !== "unknown" ||
      profile.revision === ""
    ) {
      throw new Error("provider inventory omitted daemon-owned route");
    }
    await writeJSON(join(this.opts.evidence, "providers.json"), providers);
    const models = await client.models(PROVIDER, { signal: this.signal });
    const [only] = models.models;
    if (
      models.providerId !== PROVIDER ||
      models.models.length !== 1 ||
      only?.id !== MODEL ||
      only.toolsOff !== undefined ||
      only.assistantDeltas !== undefined
    ) {
      throw new Error("model catalog lost raw ID or invented capability evidence");
    }
    await writeJSON(join(this.opts.evidence, "models.json"), models);
    before = this.fixture.catalogCount();
    const refreshed = await client.refreshModels(PROVIDER, { signal: this.signal });
    if (
      this.fixture.catalogCount() !== before + 1 ||
      refreshed.providerId !== PROVIDER ||
      refreshed.models.length !== 1 ||
      refreshed.models[0]?.id !== MODEL
    ) {
      throw new Error(
        "explicit catalog refresh did not perform exactly one selected-profile fetch",
      );
    }
    await writeJSON(join(this.opts.evidence, "models-refreshed.json"), refreshed);
    const readiness = await client.preflight(
      { provider: PROVIDER, model: MODEL, toolPolicy: "daemon" },
      { signal: this.signal },
    );
    if (readiness.hasFailures || readiness.fidelity !== "final_only") {
      throw new Error("configured route failed preflight or claimed live fidelity");
    }
    await writeJSON(join(this.opts.evidence, "preflight.json"), readiness);
    const restricted = await client.preflight(
      { provider: PROVIDER, model: MODEL, toolPolicy: "off", requireLiveEvents: true },
      { signal: this.signal },
    );
    const off = restricted.checks.some(
      (c) => c.code === "tools_off_unsupported" && c.state === "unsupported",
    );
    const live = restricted.checks.some(
      (c) => c.code === "live_events_unsupported" && c.state === "unsupported",
    );
    if (!off || !live || !restricted.hasFailures || restricted.ready) {
      throw new Error("preflight silently accepted unsupported execution requirements");
    }
    await writeJSON(join(this.opts.evidence, "preflight-restricted.json"), restricted);
    const rows = await this.sessions(this.opts.camp, "sessions-after-discovery.json");
    if (rows.length !== 0 || this.fixture.count() !== 0) {
      throw new Error("discovery created sessions or invoked inference");
    }
    console.log(
      "Discovery: daemon-owned provider/model IDs; metadata-only inventory; selected refresh; tools-off/live refusal; no sessions or inference",
    );
  }

  async persistent(session: Session, camp: string): Promise<void> {
    const ref = session.ref;
    if (ref.sessionId === "" || ref.campId !== camp) {
      throw new Error("persistent session scope mismatch");
    }
    const options = {
      idempotencyKey: "installed-fixture-original-key",
      mode: "discussion",
      signal: this.signal,
    };
    const turn = await session.send("persistent installed fixture prompt", options);
    if (
      turn.acceptance === undefined ||
      turn.ref.sessionId !== ref.sessionId ||
      turn.ref.campId !== camp ||
      turn.ref.turnId === ""
    ) {
      throw new Error("missing exact durable acceptance");
    }
    const result = await turn.wait({ signal: this.signal });
    if (result.text !== ANSWER || result.turnId !== turn.ref.turnId) {
      throw new Error("persistent wait returned incorrect original result");
    }
    const duplicate = await session.send("persistent installed fixture prompt", options);
    if (duplicate.ref.turnId !== turn.ref.turnId || duplicate.acceptance?.deduplicated !== true) {
      throw new Error("same-key retry did not return original deduplicated turn");
    }
    if (this.fixture.count() !== 2) {
      throw new Error(
        "persistent turn/dedup did not cause exactly one additional provider request",
      );
    }
    const state = await turn.state({ signal: this.signal });
    if (state.status !== "TURN_COMPLETED" || state.ref.turnId !== turn.ref.turnId) {
      throw new Error("original persistent turn is not completed");
    }
    await writeJSON(join(this.opts.evidence, "persistent-turn-state.json"), state);
    this.report.persistent_ref = turn.ref;
    await session.stop({ signal: this.signal });
    await this.stopped(ref, 1, "persistent-session-info.json");
    const rows = await this.sessions(camp, "sessions-after-persistent.json");
    this.report.session_ids_after = ids(rows);
    const expected = [...(this.report.session_ids_before ?? []), ref.sessionId].sort();
    if (JSON.stringify(expected) !== JSON.stringify(this.report.session_ids_after)) {
      throw new Error("unexpected persistent session set");
    }
  }

  /** Creates a session, runs `steps` on it, stops it and reads the STOPPED record back. */
  async owned(
    name: string,
    turns: number,
    options: SessionOptions,
    steps: (session: Session) => Promise<void>,
  ): Promise<void> {
    const client = this.client();
    try {
      const session = await client.createSession({
        provider: PROVIDER,
        model: MODEL,
        ...options,
        signal: this.signal,
      });
      try {
        await steps(session);
      } catch (error) {
        await session.stop({ signal: AbortSignal.timeout(10_000) }).catch(() => {});
        throw error;
      }
      await session.stop({ signal: this.signal });
      await this.stopped(session.ref, turns, `${name}-session-info.json`);
    } finally {
      await client.close();
    }
  }

  async timers(caps: Capabilities): Promise<void> {
    if (!supports(caps, "session_timers", "obey.session.timers", 2)) {
      const client = this.client();
      try {
        const refused = await failure(
          client.createSession({
            provider: PROVIDER,
            model: MODEL,
            timerOwner: TIMER_OWNER,
            timerPromptsToClient: true,
            signal: this.signal,
          }),
        );
        if (refused?.code !== "unsupported_protocol") {
          throw new Error(`unadvertised timer options did not refuse: ${refused?.code}`);
        }
      } finally {
        await client.close();
      }
      this.report.timers = "unsupported";
      console.log("Timers: not advertised; typed unsupported_protocol");
      return;
    }
    await this.owned(
      "timers",
      2,
      { mode: "discussion", timerOwner: TIMER_OWNER, timerPromptsToClient: true },
      (session) => this.timerSteps(session),
    );
    this.report.timers = "executed";
    console.log(
      "Timers: model-set timer listed by two clients, cancelled, unknown cancel not_found; a 2s prompt timer fired on attach to the client and started no turn",
    );
  }

  async timerSteps(session: Session): Promise<void> {
    const signal = this.signal;
    this.fixture.script(
      new Plan("timer", { action: "set", in: "10m", label: "stretch" }),
      new Plan(),
    );
    const set = await (await session.send("set a ten minute timer", { signal })).wait({ signal });
    if (set.text !== ANSWER) {
      throw new Error("timer turn did not finish with the fixture answer");
    }
    const pending = await session.timers({ signal });
    const [first] = pending;
    if (
      pending.length !== 1 ||
      first === undefined ||
      first.label !== "stretch" ||
      first.lengthMs !== 600_000 ||
      first.hasPrompt ||
      !(Date.parse(first.dueAt) > Date.now())
    ) {
      throw new Error(`timers() did not list the model's timer: ${JSON.stringify(pending)}`);
    }
    await writeJSON(join(this.opts.evidence, "timers.json"), pending);
    const other = this.client(session.ref.campId);
    try {
      const listed = await (await other.openSession(session.ref, { signal })).timers({ signal });
      if (JSON.stringify(listed) !== JSON.stringify(pending)) {
        throw new Error("a second client's timers() disagrees with the first");
      }
    } finally {
      await other.close();
    }
    const cancelled = await session.cancelTimer(first.timerId, { signal });
    if (cancelled.timerId !== first.timerId || cancelled.label !== "stretch") {
      throw new Error("cancelTimer did not return the cancelled timer");
    }
    if ((await session.timers({ signal })).length !== 0) {
      throw new Error("a cancelled timer is still pending");
    }
    const unknown = await failure(session.cancelTimer(first.timerId, { signal }));
    if (unknown?.code !== "not_found") {
      throw new Error(`unknown timer cancel was not not_found: ${unknown?.code}`);
    }

    const stream = await session.attach({ signal });
    let fired: ObeyEvent | undefined;
    let armedId = "";
    let before = 0;
    const started = Date.now();
    try {
      const events = stream[Symbol.asyncIterator]();
      const next = async (kind: string): Promise<ObeyEvent> => {
        for (;;) {
          const step = await events.next();
          if (step.done === true) {
            throw new Error(`attach ended before a ${kind} event`);
          }
          if (step.value.kind === kind) {
            return step.value;
          }
        }
      };
      await next("marker");
      this.fixture.script(
        new Plan("timer", { action: "set", in: "2s", label: "soon", prompt: TIMER_PROMPT }),
        new Plan(),
      );
      const soon = await (await session.send("set a short timer", { signal })).wait({ signal });
      if (soon.text !== ANSWER) {
        throw new Error("prompt timer turn did not finish with the fixture answer");
      }
      const armed = await session.timers({ signal });
      if (armed.length !== 1 || armed[0]?.label !== "soon" || armed[0]?.hasPrompt !== true) {
        throw new Error(`timers() did not list the prompt timer: ${JSON.stringify(armed)}`);
      }
      armedId = armed[0].timerId;
      before = this.fixture.count();
      fired = await next("timer_fired");
    } finally {
      await stream.close();
    }
    const event = fired.timerFired;
    if (
      event === undefined ||
      event.timerId !== armedId ||
      event.label !== "soon" ||
      event.prompt !== TIMER_PROMPT ||
      (fired.turnId ?? "") !== ""
    ) {
      throw new Error(`timer_fired projection mismatch: ${JSON.stringify(event)}`);
    }
    if ((await session.timers({ signal })).length !== 0) {
      throw new Error("a fired timer is still pending");
    }
    if (this.fixture.count() !== before) {
      throw new Error("a client-delivered timer prompt reached the provider");
    }
    await writeFile(join(this.opts.evidence, "timer-fired.json"), fired.rawRecord, { mode: 0o600 });
    this.report.timer_detail = {
      listed: pending.length,
      unknown_cancel_code: unknown.code,
      fired_after_seconds: Math.round((Date.now() - started) / 100) / 10,
      fired_prompt: event.prompt,
    };
  }

  async approve(caps: Capabilities): Promise<void> {
    if (!supports(caps, "session_approve", "obey.session.approve", 1)) {
      this.report.approve = "unsupported";
      console.log("Approve: not advertised; skipped");
      return;
    }
    await this.owned("approve", 1, { mode: "supervised" }, (session) => this.approveSteps(session));
    this.report.approve = "executed";
    console.log("Approve: supervised tool call held for approval, approved, then ran once");
  }

  async approveSteps(session: Session): Promise<void> {
    const signal = this.signal;
    const args = { args: ["__manifest"] };
    this.fixture.script(new Plan("camp_command", args), new Plan());
    const before = this.fixture.count();
    const turn = await session.send("list the permitted camp commands", { signal });
    const deadline = Date.now() + 30_000;
    let pending = await session.pendingApprovals({ signal });
    while (pending.length === 0 && Date.now() < deadline) {
      await sleep(100);
      pending = await session.pendingApprovals({ signal });
    }
    const [request] = pending;
    if (pending.length !== 1 || request === undefined) {
      throw new Error(`expected one pending approval: ${JSON.stringify(pending)}`);
    }
    if (
      !request.callId.startsWith("call_fixture_") ||
      request.toolName !== "camp_command" ||
      JSON.stringify(JSON.parse(request.arguments)) !== JSON.stringify(args)
    ) {
      throw new Error(
        `pending approval does not match the scripted call: ${JSON.stringify(request)}`,
      );
    }
    if (this.fixture.count() !== before + 1) {
      throw new Error("the tool ran before it was approved");
    }
    await session.respondApproval({ callId: request.callId, approve: true }, { signal });
    if ((await turn.wait({ signal })).text !== ANSWER) {
      throw new Error("approved turn did not finish");
    }
    if (
      this.fixture.count() !== before + 2 ||
      !this.fixture.lastToolResult().includes('"cli":"camp"')
    ) {
      throw new Error("the approved tool result did not reach the provider");
    }
    if ((await session.pendingApprovals({ signal })).length !== 0) {
      throw new Error("approval still pending");
    }
    this.report.approval = { call_id: request.callId, tool_name: request.toolName };
  }

  async cancel(caps: Capabilities): Promise<void> {
    if (
      !supports(caps, "turn_cancel", "obey.turn.cancel", 1) ||
      this.report.daemon_features?.cancel_turn !== true
    ) {
      this.report.cancel = "unsupported";
      console.log("Cancel: not advertised; skipped");
      return;
    }
    await this.owned("cancel", 1, { mode: "discussion" }, (session) => this.cancelSteps(session));
    this.report.cancel = "executed";
    console.log("Cancel: running turn cancelled; wait reports canceled; state CANCELLED");
  }

  async cancelSteps(session: Session): Promise<void> {
    const signal = this.signal;
    const plan = new Plan("", {}, true);
    this.fixture.script(plan);
    let status: string;
    let turn: Awaited<ReturnType<Session["send"]>>;
    try {
      turn = await session.send("a turn the provider holds open", { signal });
      await within(plan.arrived, 30_000, "the held provider request never arrived");
      if ((await turn.state({ signal })).status !== "TURN_RUNNING") {
        throw new Error("held turn is not running");
      }
      status = (await turn.cancel({ signal })).status;
    } finally {
      plan.release();
    }
    if (status !== "TURN_CANCELLED") {
      throw new Error(`cancel disposition: ${status}`);
    }
    const waited = await failure(turn.wait({ signal }));
    if (waited?.code !== "canceled") {
      throw new Error(`wait on a cancelled turn: ${waited?.code ?? "succeeded"}`);
    }
    const state = await turn.state({ signal });
    if (state.status !== "TURN_CANCELLED") {
      throw new Error(`cancelled turn state: ${state.status}`);
    }
    this.report.cancel_status = state.status;
  }

  async unavailable(): Promise<void> {
    const count = this.fixture.count();
    if (await reachable(this.socket)) {
      throw new Error("owned daemon still reachable after stop");
    }
    // Bind the canonical camp so the offline probe tests daemon I/O, not camp-name resolution.
    const camp = this.report.run_session?.campId ?? "";
    if (camp === "") {
      throw new Error("offline probe requires the successful run's canonical camp");
    }
    const fresh = this.client(camp);
    try {
      const signal = AbortSignal.any([this.signal, AbortSignal.timeout(5000)]);
      const discovery = await failure(fresh.providers({ signal }));
      if (discovery?.code !== "daemon_unavailable") {
        throw new Error(`offline discovery did not return daemon_unavailable: ${discovery?.code}`);
      }
      const typed = await failure(
        fresh.runPrompt("unavailable daemon must not submit", {
          provider: PROVIDER,
          model: MODEL,
          mode: "discussion",
          signal,
        }),
      );
      if (
        typed === undefined ||
        (typed.code !== "create_session" && typed.code !== "daemon_unavailable")
      ) {
        throw new Error(`expected typed daemon-unavailable failure: ${typed?.code}`);
      }
      if (typed.session !== undefined && typed.session.sessionId !== "") {
        throw new Error("unavailable daemon invented a session identity");
      }
      if (await reachable(this.socket)) {
        throw new Error("SDK auto-started daemon");
      }
      if (this.fixture.count() !== count) {
        throw new Error("unavailable daemon caused provider request");
      }
      this.report.daemon_unavailable_code = typed.code;
      this.report.no_auto_start = true;
    } finally {
      await fresh.close();
    }
  }
}

async function execute(o: Options): Promise<void> {
  // Both checks precede every fixture write, listener and child process.
  if (process.env.OBEY_SDK_TEST_CONTAINER !== "1") {
    throw new Error("container fixture guard is required");
  }
  if (!existsSync("/.dockerenv")) {
    throw new Error("Docker isolation marker is required");
  }
  if (!(o.timeoutMs > 0) || o.camp.trim() === "") {
    throw new Error("positive timeout and explicit camp are required");
  }
  await mkdir(o.evidence, { recursive: true, mode: 0o700 });
  const report: Report = {
    success: false,
    live_events: "",
    persistent: "not_tested",
    timers: "not_tested",
    approve: "not_tested",
    cancel: "not_tested",
    provider_requests: 0,
    no_auto_start: false,
  };
  const cleanups: (() => Promise<unknown>)[] = [];
  let failed: unknown;
  try {
    await check(o, report, cleanups);
  } catch (error) {
    failed = error;
  }
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch (error) {
      failed = failed === undefined ? error : new AggregateError([failed, error], String(failed));
    }
  }
  report.success = failed === undefined;
  if (failed !== undefined) {
    report.error = failed instanceof Error ? failed.message : String(failed);
  }
  await writeJSON(join(o.evidence, "sdk-report.json"), report);
  if (failed !== undefined) {
    throw failed;
  }
}

async function check(o: Options, r: Report, cleanups: (() => Promise<unknown>)[]): Promise<void> {
  const binary = await resolveBinary(o.binary);
  // Runtime files need Linux-native filesystem semantics: evidence may be a macOS bind mount.
  const runtime = "/demo/runtime";
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  const signals = new AbortController();
  const onSignal = () => signals.abort(new Error("interrupted"));
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  cleanups.push(async () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  });
  const signal = AbortSignal.any([signals.signal, AbortSignal.timeout(o.timeoutMs)]);
  const p = new Probe(o, binary, runtime, r, signal);
  const version = await p.cli(["version"]);
  r.obey_version = version;
  await writeFile(join(o.evidence, "obey-version.txt"), version, { mode: 0o600 });
  await p
    .command("camp", [
      "init",
      o.workdir,
      "--name",
      o.camp,
      "--type",
      "product",
      "--description",
      "Released SDK integration fixture",
      "--mission",
      "Prove installed binary orchestration without real credentials",
      "--no-git",
      "--no-skills",
    ])
    .catch((error: Error) => {
      throw new Error(`initialize fixture camp: ${error.message}`);
    });

  const { server, url } = await serve(p.fixture);
  cleanups.push(() => new Promise((done) => server.close(done)));
  await p.writeConfig(`${url}/v1`);
  const daemon = await startDaemon(
    binary,
    [
      "serve",
      "--config",
      p.config,
      "--foreground",
      "--no-network",
      "--no-firewall-setup",
      "--no-watcher",
      "--socket",
      p.socket,
    ],
    { ...process.env, OBEY_CONFIG: p.config },
    join(o.evidence, "daemon.log"),
  );
  cleanups.push(() => daemon.stop());
  signal.addEventListener("abort", () => void daemon.stop().catch(() => {}), { once: true });
  await p.ready(daemon);
  console.log("Installed daemon: ready with isolated fixture configuration");
  const client = p.client();
  cleanups.push(() => client.close());
  const caps = await client.capabilities({ signal });
  r.protocols = caps.protocols;
  JSON.parse(caps.raw);
  await writeFile(join(o.evidence, "doctor.json"), caps.raw, { mode: 0o600 });
  const status = await client.status({ signal });
  r.daemon_features = { ...status.features };
  r.status_version = status.version;
  if (status.version === "" || !version.includes(status.version)) {
    throw new Error(`status version ${JSON.stringify(status.version)} does not match ${version}`);
  }
  await writeFile(join(o.evidence, "status.json"), status.raw, { mode: 0o600 });
  const initial = await p.sessions(o.camp, "sessions-initial.json");
  if (initial.length !== 0) {
    throw new Error("fixture camp unexpectedly contains sessions");
  }
  await p.discovery(client).catch((error: Error) => {
    throw new Error(`discovery: ${error.message}`, { cause: error });
  });

  r.live_events = "advertised_not_verified";
  if (!supports(caps, "session_run", "obey.session.run", 2)) {
    const refused = await failure(
      client.streamPrompt("live events must refuse before mutation", {
        provider: PROVIDER,
        model: MODEL,
        mode: "discussion",
        requireLiveEvents: true,
        signal,
      }),
    );
    if (refused?.code !== "unsupported_capability") {
      throw new Error(`unadvertised live run did not safely refuse: ${refused?.code}`);
    }
    const after = await p.sessions(o.camp, "sessions-after-live-refusal.json");
    if (after.length !== 0 || p.fixture.count() !== 0) {
      throw new Error("unadvertised live run mutated sessions or invoked provider");
    }
    r.live_events = "unsupported";
    r.live_events_error_code = refused.code;
    console.log(
      "Live events: not advertised; typed unsupported_capability; no session or provider mutation",
    );
  }

  const result = await client.runPrompt("public installed SDK fixture prompt", {
    provider: PROVIDER,
    model: MODEL,
    mode: "discussion",
    signal,
  });
  if (
    result.text !== ANSWER ||
    result.cleanup !== "stopped" ||
    (result.protocol.version !== 1 && result.protocol.version !== 2) ||
    result.session.sessionId === "" ||
    result.session.campId === ""
  ) {
    throw new Error("runPrompt result/identity/protocol/cleanup assertion failed");
  }
  r.run_protocol = result.protocol.version;
  r.run_session = result.session;
  r.run_cleanup = result.cleanup;
  await p.stopped(result.session, 1, "run-session-info.json");
  if (p.fixture.count() !== 1) {
    throw new Error("runPrompt did not cause exactly one provider request");
  }
  console.log(
    `runPrompt: protocol v${result.protocol.version}; exact fixture answer; owned session STOPPED; provider requests 1`,
  );

  const before = await p.sessions(result.session.campId, "sessions-before-persistent.json");
  r.session_ids_before = ids(before);
  if (before.length !== 1 || before[0]?.id !== result.session.sessionId) {
    throw new Error("unexpected session set after owned run");
  }
  const fresh = p.client();
  cleanups.push(() => fresh.close());
  const advertised = supports(caps, "session_create", "obey.session.create", 1);
  if (!advertised) {
    const refused = await failure(
      fresh.createSession({ provider: PROVIDER, model: MODEL, mode: "discussion", signal }),
    );
    if (refused?.code !== "unsupported_protocol" || refused.session !== undefined) {
      throw new Error(`unadvertised persistent create did not safely refuse: ${refused?.code}`);
    }
    r.persistent = "unsupported";
    r.persistent_error_code = refused.code;
    const after = await p.sessions(result.session.campId, "sessions-after-persistent.json");
    r.session_ids_after = ids(after);
    if (
      JSON.stringify(r.session_ids_before) !== JSON.stringify(r.session_ids_after) ||
      p.fixture.count() !== 1
    ) {
      throw new Error("persistent refusal changed sessions or provider request count");
    }
    console.log(
      "Persistent: not advertised; typed unsupported_protocol; no session or provider mutation",
    );
  } else {
    let session: Session;
    try {
      session = await fresh.createSession({
        provider: PROVIDER,
        model: MODEL,
        mode: "discussion",
        signal,
      });
    } catch (error) {
      if (isObeyError(error) && error.session !== undefined) {
        await stopQuietly(fresh, error.session);
      }
      throw new Error(`advertised persistent create: ${(error as Error).message}`, {
        cause: error,
      });
    }
    try {
      await p.persistent(session, result.session.campId);
    } catch (error) {
      await session.stop({ signal: AbortSignal.timeout(10_000) }).catch(() => {});
      throw error;
    }
    r.persistent = "executed";
    console.log("Persistent: create/send/wait/same-key dedup/stop verified; one provider request");
    await p.timers(caps);
    await p.approve(caps);
    await p.cancel(caps);
    if (p.fixture.unused() !== 0) {
      throw new Error("a scripted provider plan was never requested");
    }
  }
  r.provider_requests = p.fixture.count();
  await daemon.stop();
  await p.unavailable();
  console.log("Daemon unavailable: typed failure; no auto-start or provider request");
  if (o.requirePersistent && !advertised) {
    console.log(
      "Persistent execution required: installed release does not advertise persistent APIs",
    );
    throw new Error("persistent execution required, but installed release does not advertise it");
  }
  console.log("Installed SDK integration: verified (persistent support reported separately)");
}

async function stopQuietly(client: ObeyClient, ref: SessionRef): Promise<void> {
  try {
    const session = await client.openSession(ref, { signal: AbortSignal.timeout(10_000) });
    await session.stop({ signal: AbortSignal.timeout(10_000) });
  } catch {
    // Best effort, as in Go: the create error is what the check reports.
  }
}

async function resolveBinary(binary: string): Promise<string> {
  if (binary.includes("/")) {
    return resolve(binary);
  }
  const { stdout } = await run("sh", ["-c", 'command -v "$1"', "sh", binary]);
  return resolve(stdout.trim());
}

async function within(promise: Promise<void>, ms: number, message: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function failure(promise: Promise<unknown>): Promise<ObeyError | undefined> {
  try {
    const value = await promise;
    if (
      value !== null &&
      typeof value === "object" &&
      "close" in value &&
      typeof value.close === "function"
    ) {
      await (value as { close(): Promise<void> }).close();
    }
    return undefined;
  } catch (error) {
    if (isObeyError(error)) {
      return error;
    }
    throw error;
  }
}

function reachable(socket: string): Promise<boolean> {
  return new Promise((done) => {
    const conn = connect(socket);
    const timer = setTimeout(() => {
      conn.destroy();
      done(false);
    }, 100);
    conn.once("connect", () => {
      clearTimeout(timer);
      conn.destroy();
      done(true);
    });
    conn.once("error", () => {
      clearTimeout(timer);
      done(false);
    });
  });
}

function supports(caps: Capabilities, key: string, name: string, version: number): boolean {
  const p = caps.protocols[key];
  return p !== undefined && p.protocol === name && p.versions.includes(version);
}

function ids(rows: readonly SessionInfo[]): string[] {
  return rows.map((row) => row.id).sort();
}

async function writeJSON(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(toJSONSafe(value), null, 2)}\n`, { mode: 0o600 });
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

const { values } = parseArgs({
  options: {
    binary: { type: "string", default: "obey" },
    camp: { type: "string", default: "sdk-installed-check" },
    workdir: { type: "string", default: "/demo/camp" },
    "evidence-dir": { type: "string", default: "/evidence" },
    "timeout-ms": { type: "string", default: "120000" },
    "require-persistent": { type: "boolean", default: false },
  },
});

try {
  await execute({
    binary: values.binary,
    camp: values.camp,
    workdir: values.workdir,
    evidence: values["evidence-dir"],
    timeoutMs: Number(values["timeout-ms"]),
    requirePersistent: values["require-persistent"],
  });
} catch (error) {
  console.error(
    `FAIL: installed SDK integration: ${error instanceof Error ? error.message : String(error)} (see sdk-report.json when evidence was initialized)`,
  );
  process.exitCode = 1;
}
