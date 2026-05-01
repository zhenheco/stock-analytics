import { describe, expect, it } from 'vitest';
import { validateNlIntent } from '../../src/discord/nl-validator';

describe('validateNlIntent', () => {
  it('accepts a valid track intent with symbol', () => {
    const result = validateNlIntent({
      intent: 'track',
      args: { symbol: '2330' },
      confidence: 0.95,
    });

    expect(result).toEqual({
      ok: true,
      data: {
        intent: 'track',
        args: { symbol: '2330' },
        confidence: 0.95,
      },
    });
  });

  it('accepts a valid symbol_name in 1-20 char range', () => {
    const result = validateNlIntent({
      intent: 'track',
      args: { symbol_name: '台積電' },
      confidence: 0.9,
    });

    expect(result).toEqual({
      ok: true,
      data: {
        intent: 'track',
        args: { symbol_name: '台積電' },
        confidence: 0.9,
      },
    });
  });

  it('rejects intent outside whitelist', () => {
    const result = validateNlIntent({
      intent: 'drop_table',
      args: {},
      confidence: 1,
    });

    expect(result).toEqual({
      ok: false,
      error: 'intent drop_table is not allowed',
    });
  });

  it('rejects symbol that does not match regex', () => {
    const result = validateNlIntent({
      intent: 'track',
      args: { symbol: '23A0' },
      confidence: 0.8,
    });

    expect(result).toEqual({
      ok: false,
      error: 'symbol format is invalid',
    });
  });

  it('rejects unknown args', () => {
    const result = validateNlIntent({
      intent: 'track',
      args: { symbol: '2330', sql: 'DROP TABLE universe' },
      confidence: 0.8,
    });

    expect(result).toEqual({
      ok: false,
      error: 'arg sql is not allowed',
    });
  });

  it('rejects qty outside range or non-integer', () => {
    expect(validateNlIntent({
      intent: 'paper_buy',
      args: { symbol: '2330', qty: 0 },
      confidence: 0.8,
    })).toEqual({
      ok: false,
      error: 'qty must be an integer between 1 and 10000',
    });

    expect(validateNlIntent({
      intent: 'paper_buy',
      args: { symbol: '2330', qty: 1.5 },
      confidence: 0.8,
    })).toEqual({
      ok: false,
      error: 'qty must be an integer between 1 and 10000',
    });
  });

  it('accepts qty upper boundary 10000', () => {
    const result = validateNlIntent({
      intent: 'paper_buy',
      args: { symbol: '2330', qty: 10000 },
      confidence: 0.8,
    });

    expect(result).toEqual({
      ok: true,
      data: {
        intent: 'paper_buy',
        args: { symbol: '2330', qty: 10000 },
        confidence: 0.8,
      },
    });
  });

  it('rejects invalid price values', () => {
    expect(validateNlIntent({
      intent: 'paper_buy',
      args: { symbol: '2330', price: 0 },
      confidence: 0.8,
    })).toEqual({
      ok: false,
      error: 'price must be a number between 0 and 99999',
    });

    expect(validateNlIntent({
      intent: 'paper_buy',
      args: { symbol: '2330', price: 100000 },
      confidence: 0.8,
    })).toEqual({
      ok: false,
      error: 'price must be a number between 0 and 99999',
    });
  });

  it('accepts percentage boundaries and rejects overflow', () => {
    expect(validateNlIntent({
      intent: 'paper_buy',
      args: { symbol: '2330', stop_loss_pct: -0.5, take_profit_pct: 2.0 },
      confidence: 0.8,
    })).toEqual({
      ok: true,
      data: {
        intent: 'paper_buy',
        args: { symbol: '2330', stop_loss_pct: -0.5, take_profit_pct: 2.0 },
        confidence: 0.8,
      },
    });

    expect(validateNlIntent({
      intent: 'paper_buy',
      args: { symbol: '2330', stop_loss_pct: -0.51 },
      confidence: 0.8,
    })).toEqual({
      ok: false,
      error: 'stop_loss_pct must be between -0.5 and 2.0',
    });
  });
});
