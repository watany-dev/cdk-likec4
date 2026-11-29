#!/usr/bin/env -S npx --no-install tsx
import { main } from "../src/cli/main.js";

process.exitCode = main(process.argv.slice(2), {
  cwd: process.cwd(),
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
});
