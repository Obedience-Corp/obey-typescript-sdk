import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export const ANSWER = "deterministic fixture response";
export const FIXTURE_KEY = "fixture-not-a-secret";
export const PROVIDER = "fixture-openai";
export const MODEL = "fixture-model";

export interface FixtureRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: string;
}

export interface FixtureResponse {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
  /** When set, the reply is written only after it settles. */
  readonly hold?: Promise<void>;
}

/**
 * How the fixture answers one chat request: a tool call when `tool` is set, else the fixed
 * answer. A held plan resolves `arrived` and replies only after `release()`, so a turn stays
 * running until the check lets it go.
 */
export class Plan {
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly held: boolean;
  readonly arrived: Promise<void>;
  #arrive: () => void = () => {};
  #release: () => void = () => {};
  readonly #released: Promise<void>;

  constructor(tool = "", args: Record<string, unknown> = {}, held = false) {
    this.tool = tool;
    this.arguments = args;
    this.held = held;
    this.arrived = new Promise((resolve) => {
      this.#arrive = resolve;
    });
    this.#released = new Promise((resolve) => {
      this.#release = resolve;
    });
  }

  /** @internal */
  arrive(): Promise<void> | undefined {
    this.#arrive();
    return this.held ? this.#released : undefined;
  }

  release(): void {
    this.#release();
  }
}

/** A deterministic OpenAI-compatible provider: counts catalog and completion requests. */
export class CompletionFixture {
  #requests = 0;
  #catalogRequests = 0;
  #toolCalls = 0;
  readonly #plans: Plan[] = [];
  readonly #toolResults: string[] = [];

  count(): number {
    return this.#requests;
  }

  catalogCount(): number {
    return this.#catalogRequests;
  }

  /** Queues plans for the next chat requests; requests past the queue get the fixed answer. */
  script(...plans: Plan[]): void {
    this.#plans.push(...plans);
  }

  unused(): number {
    return this.#plans.length;
  }

  lastToolResult(): string {
    return this.#toolResults.at(-1) ?? "";
  }

  respond(request: FixtureRequest): FixtureResponse {
    if (request.method === "GET" && request.path === "/v1/models") {
      this.#catalogRequests++;
      const body = {
        object: "list",
        data: [{ id: MODEL, object: "model", created: 1, owned_by: "fixture" }],
      };
      return { status: 200, contentType: "application/json", body: `${JSON.stringify(body)}\n` };
    }
    if (request.method !== "POST" || request.path !== "/v1/chat/completions") {
      return text(404, "404 page not found");
    }
    if (request.authorization !== `Bearer ${FIXTURE_KEY}`) {
      return text(401, "fixture authorization required");
    }
    let parsed: { model?: unknown; stream?: unknown; messages?: unknown };
    try {
      parsed = JSON.parse(request.body.slice(0, 1 << 20)) as typeof parsed;
    } catch {
      return text(400, "invalid fixture request");
    }
    if (
      parsed.model !== MODEL ||
      parsed.stream !== true ||
      !Array.isArray(parsed.messages) ||
      parsed.messages.length === 0
    ) {
      return text(400, "invalid fixture request");
    }
    this.#requests++;
    const plan = this.#plans.shift() ?? new Plan();
    const last = parsed.messages.at(-1) as { role?: unknown; content?: unknown } | undefined;
    if (last?.role === "tool") {
      this.#toolResults.push(String(last.content));
    }
    let deltas: Record<string, unknown>[] = [{ role: "assistant" }, { content: ANSWER }, {}];
    let finish = "stop";
    if (plan.tool !== "") {
      // Obey refuses a call ID it has already recorded for the session.
      this.#toolCalls++;
      const call = { name: plan.tool, arguments: JSON.stringify(plan.arguments) };
      const toolCall = {
        index: 0,
        id: `call_fixture_${this.#toolCalls}`,
        type: "function",
        function: call,
      };
      deltas = [{ role: "assistant", tool_calls: [toolCall] }, {}];
      finish = "tool_calls";
    }
    const frames = deltas.map((delta, i) => {
      const frame = {
        id: "fixture-completion",
        object: "chat.completion.chunk",
        created: 1,
        model: MODEL,
        choices: [{ index: 0, delta, finish_reason: i === deltas.length - 1 ? finish : null }],
      };
      return `data: ${JSON.stringify(frame)}\n\n`;
    });
    const hold = plan.arrive();
    return {
      status: 200,
      contentType: "text/event-stream",
      body: `${frames.join("")}data: [DONE]\n\n`,
      ...(hold === undefined ? {} : { hold }),
    };
  }
}

function text(status: number, message: string): FixtureResponse {
  return { status, contentType: "text/plain; charset=utf-8", body: `${message}\n` };
}

/** Serves the fixture on a loopback port; returns the server and its base URL. */
export async function serve(fixture: CompletionFixture): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const reply = fixture.respond({
        method: req.method ?? "",
        path: new URL(req.url ?? "/", "http://fixture").pathname,
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      const write = () => {
        // A cancelled turn closes its request before a held reply.
        if (res.destroyed) {
          return;
        }
        res.writeHead(reply.status, { "Content-Type": reply.contentType });
        res.end(reply.body);
      };
      if (reply.hold === undefined) {
        write();
      } else {
        void reply.hold.then(write);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}` };
}
