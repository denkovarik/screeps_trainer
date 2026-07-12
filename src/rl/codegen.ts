// CLI wrapper: regenerate the bot's Q-table modules from saved policies.
// (All bot logic is static, hand-maintained source in bot/ — see tables.ts.)
//
//   npx tsx src/rl/codegen.ts
import { writeTables } from "./tables.js";

writeTables();
