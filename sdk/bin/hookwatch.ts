#!/usr/bin/env bun
import { main } from "../src/cli.js";

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message.includes("\n") ? message : `hookwatch: ${message}`);
    process.exitCode = 1;
  });
