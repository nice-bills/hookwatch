/** `bun run cancel <txId>`: the owner cancels a held request. Nothing executes. */
import { scriptMain } from "./timelock.js";

scriptMain("cancel");
