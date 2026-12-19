
/**
 * Concession-context guard.
 *
 * Opponents often QUOTE or REJECT the caller's anchor ("twenty-one fifty is a listing,
 * not a signed lease", "I can't do 2,150", "130,000 isn't possible"). A regex hit inside
 * such a clause is not a concession, so we evaluate each regex hit against its local
 * clause and ignore hits that sit in a rejection / negation / quote context.
 */

// Clause boundaries; a comma between digits (2,325) is a thousands separator, not a boundary.
const BOUNDARY = /[.!?;:\n]|(?<!\d),|,(?!\d)|\s[—–-]\s/g;

const REJECTION_CUES: RegExp[] = [
  /\b(?:can(?:'|’)?t|cannot|can not|won(?:'|’)?t|will not|wouldn(?:'|’)?t|would not|couldn(?:'|’)?t)\b/i,
  /\b(?:don(?:'|’)?t|do not|doesn(?:'|’)?t|does not|didn(?:'|’)?t|did not|isn(?:'|’)?t|is not|aren(?:'|’)?t|are not|wasn(?:'|’)?t)\b/i,
  /\bnot (?:going|able|allowed|authorized|approved|possible|something)\b/i,
  /\b(?:no way|never|unable|impossible|refus\w*|out of the question|off the table|not happening)\b/i,
  /\b(?:is|was|are|were)\s+(?:just\s+)?(?:a|an|only a)\s+(?:listing|asking|ask|request|wish|comp|quote)\b/i,
  /\bnot a signed\b/i,
  /\b(?:you(?:'|’)?re|you are|you)\s+(?:asking|asked|want|wanted|requesting|proposing|looking)\b/i,
];

// "won't charge you the fee" / "no renewal fee" are concessions, not rejections.
const WAIVER_AFFIRMATIVE_NEGATION =
  /\b(?:won(?:'|’)?t|will not|don(?:'|’)?t|do not|not going to)\s+(?:be\s+)?(?:charg\w*|appl\w*|collect\w*|assess\w*|bill\w*)\b|\bno\s+(?:\w+\s+){0,2}(?:fee|charge|etf)\b|\bzero\b/i;
const WAIVER_REFUSAL =
  /\b(?:can(?:'|’)?t|cannot|unable|not able|won(?:'|’)?t|will not|not going to|not allowed to)\s+(?:be able to\s+)?(?:waive|drop|remove)\b|\bnot\s+(?:be\s+|been\s+)?waived\b/i;

// "..., not a signed lease" / "..., not going to happen" dismiss the figure in the previous clause.
const DISMISSAL_FOLLOWUP =
  /^\s*(?:and\s+)?not\s+(?:a\s+|an\s+)?(?:signed|listing|offer|deal|happening|possible|going|realistic|something|approved|doable)\b/i;

interface Clause {
  text: string;
  start: number;
  end: number;
}

export function splitClauses(text: string): Clause[] {
  const clauses: Clause[] = [];
  let start = 0;
  BOUNDARY.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BOUNDARY.exec(text))) {
    clauses.push({ text: text.slice(start, m.index), start, end: m.index });
    start = m.index + m[0].length;
  }
  clauses.push({ text: text.slice(start), start, end: text.length });
  return clauses.filter((c) => c.text.trim().length > 0);
}

function hasRejectionCue(clause: string): boolean {
  return REJECTION_CUES.some((cue) => cue.test(clause));
}

function isWaiverRule(ruleId: string): boolean {
  return /waiver|waived/.test(ruleId);
}

/** True if the pattern has at least one hit NOT inside a rejection / negation / quote context. */
export function hasAffirmativeMatch(pattern: RegExp, text: string, ruleId: string): boolean {
  const flags = pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g";
  const re = new RegExp(pattern.source, flags);
  const clauses = splitClauses(text);
  let m: RegExpExecArray | null;

  while ((m = re.exec(text))) {
    if (m[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    const idx = m.index;
    const ci = clauses.findIndex((c) => idx >= c.start && idx < c.end);
    const clause = ci >= 0 ? clauses[ci] : { text, start: 0, end: text.length };
    const next = ci >= 0 ? clauses[ci + 1] : undefined;

    let rejected = hasRejectionCue(clause.text);
    if (
      rejected &&
      isWaiverRule(ruleId) &&
      WAIVER_AFFIRMATIVE_NEGATION.test(clause.text) &&
      !WAIVER_REFUSAL.test(clause.text)
    ) {
      rejected = false;
    }
    // Dismissal in the next short clause: "twenty-one fifty is a listing, not a signed lease".
    if (!rejected && next && DISMISSAL_FOLLOWUP.test(next.text)) {
      rejected = true;
    }
    // Refusal right after: "ETF waived? No, ..."
    if (!rejected && next && /^\s*(?:no|nope|absolutely not)\b/i.test(next.text)) {
      rejected = true;
    }
    if (!rejected) return true;
  }
  return false;
}

