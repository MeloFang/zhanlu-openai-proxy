// responses.mjs
// /v1/responses（OpenAI Responses API）→ /chat/completions 适配层。
//
// 背景：Codex 客户端（ChatGPT 桌面版 / codex CLI）只能走 Responses API，
// 且新版已移除 wire_api = "chat"；而湛卢上游网关只提供 chat/completions。
// 这层把 Codex 的请求翻成 chat 请求，再把流式 chunk 翻回 Responses 事件流。
//
// 覆盖范围：文本、图片、function 工具调用（含多轮 function_call_output），流式与非流式。
// 不支持：内置工具（web_search / file_search 等）、namespace 工具组、previous_response_id、
//         结构化输出 text.format（一律按纯文本回）。

import crypto from "node:crypto";

const rid = (prefix) => prefix + "_" + crypto.randomBytes(12).toString("hex");

// ---------- 请求：Responses → Chat ----------

function convertContent(role, content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  let hasImage = false;
  for (const c of content) {
    if (!c) continue;
    if (typeof c === "string") { parts.push({ type: "text", text: c }); continue; }
    if (c.type === "input_text" || c.type === "output_text" || c.type === "text") {
      parts.push({ type: "text", text: c.text || "" });
    } else if (c.type === "refusal") {
      parts.push({ type: "text", text: c.refusal || "" });
    } else if (c.type === "input_image") {
      const url = typeof c.image_url === "string" ? c.image_url : c.image_url && c.image_url.url;
      if (url) { hasImage = true; parts.push({ type: "image_url", image_url: { url } }); }
    }
  }
  // 纯文本角色（system/assistant）和纯文本输入都拍成字符串：部分上游只认字符串
  if (role === "system" || role === "assistant" || !hasImage) return parts.map((p) => p.text || "").join("\n");
  return parts;
}

export function responsesToChat(body) {
  const out = {};
  if (body && typeof body.model === "string") out.model = body.model;

  const messages = [];
  const pendingSystem = [];
  const flushSystem = () => {
    if (!pendingSystem.length) return;
    messages.push({ role: "system", content: pendingSystem.join("\n\n") });
    pendingSystem.length = 0;
  };

  if (body && typeof body.instructions === "string" && body.instructions.trim()) pendingSystem.push(body.instructions);

  const input = Array.isArray(body?.input)
    ? body.input
    : typeof body?.input === "string" ? [{ role: "user", content: body.input }] : [];

  for (const item of input) {
    if (!item) continue;
    if (typeof item === "string") { flushSystem(); messages.push({ role: "user", content: item }); continue; }
    const type = item.type || (item.role ? "message" : "");
    if (type === "message") {
      const role = item.role || "user";
      const content = convertContent(role, item.content);
      if (role === "system" || role === "developer") {
        // Codex 一进来就是两条 developer（系统提示 + skills 说明）：放开头合并成一条 system
        if (!messages.length) pendingSystem.push(typeof content === "string" ? content : JSON.stringify(content));
        else messages.push({ role: "system", content: typeof content === "string" ? content : JSON.stringify(content) });
      } else {
        flushSystem();
        messages.push({ role, content });
      }
    } else if (type === "function_call") {
      flushSystem();
      const tc = {
        id: item.call_id || item.id || rid("call"),
        type: "function",
        function: { name: item.name || "", arguments: item.arguments || "{}" },
      };
      const last = messages[messages.length - 1];
      // 连续多个 function_call 属于同一条 assistant 消息，合并成一个 tool_calls 数组
      if (last && last.role === "assistant" && Array.isArray(last.tool_calls)) last.tool_calls.push(tc);
      else messages.push({ role: "assistant", content: null, tool_calls: [tc] });
    } else if (type === "function_call_output") {
      flushSystem();
      const txt = typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "");
      messages.push({ role: "tool", tool_call_id: item.call_id || item.tool_call_id || "", content: txt });
    }
    // reasoning / item_reference / *_call 等：chat 协议没有对应物，直接丢
  }
  flushSystem();
  if (messages.length) out.messages = messages;

  // 工具：只搬 function。namespace（Codex 的 message_user / multi_agent_v1 / goals）和
  // web_search 这类内置工具在 chat 协议里没有等价形态，跳过——模型静默地少几个工具而已。
  const tools = [];
  for (const t of Array.isArray(body?.tools) ? body.tools : []) {
    if (!t) continue;
    if (t.type === "function") {
      const fn = t.function || t;
      if (!fn.name) continue;
      const def = { name: fn.name, description: fn.description || "" };
      if (fn.parameters) def.parameters = fn.parameters;
      tools.push({ type: "function", function: def });
    }
  }
  if (tools.length) {
    out.tools = tools;
    if (body.tool_choice === "auto" || body.tool_choice === "none" || body.tool_choice === "required") {
      out.tool_choice = body.tool_choice;
    } else if (body.tool_choice && typeof body.tool_choice === "object") {
      const name = body.tool_choice.name || (body.tool_choice.function && body.tool_choice.function.name);
      out.tool_choice = name ? { type: "function", function: { name } } : "auto";
    }
    if (typeof body.parallel_tool_calls === "boolean") out.parallel_tool_calls = body.parallel_tool_calls;
  }

  if (typeof body?.temperature === "number") out.temperature = body.temperature;
  if (typeof body?.top_p === "number") out.top_p = body.top_p;
  if (typeof body?.max_output_tokens === "number") out.max_tokens = body.max_output_tokens;

  out.stream = body?.stream !== false;
  if (out.stream) out.stream_options = { include_usage: true };
  return out;
}

// ---------- 响应：Chat → Responses ----------

function mapUsage(u) {
  const input = Number(u?.prompt_tokens ?? u?.input_tokens ?? 0) || 0;
  const output = Number(u?.completion_tokens ?? u?.output_tokens ?? 0) || 0;
  const cached = Number(u?.prompt_tokens_details?.cached_tokens ?? u?.input_tokens_details?.cached_tokens ?? 0) || 0;
  const reasoning = Number(u?.completion_tokens_details?.reasoning_tokens ?? u?.output_tokens_details?.reasoning_tokens ?? 0) || 0;
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: reasoning },
    total_tokens: Number(u?.total_tokens ?? input + output) || input + output,
  };
}

function baseResponse(meta, status, output, usage) {
  return {
    id: meta.id,
    object: "response",
    created_at: meta.createdAt,
    status,
    error: null,
    incomplete_details: null,
    instructions: meta.instructions ?? null,
    model: meta.model,
    output,
    parallel_tool_calls: true,
    temperature: 1,
    top_p: 1,
    tool_choice: "auto",
    tools: [],
    usage: usage || mapUsage(null),
    metadata: {},
  };
}

export function chatToResponses(json, meta) {
  const output = [];
  const choice = (json && Array.isArray(json.choices) && json.choices[0]) || {};
  const msg = choice.message || {};
  const text = typeof msg.content === "string" ? msg.content : "";
  if (text) {
    output.push({
      type: "message",
      id: rid("msg"),
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text, annotations: [] }],
    });
  }
  for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
    output.push({
      type: "function_call",
      id: rid("fc"),
      status: "completed",
      call_id: tc.id || rid("call"),
      name: tc.function?.name || "",
      arguments: tc.function?.arguments || "{}",
    });
  }
  return baseResponse(meta, "completed", output, mapUsage(json && json.usage));
}

// ---------- 流式：Chat SSE chunk → Responses SSE 事件 ----------

export function createResponsesStream(res, meta) {
  let seq = 0;
  let started = false;
  let ended = false;
  let msg = null; // { itemId, outputIndex, text }
  let nextIndex = 0;
  let usage = null;
  const order = []; // { index, kind: "message"|"tool", ref }
  const tools = new Map(); // chat tool index -> { itemId, outputIndex, callId, name, args }

  const write = (type, obj) => {
    if (res.writableEnded) return;
    try {
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...obj })}\n\n`);
    } catch { /* 客户端断开就随它去 */ }
  };

  const start = () => {
    if (started) return;
    started = true;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      "connection": "keep-alive",
    });
    const base = baseResponse(meta, "in_progress", [], null);
    write("response.created", { response: base });
    write("response.in_progress", { response: base });
  };

  const handleText = (delta) => {
    start();
    if (!msg) {
      msg = { itemId: rid("msg"), outputIndex: nextIndex++, text: "" };
      order.push({ index: msg.outputIndex, kind: "message", ref: msg });
      write("response.output_item.added", {
        output_index: msg.outputIndex,
        item: { type: "message", id: msg.itemId, status: "in_progress", role: "assistant", content: [] },
      });
      write("response.content_part.added", {
        item_id: msg.itemId,
        output_index: msg.outputIndex,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      });
    }
    msg.text += delta;
    write("response.output_text.delta", {
      item_id: msg.itemId,
      output_index: msg.outputIndex,
      content_index: 0,
      delta,
    });
  };

  const handleTool = (tc) => {
    start();
    const idx = Number.isInteger(tc.index) ? tc.index : tools.size;
    let t = tools.get(idx);
    if (!t) {
      t = { itemId: rid("fc"), outputIndex: nextIndex++, callId: tc.id || rid("call"), name: "", args: "" };
      if (tc.function && tc.function.name) t.name = tc.function.name;
      tools.set(idx, t);
      order.push({ index: t.outputIndex, kind: "tool", ref: t });
      write("response.output_item.added", {
        output_index: t.outputIndex,
        item: {
          type: "function_call",
          id: t.itemId,
          status: "in_progress",
          call_id: t.callId,
          name: t.name,
          arguments: "",
        },
      });
    } else if (!t.name && tc.function && tc.function.name) {
      t.name = tc.function.name;
    }
    const argDelta = tc.function && typeof tc.function.arguments === "string" ? tc.function.arguments : "";
    if (argDelta) {
      t.args += argDelta;
      write("response.function_call_arguments.delta", {
        item_id: t.itemId,
        output_index: t.outputIndex,
        delta: argDelta,
      });
    }
  };

  const onChunk = (obj) => {
    if (obj && obj.usage) usage = obj.usage;
    const choice = obj && Array.isArray(obj.choices) ? obj.choices[0] : null;
    if (!choice) return;
    const d = choice.delta || choice.message || {};
    if (typeof d.content === "string" && d.content.length) handleText(d.content);
    if (Array.isArray(d.tool_calls)) for (const tc of d.tool_calls) handleTool(tc);
  };

  const finish = () => {
    if (ended) return;
    ended = true;
    start();
    const output = [];
    for (const o of order.sort((a, b) => a.index - b.index)) {
      if (o.kind === "message") {
        const m = o.ref;
        const part = { type: "output_text", text: m.text, annotations: [] };
        const finalItem = { type: "message", id: m.itemId, status: "completed", role: "assistant", content: [part] };
        write("response.output_text.done", {
          item_id: m.itemId, output_index: m.outputIndex, content_index: 0, text: m.text,
        });
        write("response.content_part.done", {
          item_id: m.itemId, output_index: m.outputIndex, content_index: 0, part,
        });
        write("response.output_item.done", { output_index: m.outputIndex, item: finalItem });
        output.push(finalItem);
      } else {
        const t = o.ref;
        const args = t.args || "{}";
        const finalItem = {
          type: "function_call",
          id: t.itemId,
          status: "completed",
          call_id: t.callId,
          name: t.name,
          arguments: args,
        };
        write("response.function_call_arguments.done", {
          item_id: t.itemId, output_index: t.outputIndex, name: t.name, arguments: args,
        });
        write("response.output_item.done", { output_index: t.outputIndex, item: finalItem });
        output.push(finalItem);
      }
    }
    write("response.completed", { response: baseResponse(meta, "completed", output, usage ? mapUsage(usage) : null) });
    try { res.end(); } catch {}
  };

  // 上游异常（比如回了个非 SSE 的错误体）：给 Codex 一个明确的失败事件，别让它干等
  const fail = (message) => {
    if (ended) return;
    ended = true;
    if (!started) {
      started = true;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
      });
    }
    const err = { code: "upstream_error", message: String(message || "upstream error") };
    write("response.failed", { response: { ...baseResponse(meta, "failed", [], null), error: err } });
    try { res.end(); } catch {}
  };

  return { onChunk, finish, fail };
}
