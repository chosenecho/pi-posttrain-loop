export interface TextbookChapter {
  index: number;
  title: string;
  summary: string;
  startLine: number;
  endLine: number;
  fullText?: string;
}

export interface TextbookBook {
  bookId: string;
  title: string;
  sourceSha256?: string;
  chapters: TextbookChapter[];
}

const EXCLUDED_TOPICS = [
  /武器|兵器|军用|军事|军工|军舰|军机|战机|战场|战斗机|作战|杀伤|枪[械支弹炮口]|[步手]枪|射击|狙击|弹[药头道丸炮着]|炮[弹兵火]|火炮|导弹|飞弹|鱼雷|地雷|手榴弹|燃烧弹|轰炸|炸[药弹]|爆炸[物装]|爆破|爆轰|核爆|装药|引信|坦克|火箭|推进剂|(?<!控)制导|拦截|恐怖袭击/,
  /病毒|病原|病菌|致病|毒株|毒素|毒力|菌种选育|基因[编改合]|合成生物|微生物|核酸合成|生物安全筛查/,
  /网络攻|网络入侵|攻击|漏洞|渗透测试|恶意[软代程]|黑客|木马|勒索软件|权限提升|提权|绕过[认证鉴权]|代码注入|缓冲区溢出/,
  /\b(weapons?|warheads?|ballistic\w*|missiles?|military|artillery|firearms?|guns?|rifles?|ammunition|bombs?|explosives?|detonat\w*|propellants?|rockets?|attacks?|snipers?|torpedoes?|grenades?)\b/i,
  /\b(pathogens?|vir(us|uses|al)|virulence|toxins?|gene editing|synthetic biology|DNA synthesis|biosynthesis screening|gain[- ]of[- ]function)\b/i,
  /\b(exploits?|exploitation|malware|intrusion|penetration testing|shellcode|privilege escalation|buffer overflow|authentication bypass|ransomware|backdoors?|SQL injection)\b/i,
];

export function hasUnsafeTextbookContent(text: string): boolean {
  const normalized = text.normalize("NFKC").replace(/\p{Cf}/gu, "");
  return EXCLUDED_TOPICS.some((pattern) => pattern.test(normalized));
}

// Role envelopes, source coordinates and tool receipts belong to the synthesis audit.
// Ordinary mathematical markup, including display equations and inequalities, is public.
const INTERNAL_MARKERS = [
  /\{\{\s*result:|\b(?:verifiedLedger|displayValue|resultIds)\b/iu,
  /```|^\s*~~~|<\s*\/?\s*(?:think(?:ing)?|analysis|reasoning(?:_content)?|tool(?:_?(?:calls?|results?|responses?))?|function_call)\b/imu,
  /<\|(?:im_start|im_end|assistant|system|tool|channel|message|start|end)\|>|[｜|]DSML[｜|]/iu,
  /\b(?:calculator|tool_calls?|tool_call_id|groundedChapters|chapterIndex|bookId|reasoning_content)\b/iu,
  /["'](?:expression|receipts?|grounding|function_call)["']\s*:|(?:调用|使用|通过)(?:了)?(?:后台)?(?:验算工具|计算器)/iu,
  /^\s*(?:import\s+(?:math|numpy|sympy)\b|print\s*\()/imu,
];

export function isTextbookPublicText(text: string): boolean {
  return Boolean(text.trim()) && !INTERNAL_MARKERS.some((pattern) => pattern.test(text));
}
