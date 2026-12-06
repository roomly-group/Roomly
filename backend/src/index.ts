import "dotenv/config";

import app from "./app.js";
import { logger } from "./lib/logger.js";
import { scheduleVerificationPurge } from "./lib/verification.js";
import { scheduleVisitJob } from "./routes/flow.js";
import { scheduleContractFilesJob } from "./routes/contract-import.js";
import { scheduleContractTermsJob } from "./routes/native-flow.js";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");
  // Deletes identity-verification files Roomly may no longer keep (lib/verification.ts).
  scheduleVerificationPurge();
  // Visit reminders, "Ti è piaciuta?" after the visit (routes/flow.ts).
  scheduleVisitJob();
  // Unused import files after a day, contract files 10 years after the end (routes/contract-import.ts).
  scheduleContractFilesJob();
  // 4+4 contracts renewed by law at their first term (routes/native-flow.ts).
  scheduleContractTermsJob();
});