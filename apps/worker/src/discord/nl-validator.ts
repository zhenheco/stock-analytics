import {
  ALLOWED_NL_INTENTS,
  type AllowedNlIntent,
} from '../llm/haiku-router';

export type NlIntent = {
  intent: string;
  args: Record<string, unknown>;
  confidence: number;
};

const SYMBOL_REGEX = /^\d{4,6}[A-Z]?$/;
const ALLOWED_ARG_KEYS = new Set([
  'symbol',
  'symbol_name',
  'qty',
  'price',
  'stop_loss_pct',
  'take_profit_pct',
]);

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validatePercentRange(key: string, value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return `${key} must be a finite number`;
  }
  if (value < -0.5 || value > 2.0) {
    return `${key} must be between -0.5 and 2.0`;
  }
  return null;
}

export function validateNlIntent(
  parsed: unknown,
): { ok: true; data: NlIntent } | { ok: false; error: string } {
  if (!isObjectRecord(parsed)) {
    return { ok: false, error: 'parsed payload must be an object' };
  }

  const intent = parsed.intent;
  const args = parsed.args;
  const confidence = parsed.confidence;

  if (typeof intent !== 'string') {
    return { ok: false, error: 'intent must be a string' };
  }
  if (!ALLOWED_NL_INTENTS.includes(intent as AllowedNlIntent)) {
    return { ok: false, error: `intent ${intent} is not allowed` };
  }
  if (!isObjectRecord(args)) {
    return { ok: false, error: 'args must be an object' };
  }
  if (typeof confidence !== 'number' || !Number.isFinite(confidence)) {
    return { ok: false, error: 'confidence must be a finite number' };
  }

  const normalizedArgs: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(args)) {
    if (!ALLOWED_ARG_KEYS.has(key)) {
      return { ok: false, error: `arg ${key} is not allowed` };
    }

    if (key === 'symbol') {
      if (typeof value !== 'string' || !SYMBOL_REGEX.test(value)) {
        return { ok: false, error: 'symbol format is invalid' };
      }
      normalizedArgs.symbol = value;
      continue;
    }

    if (key === 'symbol_name') {
      if (typeof value !== 'string') {
        return { ok: false, error: 'symbol_name must be a string' };
      }
      const trimmed = value.trim();
      if (trimmed.length < 1 || trimmed.length > 20) {
        return { ok: false, error: 'symbol_name length must be 1-20 chars' };
      }
      normalizedArgs.symbol_name = trimmed;
      continue;
    }

    if (key === 'qty') {
      if (
        typeof value !== 'number' ||
        !Number.isInteger(value) ||
        value < 1 ||
        value > 10000
      ) {
        return { ok: false, error: 'qty must be an integer between 1 and 10000' };
      }
      normalizedArgs.qty = value;
      continue;
    }

    if (key === 'price') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 99999) {
        return { ok: false, error: 'price must be a number between 0 and 99999' };
      }
      normalizedArgs.price = value;
      continue;
    }

    const rangeError = validatePercentRange(key, value);
    if (rangeError) {
      return { ok: false, error: rangeError };
    }
    normalizedArgs[key] = value;
  }

  return {
    ok: true,
    data: {
      intent,
      args: normalizedArgs,
      confidence,
    },
  };
}
