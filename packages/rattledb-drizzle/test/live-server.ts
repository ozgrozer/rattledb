import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("failed to allocate port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

export interface LiveServerOptions {
  bin: string;
  token?: string;
  db?: string;
}

export class LiveRattleDBServer {
  private proc: ChildProcess | null = null;
  public url = "";
  private stderr = "";

  constructor(private readonly opts: LiveServerOptions) {}

  async start(): Promise<string> {
    const port = await findFreePort();
    const args = [
      "--serve",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--db",
      this.opts.db ?? ":memory:",
    ];
    if (this.opts.token) {
      args.push("--token", this.opts.token);
    }
    this.url = `http://127.0.0.1:${port}`;
    this.proc = spawn(this.opts.bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    this.proc.stderr?.on("data", (chunk) => {
      this.stderr += String(chunk);
    });

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (this.proc.exitCode !== null) {
        throw new Error(`rattledb exited early (${this.proc.exitCode}): ${this.stderr}`);
      }
      try {
        const res = await fetch(`${this.url}/health`);
        if (res.ok) return this.url;
      } catch {
        // Server not listening yet.
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    await this.stop();
    throw new Error(`timed out waiting for rattledb --serve on ${this.url}: ${this.stderr}`);
  }

  async stop(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    if (!proc || proc.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        proc.kill("SIGKILL");
        resolve();
      }, 2000);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      proc.kill("SIGTERM");
    });
  }
}
