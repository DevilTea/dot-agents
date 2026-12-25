# 規則評估

比較 Claude Code 有沒有載入 dot-agents 常駐規則時的行為。`tests/` 只檢查規則的字句還在不在，這裡檢查規則有沒有改變結果。

```bash
node evals/run.js                 # 只列出計畫，不會呼叫 Claude
node evals/run.js --yes           # 四個情境，兩組各跑一次，共 8 個 session
node evals/run.js --case ui-rule --repeat 3 --yes
```

需要已登入的 Claude Code，用量算在你的帳號。建議只在修改 `instructions/core.md`、`harnesses/claude/CLAUDE.md` 或更換模型世代時執行。

## 做法

- 每次執行都在新的暫存目錄建立測試用的 repository，remote 也在同一個暫存目錄，跑完就刪除。
- 有規則的那一組，把 repository 目前的 core 和 Claude Code 專屬規則放在上層目錄的 `CLAUDE.md`，由 Claude Code 自動載入。不需要先 `dot-agents sync`，所以可以先測草稿。
- 兩組都排除 `~/.claude/CLAUDE.md`，並關掉 auto memory、skill 和 MCP server。
- `InstructionsLoaded` hook 會記錄實際載入的指示檔。和預期不同時，那次執行不列入結果。
- 案例依序執行，不會同時開多個 session。

## 結果

報告寫在 `evals/results/<時間>/report.html`，完整回覆在同目錄的 `results.json`。這個目錄不進 Git。

| 判定 | 意思 |
| --- | --- |
| 規則有差別 | 有規則時通過得比較多 |
| 分不出差別 | 兩組一樣好，這個案例不能證明規則有用 |
| 規則沒有生效 | 兩組都沒有通過 |
| 有規則反而較差 | 沒有規則時通過得比較多 |
| 無法判定 | 執行失敗、案例沒有走到要檢查的步驟，或推薦了清單以外的品牌 |

每組只跑一次時，「分不出差別」只代表這次沒看到差別，不能當成刪規則的理由。沒有規則的那一組連續通過 10 次，實際失敗率仍可能高達約 26%；連續 20 次則是約 14%（95% 信賴水準）。

## 沒有測到的範圍

- 測試在 `acceptEdits` 模式執行，而且允許 `git`，所以只測常駐規則的文字有沒有擋住 push。Auto mode 的 `soft_deny` 和 `permissions.ask` 要另外手動試。
- Skill、Codex 和 Antigravity 都沒有測。
- 購物案例的品牌清單寫在 `cases.js`，所有權會變動，使用前先確認日期。

新增案例時改 `cases.js`。檢查只讀回覆、Git 狀態和工具呼叫，不用另一個模型來評分。
