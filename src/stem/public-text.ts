// Role envelopes, source coordinates and tool receipts belong to the synthesis audit.
// Ordinary mathematical markup, including display equations and inequalities, is public.
const internalMarkers = [
  /\{\{\s*result:|\b(?:verifiedLedger|displayValue|resultIds)\b/iu,
  /```|^\s*~~~|<\s*\/?\s*(?:think(?:ing)?|analysis|reasoning(?:_content)?|tool(?:_?(?:calls?|results?|responses?))?|function_call)\b/imu,
  /<\|(?:im_start|im_end|assistant|system|tool|channel|message|start|end)\|>|[｜|]DSML[｜|]/iu,
  /\b(?:calculator|tool_calls?|tool_call_id|groundedChapters|chapterIndex|bookId|reasoning_content)\b/iu,
  /["'](?:expression|receipts?|grounding|function_call)["']\s*:|(?:调用|使用|通过)(?:了)?(?:后台)?(?:验算工具|计算器)/iu,
  /^\s*(?:import\s+(?:math|numpy|sympy)\b|print\s*\()/imu,
];

export function isStemPublicText(text: string): boolean {
  return Boolean(text.trim()) && !internalMarkers.some(pattern => pattern.test(text));
}
