/**
 * Infers a provider's cache-write to cache-read pricing ratio from a model id, so
 * voluntary Stage-1 masking avoids mid-task prefix cache busts that cannot amortize.
 * Multi-vendor table (Anthropic, OpenAI, Gemini); accepts bare or `provider/model` ids.
 */
export function inferCacheWriteToReadRatio(modelId: string): number {
  // Claude 5.x (Anthropic, Vertex AI @date, Bedrock :0, reversed): 25:1 ($2.50/M write vs $0.10/M read)
  if (
    /claude-(?:(?:sonnet|opus|haiku|fable)-5|5(?:[.-]\d+)?-(?:sonnet|opus|haiku|fable))(?:[.\-:@]|$)/i.test(
      modelId,
    )
  ) {
    return 25;
  }
  // Claude 4.x / 3.x: 12.5:1 (1.25x base write vs 0.10x base read)
  if (/(?:^anthropic\/|claude-)/i.test(modelId)) {
    return 12.5;
  }
  // OpenAI GPT-5 / o3 / o4 (90% cached discount -> 10:1) and Gemini Flash (90% discount -> 10:1)
  if (
    /(?:^|\/)(?:gpt-5|o3|o4)(?:[.\-:@]|$)/i.test(modelId) ||
    /gemini-[^/]*flash/i.test(modelId)
  ) {
    return 10;
  }
  // OpenAI GPT-4o (50% cached discount -> 2:1)
  if (/(?:^|\/)gpt-4o(?:[.\-:@]|$)/i.test(modelId)) {
    return 2;
  }
  // Default (GPT-4.1 / Gemini Pro: 75% cached discount -> 4:1)
  return 4;
}
