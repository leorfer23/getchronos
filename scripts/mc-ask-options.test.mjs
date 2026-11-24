/**
 * The answer buttons of `mc ask`, `mc ask-robert`/`ask-lead` and `mc artifact ask`, against a stand-in
 * API on a loopback port. A label keeps its commas: `--options` splits on `|` when it has one, and each
 * `--option` is one button as written. With no `|`, commas still split — what every prompt taught
 * before. Regression: "Fix first, then switch (rec)" reached the Desk as two buttons, "Fix first" and
 * "then switch (rec)", the recommendation on the fragment.
 */
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const mc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "mc");

const posted = [];
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.method === "POST" && (req.url === "/api/asks" || req.url === "/api/artifacts")) {
      const body = JSON.parse(raw);
      posted.push({ url: req.url, body });
      res.statusCode = 201;
      return res.end(JSON.stringify({ id: "1a2b3c4d-0000-4000-8000-000000000000", route: body.route ?? "robert", url: "http://desk/#artifact=1a2b3c4d" }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not here" }));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
after(() => server.close());
beforeEach(() => { posted.length = 0; });

const API = `http://127.0.0.1:${server.address().port}/api`;
const TERMINAL = { MC_API: API, MC_SESSION: "sess-1234", MC_WORKSPACE: "ws-1", MC_WORKSPACE_TOKEN: "tok-ws-1" };
const RUN = { MC_API: API, MC_RUN: "run-1234", MC_WORKSPACE: "ws-1", MC_WORKSPACE_TOKEN: "tok-ws-1" };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-ask-options-"));
const page = path.join(dir, "pick.html");
fs.writeFileSync(page, "<title>Pick</title><p>which one?</p>");

function run(args, env) {
  return new Promise((resolve) => {
    // Only the env given: the suite may itself run inside a Desk terminal with MC_* of its own.
    const p = spawn(process.execPath, [mc, ...args], { cwd: dir, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (status) => resolve({ status, stdout, stderr }));
    p.stdin.end();
  });
}

// Every way to ask, each with the options flags given.
const ASKS = [
  ["mc ask-robert", (flags) => run(["ask-robert", "which first?", ...flags, "--wait", "0"], TERMINAL)],
  ["mc ask-lead", (flags) => run(["ask-lead", "which first?", ...flags, "--wait", "0"], TERMINAL)],
  ["mc ask", (flags) => run(["ask", "which first?", ...flags, "--wait", "0"], RUN)],
  ["mc artifact ask", (flags) => run(["artifact", "ask", page, "which first?", ...flags, "--wait", "0"], TERMINAL)],
];

for (const [name, ask] of ASKS) {
  test(`${name}: --options split on | keeps the commas inside each label`, async () => {
    const r = await ask(["--options", "Fix first, then switch (rec)|Switch now, fix after|Accept as-is"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(posted.length, 1);
    assert.deepEqual(posted[0].body.options, ["Fix first, then switch (rec)", "Switch now, fix after", "Accept as-is"]);
  });

  test(`${name}: one --option per button, each exactly as written`, async () => {
    const r = await ask(["--option", "Fix first, then switch (rec)", "--option", "Pipe | and all", "--option", "Accept as-is"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(posted[0].body.options, ["Fix first, then switch (rec)", "Pipe | and all", "Accept as-is"]);
  });

  test(`${name}: with no | at all, commas still split — the form every older prompt taught`, async () => {
    const r = await ask(["--options", "sí,no, más tarde"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(posted[0].body.options, ["sí", "no", "más tarde"]);
  });
}

test("blank labels drop out, and no options flag sends no options at all", async () => {
  let r = await run(["ask-robert", "q", "--options", " A | | B |", "--wait", "0"], TERMINAL);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(posted[0].body.options, ["A", "B"]);
  r = await run(["ask-robert", "q", "--wait", "0"], TERMINAL);
  assert.equal(r.status, 0, r.stderr);
  assert.equal("options" in posted[1].body, false);
  // A bare flag (no value before the next flag) is not a button called "true".
  r = await run(["ask-robert", "q", "--options", "--wait", "0"], TERMINAL);
  assert.equal(r.status, 0, r.stderr);
  assert.equal("options" in posted[2].body, false);
});

test("--options and --option together: the split ones, then the whole ones", async () => {
  const r = await run(["ask-robert", "q", "--options", "A|B", "--option", "C, with a comma", "--wait", "0"], TERMINAL);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(posted[0].body.options, ["A", "B", "C, with a comma"]);
});

test("a button over 80 chars, or more than 6 buttons, fails in one plain line before anything is filed", async () => {
  let r = await run(["ask-robert", "q", "--option", "x".repeat(81), "--wait", "0"], TERMINAL);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /is 81 chars; max 80/);
  r = await run(["ask", "q", "--options", "1|2|3|4|5|6|7", "--wait", "0"], RUN);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /7 options; max 6/);
  assert.equal(posted.length, 0);
});
