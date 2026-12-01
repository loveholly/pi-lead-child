// 消息里指向一件活的链接：PR、merge request、issue、工单（工单 #613）。只看链接的结构（主机和路径），不读自然语言。
// 收件判断把它写进状态，给模型算情境和要不要回；按交接说明决定时，它是「这条消息要动手」的证据：
// 已经匹配到能派活的一句时，要回的概率低也不跳过。这里不出现任何具体来源的名字。

export type WorkLinkKind = "pull_request" | "issue";

export interface WorkLink {
  kind: WorkLinkKind;
  // 主机加路径，到编号为止（不带协议、查询、锚点和 /files 这类子页），例如 github.com/acme/x/pull/225。
  ref: string;
}

// 链接以 http(s):// 开头，到空白或者常见的包裹符号为止（来源的富文本把链接写成 <url|文字>、[文字](url)，
// 入站转写成「文字（url）」，所以全角括号和中文标点也算结尾）。
const URL_PATTERN = /https?:\/\/[^\s<>|()\[\]"'`（）【】「」『』《》〈〉，。；：！？、]+/gi;

// 路径的形状：/owner/repo/pull/225、/owner/repo/pull-requests/7、/owner/repo/issues/12、/group/proj/-/merge_requests/3、/group/proj/-/issues/4、/browse/PROJ-123。
const PATH_SHAPES: Array<{ kind: WorkLinkKind; pattern: RegExp }> = [
  { kind: "pull_request", pattern: /^\/[^/]+\/[^/]+\/(?:pull|pull-requests)\/\d+(?=\/|$)/ },
  { kind: "pull_request", pattern: /^\/.+\/-\/merge_requests\/\d+(?=\/|$)/ },
  { kind: "issue", pattern: /^\/[^/]+\/[^/]+\/issues\/\d+(?=\/|$)/ },
  { kind: "issue", pattern: /^\/.+\/-\/issues\/\d+(?=\/|$)/ },
  { kind: "issue", pattern: /^\/browse\/[A-Z][A-Z0-9_]+-\d+(?=\/|$)/ },
];

/** 消息里指向 PR、merge request、issue 或工单的链接，按出现的顺序去重，最多 limit 个。 */
export function workLinksOf(text: string, limit = 5): WorkLink[] {
  const links: WorkLink[] = [];
  const seen = new Set<string>();
  for (const match of text.slice(0, 20_000).matchAll(URL_PATTERN)) {
    let url: URL;
    try {
      url = new URL(match[0].replace(/[.,;:!?。，；：！？]+$/, ""));
    } catch {
      continue;
    }
    const shape = PATH_SHAPES.find((candidate) => candidate.pattern.test(url.pathname));
    if (!shape) continue;
    // 只留到编号为止：同一个 PR 的 /files、/diffs 算同一个。
    const ref = `${url.host}${url.pathname.match(shape.pattern)![0]}`;
    if (seen.has(ref)) continue;
    seen.add(ref);
    links.push({ kind: shape.kind, ref });
    if (links.length >= limit) break;
  }
  return links;
}
