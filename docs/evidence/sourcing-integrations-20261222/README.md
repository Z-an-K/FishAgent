# 选品接入验证证据

本目录记录本切片在 2026-12-22 的浏览器截图和验证范围。

## 页面截图

- [选品页桌面 1440×900](./sourcing-desktop-1440x900.png)
- [选品页移动 390×844](./sourcing-mobile-390x844.png)

截图通过本机 Chrome DevTools 页面入口 http://localhost:9001/sourcing 保存。浏览器链路使用内存测试 API 和本地 CLI fixture，展示了真实前端路由、候选发现 API、需求信号、报价时间、刷新报价操作和商品草稿入口。

## 已执行

~~~text
apps/api: npm run test:sourcing，31/31 通过。
apps/api: npm run test:product-publish，6/6 通过，含最终闲鱼写入前租约/报价回调顺序断言。
apps/web: npm run typecheck 和 npm run build 通过。
apps/web: shared control usage 与选品 API 测试，7/7 通过。
API build 通过。
git diff --check 通过。
~~~

## 未关闭门禁

- 本机没有 DATABASE_URL、Docker CLI 或 psql，未执行 PostgreSQL 迁移、真实事务、租约续租和重启回读。
- PDD/1688 凭证与 CLI 登录未配置，未执行真实供应商查询。
- 未执行真实闲鱼商品发布，截图中的供应商和闲鱼数据是本地只读 fixture。
- 根 npm run verify 未通过，失败集中在既有闲鱼 verification browser 时序测试，包括 VERIFICATION_FRAME_STALE_GEOMETRY 和 fresh frames count。相关 verification 文件不在本切片改动范围内。
- Web 构建保留既有的超过 500 kB chunk size warning。
