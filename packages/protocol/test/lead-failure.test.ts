// Lead 调模型失败时给人看的一句话，按原始错误分类。原文只放进「技术详情」。
import { describe, expect, it } from "vitest";

import {
  classifyLeadModelError, isLeadAccountFailure, isLeadRouteBlock, isLeadTransportFailure, LEAD_RESTART_INTERRUPTED_ERROR, leadModelFailureNeedsUser,
  leadModelFailureReason, leadModelRetryClass, leadModelRetryInTurn, leadOutageCause, leadTurnFailureSentence, leadTurnWaitingSentence, markUpstreamFailure,
} from "../src/index.ts";
import { DEFAULT_LEAD_NAME } from "../src/lead-profile.ts";

// 代理返回 503 auth_unavailable，里面包着上游的 403 forbidden "Request not allowed"。
// 2026-11-06 查清：这是 Anthropic 按来源地区拒绝请求（休眠中短暂唤醒时流量没有走 VPN），不是账号的问题。
const LIVE_ROUTE_BLOCK = '503: {"message":"auth_unavailable: no auth available (providers=claude, model=claude-sonnet-5-5; '
  + 'last upstream error: {\\n  \\"error\\": {\\n    \\"type\\": \\"forbidden\\",\\n    '
  + '\\"message\\": \\"Request not allowed\\"}}","type":"server_error"}';
// 代理返回 503 auth_unavailable，里面包着上游真正的认证失败（401）。
const UPSTREAM_401 = '503: {"message":"auth_unavailable: no auth available (providers=claude, model=claude-sonnet-5-5; '
  + 'last upstream error: {\\"error\\": {\\"type\\": \\"authentication_error\\", '
  + '\\"message\\": \\"invalid x-api-key\\"}}","type":"server_error"}';

describe("classifyLeadModelError", () => {
  it("distinguishes a temporary quota from a failed login and keeps overflow as the outer cause", () => {
    const limit = "429 insufficient_quota: not asked again before 11:45 UTC+0";
    expect(classifyLeadModelError(limit)).toBe("busy");
    expect(leadModelRetryInTurn(limit, 1)).toBe(false);
    expect(classifyLeadModelError("Context overflow: " + limit)).toBe("context");
    expect(classifyLeadModelError("401 invalid api key " + limit)).toBe("auth");
  });

  it("treats the proxy's 503 auth_unavailable around an upstream 401 as an auth failure", () => {
    expect(classifyLeadModelError(UPSTREAM_401)).toBe("auth");
    expect(leadModelFailureNeedsUser(classifyLeadModelError(UPSTREAM_401))).toBe(true);
    // 账号没有权限：Anthropic 的 403 permission_error。
    expect(classifyLeadModelError('403 {"type":"error","error":{"type":"permission_error","message":"no access to this model"}}'))
      .toBe("auth");
    // 没有认证字样的 503 仍然是连不上，系统会自己再试。
    expect(classifyLeadModelError("503 Service Unavailable: upstream connect error")).toBe("unavailable");
    expect(leadModelFailureReason("unavailable")).toBe(`${DEFAULT_LEAD_NAME} 的模型服务暂时连不上`);
  });

  // 发布评审（Lead 信任修复留下的一项）：代理在所有账号都在冷却、或者上游暂时 5xx 时也回 503 auth_unavailable。
  // 只凭 auth_unavailable 就判成认证失败，短暂的 5xx 会被说成「要检查账号」，系统也不再自己重试。
  // 只有里面真的带着上游的 401、403（forbidden、unauthorized）才是认证失败。403 "Request not allowed" 除外，见下面的 describe。
  it("treats a proxy auth_unavailable without an upstream 401/403 as a passing outage, not an auth failure", () => {
    expect(classifyLeadModelError("503: auth_unavailable")).toBe("unavailable");
    expect(classifyLeadModelError('503: {"message":"auth_unavailable: no auth available (providers=claude, model=claude-sonnet-5-5)"}'))
      .toBe("unavailable");
    expect(classifyLeadModelError('503: {"message":"auth_unavailable: no auth available; last upstream error: 502 Bad Gateway"}'))
      .toBe("unavailable");
    expect(classifyLeadModelError('503: {"message":"auth_unavailable: no auth available; last upstream error: 429 rate_limit_error"}'))
      .toBe("busy");
    expect(classifyLeadModelError(UPSTREAM_401)).toBe("auth");
    expect(classifyLeadModelError('503: {"message":"auth_unavailable; last upstream error: 401 Unauthorized"}')).toBe("auth");
  });

  // 2026-10-28：上下文满了，压缩写不下摘要。pi 的原文里有 503、timeout 一类的字样时也不能分成连不上：再试也一样，要先压缩。
  it("knows a full context whose compaction failed", () => {
    expect(classifyLeadModelError("Context overflow recovery failed: Summarization failed: generation hit the token cap and the summary is incomplete"))
      .toBe("context");
    expect(classifyLeadModelError("上下文压缩失败：Context overflow recovery failed: 503 upstream")).toBe("context");
    expect(leadModelFailureReason("context", "Fairy")).toBe("Fairy 的上下文满了，压缩没有成功");
    expect(leadModelFailureNeedsUser("context")).toBe(false);
    expect(leadOutageCause("context")).toBe("上下文满了，压缩没有成功");
  });

  // 2026-11-15：provider 停用了账号（违反服务条款），每次调用都回 403。这类失败是账号级的：系统自己再试只会让账号看起来在滥用。
  // isLeadAccountFailure 认它们；daemon 据此暂停所有自动的模型调用（model-hold）。
  it("knows account-level failures, with or without a status code", () => {
    const disabled = "403 This service has been disabled in this account for violation of Terms of Service.";
    for (const raw of [
      disabled,
      "This service has been disabled in this account for violation of Terms of Service.",
      "Your account has been suspended",
      '429 {"error":{"type":"insufficient_quota","message":"You exceeded your current quota, please check your plan and billing details."}}',
      "Billing hard limit has been reached",
      "quota exceeded for this account",
      '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
      "Invalid API key",
    ]) {
      expect(classifyLeadModelError(raw), raw).toBe("auth");
      expect(isLeadAccountFailure(raw), raw).toBe(true);
    }
    // 这些不是账号的问题：限流、路被拦、断网、连不上、上下文满了。
    for (const raw of [
      "429 Too Many Requests",
      '429 {"error":{"message":"Quota exceeded for quota metric requests per minute"}}',
      '403: {"type":"forbidden","message":"Request not allowed"}',
      "getaddrinfo ENOTFOUND api.example.com",
      "503 Service Unavailable",
      "Context overflow: 上下文满了，回答被截成空的",
      "the model refused the tool schema",
    ]) {
      expect(isLeadAccountFailure(raw), raw).toBe(false);
    }
  });

  it("separates rate limits, auth failures, network errors and the rest", () => {
    expect(classifyLeadModelError("429 Too Many Requests")).toBe("busy");
    expect(classifyLeadModelError('529 {"type":"overloaded_error"}')).toBe("busy");
    expect(classifyLeadModelError("401 Unauthorized")).toBe("auth");
    expect(classifyLeadModelError("Invalid API key")).toBe("auth");
    expect(classifyLeadModelError("fetch failed: ECONNREFUSED 127.0.0.1:8317")).toBe("unavailable");
    expect(classifyLeadModelError("the model refused the tool schema")).toBe("unknown");
    expect(classifyLeadModelError('404 {"error":"model not found: claude-sonnet-9"}')).toBe("config");
    expect(classifyLeadModelError("400 Unknown model: gpt-9")).toBe("config");
  });
});

describe("leadTurnFailureSentence", () => {
  it("does not ask to retry, or promise a retry, when the model account needs checking", () => {
    for (const raw of [UPSTREAM_401, "401 Unauthorized", "Lead 模型连接认证失败，请重试。"]) {
      const user = leadTurnFailureSentence(raw, { system: false })!;
      expect(user).toBe(`${DEFAULT_LEAD_NAME} 的模型账号认证失败，这条消息没有得到回答；请先检查 ${DEFAULT_LEAD_NAME} 的模型账号，再发一次。`);
      const system = leadTurnFailureSentence(raw, { system: true })!;
      expect(system).toBe(`${DEFAULT_LEAD_NAME} 的模型账号认证失败；系统没法自己恢复，请检查 ${DEFAULT_LEAD_NAME} 的模型账号。`);
    }
  });

  it("says a retry happens only where the system really retries", () => {
    const raw = "503 Service Unavailable: upstream connect error";
    expect(leadTurnFailureSentence(raw, { system: true })).toBe(`${DEFAULT_LEAD_NAME} 的模型服务暂时连不上；系统会自动再试，你不需要操作。`);
    expect(leadTurnFailureSentence(raw, { system: false }))
      .toBe(`${DEFAULT_LEAD_NAME} 的模型服务暂时连不上，这条消息没有得到回答；系统不会自动重发，你可以再发一次。`);
    expect(leadTurnFailureSentence("the model refused the tool schema", { system: false })).toBeNull();
  });
});

// 2026-10-15 19:11–20:07 和 2026-10-16 09:29：Mac 睡眠、DarkWake 时 DNS 解析不了，代理报
// "500 … lookup api.anthropic.com: no such host"。这是网络断了，不是模型的问题：网络恢复以后系统接着做。
describe("network failures", () => {
  it("are told apart from model and provider failures", () => {
    for (const raw of [
      '500 Internal Server Error: {"error":"dial tcp: lookup api.anthropic.com: no such host"}',
      "getaddrinfo ENOTFOUND api.anthropic.com",
      "getaddrinfo EAI_AGAIN api.anthropic.com",
      "connect ENETUNREACH 34.36.0.1:443",
      "connect ECONNREFUSED 34.36.0.1:443",
      "read ECONNRESET",
      "net::ERR_INTERNET_DISCONNECTED",
    ]) expect(classifyLeadModelError(raw), raw).toBe("network");
    // 本机的模型代理没开：网络是好的，是模型服务连不上。
    expect(classifyLeadModelError("fetch failed: ECONNREFUSED 127.0.0.1:8317")).toBe("unavailable");
    expect(classifyLeadModelError("503 Service Unavailable")).toBe("unavailable");
    expect(leadModelFailureNeedsUser("network")).toBe(false);
    expect(leadModelFailureReason("network")).toBe("网络不可用");
  });

  it("are said as an outage the system resumes from", () => {
    const raw = "getaddrinfo ENOTFOUND api.anthropic.com";
    expect(leadTurnFailureSentence(raw, { system: true })).toBe(`网络不可用，${DEFAULT_LEAD_NAME} 这次没能调用模型；网络恢复后系统会继续，你不需要操作。`);
    expect(leadTurnFailureSentence(raw, { system: false })).toBe("网络不可用，这条消息没有得到回答；你可以再发一次。");
  });
});

// 2026-11-06 21:43–23:00：Mac 合盖睡眠，短暂唤醒时 DNS 通了，流量却没有走 VPN。Anthropic 按来源地区拒绝请求，
// 回 403 forbidden "Request not allowed"。以前它算账号认证失败：顶栏叫人检查账号，系统逐个换模型，
// 每换一次代理就冷却一个账号，打开电脑以后还要再等约 30 分钟。这是到模型服务的路被拦了，不是账号的问题。
describe("a blocked network route (403 Request not allowed)", () => {
  it("is a network failure the system resumes from, not an account failure", () => {
    for (const raw of [LIVE_ROUTE_BLOCK, '403: {"type":"forbidden","message":"Request not allowed"}']) {
      expect(classifyLeadModelError(raw), raw).toBe("network");
      expect(isLeadRouteBlock(raw), raw).toBe(true);
    }
    expect(leadModelFailureNeedsUser(classifyLeadModelError(LIVE_ROUTE_BLOCK))).toBe(false);
    expect(leadTurnFailureSentence(LIVE_ROUTE_BLOCK, { system: true }))
      .toBe(`网络不可用，${DEFAULT_LEAD_NAME} 这次没能调用模型；网络恢复后系统会继续，你不需要操作。`);
    expect(isLeadRouteBlock(UPSTREAM_401)).toBe(false);
    expect(isLeadRouteBlock("getaddrinfo ENOTFOUND api.anthropic.com")).toBe(false);
  });

  it("counts as the model service once the daemon has checked that the route works", () => {
    const marked = markUpstreamFailure(LIVE_ROUTE_BLOCK);
    expect(classifyLeadModelError(marked)).toBe("unavailable");
    expect(isLeadRouteBlock(marked)).toBe(false);
  });
});

// 发布评审 f796c1c 的 B1：连接被拒或重置，本机网络却是通的（DNS 探测通过）：是模型服务或它的代理的问题，
// 按"模型服务连不上"走正常的降级和兜底，不当断网。本机代理在 IPv6 回环上没开，也是模型服务连不上。
describe("refused and reset connections", () => {
  it("count as the model service, not the network, when the local proxy is down on IPv6", () => {
    expect(classifyLeadModelError("connect ECONNREFUSED ::1:8317")).toBe("unavailable");
    expect(classifyLeadModelError("connect ECONNREFUSED [::1]:8317")).toBe("unavailable");
    expect(classifyLeadModelError("fetch failed: connect ECONNREFUSED localhost:8317")).toBe("unavailable");
    // fe80::1 不是回环地址。
    expect(classifyLeadModelError("connect ECONNREFUSED fe80::1:443")).toBe("network");
  });

  it("count as the model service once the daemon has checked that the network works", () => {
    const marked = markUpstreamFailure("read ECONNRESET");
    expect(classifyLeadModelError(marked)).toBe("unavailable");
    expect(markUpstreamFailure(marked)).toBe(marked);
  });
});

// 被 daemon 重启打断的一轮（2026-10-16 提醒 #83）：不是模型的问题，不叫人重发。
describe("a Lead turn interrupted by a daemon restart", () => {
  it("says the restart interrupted it, never that Lead gave no answer", () => {
    expect(leadTurnWaitingSentence(LEAD_RESTART_INTERRUPTED_ERROR, "model")).toBe(`${DEFAULT_LEAD_NAME} 正在重启，这条消息还没有得到回答。重启后会自动再答一次。`);
    expect(leadTurnFailureSentence(LEAD_RESTART_INTERRUPTED_ERROR, { system: false }))
      .toBe(`${DEFAULT_LEAD_NAME} 的回复被重启打断；已经做完的事不会重做，重启后 ${DEFAULT_LEAD_NAME} 会接着回复你。`);
    expect(leadTurnFailureSentence(LEAD_RESTART_INTERRUPTED_ERROR, { system: true }))
      .toBe(`${DEFAULT_LEAD_NAME} 的这一轮被重启打断；重启后系统会继续，你不需要操作。`);
  });
});

// 2026-10-19 审查：超时、连接断开、fetch failed 没拿到模型服务的回答，可能只是本机网络在抖。daemon 先探网络再决定换不换模型。
describe("a failure that never reached the model service", () => {
  it("is told apart from an answer the service gave", () => {
    for (const raw of ["TypeError: fetch failed", "ETIMEDOUT", "socket hang up", "request timed out", "ECONNRESET"]) {
      expect(isLeadTransportFailure(raw), raw).toBe(true);
    }
    for (const raw of ["503 Service Unavailable", '503: {"message":"auth_unavailable"}', "connect ECONNREFUSED 127.0.0.1:8317",
      "模型服务连不上（本机网络正常）：fetch failed"]) {
      expect(isLeadTransportFailure(raw), raw).toBe(false);
    }
  });
});

// 界面语言是英文时（2026-11-01）：同样的分类，英文的说法。
describe("the failure sentences in English", () => {
  it("writes the reason, the turn failure and the waiting sentence in English", () => {
    expect(leadModelFailureReason("unavailable", DEFAULT_LEAD_NAME, "en")).toBe(`The model service of ${DEFAULT_LEAD_NAME} is not available now`);
    expect(leadTurnFailureSentence("401 Unauthorized", { system: true, name: DEFAULT_LEAD_NAME, locale: "en" }))
      .toBe(`The model account of ${DEFAULT_LEAD_NAME} failed authentication. The system cannot recover by itself. Check the model account of ${DEFAULT_LEAD_NAME}.`);
    expect(leadTurnWaitingSentence(LEAD_RESTART_INTERRUPTED_ERROR, "model", DEFAULT_LEAD_NAME, "en"))
      .toBe(`${DEFAULT_LEAD_NAME} is restarting. This message has no answer yet. It gets an answer automatically after the restart.`);
  });
});

// 2026-11-16：模型两天不可用，daemon 自动调了 7,028 次。每一类失败能不能自动再试，按这张表（原文是那两天会话里出现过的）。
describe("leadModelRetryClass", () => {
  it("never retries an account-level failure, also when a proxy wraps it in a 503", () => {
    for (const raw of [
      '403: {"code":403,"message":"This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.","status":"PERMISSION_DENIED"}',
      '503: {"message":"auth_unavailable: no auth available (providers=example, model=model-a; last upstream error: { \\"error\\": { \\"code\\": 403, \\"message\\": \\"This service has been disabled in this account for violation of Terms of Service.\\" } })","type":"server_error"}',
      "401 Unauthorized: invalid x-api-key",
    ]) {
      expect(leadModelRetryClass(raw), raw).toBe("account");
      expect(leadModelRetryInTurn(raw, 1), raw).toBe(false);
    }
  });

  it("never retries the same request when the request itself is wrong", () => {
    for (const raw of [
      '400: {"message":"unknown provider for model model-a(high)","type":"invalid_request_error","code":"model_not_found","param":"model"}',
      '400: {"error":{"message":"The requested model is not supported.","code":"model_not_supported"}}',
      "Provider finish_reason: content_filter",
      "Context overflow: 上下文满了，回答被截成空的",
    ]) {
      expect(leadModelRetryClass(raw), raw).toBe("request");
      expect(leadModelRetryInTurn(raw, 1), raw).toBe(false);
    }
  });

  it("waits when the provider says when to come back", () => {
    for (const raw of [
      '429: {"code":"model_cooldown","last_upstream_error":"rate_limit_error: This request would exceed your account\'s rate limit. Please try again later."}',
      '429: {"code":429,"message":"Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h59m8s.","status":"RESOURCE_EXHAUSTED"}',
      "529 overloaded",
    ]) expect(leadModelRetryClass(raw), raw).toBe("wait");
  });

  it("retries a transient failure twice in the turn, and an unknown one once", () => {
    for (const raw of [
      "Connection error.: connect ECONNREFUSED 127.0.0.1:8317",
      '504: {"message":"Post \\"https://models.example.com/v1/stream\\": dial tcp 192.0.2.4:443: i/o timeout"}',
      "Request timed out.",
      "getaddrinfo ENOTFOUND api.example.com",
    ]) {
      expect(leadModelRetryClass(raw), raw).toBe("transient");
      expect(leadModelRetryInTurn(raw, 1), raw).toBe(true);
      expect(leadModelRetryInTurn(raw, 2), raw).toBe(true);
      expect(leadModelRetryInTurn(raw, 3), raw).toBe(false);
    }
    const unknown = "the model refused the tool schema";
    expect(leadModelRetryClass(unknown)).toBe("unknown");
    expect(leadModelRetryInTurn(unknown, 1)).toBe(true);
    expect(leadModelRetryInTurn(unknown, 2)).toBe(false);
  });
});
