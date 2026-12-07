import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

export function openDatabase(path, schema = new URL('../../drizzle/0000_init.sql', import.meta.url)) {
  const sqlite = new DatabaseSync(path);
  sqlite.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  if (!sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get()) {
    sqlite.exec('BEGIN IMMEDIATE;\n' + readFileSync(schema, 'utf8') + '\nCOMMIT;');
  }

  class Statement {
    constructor(query, args = []) {
      this.statement = sqlite.prepare(query);
      this.args = args.map(arg => arg instanceof ArrayBuffer ? new Uint8Array(arg) : arg);
    }
    bind(...args) { return new Statement(this.statement.sourceSQL, args); }
    first() { return this.statement.get(...this.args) ?? null; }
    all() { return { results: this.statement.all(...this.args) }; }
    run() { return this.statement.run(...this.args); }
  }
  return {
    prepare: query => new Statement(query),
    batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map(statement => statement.all());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => sqlite.close(),
  };
}
