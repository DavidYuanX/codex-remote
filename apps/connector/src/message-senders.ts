import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { MessageSender } from "@codex-remote/protocol";
import { messageSendersPath } from "./config.js";

type StoredSender = {
  threadId: string;
  clientId: string;
  sender: MessageSender;
  at: number;
};

type StoredState = {
  version: 1;
  messages: StoredSender[];
};

const MAX_MESSAGES = 5_000;

export class MessageSenderStore {
  private readonly messages = new Map<string, StoredSender>();
  private readonly file: string;

  constructor(file = messageSendersPath()) {
    this.file = file;
    this.load();
  }

  get(threadId: string, clientId: string): MessageSender | null {
    return this.messages.get(this.key(threadId, clientId))?.sender || null;
  }

  set(threadId: string, clientId: string, sender: MessageSender): void {
    if (!threadId || !clientId) return;
    const key = this.key(threadId, clientId);
    this.messages.delete(key);
    this.messages.set(key, { threadId, clientId, sender, at: Date.now() });
    while (this.messages.size > MAX_MESSAGES) {
      const oldest = this.messages.keys().next().value;
      if (!oldest) break;
      this.messages.delete(oldest);
    }
    this.save();
  }

  private key(threadId: string, clientId: string): string {
    return `${threadId}\u0000${clientId}`;
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Partial<StoredState>;
      for (const entry of parsed.messages || []) {
        if (
          typeof entry.threadId === "string" &&
          typeof entry.clientId === "string" &&
          entry.sender &&
          typeof entry.sender.userId === "string" &&
          typeof entry.sender.displayName === "string"
        ) {
          this.messages.set(this.key(entry.threadId, entry.clientId), entry);
        }
      }
    } catch {
      this.messages.clear();
    }
  }

  private save(): void {
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${process.pid}.tmp`;
    const state: StoredState = {
      version: 1,
      messages: [...this.messages.values()].slice(-MAX_MESSAGES),
    };
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, this.file);
    chmodSync(this.file, 0o600);
  }
}
