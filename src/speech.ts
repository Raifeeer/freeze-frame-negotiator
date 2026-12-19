// Normalizes numbers and dollar amounts into natural spoken English before
// text is sent to Twilio ConversationRelay / ElevenLabs TTS.
// Example: "estimated 3,200 dollars per year" -> "estimated three thousand two hundred dollars per year"
// (TTS read "3,200" as "three two hundred" on a live call).

const ONES = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
  "seventeen", "eighteen", "nineteen",
];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const SCALES: Array<[number, string]> = [
  [1_000_000_000, "billion"],
  [1_000_000, "million"],
  [1_000, "thousand"],
];

export function numberToWords(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  let n = Math.floor(Math.abs(value));
  if (n === 0) return "zero";

  const parts: string[] = [];
  for (const [scale, name] of SCALES) {
    if (n >= scale) {
      const count = Math.floor(n / scale);
      parts.push(`${numberToWords(count)} ${name}`);
      n %= scale;
    }
  }
  if (n >= 100) {
    parts.push(`${ONES[Math.floor(n / 100)]} hundred`);
    n %= 100;
  }
  if (n >= 20) {
    const tens = TENS[Math.floor(n / 10)];
    const unit = n % 10;
    parts.push(unit ? `${tens}-${ONES[unit]}` : tens);
  } else if (n > 0) {
    parts.push(ONES[n]);
  }
  return (value < 0 ? "minus " : "") + parts.join(" ");
}

function parseAmount(raw: string): number {
  return Number(raw.replace(/,/g, ""));
}

function dollarsPhrase(amount: number, cents?: string): string {
  const whole = numberToWords(amount);
  let phrase = `${whole} ${amount === 1 ? "dollar" : "dollars"}`;
  if (cents) {
    const c = Number(cents.padEnd(2, "0"));
    if (c > 0) phrase += ` and ${numberToWords(c)} ${c === 1 ? "cent" : "cents"}`;
  }
  return phrase;
}

const NUM = String.raw`\d{1,3}(?:,\d{3})+|\d+`;

export function normalizeForSpeech(text: string): string {
  if (!text) return text;
  let out = text;

  // 0) "$15k", "$2.5k" -> spoken thousands
  out = out.replace(/\$\s?(\d+(?:\.\d+)?)\s?[kK]\b/g, (_m, num: string) =>
    `${numberToWords(Math.round(Number(num) * 1000))} dollars`
  );

  // 1) "$3,200", "$3200", "$1,500.50" -> spoken dollars
  out = out.replace(
    new RegExp(String.raw`\$\s?(${NUM})(?:\.(\d{1,2}))?(?!,?\d)(?!\s*(?:dollars?|bucks)\b)`, "g"),
    (_m, num: string, cents?: string) => dollarsPhrase(parseAmount(num), cents)
  );
  // "$3,200 dollars" -> drop the $ and let rule 2 handle it
  out = out.replace(new RegExp(String.raw`\$\s?(${NUM})(?!,?\d)`, "g"), "$1");

  // 2) "3,200 dollars", "3200 dollar", "1500 dollars" -> spoken dollars
  out = out.replace(
    new RegExp(String.raw`\b(${NUM})\s+(dollars?|bucks)\b`, "gi"),
    (_m, num: string, unit: string) => {
      const n = parseAmount(num);
      // Keep the original unit ("200 dollar renewal fee" stays singular).
      return `${numberToWords(n)} ${unit}`;
    }
  );

  // 3) Comma-grouped thousands not followed by "dollars": "2,200", "128,000"
  out = out.replace(/\b\d{1,3}(?:,\d{3})+\b/g, (m) => numberToWords(parseAmount(m)));

  // 4) Bare 4+ digit numbers ("3200", "10000") but not codes like "AX-9042" or "v2026"
  out = out.replace(/(?<![\w.,-])\d{4,}(?![\w-]|\.\d)/g, (m) => numberToWords(Number(m)));

  return out;
}
