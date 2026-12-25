"use strict";

// InstructionsLoaded hook: append the path of each loaded instruction file.
const fs = require("node:fs");
const input = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(process.argv[2], `${JSON.stringify(input.file_path)}\n`);
