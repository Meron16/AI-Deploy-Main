import assert from "node:assert/strict";
import * as http from "node:http";
import { test } from "node:test";
import { quoteForTerminal } from "../core/exec";
import { verifyHttp } from "../core/health";

test("health: a server that answers (even 404) is healthy; 5xx and refused connections are not", async () => {
  let n = 0;
  const server = http.createServer((_, res) => {
    n += 1;
    res.statusCode = n < 3 ? 503 : 404;
    res.end("x");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const ok = await verifyHttp(`http://127.0.0.1:${port}/`, { attempts: 5, delayMs: 1, sleep: async () => undefined });
  assert.equal(ok.healthy, true);
  assert.equal(ok.attempts, 3, "retried through the cold-start 503s");
  server.close();
  const down = await verifyHttp(`http://127.0.0.1:${port}/`, { attempts: 2, delayMs: 1, sleep: async () => undefined, timeoutMs: 500 });
  assert.equal(down.healthy, false);
  const insecure = await verifyHttp("http://example.com/", { attempts: 1 });
  assert.equal(insecure.healthy, false);
});

test("terminal mirror: untrusted log text can never expand or break out of its quotes", () => {
  const hostile = "$(calc) `whoami` $env:USERNAME ' ; Remove-Item x";
  const ps = quoteForTerminal(hostile, "win32");
  assert.equal(ps, "'$(calc) `whoami` $env:USERNAME '' ; Remove-Item x'");
  const sh = quoteForTerminal(hostile, "linux");
  assert.equal(sh, "'$(calc) `whoami` $env:USERNAME '\\'' ; Remove-Item x'");
  assert.ok(!quoteForTerminal("a\nb\r", "win32").includes("\n"));
});
