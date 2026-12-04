import express from "express";
import http from "http";
import https from "https";

const router = express.Router();
const base = "/api/backoffice/risk-centre";
const error = (code: string, message: string) => ({ code, message });

// A fixed deployment authority, never a URL supplied by the public caller.
export function serviceRequest(
  configured: string | undefined, path: string, method: string, body?: unknown,
  statuses: number[] = [200, 400, 404, 409, 413, 503],
  headers: Record<string, string> = {},
): Promise<{ status: number; data: unknown }> {
  if (!configured) return Promise.reject(new Error("Service authority is not configured"));
  const url = new URL(path, configured);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return Promise.reject(new Error("Invalid service authority"));
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload && Buffer.byteLength(payload) > 65536) return Promise.resolve({ status: 413, data: error("BODY_TOO_LARGE", "Request exceeds 64 KiB") });
  return new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    const request = transport.request(url, {
      method, headers: { ...headers, ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}) },
    }, response => {
      let size = 0;
      const chunks: Buffer[] = [];
      response.on("data", chunk => {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) { request.destroy(new Error("Oversized service response")); return; }
        chunks.push(Buffer.from(chunk));
      });
      response.on("error", reject);
      response.on("end", () => {
        clearTimeout(deadline);
        try {
          const status = response.statusCode ?? 502;
          if (!statuses.includes(status)) throw new Error("Unexpected service status");
          const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid service response");
          if (status !== 200 && (typeof data.code !== "string" || typeof data.message !== "string")) throw new Error("Invalid service error");
          resolve({ status, data });
        } catch (failure) { reject(failure); }
      });
    });
    const deadline = setTimeout(() => request.destroy(new Error("Service authority timed out")), 5000);
    request.on("error", failure => { clearTimeout(deadline); reject(failure); });
    request.end(payload);
  });
}

async function revisionActor(cookie: string | undefined): Promise<string | undefined> {
  if (!cookie) return undefined;
  const { data } = await serviceRequest(process.env.AUTH_SERVICE_URL, "/api/auth/currentuser", "GET",
    undefined, [200], { Cookie: cookie });
  if (!data || typeof data !== "object" || !("currentUser" in data)) throw new Error("Invalid session response");
  if (data.currentUser === null) return undefined;
  const user = data.currentUser;
  if (!user || typeof user !== "object" || !("id" in user) || !("displayName" in user)
    || typeof user.id !== "string" || !/^[a-f0-9]{24}$/i.test(user.id)
    || typeof user.displayName !== "string" || !user.displayName.trim() || Array.from(user.displayName).length > 254
    || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(user.displayName)) throw new Error("Invalid session identity");
  return Buffer.from(JSON.stringify({ id: user.id, displayName: user.displayName })).toString("base64");
}

router.all([base, `${base}/*`], (req, res, next) => {
  res.set("Cache-Control", "no-store");
  const path = req.originalUrl.slice(base.length);
  let pathname: string;
  try { pathname = decodeURIComponent(path.split("?")[0]); }
  catch { res.status(400).send(error("INVALID_PATH", "Invalid path encoding")); return; }
  const allowed = req.method === "GET"
    ? pathname === "" || pathname === "/market-visibility" || pathname === "/history" || pathname === "/events"
      || /^\/(?:operations|events)\/[A-Za-z0-9:_.-]{1,96}$/.test(pathname)
    : req.method === "POST" ? ["/rules", "/reset"].includes(pathname)
      : ["PUT", "DELETE"].includes(req.method) && /^\/rules\/[A-Za-z0-9:_.-]{1,96}$/.test(pathname);
  if (!allowed) { res.status(404).send(error("NOT_FOUND", "Route not found")); return; }
  void (async () => {
    let actor: string | undefined;
    if (req.method !== "GET") {
      try { actor = await revisionActor(req.headers.cookie); }
      catch {
        res.status(503).send(error("ATTRIBUTION_UNAVAILABLE", "Your sign-in could not be checked. Try again before saving."));
        return;
      }
    }
    // Never forward caller-supplied attribution or credentials to Moderation.
    const result = await serviceRequest(process.env.MODERATION_SERVICE_URL, `/api/moderation/risk-centre${path}`, req.method,
      req.method === "GET" ? undefined : req.body, undefined, actor ? { "X-Risk-Actor": actor } : {});
    res.status(result.status).send(result.data);
  })()
    .catch(() => {
      try { res.status(503).send(error("RISK_UNAVAILABLE", "Risk authority is unavailable")); }
      catch (failure) { next(failure); }
    });
});
export { router as RiskCentre };
