const childProcess = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { existsSync } = require("node:fs");
const { createServer } = require("node:net");
const os = require("node:os");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { wave } = require("./speech");

// scripts/whisper.js builds these files for the installer.
const model = "ggml-base-q5_1.bin";
const modelDigest =
  "422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898";
function programs(platform, arch = process.arch) {
  if (platform !== "win32") return ["whisper-server"];
  return arch === "arm64"
    ? ["whisper-server.exe"]
    : ["whisper-server.exe", "whisper-server-compat.exe"];
}
// What the x64 package calls the same program built for Windows on ARM.
const forArm = (program) => program.replace(/\.exe$/, "-arm64.exe");
const files = (platform, arch) => [
  ...programs(platform, arch),
  model,
  "LICENSE",
];
const illegalInstruction = 0xc000001d;
// The threads wait for each other many times a second. If another program has
// one of their processors, they all wait, so one processor stays free. On a PC
// with four, one busy program made “Scroll down” take 9 seconds, not 1.3.
const threads = () => Math.min(4, Math.max(1, os.availableParallelism() - 1));

let getSystemTimes;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// Runs a packaged server for as long as Opensky is open. It starts on first
// use, and a later request restarts it if it has stopped.
class PackagedServer {
  constructor(
    dir,
    {
      platform = process.platform,
      arch = process.arch,
      list = programs(platform, arch),
      spawn = childProcess.spawn,
      prioritize = os.setPriority,
      request = fetch,
      timeout = 60000,
      // Windows on ARM is running the x64 app.
      translated = false,
    } = {},
  ) {
    Object.assign(this, { dir, platform, arch, spawn, prioritize, translated });
    Object.assign(this, { request, timeout });
    // It would run these programs too, but several times slower than its own.
    const own = forArm(list[0]);
    this.programs =
      translated && existsSync(join(dir, own)) ? [own, ...list] : list;
  }
  // The folder it runs in.
  folder() {
    return this.dir;
  }
  started() {}
  // Resolves to the address of a server that has already proved it works.
  start() {
    if (this.closed) return Promise.reject(Error("Opensky is closing."));
    if (this.url) return Promise.resolve(this.url);
    this.starting ??= this.launch().finally(() => (this.starting = null));
    return this.starting;
  }
  async launch() {
    let failure;
    for (let attempt = 0; attempt < 3 && !this.closed; attempt++) {
      try {
        return await this.open(this.programs[0]);
      } catch (error) {
        failure = error;
        // It already had a full minute. Don't keep someone waiting for three.
        if (error.name === "TimeoutError") break;
        // This PC can't run the faster build. Stay on the compatible one.
        if (error.code === illegalInstruction && this.programs.length > 1)
          this.programs = this.programs.slice(1);
      }
    }
    throw failure ?? Error("Opensky is closing.");
  }
  async open(program) {
    const port = await freePort();
    if (this.closed) throw Error("Opensky is closing.");
    // Web pages can send requests to a local port, so the path is a secret.
    const path = "/" + randomBytes(16).toString("hex");
    const url = "http://127.0.0.1:" + port + path;
    const child = this.spawn(join(this.dir, program), this.args(port, path), {
      cwd: this.folder(),
      windowsHide: true,
      // The server exits when this pipe closes, even if Opensky crashes.
      stdio: ["pipe", "ignore", "ignore"],
    });
    this.child = child;
    this.started(child);
    const controller = new AbortController();
    const exited = new Promise((_, reject) => {
      const end = (error) => {
        if (this.child === child) this.child = this.url = null;
        reject(error);
        controller.abort();
      };
      child.once("error", end);
      child.once("exit", (code) =>
        end(
          Object.assign(Error(program + " exited with " + code + "."), {
            code,
          }),
        ),
      );
    });
    exited.catch(() => {});
    child.stdin?.on("error", () => {});
    try {
      await Promise.race([exited, this.check(url, controller.signal)]);
    } catch (error) {
      // A crash can break the connection before its exit code arrives. Wait a
      // moment for the code, since it decides which build to try next.
      let cause = error;
      if (this.child === child && error.name !== "TimeoutError")
        await Promise.race([
          exited.catch((exit) => (cause = exit)),
          delay(500, undefined, { signal: controller.signal }).catch(() => {}),
        ]);
      controller.abort();
      child.kill();
      if (this.child === child) this.child = null;
      throw cause;
    }
    if (this.child !== child) throw Error("The server stopped.");
    return (this.url = url);
  }
  async check(url, stopped) {
    const signal = AbortSignal.any([
      stopped,
      AbortSignal.timeout(this.timeout),
    ]);
    const options = { redirect: "error", signal };
    for (;;) {
      const res = await this.request(url + "/health", options).catch(() => {});
      signal.throwIfAborted();
      if (res?.ok && (await res.json().catch(() => {}))?.status === "ok") break;
      await delay(50, undefined, { signal }).catch(() =>
        signal.throwIfAborted(),
      );
    }
    await this.warm(url, options);
  }
  close() {
    this.closed = true;
    this.url = null;
    this.child?.stdin?.end();
    this.child?.kill();
    this.child = null;
  }
}

class WhisperServer extends PackagedServer {
  available() {
    return files(this.platform, this.arch).every((name) =>
      existsSync(join(this.dir, name)),
    );
  }
  args(port, path) {
    // Use a relative model path. The server can't open one that contains
    // characters outside the Windows code page, like some account names.
    return [
      ["--host", "127.0.0.1", "--port", String(port)],
      ["--threads", String(threads())],
      ["--request-path", path, "--model", model],
    ].flat();
  }
  // It only works while someone waits for their words. Windows would make it
  // take turns with programs that keep every processor busy.
  started(child) {
    this.adaptive = this.eight = false;
    this.sample = undefined;
    if (this.platform !== "win32") return;
    try {
      this.prioritize(child.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
      const processors = os.availableParallelism();
      this.adaptive =
        this.arch === "x64" &&
        !this.translated &&
        this.programs[0] === "whisper-server.exe" &&
        processors >= 16 &&
        // GetSystemTimes only covers the calling group on larger machines.
        processors <= 64;
    } catch {
      // It’s only slower.
    }
  }
  // Reading CPU counters can take over 100 ms on a busy PC. Keep both
  // readings off the thread that receives audio and dispatches commands.
  cpuTime() {
    getSystemTimes ??= require("koffi")
      .load("kernel32.dll")
      .func(
        "int GetSystemTimes(_Out_ uint64_t *idle, _Out_ uint64_t *kernel, _Out_ uint64_t *user)",
      );
    return new Promise((resolve) => {
      const idle = [null];
      const kernel = [null];
      const user = [null];
      getSystemTimes.async(idle, kernel, user, (error, ok) => {
        if (error || !ok) return resolve();
        // Kernel time includes idle time.
        resolve({
          idle: Number(idle[0]),
          total: Number(kernel[0]) + Number(user[0]),
        });
      });
    });
  }
  // Sample during the first word. A preview and the final read can share
  // the result without counting Whisper's own work as background load.
  async sampleLoad() {
    if (!this.adaptive) return;
    const sample = { at: performance.now() };
    this.sample = sample;
    try {
      const before = await this.cpuTime();
      if (!before || this.sample !== sample) return;
      await delay(150);
      if (this.sample !== sample) return;
      const after = await this.cpuTime();
      if (!after) return;
      const elapsed = after.total - before.total;
      const idle = after.idle - before.idle;
      if (elapsed > 0 && idle >= 0 && idle <= elapsed)
        sample.busy = (elapsed - idle) / elapsed;
    } catch {
      // Keep the launch count if Windows can't report processor time.
    }
  }
  useEightThreads() {
    // Never wait for a reading or let a late one change this command.
    const sample = this.sample;
    if (sample?.busy === undefined || performance.now() - sample.at > 3000) {
      this.sample = undefined;
      this.eight = false;
    } else {
      // Separate thresholds avoid switching on small changes near 20%.
      this.eight = sample.busy < (this.eight ? 0.3 : 0.2);
    }
    return this.eight;
  }
  async warm(url, options) {
    // Transcribe silence once. This loads the graphics code on a Mac and finds
    // an unsupported processor on Windows before anyone speaks.
    const form = new FormData();
    const silence = wave(Buffer.alloc(32000), 16000).split(",")[1];
    form.append(
      "file",
      new Blob([Buffer.from(silence, "base64")], { type: "audio/wav" }),
      "silence.wav",
    );
    form.append("response_format", "json");
    const started = performance.now();
    const res = await this.request(url + "/inference", {
      ...options,
      method: "POST",
      body: form,
    });
    if (!res.ok) throw Error("Whisper returned " + res.status + ".");
    await res.arrayBuffer();
    this.inferenceMs = performance.now() - started;
  }
}
module.exports = {
  PackagedServer,
  WhisperServer,
  files,
  programs,
  forArm,
  model,
  modelDigest,
};
