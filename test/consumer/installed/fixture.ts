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
}

/** A deterministic OpenAI-compatible provider: counts catalog and completion requests. */
export class CompletionFixture {
  #requests = 0;
  #catalogRequests = 0;

  count(): number {
    return this.#requests;
  }

  catalogCount(): number {
    return this.#catalogRequests;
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
    const deltas: Record<string, string>[] = [{ role: "assistant" }, { content: ANSWER }, {}];
    const frames = deltas.map((delta, i) => {
      const frame = {
        id: "fixture-completion",
        object: "chat.completion.chunk",
        created: 1,
        model: MODEL,
        choices: [{ index: 0, delta, finish_reason: i === deltas.length - 1 ? "stop" : null }],
      };
      return `data: ${JSON.stringify(frame)}\n\n`;
    });
    return {
      status: 200,
      contentType: "text/event-stream",
      body: `${frames.join("")}data: [DONE]\n\n`,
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
      res.writeHead(reply.status, { "Content-Type": reply.contentType });
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}` };
}
