import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const port = Number(process.env.TERMBOARD_SMOKE_PORT || 4187);
const baseUrl = `http://127.0.0.1:${port}`;
const termHeaders = {
  "X-Term-Year": "2027",
  "X-Term-Start-Date": "2027-01-04",
  "X-Term-End-Date": "2027-03-19"
};

async function extract(filename) {
  const bytes = await readFile(join(projectRoot, "samples", filename));
  const response = await fetch(`${baseUrl}/api/extract`, {
    method: "POST",
    headers: {
      "Content-Type": "application/pdf",
      "X-Filename": encodeURIComponent(filename),
      ...termHeaders
    },
    body: bytes
  });
  const result = await response.json();
  assert.equal(response.ok, true, `${filename}: ${result.error || response.status}`);
  return result;
}

const databasePath = join(projectRoot, ".data", "sample-smoke", "termboard.sqlite");
await mkdir(dirname(databasePath), { recursive: true });
async function startServer() {
  const child = spawn(process.execPath, [join(projectRoot, "server.mjs")], {
    cwd: projectRoot,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      TERMBOARD_DB_PATH: databasePath,
      OPENAI_API_KEY: "",
      OPENAI_MODEL: ""
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  let lastConnectionError = "";
  child.stdout.setEncoding("utf8").on("data", (text) => { output += text; });
  child.stderr.setEncoding("utf8").on("data", (text) => { output += text; });
  for (let attempt = 0; attempt < 80 && child.exitCode === null; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(500) });
      if (response.ok) return child;
    } catch (error) {
      lastConnectionError = error.cause?.code || error.message;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  child.kill();
  assert.fail(`Termboard did not start on port ${port}. ${lastConnectionError} ${output}`);
}

let server;
try {
  server = await startServer();

  const textResult = await extract("sample_syllabus.pdf");
  assert.equal(textResult.pageCount, 3);
  const resolvedDates = new Set(textResult.candidates.map((candidate) => candidate.date).filter(Boolean));
  for (const expectedDate of ["2027-02-05", "2027-02-15", "2027-03-02", "2027-03-08", "2027-03-18"]) {
    assert.ok(resolvedDates.has(expectedDate), `Text sample did not resolve ${expectedDate}.`);
  }
  assert.ok(textResult.candidates.some((item) => item.type === "reading" && item.date === "2027-02-09"), "The Week 6 reading-before-Wednesday date was not resolved.");
  assert.ok(!textResult.candidates.some((item) => /notebook/i.test(item.title)), "A class-preparation reminder was incorrectly extracted as a deadline.");
  console.log(`Selectable text: ${textResult.pageCount} pages, ${textResult.candidates.length} candidates, ${resolvedDates.size} resolved dates.`);
  console.log(textResult.candidates.map((item) => `  ${item.date || "needs review"} · ${item.title}`).join("\n"));

  const scannedResult = await extract("sample_scanned_syllabus.pdf");
  assert.ok(scannedResult.ocrPages > 0, `OCR did not recognize the scanned sample. ${scannedResult.warning || ""}`);
  assert.ok(scannedResult.candidates.length > 0, "OCR sample did not produce any deadline candidates.");
  console.log(`Scanned PDF: ${scannedResult.ocrPages} OCR page, ${scannedResult.candidates.length} candidates.`);
  console.log(scannedResult.candidates.map((item) => `  ${item.date || "needs review"} · ${item.title}`).join("\n"));

  const email = `sample-${Date.now()}@example.edu`;
  const registerResponse = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "sample-smoke-password-123" })
  });
  const registerResult = await registerResponse.json();
  assert.equal(registerResponse.status, 201, registerResult.error || "Could not create smoke-test account.");
  const cookie = registerResponse.headers.get("set-cookie")?.match(/termboard_auth=[^;]+/)?.[0];
  assert.ok(cookie, "Registration did not create a session cookie.");

  const workspace = {
    deadlines: [{ id: "smoke-exam", title: "Sample midterm", type: "exam", date: "2027-02-05", source: "Sample syllabus, p. 2" }],
    course: { code: "BIO 101", title: "Foundations of Biology", term: "Spring quarter", year: 2027, startDate: "2027-01-04", endDate: "2027-03-19", timezone: "America/Los_Angeles" },
    syllabus: { name: "sample_syllabus.pdf", size: 1400, pageCount: 3, selectedAt: new Date().toISOString() }
  };
  const saveResponse = await fetch(`${baseUrl}/api/workspace`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify(workspace)
  });
  assert.equal(saveResponse.status, 200, (await saveResponse.json()).error || "Could not save workspace.");
  console.log("Account: registration and workspace save passed.");

  const serverExited = once(server, "exit");
  server.kill();
  await serverExited;
  server = await startServer();
  const reloadResponse = await fetch(`${baseUrl}/api/workspace`, { headers: { Cookie: cookie } });
  const reloadResult = await reloadResponse.json();
  assert.equal(reloadResponse.status, 200, reloadResult.error || "Could not reload workspace after restart.");
  assert.equal(reloadResult.workspace?.deadlines?.[0]?.title, "Sample midterm");
  assert.equal(reloadResult.workspace?.course?.year, 2027);
  console.log("SQLite persistence: session and workspace survived a server restart.");
  console.log("Sample extraction and persistence smoke check passed.");
} finally {
  if (server && server.exitCode === null) server.kill();
}
