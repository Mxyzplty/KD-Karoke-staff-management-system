// SPDX-License-Identifier: AGPL-3.0-only
// T20: pictures in a model request. A tool result's image blocks leave its JSON and go as the provider's own picture parts.
import type { ToolResult } from '../agent/protocol';
import type { ChatMessage } from './provider';

export interface ChatImage { mimeType: string; base64: string }
const isImage = (b: unknown): b is ChatImage => {
  const block = b as { type?: unknown; mimeType?: unknown; base64?: unknown } | null;
  return block?.type === 'image' && typeof block.mimeType === 'string' && typeof block.base64 === 'string';
};

export function imagePart(protocol: 'openai' | 'anthropic' | 'gemini', { mimeType, base64 }: ChatImage): unknown {
  if (protocol === 'openai') return { type: 'image_url', image_url: { url: `data:${mimeType};base64,${base64}` } };
  if (protocol === 'anthropic') return { type: 'image', source: { type: 'base64', media_type: mimeType, data: base64 } };
  return { inlineData: { mimeType, data: base64 } };
}
/** The result with a text where each picture was (`n` counts from 1). Without pictures: the same object. */
function replaceImages(result: ToolResult, text: (n: number, image: ChatImage) => string): ToolResult {
  if (!Array.isArray(result.content)) return result;
  let n = 0;
  const content = result.content.map((block: unknown) => isImage(block) ? { type: 'text', text: text(++n, block) } : block);
  return n ? { ...result, content } : result;
}
/** The result with a numbered marker where each picture was, and the pictures in order. Without pictures: the same object. */
export function splitImages(result: ToolResult): { result: ToolResult; images: ChatImage[] } {
  const images: ChatImage[] = [];
  const rest = replaceImages(result, (n, { mimeType, base64 }) => { images.push({ mimeType, base64 }); return `[frame ${n}: see the attached picture]`; });
  return { result: rest, images };
}
/** A message of an earlier turn, without its pictures. Cutframe design choice: a picture goes to the model only in the turn whose tool made it. */
export function withoutPictures(message: ChatMessage): ChatMessage {
  if (message.role !== 'tool') return message;
  const result = replaceImages(message.result, n => `[frame ${n}: shown in an earlier turn; run the tool again to see it]`);
  return result === message.result ? message : { ...message, result };
}
/** OpenAI and Gemini take the pictures after the whole run of tool results, so a line in front names their tool call. */
export function pictureParts(protocol: 'openai' | 'gemini', callId: string, images: ChatImage[]): unknown[] {
  if (!images.length) return [];
  const text = `Pictures of tool call ${callId}, in order:`;
  return [protocol === 'openai' ? { type: 'text', text } : { text }, ...images.map(image => imagePart(protocol, image))];
}
