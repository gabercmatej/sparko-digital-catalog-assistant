/**
 * S7: the one switch between the frozen legacy V2 engine and the core pipeline. The route calls
 * `createChatEngine(opts)` instead of `createV2Engine(opts)`; with CHAT_V2_PIPELINE unset this IS createV2Engine.
 */
import type { ChatEngine } from "./contracts";
import { createV2Engine, type V2EngineOptions } from "./engine";
import { createCoreEngine } from "./core/engine";
import { chatPipeline } from "./core/flag";

export { chatPipeline, type ChatPipeline } from "./core/flag";

export function createChatEngine(opts: V2EngineOptions = {}, env: Record<string, string | undefined> = process.env): ChatEngine {
  return chatPipeline(env) === "core" ? createCoreEngine(opts) : createV2Engine(opts);
}
