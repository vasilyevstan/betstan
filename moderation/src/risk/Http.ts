import { IncomingMessage, ServerResponse } from "http";
import { getHistory, getMarketVisibility, getOperation, getPolicy, mutatePolicy, Mutation, RevisionActor } from "./Store";
import { RiskError } from "./Policy";
import { getEventRisk, listEventRisk } from "./EventRisk";

async function body(request: IncomingMessage): Promise<unknown> {
  if (!request.headers["content-type"]?.startsWith("application/json")) throw new RiskError("INVALID_BODY", "JSON content type required");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += Buffer.byteLength(chunk);
    if (size > 65536) throw new RiskError("BODY_TOO_LARGE", "Request exceeds 64 KiB", 413);
    chunks.push(Buffer.from(chunk));
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new RiskError("INVALID_JSON", "Malformed JSON"); }
}
function revisionActor(request: IncomingMessage): RevisionActor | undefined {
  const header = request.headers["x-risk-actor"];
  if (header === undefined) return undefined;
  if (typeof header !== "string" || header.length > 4096) throw new RiskError("INVALID_ACTOR", "Invalid revision attribution");
  let actor: unknown;
  try { actor = JSON.parse(Buffer.from(header, "base64").toString("utf8")); }
  catch { throw new RiskError("INVALID_ACTOR", "Invalid revision attribution"); }
  if (!actor || typeof actor !== "object" || Array.isArray(actor)
    || Object.keys(actor).some(key => !["id", "displayName"].includes(key))
    || !("id" in actor) || typeof actor.id !== "string" || !/^[a-f0-9]{24}$/i.test(actor.id)
    || !("displayName" in actor) || typeof actor.displayName !== "string" || !actor.displayName.trim()
    || Array.from(actor.displayName).length > 254 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(actor.displayName)) {
    throw new RiskError("INVALID_ACTOR", "Invalid revision attribution");
  }
  return { id: actor.id, displayName: actor.displayName };
}
export async function handleRiskHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", "application/json");
  const send = (status: number, value: unknown) => { response.statusCode = status; response.end(JSON.stringify(value)); };
  try {
    const url = new URL(request.url ?? "/", "http://moderation");
    if (request.method === "GET" && ["/", "/health", "/ready"].includes(url.pathname)) {
      response.statusCode = 204; response.end(); return;
    }
    const base = "/api/moderation/risk-centre";
    let path: string;
    try { path = decodeURIComponent(url.pathname.slice(base.length)); }
    catch { throw new RiskError("INVALID_PATH", "Invalid path encoding"); }
    if (!url.pathname.startsWith(base)) throw new RiskError("NOT_FOUND", "Route not found", 404);
    if (request.method === "GET" && path === "") { send(200, await getPolicy()); return; }
    if (request.method === "GET" && path === "/market-visibility") {
      if (url.search) throw new RiskError("INVALID_QUERY", "Market visibility takes no parameters");
      send(200, await getMarketVisibility()); return;
    }
    if (request.method === "GET" && path === "/history") {
      if ([...url.searchParams.keys()].some(k => !["beforeRevision", "limit"].includes(k))
        || url.searchParams.getAll("limit").length > 1 || url.searchParams.getAll("beforeRevision").length > 1) throw new RiskError("INVALID_QUERY", "Unsupported history query");
      send(200, await getHistory(
        url.searchParams.has("beforeRevision") ? Number(url.searchParams.get("beforeRevision")) : undefined,
        url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
      )); return;
    }
    if (request.method === "GET" && path === "/events") {
      if ([...url.searchParams.keys()].some(field => !["after", "limit"].includes(field))
        || [...url.searchParams.keys()].some(field => url.searchParams.getAll(field).length !== 1)) {
        throw new RiskError("INVALID_QUERY", "Unsupported event catalogue query");
      }
      send(200, await listEventRisk(url.searchParams.get("after") ?? undefined,
        url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 20)); return;
    }
    const event = /^\/events\/([A-Za-z0-9:_.-]+)$/.exec(path);
    if (request.method === "GET" && event) {
      if ([...url.searchParams.keys()].some(field => field !== "stakeMinor")
        || url.searchParams.getAll("stakeMinor").length > 1) throw new RiskError("INVALID_QUERY", "Unsupported event stress query");
      send(200, await getEventRisk(event[1], url.searchParams.has("stakeMinor") ? Number(url.searchParams.get("stakeMinor")) : 100)); return;
    }
    const operation = /^\/operations\/([A-Za-z0-9:_.-]+)$/.exec(path);
    if (request.method === "GET" && operation) { send(200, await getOperation(operation[1])); return; }
    const rule = /^\/rules\/([A-Za-z0-9:_.-]+)$/.exec(path);
    let action: Mutation | undefined;
    if (request.method === "POST" && path === "/rules") action = "CREATE";
    if (request.method === "POST" && path === "/reset") action = "RESET";
    if (request.method === "PUT" && rule) action = "UPDATE";
    if (request.method === "DELETE" && rule) action = "DELETE";
    if (!action) throw new RiskError("NOT_FOUND", "Route not found", 404);
    if (url.search) throw new RiskError("INVALID_QUERY", "Mutations do not accept query parameters");
    send(200, await mutatePolicy(action, await body(request), rule?.[1], revisionActor(request)));
  } catch (error) {
    if (error instanceof RiskError) send(error.status, { message: error.message, code: error.code });
    else send(503, { message: "Risk authority is unavailable", code: "RISK_UNAVAILABLE" });
  }
}
