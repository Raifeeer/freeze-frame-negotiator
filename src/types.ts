export type ScenarioId = "rent" | "salary" | "cancel";

export type CallPhase = "onboarding" | "negotiating" | "frozen_coach" | "debrief";

export type SpeakerRole = "caller" | "opponent" | "coach" | "system";

export type SessionSource = "twilio" | "simulator";

export interface Concession {
  id: string;
  label: string;
  annualUsdValue: number;
  capturedAt: string;
}

export interface NegotiationMetrics {
  leverageScore: number; // 0-100
  estimatedAnnualSavingsUsd: number;
  concessionsWon: Concession[];
  freezeCount: number;
  interruptCount: number;
  callerTurns: number;
  lastTacticDetected?: string;
}

export interface TurnRecord {
  id: string;
  callSid: string;
  speaker: SpeakerRole;
  phase: CallPhase;
  text: string;
  interrupted?: boolean;
  createdAt: string;
}

export interface Scorecard {
  callSid: string;
  scenarioId: ScenarioId | null;
  scenarioTitle: string;
  leverageScore: number;
  estimatedAnnualSavingsUsd: number;
  concessionsWon: Concession[];
  freezeCount: number;
  interruptCount: number;
  topTakeaway: string;
  summaryText: string;
  completedAt: string;
}

export interface SessionRecord {
  callSid: string;
  sessionId: string;
  source?: SessionSource;
  fromNumber: string;
  toNumber: string;
  scenarioId: ScenarioId | null;
  phase: CallPhase;
  metrics: NegotiationMetrics;
  lastOpponentLine: string;
  lastInterruptedUtterance: string | null;
  startedAt: string;
  endedAt: string | null;
  scorecard: Scorecard | null;
  turns: TurnRecord[];
}

export interface PublicSessionSummary {
  callSid: string;
  source: SessionSource;
  fromNumber: string;
  toNumber: string;
  scenarioId: ScenarioId | null;
  phase: CallPhase;
  metrics: NegotiationMetrics;
  turnCount: number;
  startedAt: string;
  endedAt: string | null;
  scorecard: Scorecard | null;
}

export interface ScenarioDefinition {
  id: ScenarioId;
  dtmfDigit: "1" | "2" | "3";
  title: string;
  shortName: string;
  stakesLabel: string;
  maxAnnualStakesUsd: number;
  opponentName: string;
  opponentRole: string;
  openingLine: string;
  opponentSystemPrompt: string;
  coachSystemPrompt: string;
  keywords: string[];
  digitKeywords?: string[];
  concessionRules: Array<{
    id: string;
    label: string;
    annualUsdValue: number;
    opponentPattern: RegExp;
    callerTriggerPattern?: RegExp;
  }>;
}

// Twilio ConversationRelay Inbound WebSocket Messages
export type TwilioInboundMessage =
  | {
      type: "setup";
      sessionId?: string;
      accountSid?: string;
      callSid?: string;
      from?: string;
      to?: string;
      direction?: string;
      customParameters?: Record<string, string>;
    }
  | {
      type: "prompt";
      voicePrompt: string;
      lang?: string;
      last?: boolean;
    }
  | {
      type: "dtmf";
      digit: string;
    }
  | {
      type: "interrupt";
      utteranceUntilInterrupt?: string;
      durationUntilInterruptMs?: number;
    }
  | {
      type: "error";
      description?: string;
    };

// Twilio ConversationRelay Outbound WebSocket Messages
export type TwilioOutboundMessage =
  | {
      type: "text";
      token: string;
      last: boolean;
      interruptible?: boolean;
      preemptible?: boolean;
    }
  | {
      type: "language";
      ttsLanguage?: string;
      transcriptionLanguage?: string;
    }
  | {
      type: "end";
      handoffData?: string;
    };

// Dashboard Live WebSocket Events (privacy-safe: no raw PII or verbatim transcripts)
export type DashboardEvent =
  | {
      type: "snapshot";
      activeCalls: PublicSessionSummary[];
    }
  | {
      type: "call_started";
      session: PublicSessionSummary;
    }
  | {
      type: "phase_changed";
      callSid: string;
      phase: CallPhase;
      scenarioId: ScenarioId | null;
      metrics: NegotiationMetrics;
    }
  | {
      type: "activity";
      callSid: string;
      speaker: SpeakerRole;
      phase: CallPhase;
      summary: string;
      interrupted?: boolean;
      metrics: NegotiationMetrics;
      createdAt: string;
    }
  | {
      type: "interrupt";
      callSid: string;
      metrics: NegotiationMetrics;
    }
  | {
      type: "scorecard";
      callSid: string;
      scorecard: Scorecard;
      metrics: NegotiationMetrics;
    }
  | {
      type: "call_ended";
      callSid: string;
    };
