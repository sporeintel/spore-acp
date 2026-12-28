import { afterEach, describe, expect, it } from "vitest";
import {
  buildCliAuthUrl,
  CLI_CLIENT_NAME,
  loginViaBrowser,
  openerCommand,
  openUrlBestEffort,
  resolveAppUrl,
  startCliCallbackServer,
  type CliCallbackServer,
  type OpenerSpawn,
} from "./browser-auth.js";

const ALLOWED_ORIGINS = [
  "https://app.sporeintel.com",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
];

const sessions: CliCallbackServer[] = [];

afterEach(async () => {
  while (sessions.length > 0) {
    const session = sessions.pop();
    await session?.close();
  }
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > 2000) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function track(session: CliCallbackServer): CliCallbackServer {
  sessions.push(session);
  return session;
}

describe("browser auth URL and opener", () => {
  it("builds the /auth/cli URL with an encoded client name", () => {
    const url = buildCliAuthUrl("https://app.sporeintel.com/", 51234, "ab".repeat(16));
    expect(url).toBe(
      `https://app.sporeintel.com/auth/cli?port=51234&state=${"ab".repeat(16)}&client=Spore%20ACP`,
    );
    expect(new URL(url).searchParams.get("client")).toBe(CLI_CLIENT_NAME);
  });

  it("selects a platform opener and ignores spawn failures", () => {
    expect(openerCommand("darwin", "https://example.com/auth")).toEqual(["open", ["https://example.com/auth"]]);
    expect(openerCommand("linux", "https://example.com/auth")).toEqual(["xdg-open", ["https://example.com/auth"]]);
    expect(openerCommand("win32", "https://example.com/auth")).toEqual([
      "rundll32.exe",
      ["url.dll,FileProtocolHandler", "https://example.com/auth"],
    ]);

    const calls: Array<{ command: string; args: string[] }> = [];
    const spawnImpl: OpenerSpawn = (command, args) => {
      calls.push({ command, args });
      return {
        on() {},
        unref() {},
      };
    };
    openUrlBestEffort("https://app.sporeintel.com/auth/cli?port=1&state=ab", spawnImpl, "darwin");
    expect(calls).toEqual([
      { command: "open", args: ["https://app.sporeintel.com/auth/cli?port=1&state=ab"] },
    ]);

    openUrlBestEffort("file:///C:/Windows/System32/calc.exe", spawnImpl, "win32");
    openUrlBestEffort("http://evil.example/auth", spawnImpl, "win32");
    openUrlBestEffort("https://app.sporeintel.com&calc.exe/auth", spawnImpl, "win32");
    expect(calls).toHaveLength(1);

    expect(() =>
      openUrlBestEffort(
        "https://example.com",
        () => {
          throw new Error("ENOENT");
        },
        "linux",
      ),
    ).not.toThrow();

    let onError: ((err: Error) => void) | undefined;
    openUrlBestEffort(
      "https://example.com",
      () => ({
        on(_event, listener) {
          onError = listener;
        },
        unref() {},
      }),
      "darwin",
    );
    expect(() => onError?.(new Error("ENOENT"))).not.toThrow();
  });

  it("validates appUrl scheme/host and reconstructs auth URLs strictly from parsed.origin", () => {
    expect(resolveAppUrl("https://app.sporeintel.com/extra/path?x=1&calc.exe#frag")).toBe("https://app.sporeintel.com");
    expect(resolveAppUrl("http://localhost:3000/ignored")).toBe("http://localhost:3000");
    expect(resolveAppUrl("http://127.0.0.1:3000/")).toBe("http://127.0.0.1:3000");

    const rebuilt = buildCliAuthUrl("https://app.sporeintel.com/foo&calc.exe?a=b", 51234, "ab".repeat(16));
    expect(rebuilt).toBe(
      `https://app.sporeintel.com/auth/cli?port=51234&state=${"ab".repeat(16)}&client=Spore%20ACP`,
    );

    for (const bad of [
      "http://app.sporeintel.com",
      "http://evil.example:3000",
      "file:///C:/Windows/System32/calc.exe",
      "javascript:alert(1)",
      "https://app.sporeintel.com&calc.exe",
      "https://user:pass@app.sporeintel.com",
      "https://app.sporeintel.com\ncalc.exe",
    ]) {
      expect(() => resolveAppUrl(bad)).toThrow();
      expect(() => buildCliAuthUrl(bad, 51234, "ab".repeat(16))).toThrow();
      expect(() => openerCommand("win32", bad)).toThrow();
    }
  });
});

describe("loopback callback server", () => {
  it("binds 127.0.0.1, checks CORS, state, and key prefix, then closes", async () => {
    const state = "c".repeat(32);
    const session = track(
      await startCliCallbackServer({
        appUrl: "https://app.sporeintel.com",
        state,
        timeoutMs: 5000,
      }),
    );

    expect(session.address).toBe("127.0.0.1");
    expect(session.family).toBe("IPv4");
    expect(session.port).toBeGreaterThan(0);
    expect(session.port).toBeLessThanOrEqual(65535);
    expect(session.authUrl).toContain(`port=${session.port}`);
    expect(session.authUrl).toContain("client=Spore%20ACP");

    const callback = `http://127.0.0.1:${session.port}/callback`;

    for (const origin of ALLOWED_ORIGINS) {
      const preflight = await fetch(callback, {
        method: "OPTIONS",
        headers: {
          Origin: origin,
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "Content-Type",
          "Access-Control-Request-Private-Network": "true",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
      expect(preflight.headers.get("access-control-allow-headers")).toBe("Content-Type");
      expect(preflight.headers.get("access-control-allow-methods")).toBe("POST, OPTIONS");
      expect(preflight.headers.get("access-control-allow-private-network")).toBe("true");
    }

    const blocked = await fetch(callback, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    });
    expect(blocked.status).toBe(403);
    expect(blocked.headers.get("access-control-allow-origin")).toBeNull();

    const mismatched = await fetch(callback, {
      method: "POST",
      headers: {
        Origin: "https://app.sporeintel.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ key: "sk_spore_real", state: "d".repeat(32) }),
    });
    expect(mismatched.status).toBe(403);
    expect(mismatched.headers.get("access-control-allow-origin")).toBe("https://app.sporeintel.com");

    const badKey = await fetch(callback, {
      method: "POST",
      headers: {
        Origin: "http://localhost:3000",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ key: "sk_evil_nope", state }),
    });
    expect(badKey.status).toBe(400);
    expect(badKey.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");

    let settled = false;
    const pending = session.done.then((key) => {
      settled = true;
      return key;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);

    const ok = await fetch(callback, {
      method: "POST",
      headers: {
        Origin: "https://app.sporeintel.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ key: "  sk_spore_browser_key  ", state }),
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-headers")).toBe("Content-Type");
    expect(ok.headers.get("access-control-allow-methods")).toBe("POST, OPTIONS");
    expect(await ok.json()).toEqual({ ok: true });
    await expect(pending).resolves.toBe("sk_spore_browser_key");

    await expect(
      fetch(callback, { method: "POST", signal: AbortSignal.timeout(500) }),
    ).rejects.toThrow();
  });

  it("accepts a local proxy key and then closes", async () => {
    const state = "e".repeat(32);
    const session = track(
      await startCliCallbackServer({
        state,
        timeoutMs: 5000,
      }),
    );
    const ok = await fetch(`http://127.0.0.1:${session.port}/callback`, {
      method: "POST",
      headers: {
        Origin: "http://127.0.0.1:3000",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ key: "sk_local_proxy_key", state }),
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:3000");
    await expect(session.done).resolves.toBe("sk_local_proxy_key");
  });

  it("allows CORS from custom appUrl and SPORE_APP_URL origins while rejecting unrelated origins", async () => {
    const state = "f".repeat(32);
    const session = track(
      await startCliCallbackServer({
        appUrl: "https://staging.sporeintel.com/custom/path/",
        state,
        timeoutMs: 5000,
      }),
    );

    const callback = `http://127.0.0.1:${session.port}/callback`;

    const preflight = await fetch(callback, {
      method: "OPTIONS",
      headers: {
        Origin: "https://staging.sporeintel.com",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "Content-Type",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://staging.sporeintel.com");

    const blocked = await fetch(callback, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    });
    expect(blocked.status).toBe(403);
    expect(blocked.headers.get("access-control-allow-origin")).toBeNull();

    const ok = await fetch(callback, {
      method: "POST",
      headers: {
        Origin: "https://staging.sporeintel.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ key: "sk_spore_custom_origin", state }),
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe("https://staging.sporeintel.com");
    await expect(session.done).resolves.toBe("sk_spore_custom_origin");

    const envSession = track(
      await startCliCallbackServer({
        env: { SPORE_APP_URL: "http://127.0.0.1:5173" },
        state,
        timeoutMs: 5000,
      }),
    );
    const envPreflight = await fetch(`http://127.0.0.1:${envSession.port}/callback`, {
      method: "OPTIONS",
      headers: { Origin: "http://127.0.0.1:5173" },
    });
    expect(envPreflight.status).toBe(204);
    expect(envPreflight.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5173");

    const nullOriginPreflight = await fetch(`http://127.0.0.1:${envSession.port}/callback`, {
      method: "OPTIONS",
      headers: { Origin: "null" },
    });
    expect(nullOriginPreflight.status).toBe(403);
    expect(nullOriginPreflight.headers.get("access-control-allow-origin")).toBeNull();

    await expect(
      startCliCallbackServer({
        appUrl: "file:///tmp/app",
        state,
        timeoutMs: 5000,
      }),
    ).rejects.toThrow();
  });

  it("prints the clickable URL when the opener fails and resolves on callback", async () => {
    const lines: string[] = [];
    const pending = loginViaBrowser({
      timeoutMs: 5000,
      trapSigint: false,
      openUrl: () => {
        throw new Error("no display");
      },
      log: (line) => lines.push(line),
    });

    await waitFor(() => lines.some((line) => line.includes("/auth/cli?")));
    const rawUrl = lines.find((line) => line.includes("/auth/cli?"))!;
    const url = new URL(rawUrl);
    expect(url.origin + url.pathname).toBe("https://app.sporeintel.com/auth/cli");
    expect(url.searchParams.get("client")).toBe("Spore ACP");
    expect(url.searchParams.get("state")).toMatch(/^[0-9a-f]{32}$/);
    const port = Number(url.searchParams.get("port"));
    expect(port).toBeGreaterThan(0);

    const response = await fetch(`http://127.0.0.1:${port}/callback`, {
      method: "POST",
      headers: {
        Origin: "https://app.sporeintel.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ key: "sk_spore_clicked", state: url.searchParams.get("state") }),
    });
    expect(response.status).toBe(200);
    await expect(pending).resolves.toBe("sk_spore_clicked");
    expect(lines.join("\n")).toContain(rawUrl);
    expect(lines.join("\n")).not.toContain("sk_spore_clicked");
  });

  it("times out and closes the loopback server", async () => {
    const lines: string[] = [];
    const pending = loginViaBrowser({
      timeoutMs: 200,
      trapSigint: false,
      openUrl: () => {},
      log: (line) => lines.push(line),
    });
    await waitFor(() => lines.some((line) => line.includes("/auth/cli?")));
    const port = new URL(lines.find((line) => line.includes("/auth/cli?"))!).searchParams.get("port");
    await expect(pending).rejects.toMatchObject({ code: "timeout" });
    await expect(
      fetch(`http://127.0.0.1:${port}/callback`, { signal: AbortSignal.timeout(500) }),
    ).rejects.toThrow();
  });

  it("cancels when the abort signal fires", async () => {
    const controller = new AbortController();
    const lines: string[] = [];
    const pending = loginViaBrowser({
      timeoutMs: 5000,
      trapSigint: false,
      signal: controller.signal,
      openUrl: () => {},
      log: (line) => lines.push(line),
    });
    await waitFor(() => lines.some((line) => line.includes("/auth/cli?")));
    const port = new URL(lines.find((line) => line.includes("/auth/cli?"))!).searchParams.get("port");
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    await expect(
      fetch(`http://127.0.0.1:${port}/callback`, { signal: AbortSignal.timeout(500) }),
    ).rejects.toThrow();
  });
});
