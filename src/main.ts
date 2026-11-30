import dotenv from "dotenv";

import { main } from "./cli.ts";

dotenv.config({ quiet: true });
process.exitCode = await main(process.argv.slice(2));
