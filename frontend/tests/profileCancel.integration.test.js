import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const exec = promisify(execFile);

async function findBrowser() {
  for (const executable of [process.env.CHROME_BIN, process.env.CHROMIUM_BIN,
    "google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].filter(Boolean)) {
    try {
      await exec(executable, ["--version"], { timeout: 10000 });
      return executable;
    } catch { /* Try the next installed browser. */ }
  }
  throw new Error("Profile cancel integration tests require Chrome or Chromium (set CHROME_BIN).");
}

const STUBS = {
  "components/layout/Navbar": "export default function Navbar() { return null; }",
  "context/AuthContext": `
    import { createContext } from "react";
    const user = {
      name: "Asha", email: "asha@example.com", role: "participant", isVerified: true,
      phone: "123", avatar: "https://example.com/avatar.png", bio: "Builder",
      degree: "B.Tech", course: "B.Tech", branch: "CSE", college: "Example University",
      yearOfStudy: "3rd Year", studyYear: "3rd Year", graduationYear: "2027", cgpa: "9.1",
      organizationName: "Example Org", companyName: "Example Org",
      organizationType: "Club", companyType: "Club", designation: "Lead",
      organizationWebsite: "https://example.com", companyWebsite: "https://example.com",
      skills: ["React"], domainInterests: ["AI"],
      linkedinUrl: "https://linkedin.com/in/asha", githubUrl: "https://github.com/asha",
      portfolioUrl: "https://asha.example.com", city: "Dhaka", state: "Dhaka Division",
      country: "Bangladesh", profileCompletionPercentage: 80,
    };
    export const AuthContext = createContext({
      user,
      updateProfile: () => {},
      fetchCurrentUser: () => { globalThis.profileTestRefreshes += 1; },
    });`,
  "services/api": `
    export default {
      get: async () => ({ data: { registrations: [], submissions: [], events: [] } }),
      put: async (url, payload) => {
        globalThis.profileTestPuts.push({ url, payload });
        return { data: { success: true } };
      },
    };`,
  "react-router-dom": `
    import React from "react";
    export function Link({ to, children, ...props }) {
      return React.createElement("a", { href: to, ...props }, children);
    }`,
  "react-hot-toast": `
    export const toast = Object.assign(() => {}, { success: () => {}, error: () => {} });`,
};

test("Profile edit, cancel and reopen mounted browser integration", { timeout: 120000 }, async t => {
  const browser = await findBrowser();
  const directory = await mkdtemp(join(tmpdir(), "profile-cancel-test-"));
  try {
    // Use the existing Vite toolchain to compile the actual Profile component.
    // Only auth, the API service, navigation and toast delivery are replaced;
    // React, React DOM, FileReader and browser events are real.
    const bundle = await build({
      configFile: false,
      logLevel: "error",
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
      plugins: [{
        name: "profile-cancel-stubs",
        enforce: "pre",
        resolveId(id) {
          const key = Object.keys(STUBS).find((suffix) => id === suffix || id.endsWith("/" + suffix));
          return key ? "\0profile-cancel-stub:" + key : null;
        },
        load(id) {
          if (id.startsWith("\0profile-cancel-stub:")) return STUBS[id.slice("\0profile-cancel-stub:".length)];
        },
      }],
      build: {
        write: false,
        minify: false,
        lib: {
          entry: fileURLToPath(new URL("./profileCancel.browser.js", import.meta.url)),
          name: "ProfileCancelIntegration",
          formats: ["iife"],
        },
      },
    });
    const outputs = Array.isArray(bundle) ? bundle : [bundle];
    const chunks = outputs.flatMap(output => output.output).filter(item => item.type === "chunk");
    assert.equal(chunks.length, 1, "expected a self-contained browser test bundle");
    const bundleCode = chunks[0].code;
    const htmlContent = `<!doctype html><html><body>
      <script>
        globalThis.reportProfileCancelError = (message) => fetch("/__error", {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: String(message || "unknown error"),
        });
        globalThis.reportProfileCancelResults = (results) => fetch("/__results", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(results),
        });
        window.addEventListener("error", event => {
          globalThis.reportProfileCancelError(event.message + " " + (event.error?.stack || ""));
        });
        window.addEventListener("unhandledrejection", event => {
          globalThis.reportProfileCancelError(event.reason?.stack || event.reason || "unhandled rejection");
        });
      </script>
      <script src="/bundle.js"></script></body></html>`;

    let resolveRun;
    let rejectRun;
    const runPromise = new Promise((resolve, reject) => {
      resolveRun = resolve;
      rejectRun = reject;
    });

    const readRequestBody = (req) => new Promise((resolve, reject) => {
      const parts = [];
      req.on("data", (chunk) => parts.push(chunk));
      req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
      req.on("error", reject);
    });

    const server = createServer(async (req, res) => {
      try {
        if (req.url === "/" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(htmlContent);
          return;
        }
        if (req.url === "/bundle.js" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
          res.end(bundleCode);
          return;
        }
        if (req.url === "/__results" && req.method === "POST") {
          const body = await readRequestBody(req);
          res.writeHead(204);
          res.end();
          resolveRun(JSON.parse(body));
          return;
        }
        if (req.url === "/__error" && req.method === "POST") {
          const body = await readRequestBody(req);
          res.writeHead(204);
          res.end();
          rejectRun(new Error("browser integration script failed: " + body));
          return;
        }
        res.writeHead(404);
        res.end();
      } catch (err) {
        if (!res.headersSent) res.writeHead(500);
        if (!res.writableEnded) res.end();
        rejectRun(err);
      }
    });

    server.on("error", rejectRun);

    let child;
    let timeout;
    let results;
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      const address = server.address();
      const baseUrl = `http://127.0.0.1:${address.port}/`;

      // Drive headless Chrome against a real wall-clock HTTP origin rather than
      // --virtual-time-budget, because FileReader completes via real browser IPC
      // while virtual timers can advance 4000ms in milliseconds under CI load.
      child = spawn(browser, [
        "--headless", "--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu",
        "--no-first-run", "--no-default-browser-check",
        "--user-data-dir=" + join(directory, "profile"),
        baseUrl,
      ], { stdio: ["ignore", "ignore", "pipe"] });

      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-4000);
      });
      child.once("error", rejectRun);
      child.once("close", (code, signal) => {
        rejectRun(new Error(
          `browser exited unexpectedly (code=${code}, signal=${signal}): ${stderr.slice(-2000)}`
        ));
      });

      timeout = setTimeout(() => {
        rejectRun(new Error("timed out waiting for profileCancel browser integration results"));
      }, 60000);

      results = await runPromise;
    } finally {
      clearTimeout(timeout);
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        const closed = new Promise((resolve) => child.once("close", resolve));
        let killTimer;
        child.kill();
        await Promise.race([
          closed,
          new Promise((resolve) => { killTimer = setTimeout(resolve, 2000); }),
        ]);
        clearTimeout(killTimer);
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          child.stderr?.destroy();
          let sigkillTimer;
          await Promise.race([
            closed,
            new Promise((resolve) => { sigkillTimer = setTimeout(resolve, 2000); }),
          ]);
          clearTimeout(sigkillTimer);
        }
      }
      child?.stderr?.destroy();
      if (server.listening) {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      }
    }

    assert.equal(results.length, 3, "all integration scenarios must execute");
    for (const result of results) {
      await t.test(result.name, () => assert.equal(result.passed, true, result.error));
    }
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
