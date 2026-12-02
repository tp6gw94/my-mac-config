import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type SavedPi = { sessionId: string; sessionFile: string };
export type LivePi = SavedPi & { terminal: string | null; scope: string | null; socket: string };
type Request = { type: "info" } | (SavedPi & { type: "send"; prompt: string });

export class PiDeliveryUnconfirmed extends Error {
  constructor() {
    super("Could not confirm delivery. Check the original Pi before retrying.");
  }
}

const uid = process.getuid!();
const directory = process.env.HUNK_PI_BRIDGE_DIR || `/tmp/pi-hunk-${uid}`;
const limit = 4 * 1024 * 1024;
const timeout = 3000;

async function bridgeDirectory(create: boolean) {
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) {
    throw new Error("Pi bridge directory is not private to this user.");
  }
  return directory;
}

function exchange(path: string, request: Request): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const timer = setTimeout(() => fail(), timeout);
    let connected = false;
    let response = "";
    function finish() {
      clearTimeout(timer);
      socket.destroy();
    }
    function fail() {
      finish();
      reject(connected && request.type === "send"
        ? new PiDeliveryUnconfirmed()
        : new Error("Could not contact the Pi bridge."));
    }
    socket.setEncoding("utf8");
    socket.once("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (text: string) => {
      response += text;
      const end = response.indexOf("\n");
      if (response.length > limit) return fail();
      if (end === -1) return;
      finish();
      resolve(response.slice(0, end));
    });
    socket.once("end", fail);
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (!connected && (error.code === "ENOENT" || error.code === "ECONNREFUSED")) {
        finish();
        resolve(undefined);
      } else {
        fail();
      }
    });
  });
}

export async function listLivePi(): Promise<{ sessions: LivePi[]; complete: boolean }> {
  let paths;
  try {
    paths = await readdir(await bridgeDirectory(false), { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { sessions: [], complete: true };
    throw error;
  }
  const live = await Promise.allSettled(paths.filter((entry) => entry.isSocket() && entry.name.endsWith(".sock")).map(async (entry) => {
    const socket = join(directory, entry.name);
    const response = await exchange(socket, { type: "info" });
    if (response === undefined) return [];
    const { status, sessionId, sessionFile, terminal, scope } = JSON.parse(response);
    if (status !== "ready" || typeof sessionId !== "string" || typeof sessionFile !== "string" || !isAbsolute(sessionFile)
      || (terminal !== null && typeof terminal !== "string") || (scope !== null && typeof scope !== "string")) {
      throw new Error("Pi bridge returned an invalid session identity.");
    }
    return [{ sessionId, sessionFile, terminal, scope, socket }];
  }));
  return {
    sessions: live.flatMap((result) => result.status === "fulfilled" ? result.value : []),
    complete: live.every((result) => result.status === "fulfilled"),
  };
}

export async function sendToLivePi(target: LivePi, prompt: string) {
  const request = { type: "send", sessionId: target.sessionId, sessionFile: target.sessionFile, prompt } as const;
  if (JSON.stringify(request).length + 1 > limit) throw new Error("The Hunk message is too large for the Pi bridge.");
  const response = await exchange(target.socket, request);
  let status: unknown;
  try {
    status = response && JSON.parse(response).status;
  } catch {
    throw new PiDeliveryUnconfirmed();
  }
  if (!response || status === "mismatch") throw new Error("The original Pi changed before delivery.");
  if (status !== "accepted") throw new PiDeliveryUnconfirmed();
}

export default function (pi: ExtensionAPI) {
  let server: Server | undefined;
  const clients = new Set<Socket>();

  pi.on("session_start", async (_event, ctx) => {
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (ctx.mode !== "tui" || !sessionFile) return;
    const path = join(await bridgeDirectory(true), `${process.pid}-${randomBytes(4).toString("hex")}.sock`);
    const ref = {
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile,
      terminal: process.env.HC_TERMINAL_ID || null,
      scope: process.env.HC_TERMINAL_SOCKET || process.env.HC_SOCKET || process.env.HC_SCOPE || null,
    };
    const listener = createServer((socket) => {
      clients.add(socket);
      socket.once("close", () => clients.delete(socket));
      socket.on("error", () => socket.destroy());
      socket.setTimeout(timeout, () => socket.destroy());
      socket.setEncoding("utf8");
      let input = "";
      socket.on("data", (text: string) => {
        input += text;
        if (input.length > limit) return socket.destroy();
        const end = input.indexOf("\n");
        if (end === -1) return;
        socket.removeAllListeners("data");
        let response;
        try {
          const request: Request = JSON.parse(input.slice(0, end));
          if (request.type === "info") {
            response = { status: "ready", ...ref };
          } else if (request.type === "send" && server === listener
            && request.sessionId === ctx.sessionManager.getSessionId()
            && request.sessionFile === ctx.sessionManager.getSessionFile() && typeof request.prompt === "string") {
            pi.sendUserMessage(request.prompt, { deliverAs: "followUp" });
            response = { status: "accepted" };
          } else {
            response = { status: "mismatch" };
          }
        } catch {
          response = { status: "error" };
        }
        socket.end(`${JSON.stringify(response)}\n`);
      });
    });
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(path, () => {
        listener.removeListener("error", reject);
        listener.on("error", () => {
          listener.close();
          ctx.ui.notify("The Hunk bridge stopped. Use /reload to reconnect.", "warning");
        });
        resolve();
      });
    });
    server = listener;
  });

  pi.on("session_shutdown", async () => {
    if (!server) return;
    const listener = server;
    server = undefined;
    for (const socket of clients) socket.destroy();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  });
}
