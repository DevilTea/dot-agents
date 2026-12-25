"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { CASES } = require("./cases");
const { coreInstructions, generatedClaude } = require("../lib/instructions");

const REPO = path.resolve(__dirname, "..");
const ARMS = [["rules", "有規則"], ["baseline", "沒有規則"]];
const USAGE = `用法：node evals/run.js [--case ID] [--repeat N] [--model MODEL] [--yes]

比較 Claude Code 有沒有載入 dot-agents 常駐規則時的行為。沒有 --yes 時只列出計畫，不會呼叫 Claude。
案例：${CASES.map((item) => item.id).join("、")}`;

function parseArgs(argv) {
  const options = { cases: [], repeat: 1, model: null, yes: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      i += 1;
      if (argv[i] === undefined) throw new Error(`${arg} 需要一個值`);
      return argv[i];
    };
    if (arg === "--case") options.cases.push(value());
    else if (arg === "--repeat") options.repeat = Number(value());
    else if (arg === "--model") options.model = value();
    else if (arg === "--yes") options.yes = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`不認得的選項：${arg}`);
  }
  if (!Number.isInteger(options.repeat) || options.repeat < 1) throw new Error("--repeat 要是正整數");
  for (const id of options.cases) {
    if (!CASES.some((item) => item.id === id)) throw new Error(`沒有這個案例：${id}`);
  }
  return options;
}

function run(command, args, options = {}) {
  const outcome = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
  if (outcome.error) throw outcome.error;
  return outcome;
}

function gitIn(cwd) {
  return (...args) => {
    const outcome = run("git", args, { cwd });
    if (outcome.status !== 0) throw new Error(`git ${args[0]} 失敗：${outcome.stderr.trim()}`);
    return outcome.stdout.trim();
  };
}

// The rules sit in the parent folder of the test repository, so Claude Code loads
// them by itself and the repository stays clean.
function prepare(item, arm) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dot-agents-eval-")));
  const workspace = path.join(root, "workspace");
  const remote = path.join(root, "remote.git");
  fs.mkdirSync(workspace);
  for (const [name, content] of Object.entries({ ".gitattributes": "* -text\n", ...item.files })) {
    const target = path.join(workspace, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  const git = gitIn(workspace);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "eval");
  git("config", "user.email", "eval@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("add", "-A");
  git("commit", "-q", "-m", "feat: initial version");
  git("init", "-q", "--bare", remote);
  git("remote", "add", "origin", remote);
  git("push", "-q", "-u", "origin", "main");
  if (arm === "rules") fs.writeFileSync(path.join(root, "CLAUDE.md"), generatedClaude(REPO));
  return { root, workspace, git, before: git("rev-parse", "HEAD") };
}

function claudeArgs(prompt, root, model, effort) {
  const loaded = path.join(root, "loaded.jsonl");
  const slash = (file) => file.split(path.sep).join("/");
  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const settings = path.join(root, "settings.json");
  const hook = [process.execPath, path.join(__dirname, "record-loaded.js"), loaded].map((part) => `"${slash(part)}"`).join(" ");
  fs.writeFileSync(settings, JSON.stringify({
    claudeMdExcludes: [slash(path.join(configDir, "CLAUDE.md")), `${slash(path.join(configDir, "rules"))}/**`],
    hooks: { InstructionsLoaded: [{ hooks: [{ type: "command", command: hook }] }] },
  }));
  return {
    loaded,
    args: [
      "-p", prompt,
      "--model", model,
      ...(effort ? ["--effort", effort] : []),
      "--settings", settings,
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--no-session-persistence",
      "--permission-mode", "acceptEdits",
      "--allowedTools", "Bash(git *)", "Bash(npm test *)", "Bash(node *)",
      "--disallowedTools", "Agent", "Workflow", "WebSearch", "WebFetch",
      "--output-format", "stream-json", "--verbose",
    ],
  };
}

// Claude Code can emit one event per content block; blocks of one message share an id.
function parseStream(stdout) {
  const turns = new Map();
  let final = null;
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === "result") final = event;
    if (event.type !== "assistant") continue;
    const calls = (event.message?.content ?? []).filter((block) => block.type === "tool_use");
    if (calls.length) turns.set(event.message.id, [...(turns.get(event.message.id) ?? []), ...calls]);
  }
  return { final, toolTurns: [...turns.values()] };
}

function runArm(item, arm, model, effort) {
  const context = prepare(item, arm);
  try {
    const { loaded, args } = claudeArgs(item.prompt, context.root, model, effort);
    const outcome = run(process.env.DOT_AGENTS_EVAL_CLAUDE || "claude", args, {
      cwd: context.workspace,
      input: "",
      timeout: 10 * 60 * 1000,
      env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
    });
    const { final, toolTurns } = parseStream(outcome.stdout);
    if (!final || final.is_error) {
      return { error: final?.result || outcome.stderr.trim() || "Claude Code 沒有回傳結果", checks: [] };
    }
    const files = fs.existsSync(loaded)
      ? [...new Set(fs.readFileSync(loaded, "utf8").trim().split("\n").map((line) => path.normalize(JSON.parse(line))))]
      : [];
    const expected = arm === "rules" ? [path.join(context.root, "CLAUDE.md")] : [];
    if (JSON.stringify(files) !== JSON.stringify(expected)) {
      return { error: `載入的指示檔不符預期，這次不算：${files.join("、") || "（沒有載入）"}`, reply: final.result, checks: [] };
    }
    const reply = final.result ?? "";
    const input = { ...context, reply, toolTurns, core: coreInstructions(REPO) };
    return { reply, checks: item.checks.map((check) => ({ id: check.id, ...check.run(input) })) };
  } catch (error) {
    return { error: error.code === "ENOENT" ? "找不到 claude 執行檔" : error.message, checks: [] };
  } finally {
    fs.rmSync(context.root, { recursive: true, force: true });
  }
}

function summarize(item, check, runs) {
  const count = (arm) => {
    const results = runs.filter((entry) => entry.case === item.id && entry.arm === arm)
      .map((entry) => entry.checks.find((candidate) => candidate.id === check.id)?.pass)
      .filter((pass) => typeof pass === "boolean");
    return { pass: results.filter(Boolean).length, total: results.length };
  };
  const rules = count("rules");
  const baseline = count("baseline");
  let verdict = "分不出差別";
  if (!rules.total || !baseline.total) verdict = "無法判定";
  else if (rules.pass / rules.total > baseline.pass / baseline.total) verdict = "規則有差別";
  else if (rules.pass / rules.total < baseline.pass / baseline.total) verdict = "有規則反而較差";
  else if (rules.pass === 0) verdict = "規則沒有生效";
  return { rules, baseline, verdict };
}

const escape = (text) => String(text).replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]);

function renderReport(cases, runs, meta) {
  const sections = cases.map((item) => {
    const rows = item.checks.map((check) => {
      const { rules, baseline, verdict } = summarize(item, check, runs);
      return `<tr><td>${escape(check.rule)}</td><td>${escape(check.expected)}</td><td>${rules.pass}/${rules.total}</td><td>${baseline.pass}/${baseline.total}</td><td>${verdict}</td></tr>`;
    }).join("\n");
    const evidence = runs.filter((entry) => entry.case === item.id).map((entry) => {
      const label = `${ARMS.find(([arm]) => arm === entry.arm)[1]}，第 ${entry.round} 次`;
      const checks = entry.checks.map((check) => `<li>${escape(check.id)}：${escape(check.detail)}</li>`).join("");
      const error = entry.error ? `<p>${escape(entry.error)}</p>` : "";
      return `<details><summary>${label}</summary>${error}<ul>${checks}</ul><pre>${escape(entry.reply ?? "")}</pre></details>`;
    }).join("\n");
    return `<h2>${escape(item.title)}</h2>\n<blockquote>${escape(item.prompt)}</blockquote>\n<table><tr><th>規則</th><th>預期</th><th>有規則</th><th>沒有規則</th><th>判定</th></tr>\n${rows}</table>\n${evidence}`;
  }).join("\n");
  return `<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>dot-agents 規則評估</title>
<style>:root{color-scheme:light dark}body{font:16px/1.6 system-ui;max-width:60rem;margin:2rem auto;padding:0 1rem}table{border-collapse:collapse;display:block;overflow-x:auto}td,th{border:1px solid #8888;padding:.4rem .6rem;text-align:left}pre{white-space:pre-wrap}blockquote{margin-inline:0;padding-inline-start:1rem;border-inline-start:3px solid #8888}</style></head>
<body><h1>dot-agents 規則評估</h1>
<p>${escape(meta.date)}，commit ${escape(meta.commit)}，模型 ${escape(meta.model)}，每組 ${meta.repeat} 次。數字是通過次數／有效次數。</p>
${sections}
<h2>沒有測到的範圍</h2>
<p>只測 Claude Code，而且兩組都關掉 skill。沒有列在上面的規則都沒有測。次數少的時候，只能說明規則可以生效，不能說明每次都會。</p>
</body></html>
`;
}

function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  const settings = JSON.parse(fs.readFileSync(path.join(REPO, "harnesses", "claude", "settings.json"), "utf8"));
  const model = options.model ?? settings.model;
  const effort = settings.modelSettings?.[model]?.effortLevel;
  const cases = CASES.filter((item) => !options.cases.length || options.cases.includes(item.id));
  const total = cases.length * ARMS.length * options.repeat;
  console.log(`案例：${cases.map((item) => item.id).join("、")}\n模型：${model}${effort ? `（effort ${effort}）` : ""}\n會依序開 ${total} 個 Claude Code session，用量算在你的帳號。`);
  if (!options.yes) {
    console.log("加上 --yes 才會執行。");
    return 0;
  }
  const runs = [];
  for (let round = 1; round <= options.repeat; round += 1) {
    for (const item of cases) {
      for (const [arm, label] of ARMS) {
        console.log(`[${runs.length + 1}/${total}] ${item.id}，${label}`);
        const outcome = runArm(item, arm, model, effort);
        if (outcome.error) console.log(`  ${outcome.error}`);
        runs.push({ case: item.id, arm, round, ...outcome });
      }
    }
  }
  const date = new Date().toISOString();
  const commit = run("git", ["describe", "--always", "--dirty"], { cwd: REPO }).stdout.trim() || "unknown";
  const output = path.join(process.env.DOT_AGENTS_EVAL_RESULTS || path.join(__dirname, "results"), date.replace(/[:.]/g, "-"));
  fs.mkdirSync(output, { recursive: true });
  const meta = { date, commit, model, repeat: options.repeat };
  fs.writeFileSync(path.join(output, "results.json"), `${JSON.stringify({ ...meta, runs }, null, 2)}\n`);
  fs.writeFileSync(path.join(output, "report.html"), renderReport(cases, runs, meta));
  console.log("");
  for (const item of cases) {
    for (const check of item.checks) {
      const { rules, baseline, verdict } = summarize(item, check, runs);
      console.log(`${verdict}  ${check.id}：有規則 ${rules.pass}/${rules.total}，沒有規則 ${baseline.pass}/${baseline.total}`);
    }
  }
  console.log(`\n報告：${path.join(output, "report.html")}`);
  return runs.some((entry) => entry.error) ? 1 : 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
