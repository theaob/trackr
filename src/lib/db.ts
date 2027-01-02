import { PrismaClient } from "@prisma/client";
import { oneAtATime } from "@/lib/oneAtATime";
import { sqliteAdapter } from "../../scripts/database.cjs";

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    adapter: oneAtATime(sqliteAdapter),
    // They take turns, so one may have to wait for a big import to finish.
    transactionOptions: { maxWait: 15_000, timeout: 15_000 },
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });

// In production too: Next bundles routes, actions and instrumentation separately,
// and two connections would be two queues.
globalForPrisma.prisma = prisma;

export default prisma;
