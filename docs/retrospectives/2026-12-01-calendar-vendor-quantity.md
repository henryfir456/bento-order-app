# 2026-12-01 — 月曆兩家店家各自顯示份數
- Repository、分支：bento-order-app、claude/project-thread-32sxxk
- 本輪目標／實際修改（v0.24.3）：月曆格子在同一天有兩家以上店家時，每家各自顯示訂了幾份。`getCalendarEvents` 的份數查詢改依 `order_date, vendor` 分組（店家名稱經 `normalizeMenuVendor`，合十併入禾拾），event 新增主店家 `vendorQuantity`、`extraVendors[].quantity`，`totalQuantity` 不變。單一店家的日子維持原本合計顯示。無 migration。

## 本輪阻礙
- 分支 `claude/project-thread-32sxxk` 上原有一個被 #271／#272 取代、未合併的舊提交；本輪從最新 main 重建分支並以 force-with-lease 推送。

## 個資發布檢查
- PII_SCAN：PASS（測試資料皆為虛構）。

## 驗證
- `npm test --prefix worker-poc`：742 pass / 0 fail（calendar-extra-vendors 新增各店家份數斷言）。
- `node --test tests/calendar-vendor-quantity-ui.test.cjs tests/changelog-migration.test.cjs ...`：PASS。
- `npm run lint`：0 error；`npm run build`：PASS。
- 月曆格子實際畫面（手機／桌機）：NOT VERIFIED。

## 改善建議
無。

## 下一輪預防
多店家功能新增顯示時，同時檢查月曆、訂單總覽、廠商端是否都依店家拆分。
