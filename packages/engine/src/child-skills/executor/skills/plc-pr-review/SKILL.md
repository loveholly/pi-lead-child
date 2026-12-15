---
name: plc-pr-review
description: 评审一个 GitHub PR、要把评审发到 PR 上时用（工单 brief 里有「评审对象」「交付」两节，或者要你回复、resolve 线程、approve）。讲提交前怎样核对前置条件、什么时候批准、什么时候降成 COMMENT、哪些线程能 resolve、写入被拒绝时怎样交回。
---

# 评审 PR 并发到 PR 上

评审看什么、结论怎么定，照工单 brief 写。这个 skill 管发出去这一步：先核对前置条件，再按核对的结果提交。前置条件由随附的脚本判断，不靠你自己数。

## 1. 先弄清授权给了什么

1. 用 search_connection_tools 找 GitHub 的工具。每个写工具带 allowedBy：写着放行它的规则和每个能力下参数能填什么，例如 `approve：method=create/submit_pending/delete_pending/resolve_thread，event=APPROVE（可不填）`。
2. 授权里的能力：
   - review_comment（评论）：建、删待提交的评审，以 COMMENT 提交；加行内评论；回复评论；resolve、unresolve 线程。
   - request_changes（要求改动）：以 REQUEST_CHANGES 提交。
   - approve（批准）：以 APPROVE 提交；也能回复评论、resolve 线程（批准前线程要都关掉）。
3. brief 里「能用的」结论就是授权的能力。没有 APPROVE 时，不要提交 APPROVE。

## 2. 读要核对的东西，存成文件

用 call_connection_tool 读下面几样，把结果原样写进临时目录里的文件（例如 `$TMPDIR/pr-review/`）。不要写进工作区。

1. `pull_request_read` method=get → `pr.json`（head.sha、state、draft）。
2. `pull_request_read` method=get_review_comments → `threads.json`（每条线程的 isResolved 和评论的作者）。
3. `pull_request_read` method=get_check_runs → `checks.json`；method=get_status → `status.json`。
4. 建好待提交的评审以后（`pull_request_review_write` method=create，不带 event），`pull_request_read` method=get_reviews → `reviews.json`。PENDING 的那条只有你自己看得到，它的作者就是我方账号（用户的账号）。

## 3. 跑校验脚本

脚本在这个 skill 目录的 `scripts/check-review-preconditions.mjs`。sha 写你评审时看的 head 的完整 40 位提交号：

```bash
node <这个 skill 的目录>/scripts/check-review-preconditions.mjs \
  --event APPROVE --sha <完整的 40 位 head 提交号> \
  --pr "$TMPDIR/pr-review/pr.json" --threads "$TMPDIR/pr-review/threads.json" \
  --checks "$TMPDIR/pr-review/checks.json" --status "$TMPDIR/pr-review/status.json" \
  --reviews "$TMPDIR/pr-review/reviews.json"
```

它输出一行 JSON：

- `event`：该提交的结论。想批准、但条件不满足时，它是 COMMENT，`downgraded` 为 true。
- `reasons`：哪几条没满足。批准的条件是：head 是完整的提交号并且和 PR 现在的 head 一致；PR 打开、不是 draft；线程都已 resolve；检查没有失败（还在跑的不拦）。
- `ownUnresolved`：我方发起、还没 resolve 的线程（线程 id 和第一条评论的 id）。
- `othersUnresolved`：别人发起、还没 resolve 的线程。
- `bodyPrefix`：降级时写在总评开头的一句话。

## 4. 处理线程

- 我方发起的线程（`ownUnresolved`）：照 brief 核对改动。已经处理的，先回复一句怎么处理的（`add_reply_to_pull_request_comment`，commentId 写第一条评论的 id），再 resolve（`pull_request_review_write` method=resolve_thread，threadId 写线程 id）。没处理好的不要 resolve，写进总评。
- 别人发起的线程（`othersUnresolved`）：不回复，不 resolve。在总评里列出来，请作者处理。
- 处理完以后重新读 `threads.json`，再跑一次脚本。

## 5. 提交

1. 按脚本最后一次输出的 `event` 提交：`pull_request_review_write` method=submit_pending，event 写它。APPROVE 时 commitID 写同一个完整的提交号。
2. `downgraded` 为 true 时，总评开头写 `bodyPrefix`，再写评审本身。
3. 只用 `event` 说的结论。不要自己把 COMMENT 改回 APPROVE，也不要换别的办法批准。

## 6. 写入被拒绝时

连接中心拒绝时，原因里写着是哪条规则拒的，格式是「规则 <id>「<那句话>」」，有时还写着缺哪个能力（例如「这样调用 pull_request_review_write 要用能力 approve，授权里只有 review_comment」）。

- 交回结果里照抄这句原因：哪个工具、哪条规则、缺哪个能力。不要只写「需要用户放宽」。
- 原因写的是 plc 的 GitHub 守卫（「plc 的 GitHub 守卫拒绝了这次调用」）时，是守卫的底线检查没过：照抄它的原因，按第 5 步降成 COMMENT 提交。
- 不要换别的工具、别的参数绕过去。
