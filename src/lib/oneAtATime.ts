import type { SqlDriverAdapter, SqlDriverAdapterFactory, Transaction } from "@prisma/driver-adapter-utils";

/** How many values one query may carry (SQLITE_MAX_VARIABLE_NUMBER). Prisma assumes an old SQLite's 999. */
export const MAX_QUERY_VALUES = 32_766;

/**
 * Keeps everything else out of the database while a transaction is open.
 *
 * Prisma's SQLite adapter has a single connection, and sends a query down it
 * at once even when a transaction is open there. Another person's change would
 * then become part of that transaction, and be lost if it's rolled back.
 *
 * So queries and transactions take turns, in the order they arrive. Inside
 * prisma.$transaction(async (tx) => …), use only `tx`: anything else waits for
 * the transaction to end, and the transaction would be waiting for it.
 */
export function oneAtATime(open: () => SqlDriverAdapterFactory): SqlDriverAdapterFactory {
  return {
    provider: "sqlite",
    adapterName: "@prisma/adapter-better-sqlite3",
    connect: async () => takeTurns(await open().connect()),
  };
}

function takeTurns(adapter: SqlDriverAdapter): SqlDriverAdapter {
  let last: Promise<void> = Promise.resolve();
  /** Wait for everyone ahead. Returns what to call when done. */
  const turn = async () => {
    const ahead = last;
    let done!: () => void;
    last = new Promise((resolve) => (done = resolve));
    await ahead;
    return done;
  };
  const inTurn =
    <A extends unknown[], R>(work: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const done = await turn();
      try {
        return await work(...args);
      } finally {
        done();
      }
    };

  const startTransaction = adapter.startTransaction.bind(adapter);
  const info = adapter.getConnectionInfo?.();
  adapter.getConnectionInfo = () => ({ supportsRelationJoins: false, ...info, maxBindValues: MAX_QUERY_VALUES });
  adapter.queryRaw = inTurn(adapter.queryRaw.bind(adapter));
  adapter.executeRaw = inTurn(adapter.executeRaw.bind(adapter));
  adapter.executeScript = inTurn(adapter.executeScript.bind(adapter));
  adapter.startTransaction = async (isolationLevel) => {
    const done = await turn();
    let transaction: Transaction;
    try {
      transaction = await startTransaction(isolationLevel);
    } catch (error) {
      done();
      throw error;
    }
    for (const end of ["commit", "rollback"] as const) {
      const work = transaction[end].bind(transaction);
      transaction[end] = () => work().finally(done);
    }
    return transaction;
  };
  return adapter;
}
