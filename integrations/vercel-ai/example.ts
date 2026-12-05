// Wire Hook Radar into any AI SDK model provider, e.g.:
//   OPENAI_API_KEY=... bun example.ts
// An OpenAI-compatible endpoint works too:
//   OPENAI_BASE_URL=https://my-gateway/v1 OPENAI_MODEL=my-model bun example.ts
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, stepCountIs } from "ai";
import { hookRadarTools } from "./src/tools.js";

const provider = createOpenAI({
  apiKey: process.env.OPENAI_API_KEY,
  baseURL: process.env.OPENAI_BASE_URL,
});

const { text, steps } = await generateText({
  model: provider(process.env.OPENAI_MODEL ?? "gpt-5-mini"),
  system:
    "You are a swap agent. Before any Uniswap v4 swap, check every hook on the route with " +
    "checkHook. Refuse a flagged hook and treat unknown as unverified.",
  prompt:
    "I want to swap through the v4 pool whose hooks address is " +
    "0x191339C561F3cd9e05e71C235859467F3d544044. Should I? Check it first.",
  tools: hookRadarTools(),
  stopWhen: stepCountIs(4),
});

for (const step of steps) {
  for (const call of step.toolCalls) console.log("tool:", call.toolName, JSON.stringify(call.input));
}
console.log(text);
