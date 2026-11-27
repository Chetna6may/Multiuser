import { GoogleGenAI } from "@google/genai";

const apiKey = process.env.GEMINI_API_KEY;
const modelName = process.env.GEMINI_MODEL || "gemini-3.6-flash";
const client = apiKey ? new GoogleGenAI({ apiKey }) : null;

export function isAiEnabled() {
  return Boolean(client);
}

async function generate(prompt) {
  if (!client) {
    throw new Error("AI features are not configured on this server (missing GEMINI_API_KEY).");
  }
  const response = await client.models.generateContent({
    model: modelName,
    contents: prompt
  });
  const text = response.text?.trim();
  if (!text) throw new Error("The AI model returned an empty response.");
  return text;
}

export async function summarizeText(text) {
  return generate(
    "Summarize the following document in 3-5 concise bullet points. " +
    "Output only the bullet points (each starting with \"- \"), nothing else.\n\n" +
    `---\n${text}\n---`
  );
}

export async function fixGrammarText(text) {
  return generate(
    "Correct the grammar, spelling, and punctuation in the following text. " +
    "Preserve the original meaning, tone, and line breaks as closely as possible. " +
    "Output only the corrected text — no preamble, no explanation, no quotes around it.\n\n" +
    `---\n${text}\n---`
  );
}
