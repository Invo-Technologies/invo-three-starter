/**
 * The template's server, booted for real on a free port: the INVO routes on the public demo
 * key (with INVO itself mocked), the built game, and the Postgres ledger.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { connect, type AddressInfo } from "node:net";
import { newDb } from "pg-mem";
import { createApp, type App } from "../server/app.js";
import { INVO_DEMO_KEY, publicUrlFrom } from "../server/invo.js";
import { createPostgresGameStore, type PgPoolLike } from "../server/store.js";

const PROJECT_ID = /^proj_[0-9A-HJKMNP-TV-Z]{26}$/;

let app: App | null = null;
let dir = "";

/** A stand-in for INVO's sandbox that records what it was sent. */
function fakeInvo() {
  const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ url, headers: new Headers(init?.headers), body });
    const reply = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    if (url.endsWith("/api/demo/projects/register")) return reply(201, { webhook: { signing_secret: "whsec_demo_test" }, registration_token: "reg_test" });
    if (url.endsWith("/api/sdk/player-token")) return reply(200, { token: "pt", expires_at: "2099-01-01T00:00:00Z", identity_id: "i" });
    if (url.includes("/api/player-balances/")) {
      return reply(200, { player: {}, summary: {}, balances: [{ currency_name: "Gems", available_balance: "0.00", reserved_balance: "0.00", total_balance: "0.00" }] });
    }
    return reply(404, { error_code: "NOT_FOUND" });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

async function boot(env: Record<string, string | undefined> = {}, fetchImpl?: typeof fetch) {
  dir = await mkdtemp(path.join(tmpdir(), "invo-template-"));
  await mkdir(path.join(dir, "dist", "assets"), { recursive: true });
  await writeFile(path.join(dir, "dist", "index.html"), "<!doctype html><title>game</title>");
  await writeFile(path.join(dir, "dist", "assets", "app-abc.js"), "console.log(1)");
  await writeFile(path.join(dir, "secret.txt"), "do not serve");
  app = await createApp({ env, root: dir, dev: false, log: () => undefined, fetch: fetchImpl });
  await new Promise<void>((resolve) => app!.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = app.httpServer.address() as AddressInfo;
  return (p: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${p}`, init);
}

afterEach(async () => {
  await app?.close();
  app = null;
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("template server on the public demo key", () => {
  it("works with no secrets: registers the copy, keeps its secret out of reach, and signs players in as demo players", async () => {
    const invo = fakeInvo();
    const get = await boot({ PUBLIC_URL: "https://shard-arena.replit.app" }, invo.fetchImpl);
    expect(app!.invo.demo).toBe(true);
    expect(app!.invo.webhookProblem).toBeNull();
    expect(app!.invo.setup.missing).toEqual([]);
    expect(app!.invo.projectId).toMatch(PROJECT_ID);

    const register = invo.calls.find((c) => c.url.endsWith("/api/demo/projects/register"))!;
    expect(register.body["webhook_url"]).toBe("https://shard-arena.replit.app/api/invo/webhook");
    expect(register.headers.get("x-app-secret-key") ?? register.headers.get("x-game-secret-key")).toBe(INVO_DEMO_KEY);
    const saved = JSON.parse(await readFile(path.join(dir, ".invo", "project.json"), "utf8")) as Record<string, string>;
    expect(saved["projectId"]).toBe(app!.invo.projectId);
    expect(saved["webhookSecret"]).toBe("whsec_demo_test");

    const health = await (await get("/api/invo/health")).text();
    expect(JSON.parse(health)).toMatchObject({ setupRequired: false, sandbox: true });
    expect(health).not.toContain("whsec_demo_test");
    // Transfers and sends are on with the demo key, between players of this project.
    expect(await (await get("/api/invo/transfers/status")).json()).toMatchObject({ enabled: true, demo: true, scope: "project" });

    const session = await get("/api/invo/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "Real.Person@gmail.com", phone: "+447700900123" }) });
    expect(session.status).toBe(200);
    const mint = invo.calls.find((c) => c.url.endsWith("/api/sdk/player-token"))!;
    expect(String(mint.body["player_email"])).toMatch(/@demo\.invo\.network$/);
    expect(String(mint.body["player_phone"])).toMatch(/^\+1\d{3}55501\d{2}$/); // any fictional NPA-555-01XX
    expect(mint.headers.get("x-invo-project-id")).toBe(app!.invo.projectId);
  });

  it("still runs without a public URL, with checkout credits off and the webhook closed", async () => {
    const invo = fakeInvo();
    const get = await boot({}, invo.fetchImpl);
    expect(app!.invo.demo).toBe(true);
    expect(app!.invo.webhookProblem).toMatch(/public URL/);
    expect(app!.invo.setup.missing).toEqual([]);
    expect(invo.calls.some((c) => c.url.endsWith("/api/demo/projects/register"))).toBe(false);
    const hook = await get("/api/invo/webhook", { method: "POST", body: "{}" });
    expect(hook.status).toBe(400);
  });

  it("goes live by swapping the secrets: no registration, no demo key", async () => {
    const invo = fakeInvo();
    const get = await boot({ INVO_GAME_SECRET: "live-secret", INVO_WEBHOOK_SECRET: "whsec_live", INVO_ENV: "production", LOGIN_CLIENT_ID: "cid", LOGIN_CLIENT_SECRET: "csec" }, invo.fetchImpl);
    expect(app!.invo.demo).toBe(false);
    expect(app!.invo.setup.environment).toBe("production");
    expect(await (await get("/api/invo/transfers/status")).json()).toMatchObject({ enabled: true, scope: "network" });
    expect(invo.calls.some((c) => c.url.endsWith("/api/demo/projects/register"))).toBe(false);
  });

  it("finds this copy's public URL on Replit", () => {
    expect(publicUrlFrom({ REPLIT_DEV_DOMAIN: "abc.picard.replit.dev" })).toBe("https://abc.picard.replit.dev");
    expect(publicUrlFrom({ REPLIT_DEPLOYMENT: "1", REPLIT_DOMAINS: "shard-arena.replit.app,www.example.com", REPLIT_DEV_DOMAIN: "x.replit.dev" })).toBe("https://shard-arena.replit.app");
    expect(publicUrlFrom({ PUBLIC_URL: "https://mygame.com/", REPLIT_DEV_DOMAIN: "x.replit.dev" })).toBe("https://mygame.com");
    expect(publicUrlFrom({})).toBeNull();
  });
});

describe("player sign-in", () => {
  const LIVE = { INVO_GAME_SECRET: "ivsdk_live_test", INVO_WEBHOOK_SECRET: "whsec_live" };
  const LOGIN = { LOGIN_CLIENT_ID: "cid", LOGIN_CLIENT_SECRET: "csec", LOGIN_ISSUER: "https://login.example.com" };
  const signIn = (get: (p: string, init?: RequestInit) => Promise<Response>, cookie = "") =>
    get("/api/invo/session", { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ email: "someone.else@example.com", phone: "+12025550111" }) });

  /** INVO plus a sign-in provider. `claims` is what the provider says about the player. */
  function withProvider(claims: Record<string, unknown> = {}) {
    const invo = fakeInvo();
    const sent: { form?: URLSearchParams; nonce?: string } = {};
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith("https://login.example.com/")) return invo.fetchImpl(input, init);
      if (url.endsWith("/.well-known/openid-configuration")) {
        return Response.json({ issuer: "https://login.example.com", authorization_endpoint: "https://login.example.com/go", token_endpoint: "https://login.example.com/token" });
      }
      sent.form = new URLSearchParams(String(init?.body));
      const body = { iss: "https://login.example.com", aud: "cid", exp: Date.now() / 1000 + 60, nonce: sent.nonce, email: "ann@example.com", email_verified: true, name: "Ann", ...claims };
      return Response.json({ id_token: `h.${Buffer.from(JSON.stringify(body)).toString("base64url")}.s` });
    }) as unknown as typeof fetch;
    return { invo, sent, fetchImpl };
  }
  const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(";")[0] ?? "";
  async function login(get: (p: string, init?: RequestInit) => Promise<Response>, sent: { nonce?: string }, change: { state?: string } = {}) {
    const go = await get("/auth/login", { redirect: "manual" });
    const to = new URL(go.headers.get("location")!);
    sent.nonce = to.searchParams.get("nonce")!;
    const back = await get(`/auth/callback?code=c1&state=${change.state ?? to.searchParams.get("state")}`, { redirect: "manual", headers: { cookie: cookieOf(go, "player-login") } });
    return { to, back, cookie: cookieOf(back, "player") };
  }

  it("with a live key an email alone signs nobody in", async () => {
    const invo = fakeInvo();
    const get = await boot(LIVE, invo.fetchImpl);
    const r = await signIn(get);
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ error: { code: "SIGN_IN_NOT_SET_UP" } });
    expect(invo.calls.some((c) => c.url.endsWith("/api/sdk/player-token"))).toBe(false);
  });

  it("signs in the player the provider verified, whatever email the browser sends", async () => {
    const p = withProvider();
    const get = await boot({ ...LIVE, ...LOGIN }, p.fetchImpl);
    expect(await (await signIn(get)).json()).toMatchObject({ error: { code: "SIGN_IN_REQUIRED" } });
    expect(await (await get("/api/invo/catalog")).json()).toMatchObject({ signInUrl: "/auth/login", playerFields: { email: "hidden" } });

    const { to, back, cookie } = await login(get, p.sent);
    expect(to.origin + to.pathname).toBe("https://login.example.com/go");
    expect(to.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
    expect([back.status, back.headers.get("location")]).toEqual([302, "/"]);
    expect(back.headers.getSetCookie().join()).toMatch(/HttpOnly; SameSite=Lax/);
    expect(p.sent.form!.get("code_verifier")).toBeTruthy();

    const session = await signIn(get, cookie);
    expect(await session.json()).toMatchObject({ player: { email: "ann@example.com", name: "Ann" } });
    // A changed cookie is nobody.
    const [name, value] = cookie.split("=") as [string, string];
    const forged = Buffer.from(JSON.stringify({ email: "other@example.com", until: Date.now() + 60_000 })).toString("base64url");
    expect((await signIn(get, `${name}=${forged}.${value.split(".")[1]}`)).status).toBe(401);
    expect((await get("/auth/logout", { method: "POST" })).headers.getSetCookie().join()).toContain("Max-Age=0");
  });

  it("starts at the public address when the player is on another domain, and only once", async () => {
    const p = withProvider();
    const get = await boot({ ...LIVE, ...LOGIN, PUBLIC_URL: "https://game.example.com" }, p.fetchImpl);
    const go = async (path: string, host?: string) => (await get(path, { redirect: "manual", headers: host ? { "x-forwarded-host": host } : {} })).headers.get("location");
    expect(await go("/auth/login", "www.example.org")).toBe("https://game.example.com/auth/login?here=1");
    expect(await go("/auth/login")).toBe("https://game.example.com/auth/login?here=1");
    for (const at of [await go("/auth/login", "game.example.com"), await go("/auth/login?here=1", "www.example.org")]) {
      expect(new URL(at!).searchParams.get("redirect_uri")).toBe("https://game.example.com/auth/callback");
    }
  });

  it.each([
    ["an unverified email", { email_verified: false }, {}],
    ["a token for another app", { aud: "other" }, {}],
    ["a token from another sign-in", { nonce: "other" }, {}],
    ["an old token", { exp: 1 }, {}],
    ["a changed state", {}, { state: "x" }],
  ])("refuses %s", async (_what, claims, change) => {
    const p = withProvider(claims);
    const get = await boot({ ...LIVE, ...LOGIN }, p.fetchImpl);
    const { back, cookie } = await login(get, p.sent, change);
    expect([back.status, cookie]).toEqual([400, ""]);
  });
});

describe("requests that make no sense", () => {
  it("get an answer, and the server goes on", async () => {
    const get = await boot({ LOGIN_CLIENT_ID: "cid", LOGIN_CLIENT_SECRET: "csec" }, fakeInvo().fetchImpl);
    const { port } = app!.httpServer.address() as AddressInfo;
    const raw = (line: string, host = "x") => new Promise<string>((resolve, reject) => {
      let got = "";
      const socket = connect(port, "127.0.0.1", () => socket.write(`${line} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
      socket.on("data", (d) => (got += String(d))).on("end", () => resolve(got)).on("error", reject);
    });
    for (const line of ["GET //", "GET ///auth/", "GET http://[", "GET /%00", "GET /auth/callback?%ZZ", "GET /auth/login//", "GET /%ZZ"]) {
      expect(await raw(line), line).toMatch(/^HTTP\/1\.1 \d{3} /);
    }
    expect(await raw("GET /api/invo/health", "a b")).toMatch(/^HTTP\/1\.1 400 /);
    expect((await get("/api/invo/health")).status).toBe(200);
  });
});

describe("serving the game", () => {
  it("serves the built game with an SPA fallback and long-cached assets", async () => {
    const get = await boot({}, fakeInvo().fetchImpl);
    const page = await get("/");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect((await get("/some/route")).status).toBe(200);
    expect((await get("/assets/app-abc.js")).headers.get("cache-control")).toContain("immutable");
    expect((await get("/assets/missing.js")).status).toBe(404);
    const catalog = (await (await get("/api/invo/catalog")).json()) as { items: Array<{ id: string }> };
    expect(catalog.items.map((i) => i.id)).toEqual(["crown_of_light", "shard_magnet"]);
  });

  it("never serves files outside dist/", async () => {
    const get = await boot({}, fakeInvo().fetchImpl);
    for (const p of ["/../secret.txt", "/%2e%2e/secret.txt", "/..%2fsecret.txt", "/../.invo/project.json"]) {
      expect(await (await get(p)).text()).not.toContain("do not serve");
    }
  });
});

describe("Postgres ledger", () => {
  it("persists changes and rolls back a failed transaction", async () => {
    const { Pool } = newDb().adapters.createPg();
    const pool = new Pool() as unknown as PgPoolLike;
    const store = await createPostgresGameStore(pool);
    await store.transact((s) => {
      s.inventory["p_1"] = { crown_of_light: 1 };
    });
    await expect(
      store.transact((s) => {
        s.inventory["p_1"] = { crown_of_light: 99 };
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    expect(await store.read((s) => s.inventory["p_1"])).toEqual({ crown_of_light: 1 });
    const { rows } = await pool.query("SELECT state FROM invo_game_state WHERE id = 1");
    expect((rows[0]?.["state"] as { inventory: unknown }).inventory).toEqual({ p_1: { crown_of_light: 1 } });
  });
});
