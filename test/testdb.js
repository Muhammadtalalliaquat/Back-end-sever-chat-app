// Each test run uses its own throwaway database on the MONGODB_URI cluster,
// deleted when the run ends.
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { MongoClient } from "mongodb";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(root, ".env") });

export const testDbName = () => `murmur_test_${crypto.randomBytes(4).toString("hex")}`;

export async function dropTestDb(name) {
  if (!name.startsWith("murmur_test_")) throw new Error(`Refusing to drop non-test database ${name}`);
  const client = new MongoClient(process.env.MONGODB_URI.trim());
  try {
    await client.connect();
    await client.db(name).dropDatabase();
  } finally {
    await client.close();
  }
}
