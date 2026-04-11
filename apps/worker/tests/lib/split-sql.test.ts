import { describe, it, expect } from 'vitest';
import { splitSqlStatements } from '../../src/lib/split-sql';

describe('splitSqlStatements', () => {
  it('splits simple statements by semicolon', () => {
    const sql = 'CREATE TABLE a (x INT); CREATE TABLE b (y INT);';
    expect(splitSqlStatements(sql)).toEqual([
      'CREATE TABLE a (x INT)',
      'CREATE TABLE b (y INT)',
    ]);
  });

  it('preserves semicolons inside single-quoted string literals', () => {
    const sql = `INSERT INTO t VALUES ('hello; world'); INSERT INTO t VALUES ('a');`;
    expect(splitSqlStatements(sql)).toEqual([
      `INSERT INTO t VALUES ('hello; world')`,
      `INSERT INTO t VALUES ('a')`,
    ]);
  });

  it('handles escaped single quote inside string literal', () => {
    const sql = `INSERT INTO t VALUES ('it''s; fine'); SELECT 1;`;
    expect(splitSqlStatements(sql)).toEqual([
      `INSERT INTO t VALUES ('it''s; fine')`,
      'SELECT 1',
    ]);
  });

  it('strips line comments starting with --', () => {
    const sql = `-- header comment\nCREATE TABLE a (x INT); -- trailing\nCREATE TABLE b (y INT);`;
    expect(splitSqlStatements(sql)).toEqual([
      'CREATE TABLE a (x INT)',
      'CREATE TABLE b (y INT)',
    ]);
  });

  it('ignores empty trailing statement', () => {
    const sql = 'CREATE TABLE a (x INT);\n\n';
    expect(splitSqlStatements(sql)).toEqual(['CREATE TABLE a (x INT)']);
  });
});
