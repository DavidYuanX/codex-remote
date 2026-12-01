import { readFileSync } from "node:fs";
import { WebSocket } from "ws";

const baseUrl = process.env.E2E_BASE_URL || "http://127.0.0.1:18787";
const cookieFile = process.env.E2E_COOKIE_FILE;
const cwd = process.env.E2E_CWD;
if (!cookieFile || !cwd) {
  throw new Error("E2E_COOKIE_FILE and E2E_CWD are required");
}

function readCookie(file) {
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line || (line.startsWith("#") && !line.startsWith("#HttpOnly_"))) continue;
    const fields = line.replace(/^#HttpOnly_/, "").split("\t");
    if (fields.length >= 7 && fields[5] === "cr_session") return `cr_session=${fields[6]}`;
  }
  throw new Error("cr_session cookie not found");
}

const wsUrl = baseUrl.replace(/^http/, "ws") + "/ws/client";
const socket = new WebSocket(wsUrl, { headers: { Cookie: readCookie(cookieFile) } });
const pending = new Map();
const events = [];
const approvals = [];
let nextId = 1;

const opened = new Promise((resolve, reject) => {
  socket.once("open", resolve);
  socket.once("error", reject);
});

socket.on("message", (data) => {
  const message = JSON.parse(data.toString());
  if (message.type === "response") {
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.ok) request.resolve(message.result);
    else request.reject(new Error(message.error?.message || "request failed"));
  }
  if (message.type === "event") {
    const event = message.event;
    events.push(event);
    if (event.kind === "approval.requested") {
      approvals.push(event.payload);
      console.log(`approval requested: ${event.payload.command}`);
      void request("approval.respond", {
        approvalKey: event.payload.approvalKey,
        decision: "accept",
      }).then(() => console.log("approval accepted"));
    }
    if (event.kind === "codex.notification") {
      const { method } = event.payload;
      if (method === "turn/completed") console.log("turn completed");
    }
  }
});

opened.catch((error) => {
  console.error(error);
  process.exit(1);
});

function request(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = `e2e-${nextId++}`;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timed out`));
    }, 120_000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ type: "request", id, method, params }));
  });
}

function waitFor(predicate, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const match = events.find(predicate);
      if (match) {
        clearInterval(timer);
        resolve(match);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`Timed out waiting for ${label}`));
      }
    }, 250);
  });
}

await opened;
const listed = await request("sessions.list");
console.log(`sessions: ${listed.sessions.length}`);
const first = listed.sessions[0];
if (first) {
  const history = await request("session.history", { threadId: first.threadId, limit: 200 });
  console.log(`history items: ${history.items.length}, turns: ${history.turns.length}`);
}

const created = await request("session.create", {
  cwd,
  prompt: 'Run the shell command "echo remote-ok" in the workspace, then reply with exactly its output. Do not modify any files.',
});
console.log(`created thread: ${created.session.threadId}`);

await waitFor(
  (event) =>
    event.threadId === created.session.threadId &&
    event.kind === "codex.notification" &&
    event.payload?.method === "turn/completed",
  180_000,
  "turn completion",
);

const completed = events.filter(
  (event) =>
    event.threadId === created.session.threadId &&
    event.kind === "codex.notification" &&
    event.payload?.method === "item/completed",
);
const agentMessages = completed
  .map((event) => event.payload.params.item)
  .filter((item) => item?.type === "agentMessage")
  .map((item) => item.text);
console.log(`approvals: ${approvals.length}`);
console.log(`agent messages: ${JSON.stringify(agentMessages.slice(-2))}`);
socket.close();
