# 2026-12-01 — 訂單總覽分店家、五個工作日前加開禾拾、愛心加開蔡老師
- Repository、分支：bento-order-app、claude/project-thread-32sxxk
- 本輪目標／實際修改（v0.24.1）：
  - 自動開團提前到第五個工作日；當天已有其他店家時，把禾拾寫入 `calendar_extra_vendors`（mode B、`updated_by_user_id` NULL），不再略過；已存在的加開列不覆寫。
  - 按愛心時，當天已有其他店家則加開蔡老師（mode A）；最後一個愛心取消時，只移除系統加開（`updated_by_user_id` NULL）且沒有有效蔡老師訂單的那一列。
  - 管理員訂單總覽在多店家的日子可切換「全部／各店家」，並顯示每家份數與金額（`filterOrdersByVendor`）。
- 交付狀態：見 PR 與交付回報。無 migration。

## 本輪阻礙
- 從 3 改成 5 個工作日時，部署當晚之後的兩個工作日（第 4、5 個工作日）在切換期間不會被自動開團排到；需管理員手動加開或另行授權補跑。
- `tests/local-mock-responsive-uat.test.cjs` 在本機因暫存瀏覽器設定檔清除 EPERM 失敗；stash 後在原 main 同樣失敗，與本次無關。

## 個資發布檢查
- PII_SCAN：PASS（測試資料皆為虛構）。

## 驗證
- `npm test --prefix worker-poc`：741 pass / 0 fail（含自動加開、管理員加開不覆寫、愛心加開與移除、管理員加開不被移除）。
- `node --test tests/admin-order-summary-vendor-filter.test.cjs ...`：PASS。
- `npm run lint`：0 error；`npm run build`：PASS。
- 訂單總覽切換畫面：瀏覽器／實機 NOT VERIFIED。

## 改善建議
| 建議事項 | P0/P1/P2 | 處置 | 追蹤連結 | 驗收條件 |
| --- | --- | --- | --- | --- |
| 管理員把主店家從禾拾改成蔡老師時會直接取代禾拾；若要兩家並存應改用「加開」 | P2 | 告知使用者 | 無 | 使用者確認流程 |

## 下一輪預防
調整自動開團提前天數時，先計算切換期間會漏掉的日期並在交付時列出。
