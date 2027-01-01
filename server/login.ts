/**
 * Player sign-in: the game's own login, which INVO needs before you go live. With a live key your
 * server must say who the player is, and this file does: it sends the player to a sign-in
 * provider (Google unless you choose another), and remembers them in a signed cookie.
 *
 *   LOGIN_CLIENT_ID       from your sign-in provider (see "Going live" in README.md)
 *   LOGIN_CLIENT_SECRET   from your sign-in provider
 *   LOGIN_ISSUER          optional: any OpenID Connect provider. Default: Google
 *
 * Without them the demo and sandbox keys still work: players type an email. Already have accounts
 * in your game? Delete this file and read your own session in `authenticate` instead. Only return
 * an email you know belongs to the player.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { GameAuthenticate } from "@invonetwork/web-sdk/game-server";

const GOOGLE = "https://accounts.google.com";
const LOGIN_DAYS = 7;
const DAY = 24 * 60 * 60;

interface Provider {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  token_endpoint_auth_methods_supported?: string[];
}

export interface Login {
  /** INVO asks this who the player is. Undefined while the sign-in is not set up. */
  authenticate: GameAuthenticate | undefined;
  signInUrl: string | undefined;
  /** Why it is not set up, when only half of it is. */
  problem: string | null;
  /** Answers /auth/login, /auth/callback and /auth/logout. False for every other path. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
}

export function createLogin(options: {
  env: Record<string, string | undefined>;
  /** The game's public origin. Without one (on your own machine) the request's host is used. */
  publicUrl: string | null;
  log?: (message: string) => void;
  /** Tests only: stands in for the sign-in provider. */
  fetch?: typeof fetch;
}): Login {
  const clientId = options.env["LOGIN_CLIENT_ID"]?.trim() ?? "";
  const clientSecret = options.env["LOGIN_CLIENT_SECRET"]?.trim() ?? "";
  const issuer = (options.env["LOGIN_ISSUER"]?.trim() || GOOGLE).replace(/\/+$/, "");
  const ready = !!clientId && !!clientSecret;
  const get = options.fetch ?? fetch;
  const secure = options.publicUrl?.startsWith("https://") ?? false;
  const loginCookie = secure ? "__Host-player" : "player";
  const stepCookie = secure ? "__Host-player-login" : "player-login";

  // Cookies are signed, so a player can read their own but can't change it.
  const key = createHash("sha256").update(`player-login:${clientSecret}`).digest();
  const sign = (kind: string, text: string) => createHmac("sha256", key).update(`${kind}:${text}`).digest("base64url");
  const seal = (kind: string, value: object, seconds: number) => {
    const text = Buffer.from(JSON.stringify({ ...value, until: Date.now() + seconds * 1000 })).toString("base64url");
    return `${text}.${sign(kind, text)}`;
  };
  const unseal = (kind: string, sealed: string | undefined): Record<string, unknown> | null => {
    const [text, mark] = (sealed ?? "").split(".");
    if (!text || !mark || !same(mark, sign(kind, text))) return null;
    const value = JSON.parse(Buffer.from(text, "base64url").toString()) as Record<string, unknown>;
    return typeof value["until"] === "number" && value["until"] > Date.now() ? value : null;
  };
  const cookie = (name: string, value: string, seconds: number) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${secure ? "; Secure" : ""}`;

  let provider: Promise<Provider> | null = null;
  const discover = () =>
    (provider ??= get(`${issuer}/.well-known/openid-configuration`)
      .then(async (r) => {
        const found = (await r.json()) as Provider;
        if (!r.ok || found.issuer?.replace(/\/+$/, "") !== issuer) throw new Error("the sign-in provider did not answer as expected");
        return found;
      })
      .catch((err: unknown) => {
        provider = null; // ask again next time
        throw err;
      }));

  const callbackUrl = (req: IncomingMessage) => `${options.publicUrl ?? `http://${req.headers.host ?? "localhost"}`}/auth/callback`;

  async function start(req: IncomingMessage, res: ServerResponse, query: URLSearchParams): Promise<void> {
    // The provider comes back to the public address, and so must the cookies. Players on a second
    // domain go there first (once: a proxy may show another host than the player's browser).
    if (options.publicUrl && !query.has("here")) {
      const forwarded = req.headers["x-forwarded-host"];
      const host = String(forwarded ?? req.headers.host ?? "").split(",")[0]!.trim().toLowerCase();
      if (host !== new URL(options.publicUrl).host) return redirect(res, `${new URL(options.publicUrl).origin}/auth/login?here=1`, []);
    }
    const { authorization_endpoint } = await discover();
    const step = { state: random(), nonce: random(), verifier: random() };
    const url = new URL(authorization_endpoint);
    for (const [name, value] of Object.entries({
      response_type: "code",
      client_id: clientId,
      redirect_uri: callbackUrl(req),
      scope: "openid email profile",
      state: step.state,
      nonce: step.nonce,
      code_challenge: createHash("sha256").update(step.verifier).digest("base64url"),
      code_challenge_method: "S256",
    })) url.searchParams.set(name, value);
    redirect(res, url.href, [cookie(stepCookie, seal("step", step, 600), 600)]);
  }

  async function finish(req: IncomingMessage, res: ServerResponse, query: URLSearchParams): Promise<void> {
    const step = unseal("step", cookiesOf(req.headers.cookie)[stepCookie]);
    const code = query.get("code");
    if (!step || !code || !same(query.get("state") ?? "", String(step["state"]))) throw new Error("the sign-in was cancelled or took too long");
    const found = await discover();
    const form = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: callbackUrl(req), code_verifier: String(step["verifier"]) });
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
    if (found.token_endpoint_auth_methods_supported?.includes("client_secret_post")) {
      form.set("client_id", clientId);
      form.set("client_secret", clientSecret);
    } else {
      headers["authorization"] = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString("base64")}`;
    }
    const answer = await get(found.token_endpoint, { method: "POST", headers, body: form.toString() });
    const token = ((await answer.json()) as { id_token?: unknown }).id_token;
    if (!answer.ok || typeof token !== "string") throw new Error("the sign-in provider refused the code");
    // The token comes straight from the provider over HTTPS, so its claims are checked, not its signature.
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as Record<string, unknown>;
    const audience = Array.isArray(claims["aud"]) ? claims["aud"] : [claims["aud"]];
    if (
      claims["iss"] !== found.issuer || !audience.includes(clientId) || (audience.length > 1 && claims["azp"] !== clientId) ||
      claims["nonce"] !== step["nonce"] || typeof claims["exp"] !== "number" || claims["exp"] * 1000 < Date.now()
    ) throw new Error("the sign-in provider's answer is not for this sign-in");
    // The email is what INVO knows the player by: only one the provider has verified will do.
    if (typeof claims["email"] !== "string" || claims["email_verified"] !== true) throw new Error("this account has no verified email address");
    const player = { email: claims["email"], name: typeof claims["name"] === "string" ? claims["name"] : "" };
    redirect(res, "/", [cookie(loginCookie, seal("player", player, LOGIN_DAYS * DAY), LOGIN_DAYS * DAY), cookie(stepCookie, "", 0)]);
  }

  return {
    authenticate: ready
      ? (request) => {
          const player = unseal("player", cookiesOf(request.headers.get("cookie") ?? undefined)[loginCookie]);
          return player ? { email: String(player["email"]), name: String(player["name"] ?? "") } : null;
        }
      : undefined,
    signInUrl: ready ? "/auth/login" : undefined,
    problem: !ready && (clientId || clientSecret) ? `add ${clientId ? "LOGIN_CLIENT_SECRET" : "LOGIN_CLIENT_ID"} too` : null,
    async handle(req, res) {
      const [path = "/", query = ""] = (req.url ?? "/").split("?");
      if (!path.startsWith("/auth/")) return false;
      try {
        if (path === "/auth/logout" && req.method === "POST") {
          res.writeHead(204, { "set-cookie": cookie(loginCookie, "", 0) }).end();
        } else if (ready && path === "/auth/login" && req.method === "GET") {
          await start(req, res, new URLSearchParams(query));
        } else if (ready && path === "/auth/callback" && req.method === "GET") {
          await finish(req, res, new URLSearchParams(query));
        } else {
          res.writeHead(404).end("Not found");
        }
      } catch (err) {
        options.log?.(`Player sign-in failed: ${err instanceof Error ? err.message : "unknown error"}`);
        res.writeHead(400, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end('<!doctype html><title>Sign-in</title><p>Sign-in did not work. <a href="/auth/login">Try again</a> or <a href="/">go back to the game</a>.</p>');
      }
      return true;
    },
  };
}

const random = () => randomBytes(32).toString("base64url");

function same(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

function cookiesOf(header: string | undefined): Record<string, string> {
  const all: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0) all[part.slice(0, at).trim()] = part.slice(at + 1).trim();
  }
  return all;
}

function redirect(res: ServerResponse, to: string, cookies: string[]): void {
  res.writeHead(302, { location: to, "set-cookie": cookies, "cache-control": "no-store" }).end();
}
