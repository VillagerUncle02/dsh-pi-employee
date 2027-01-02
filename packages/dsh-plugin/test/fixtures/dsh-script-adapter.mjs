import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PACKAGE_ROOT =
  process.env.DSH_PACKAGE_ROOT ||
  "C:/Users/ASUS/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai";
const pkgUrl = (relative) => pathToFileURL(path.join(PACKAGE_ROOT, relative)).href;
const { LlmAdapter } = await import(pkgUrl("dsh-llm/lib/index.js"));
const { defineTool } = await import(pkgUrl("dsh-tools/lib/index.js"));

const logPath = process.env.DSH_PI_PROBE_LOG;
function log(event, extra = {}) {
  if (!logPath) return;
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(
    logPath,
    `${JSON.stringify({ at: new Date().toISOString(), event, ...extra })}\n`,
  );
}
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("ABORTED"));
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn(value);
    };
    const timer = setTimeout(() => finish(resolve), ms);
    const onAbort = () => finish(reject, new Error("ABORTED"));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
function textOf(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      typeof block === "string" ? block : block?.type === "text" ? (block.text ?? "") : "",
    )
    .join("");
}
function summarizeMessage(message) {
  const blocks = Array.isArray(message?.content)
    ? message.content.map((block) => ({
        type: block?.type,
        ...(block?.type === "text" ? { text: String(block.text ?? "").slice(0, 4000) } : {}),
      }))
    : undefined;
  return {
    id: message?.id,
    role: message?.role,
    sourceKind: message?.source?.kind,
    text: textOf(message).slice(0, 4000),
    ...(blocks !== undefined ? { blocks } : {}),
  };
}
function loadScript() {
  const file = process.env.DSH_PI_SCRIPT_FILE;
  if (file) return JSON.parse(fs.readFileSync(file, "utf8"));
  const inline = process.env.DSH_PI_SCRIPT;
  if (inline) return JSON.parse(inline);
  return {};
}

class ScriptedAdapter extends LlmAdapter {
  constructor(script) {
    super();
    this.queues = new Map();
    this.requestNo = 0;
    for (const [model, steps] of Object.entries(script)) this.queues.set(model, [...steps]);
  }
  pending(model) {
    return (this.queues.get(model) ?? []).length;
  }
  // Advertise adapter-owned capacity so dsh-compaction-basic can resolve a
  // pressure spec (resolveCompactSpec throws TargetPressureConfigError and
  // automatic compaction is skipped when contextWindow is absent). Small
  // scripts never reach the default 0.9-ratio threshold (~167k tokens), so
  // this does not change other tests' behavior; W4 lowers thresholdRatio via
  // its overlay to exercise real pressure compaction.
  async resolveModel(provider, model) {
    return { provider, id: model, name: model, context: { contextWindow: 200000 } };
  }
  async *stream(options) {
    if (options.purpose) {
      // Purpose-routed calls (e.g. compaction summarization, purpose:'compaction'
      // in dsh-compaction-basic/src/summarizer.ts) get a fixed answer without
      // popping the script queue; log them as compaction evidence.
      log("llm_purpose_request", {
        purpose: options.purpose,
        provider: options.provider,
        model: options.model,
        sessionId: options.sessionId,
      });
      yield* this.textBlocks("Title");
      return;
    }
    this.requestNo += 1;
    const reqNo = this.requestNo;
    const messages = (options.messages ?? []).map(summarizeMessage);
    const tools = Array.isArray(options.tools) ? options.tools.map((tool) => tool?.name) : [];
    log("llm_request", {
      reqNo,
      provider: options.provider,
      model: options.model,
      sessionId: options.sessionId,
      toolNames: tools,
      messages,
    });
    const queue = this.queues.get(options.model) ?? [];
    const step = queue.shift();
    this.queues.set(options.model, queue);
    if (!step) {
      log("llm_missing_script", { reqNo, model: options.model });
      yield {
        type: "finish",
        reason: {
          kind: "error",
          failure: { code: "SCRIPT_MISSING", message: "script queue empty" },
        },
      };
      return;
    }
    try {
      if (step.preDelayMs) await sleep(step.preDelayMs, options.signal);
      const text = step.text ?? "";
      let index = 0;
      if (text.length > 0 || !step.toolCalls?.length) {
        const idx = index++;
        yield { type: "block-start", index: idx, blockType: "text" };
        const size = step.chunkSize ?? 24;
        const delay = step.chunkDelayMs ?? 0;
        let emitted = "";
        for (let offset = 0; offset < text.length; offset += size) {
          if (delay > 0) await sleep(delay, options.signal);
          const piece = text.slice(offset, offset + size);
          emitted += piece;
          yield { type: "text-delta", index: idx, text: piece };
        }
        yield { type: "block-end", index: idx, block: { type: "text", text: emitted } };
      }
      for (const call of step.toolCalls ?? []) {
        const idx = index++;
        const args = JSON.stringify(call.args ?? {});
        yield { type: "block-start", index: idx, blockType: "tool-call" };
        yield {
          type: "tool-call-delta",
          index: idx,
          id: call.id,
          name: call.name,
          argumentsDelta: args,
        };
        yield {
          type: "block-end",
          index: idx,
          block: { type: "tool-call", id: call.id, name: call.name, arguments: args },
        };
      }
      yield {
        type: "finish",
        reason: { kind: step.toolCalls?.length ? "tool-calls" : "stop" },
      };
      log("llm_response_finished", { reqNo, model: options.model, label: step.label });
    } catch (error) {
      if (String(error?.message).includes("ABORTED") || options.signal?.aborted) {
        yield {
          type: "finish",
          reason: { kind: "aborted", failure: { code: "ABORTED", message: "aborted" } },
        };
      } else {
        log("llm_error", { reqNo, message: String(error?.message ?? error) });
        yield {
          type: "finish",
          reason: { kind: "error", failure: { code: "SCRIPT_ERROR", message: "script error" } },
        };
      }
    }
  }
  async *textBlocks(text) {
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text };
    yield { type: "block-end", index: 0, block: { type: "text", text } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}

export const name = "dsh-pi-test-script-adapter";
export const inject = ["llm", "tools", "agents", "sessions", "sessionQuery"];

export function apply(ctx) {
  const script = loadScript();
  const adapter = new ScriptedAdapter(script);
  ctx.llm.registerAdapter(["proto-fake"], adapter);
  ctx.tools.register(
    defineTool({
      name: "probe_wait",
      description: "Test-only tool that waits for a signal file or a bounded timeout.",
      parameters: {
        ms: { type: "integer", required: true, description: "Maximum wait in milliseconds." },
        signalFile: {
          type: "string",
          description: "Optional test-only release file overriding DSH_PI_SIGNAL_FILE.",
        },
      },
      output: {
        schema: { type: "boolean" },
        render: (_args, value) => [{ type: "text", text: String(value) }],
      },
      async execute(args, exec) {
        const signalFile = args.signalFile ?? process.env.DSH_PI_SIGNAL_FILE;
        const deadline = Date.now() + Number(args.ms ?? 0);
        log("probe_wait_enter", {
          agentId: exec?.agent?.id,
          signalFile: signalFile ?? null,
          deadline,
        });
        let signaled = false;
        while (Date.now() < deadline) {
          if (signalFile && fs.existsSync(signalFile)) {
            signaled = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        log("probe_wait_exit", { agentId: exec?.agent?.id, signaled });
        return signaled;
      },
    }),
  );
  log("plugin_apply", {
    node: process.version,
    hasTools: Boolean(ctx.tools),
    hasLlm: Boolean(ctx.llm),
    hasAgents: Boolean(ctx.agents),
    hasSessions: Boolean(ctx.sessions),
    hasSessionQuery: Boolean(ctx.sessionQuery),
  });
}
