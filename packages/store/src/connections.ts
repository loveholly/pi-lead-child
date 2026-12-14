// 连接的 DAO（v42，表在 schema.ts 的 CONNECTIONS_SCHEMA）。
// 这里只存取行，不懂 OAuth，也不碰明文令牌：secret_cipher 是 packages/connections 加密好的密文。
// 状态（status）变了时，同一个事务里往事件日志写一条 connection.status_changed（2026-10-19）：
// 以前只写 connection_events，用户授权完成以后，在等授权的 Lead 收不到任何事件（工单 #98）。
import { CONNECTION_STATUS_CHANGED_KIND, connectionIssuerGroupKey } from "@pi-lead-child/protocol";
import type { Db } from "./db.js";
import { appendEventGuarded } from "./events.js";

export type ConnectionTokenSource = "oauth" | "gh_cli" | "device" | "pat";
export type ConnectionStatus = "connected" | "degraded" | "needs_reauth" | "disconnected";
export type ConnectionFailureKind =
  | "transient" | "invalid_grant" | "invalid_client" | "insufficient_scope" | "unavailable";
export type ConnectionRole = "lead" | "executor" | "reviewer";
export type ConnectionWritePolicy = "confirm" | "direct";

export interface ConnectionRow {
  id: number;
  provider: string;
  label: string;
  server_url: string;
  token_source: ConnectionTokenSource;
  status: ConnectionStatus;
  issuer: string | null;
  token_endpoint: string | null;
  revocation_endpoint: string | null;
  client_id: string | null;
  account_label: string | null;
  scopes: string | null;
  access_expires_at: string | null;
  grant_expires_at: string | null;
  last_refresh_at: string | null;
  last_used_at: string | null;
  last_ok_at: string | null;
  failure_kind: ConnectionFailureKind | null;
  failure_detail: string | null;
  failure_count: number;
  next_attempt_at: string | null;
  lease_owner: string | null;
  lease_until: string | null;
  roles: string;
  write_policy: ConnectionWritePolicy;
  tools_json: string | null;
  tools_fetched_at: string | null;
  secret_cipher: Buffer | null;
  secret_version: number;
  connected_at: string | null;
  created_at: string;
  updated_at: string;
  // 本地 MCP 的启动参数（v63，protocol 的 LocalMcpLaunch 的 JSON）。远程连接为 null。
  launch_json: string | null;
}

export interface NewConnection {
  provider: string;
  label: string;
  serverUrl: string;
  tokenSource: ConnectionTokenSource;
  roles?: ConnectionRole[];
  writePolicy?: ConnectionWritePolicy;
  // 本地 MCP 的启动参数（JSON）。建的时候写，之后不改：它和 server_url 一起固定了包和版本。
  launchJson?: string | null;
}

// 可以用 updateConnection 改的列。密文和版本号只能用 saveConnectionSecret 改（带版本比较），
// 租约只能用 takeConnectionLease / releaseConnectionLease 改。
// 权限设置（roles、write_policy）只能用 setConnectionSettings 改：它同时写封印和改动记录（2026-10-19 审查）。
export type ConnectionPatch = Partial<Pick<ConnectionRow,
  | "label" | "token_source" | "status" | "issuer" | "token_endpoint" | "revocation_endpoint" | "client_id"
  | "account_label" | "scopes" | "access_expires_at" | "grant_expires_at" | "last_refresh_at" | "last_used_at"
  | "last_ok_at" | "failure_kind" | "failure_detail" | "failure_count" | "next_attempt_at"
  | "tools_json" | "tools_fetched_at" | "connected_at"
>>;

const PATCH_COLUMNS = new Set<keyof ConnectionPatch>([
  "label", "token_source", "status", "issuer", "token_endpoint", "revocation_endpoint", "client_id",
  "account_label", "scopes", "access_expires_at", "grant_expires_at", "last_refresh_at", "last_used_at",
  "last_ok_at", "failure_kind", "failure_detail", "failure_count", "next_attempt_at",
  "tools_json", "tools_fetched_at", "connected_at",
]);

const DEFAULT_ROLES: ConnectionRole[] = ["lead", "executor", "reviewer"];

// 建一行。建的时候的权限设置记一条 created 审计记录。新行还没有封印：daemon 第一次核对时按
// stricter(账本里的设置, 缺省设置) 补上封印（packages/connections 的 hub）。
export function insertConnection(db: Db, input: NewConnection, now = new Date().toISOString()): ConnectionRow {
  const roles = input.roles ?? DEFAULT_ROLES;
  const writePolicy = input.writePolicy ?? "confirm";
  const id = db.transaction(() => {
    const inserted = Number(db.prepare(
      `INSERT INTO connections (provider, label, server_url, token_source, status, roles, write_policy, created_at, updated_at, launch_json)
       VALUES (?, ?, ?, ?, 'disconnected', ?, ?, ?, ?, ?)`,
    ).run(
      input.provider, input.label, input.serverUrl, input.tokenSource,
      JSON.stringify(roles), writePolicy, now, now, input.launchJson ?? null,
    ).lastInsertRowid);
    addConnectionEvent(db, inserted, CONNECTION_CREATED_EVENT, JSON.stringify({ roles, writePolicy }), now);
    return inserted;
  })();
  return getConnection(db, id)!;
}

export function getConnection(db: Db, id: number): ConnectionRow | null {
  return (db.prepare("SELECT * FROM connections WHERE id = ?").get(id) as ConnectionRow | undefined) ?? null;
}

export function getConnectionByServer(db: Db, serverUrl: string): ConnectionRow | null {
  return (db.prepare("SELECT * FROM connections WHERE server_url = ?").get(serverUrl) as ConnectionRow | undefined) ?? null;
}

export function listConnections(db: Db): ConnectionRow[] {
  return db.prepare("SELECT * FROM connections ORDER BY id").all() as ConnectionRow[];
}

export function updateConnection(db: Db, id: number, patch: ConnectionPatch, now = new Date().toISOString()): void {
  const entries = Object.entries(patch).filter(([key]) => PATCH_COLUMNS.has(key as keyof ConnectionPatch));
  if (entries.length !== Object.keys(patch).length) throw new Error("connection patch has a column that cannot be patched");
  if (!entries.length) return;
  const sets = entries.map(([key]) => `${key} = ?`).join(", ");
  db.transaction(() => {
    const before = patch.status === undefined ? null : getConnection(db, id);
    db.prepare(`UPDATE connections SET ${sets}, updated_at = ? WHERE id = ?`)
      .run(...entries.map(([, value]) => value ?? null), now, id);
    if (before && patch.status !== undefined && patch.status !== before.status) {
      recordConnectionStatusChanged(db, getConnection(db, id)!, before.status, now);
    }
  })();
}

/** 连接对外的 key（设置页、Lead 的连接工具、ConnectionConnect 卡用的那个）。和 packages/connections 的 hub 同一个规则。 */
export function connectionKeyOf(row: Pick<ConnectionRow, "id" | "provider">): string {
  return row.provider === "custom" ? `custom-${row.id}` : row.provider;
}

const STATUS_LABELS: Record<ConnectionStatus, string> = {
  connected: "已连接",
  degraded: "暂时连不上（daemon 在自动重试）",
  needs_reauth: "授权失效，要用户重新授权",
  disconnected: "已断开",
};

// 级别是 record：连接的状态变化本身只记日志；有人在等这个连接时，等待了结的那一条叫醒 Lead（lead-waits.ts）。
// 用 guarded（2026-10-19 审查）：事件本身出错（例如 key 写不成对象键）时改记一条 system.event_rejected，
// 连接状态的写入照常提交，不跟着回滚。
function recordConnectionStatusChanged(db: Db, row: ConnectionRow, from: ConnectionStatus | null, at: string): void {
  const key = connectionKeyOf(row);
  // 合并（工单 #658）：合并进来的旧 key 上的等待也算这个连接的（protocol 的 leadWaitKeysOf 读 aliasKeys）；
  // 被合并的那一行的状态变化写明合并进了哪一行，不说「已断开」。
  const aliasKeys = row.provider === "custom" ? connectionsMergedInto(db, row.id).map((id) => `custom-${id}`) : [];
  // 同一个授权服务器的一组（工单 #658）：这一行离开 needs_reauth、组里已经没有别的行还是 needs_reauth 时，
  // 挂在这一组上的等待了结。只恢复一个时不了结。
  if (row.issuer && from === "needs_reauth" && row.status !== "needs_reauth" && !connectionIssuerStillBroken(db, row.issuer, row.id)) {
    aliasKeys.push(connectionIssuerGroupKey(row.issuer));
  }
  const into = row.provider === "custom" ? connectionMergedInto(db, row.id) : null;
  appendEventGuarded(db, () => ({
    source: "system",
    kind: CONNECTION_STATUS_CHANGED_KIND,
    entityKey: `connection:${key}`,
    occurredAt: at,
    level: "record",
    payload: {
      connectionId: row.id,
      key,
      label: row.label,
      from,
      to: row.status,
      tokenSource: row.token_source,
      ...(aliasKeys.length ? { aliasKeys } : {}),
      ...(into !== null ? { mergedInto: `custom-${into}` } : {}),
      summary: into !== null
        ? `${row.label}（${key}）和 custom-${into} 是同一个服务器，已合并到 custom-${into}，以后用 custom-${into}`
        : `${row.label}（${key}）${STATUS_LABELS[row.status] ?? row.status}`
          + (row.status === "connected" ? `，方式 ${row.token_source}` : "")
          + (row.failure_detail && row.status !== "connected" ? `：${row.failure_detail.slice(0, 160)}` : ""),
    },
  }));
}

/** 同一个授权服务器下，除了这一行，还有没有授权失效的连接（工单 #658）。 */
export function connectionIssuerStillBroken(db: Db, issuer: string, exceptId: number): boolean {
  return listConnectionsOfIssuer(db, issuer).some((row) => row.id !== exceptId && row.status === "needs_reauth");
}

/** 同一个授权服务器下还在用的连接（没有断开、没有合并掉），按 id 排。issuer 末尾的斜杠不算区别。 */
export function listConnectionsOfIssuer(db: Db, issuer: string): ConnectionRow[] {
  const group = connectionIssuerGroupKey(issuer);
  return (db.prepare("SELECT * FROM connections WHERE issuer IS NOT NULL AND status <> 'disconnected' ORDER BY id").all() as ConnectionRow[])
    .filter((row) => connectionIssuerGroupKey(row.issuer!) === group);
}

// 写密文。只在版本号还是调用方读到的那个时才写，写完版本号加一。返回是否写成。
// 续期拿到新令牌后用它：如果别处已经换过令牌（版本变了），这里不覆盖。
export function saveConnectionSecret(
  db: Db, id: number, cipher: Buffer | null, expectedVersion: number, now = new Date().toISOString(),
): boolean {
  return db.prepare(
    `UPDATE connections SET secret_cipher = ?, secret_version = secret_version + 1, updated_at = ?
     WHERE id = ? AND secret_version = ?`,
  ).run(cipher, now, id, expectedVersion).changes === 1;
}

// 续期租约：没有租约、租约过期、或者租约本来就是自己的时，拿到租约。跨进程也成立，因为这是一条 UPDATE。
export function takeConnectionLease(db: Db, id: number, owner: string, untilIso: string, nowIso: string): boolean {
  return db.prepare(
    `UPDATE connections SET lease_owner = ?, lease_until = ?
     WHERE id = ? AND (lease_until IS NULL OR lease_until < ? OR lease_owner = ?)`,
  ).run(owner, untilIso, id, nowIso, owner).changes === 1;
}

export function releaseConnectionLease(db: Db, id: number, owner: string): void {
  db.prepare("UPDATE connections SET lease_owner = NULL, lease_until = NULL WHERE id = ? AND lease_owner = ?").run(id, owner);
}

export interface ConnectionEventRow {
  id: number;
  connection_id: number;
  kind: string;
  detail: string | null;
  at: string;
}

// 自定义连接的请求和撤回（2026-11-02，.scratch/lead-self-install）：Lead 或用户加了一个要授权的远程 MCP，行先建好、状态是
// disconnected，记一条 requested，设置页和连接卡找得到它；没连上就撤回时记 removed，列表里不再显示。
export const CONNECTION_REQUESTED_EVENT = "requested";
export const CONNECTION_REMOVED_EVENT = "removed";
// 同一个服务器的重复行合并进另一行（工单 #658）：detail 是 {"into": 保留的那一行的 id}。行不删，旧 key 解析到保留的那一行。
export const CONNECTION_MERGED_EVENT = "merged";

const LIFECYCLE_KINDS = "('requested', 'connected', 'disconnected', 'removed', 'merged')";

function lastLifecycleEvent(db: Db, connectionId: number): { kind: string; detail: string | null } | undefined {
  return db.prepare(
    `SELECT kind, detail FROM connection_events WHERE connection_id = ? AND kind IN ${LIFECYCLE_KINDS} ORDER BY id DESC LIMIT 1`,
  ).get(connectionId) as { kind: string; detail: string | null } | undefined;
}

/** 这一行是不是请求过、还没连上也没撤回（最近一条 requested、connected、disconnected、removed、merged 是 requested）。 */
export function connectionRequestPending(db: Db, connectionId: number): boolean {
  return lastLifecycleEvent(db, connectionId)?.kind === CONNECTION_REQUESTED_EVENT;
}

/** 这一行合并进了哪一行（最近的生命周期事件是 merged）。没合并时返回 null。 */
export function connectionMergedInto(db: Db, connectionId: number): number | null {
  const event = lastLifecycleEvent(db, connectionId);
  if (event?.kind !== CONNECTION_MERGED_EVENT || !event.detail) return null;
  try {
    const into = (JSON.parse(event.detail) as { into?: unknown }).into;
    return typeof into === "number" && Number.isInteger(into) && into > 0 && into !== connectionId ? into : null;
  } catch {
    return null;
  }
}

/** 合并进这一行的那些行的 id（直接合并进来的，和再往前合并进它们的）。 */
export function connectionsMergedInto(db: Db, survivorId: number): number[] {
  const rows = db.prepare(
    `SELECT DISTINCT connection_id AS id FROM connection_events WHERE kind = ? ORDER BY connection_id`,
  ).all(CONNECTION_MERGED_EVENT) as { id: number }[];
  const found: number[] = [];
  for (const { id } of rows) {
    let target = connectionMergedInto(db, id);
    for (let hops = 0; target !== null && target !== survivorId && hops < 8; hops += 1) target = connectionMergedInto(db, target);
    if (target === survivorId) found.push(id);
  }
  return found;
}

export function addConnectionEvent(db: Db, connectionId: number, kind: string, detail?: string | null, at = new Date().toISOString()): void {
  db.prepare("INSERT INTO connection_events (connection_id, kind, detail, at) VALUES (?, ?, ?, ?)")
    .run(connectionId, kind, detail ?? null, at);
}

// ——— 权限设置（roles、write_policy）的封印 ———
// 封印是 daemon 用保险库加密的 { roles, writePolicy, version }（packages/connections 的 hub），存在 kv 里。
// 没有保险库的密钥就做不出有效的封印，所以直接改库改不了封印。
// 清单（manifest）也是保险库加密的：{ v, rows: { 连接 id: 版本 } }。每次写封印，这一行的版本和清单的 v 都加一，
// 封印的 AAD 绑定连接 id 和版本：旧封印复制回来解不开，清单里记着封过的行，封印被删掉也看得出来。
// connection_events 里的 created、settings_changed、settings_restored 只是审计记录，核对时不采信（2026-10-19 审查：
// 它和封印一样能被直接改库伪造）。

export const CONNECTION_CREATED_EVENT = "created";
export const CONNECTION_SETTINGS_CHANGED_EVENT = "settings_changed";
export const CONNECTION_SETTINGS_RESTORED_EVENT = "settings_restored";

const sealKey = (connectionId: number) => `connection.settings_seal:${connectionId}`;
const MANIFEST_KEY = "connection.settings_manifest";

function readKv(db: Db, key: string): Buffer | null {
  const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
  return row ? Buffer.from(row.value, "base64") : null;
}

function writeKv(db: Db, key: string, value: Buffer, now: string): void {
  db.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value.toString("base64"), now);
}

export function getConnectionSettingsSeal(db: Db, connectionId: number): Buffer | null {
  return readKv(db, sealKey(connectionId));
}

export function getConnectionSettingsManifest(db: Db): Buffer | null {
  return readKv(db, MANIFEST_KEY);
}

/** 只写一行的封印（测试用它模拟篡改）。正常写封印用 sealConnectionSettings，它和清单一起写。 */
export function saveConnectionSettingsSeal(db: Db, connectionId: number, seal: Buffer, now = new Date().toISOString()): void {
  writeKv(db, sealKey(connectionId), seal, now);
}

/** 只写清单（还没有任何连接时，hub 先建一份空清单）。 */
export function setConnectionSettingsManifest(db: Db, manifest: Buffer, now = new Date().toISOString()): void {
  writeKv(db, MANIFEST_KEY, manifest, now);
}

/** 写一行的封印和新的清单，同一个事务。设置本身没变时用它（例如给 hub 刚建的行封上）。 */
export function sealConnectionSettings(
  db: Db, connectionId: number, seal: Buffer, manifest: Buffer, now = new Date().toISOString(),
): void {
  db.transaction(() => {
    writeKv(db, sealKey(connectionId), seal, now);
    writeKv(db, MANIFEST_KEY, manifest, now);
  })();
}

export interface ConnectionSettingsWrite {
  roles: ConnectionRole[];
  writePolicy: ConnectionWritePolicy;
  // 新设置的封印和新的清单。调用方用保险库做好。
  seal: Buffer;
  manifest: Buffer;
  // 记哪一种改动：settings_changed（经设置页）或 settings_restored（核对后恢复成更严的值）。
  event: typeof CONNECTION_SETTINGS_CHANGED_EVENT | typeof CONNECTION_SETTINGS_RESTORED_EVENT;
  // 改动记录的 detail（JSON）。settings_changed 时是请求里改了的那几项。
  detail: string;
}

/** 改一行的权限设置。设置、封印、清单和改动记录在同一个事务里写。 */
export function setConnectionSettings(db: Db, connectionId: number, input: ConnectionSettingsWrite, now = new Date().toISOString()): void {
  db.transaction(() => {
    db.prepare("UPDATE connections SET roles = ?, write_policy = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(input.roles), input.writePolicy, now, connectionId);
    writeKv(db, sealKey(connectionId), input.seal, now);
    writeKv(db, MANIFEST_KEY, input.manifest, now);
    addConnectionEvent(db, connectionId, input.event, input.detail, now);
  })();
}

export function listConnectionEvents(db: Db, connectionId: number, limit = 50): ConnectionEventRow[] {
  return db.prepare("SELECT * FROM connection_events WHERE connection_id = ? ORDER BY id DESC LIMIT ?")
    .all(connectionId, limit) as ConnectionEventRow[];
}

// 某个事件在某个时间之后有没有记过（例如同一次授权的到期提醒只发一次）。
export function hasConnectionEventSince(db: Db, connectionId: number, kind: string, detail: string | null, sinceIso: string): boolean {
  return Boolean(db.prepare(
    `SELECT 1 FROM connection_events
     WHERE connection_id = ? AND kind = ? AND detail IS ? AND at >= ? LIMIT 1`,
  ).get(connectionId, kind, detail, sinceIso));
}

export interface OAuthClientRow {
  issuer: string;
  redirect_uri: string;
  client_id: string;
  method: "dcr" | "cimd";
  secret_cipher: Buffer | null;
  registered_at: string;
  // The scope string sent at registration. NULL: unknown (registered before v67) or registered without a scope.
  scope: string | null;
}

function scopeSet(scope: string | null): Set<string> {
  return new Set((scope ?? "").split(/\s+/).filter(Boolean));
}

// The newest client for this issuer and redirect URI that was registered with every scope in `scope`.
// An authorization server rejects a client that asks for a scope it did not register, so a client registered
// for one MCP server's scopes cannot serve another server under the same issuer that asks for other scopes.
// A row with an unknown scope (NULL) only serves a request without scopes.
export function getOAuthClient(db: Db, issuer: string, redirectUri: string, scope: string | null): OAuthClientRow | null {
  const wanted = scopeSet(scope);
  const rows = db.prepare("SELECT * FROM oauth_clients WHERE issuer = ? AND redirect_uri = ? ORDER BY registered_at DESC, rowid DESC")
    .all(issuer, redirectUri) as OAuthClientRow[];
  return rows.find((row) => {
    if (!wanted.size) return true;
    const registered = scopeSet(row.scope);
    return [...wanted].every((entry) => registered.has(entry));
  }) ?? null;
}

// Adds a client. Clients registered earlier stay: connections that use them still need their secrets to refresh.
export function saveOAuthClient(db: Db, row: OAuthClientRow): void {
  db.prepare(
    `INSERT INTO oauth_clients (issuer, redirect_uri, client_id, method, secret_cipher, registered_at, scope)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (issuer, redirect_uri, client_id) DO UPDATE SET
       method = excluded.method, secret_cipher = excluded.secret_cipher,
       registered_at = excluded.registered_at, scope = excluded.scope`,
  ).run(row.issuer, row.redirect_uri, row.client_id, row.method, row.secret_cipher, row.registered_at, row.scope);
}

export function findOAuthClient(db: Db, issuer: string, clientId: string): OAuthClientRow | null {
  return (db.prepare("SELECT * FROM oauth_clients WHERE issuer = ? AND client_id = ? ORDER BY registered_at DESC LIMIT 1")
    .get(issuer, clientId) as OAuthClientRow | undefined) ?? null;
}

export function deleteOAuthClientsOf(db: Db, issuer: string): void {
  db.prepare("DELETE FROM oauth_clients WHERE issuer = ?").run(issuer);
}

export function deleteOAuthClient(db: Db, issuer: string, redirectUri: string): void {
  db.prepare("DELETE FROM oauth_clients WHERE issuer = ? AND redirect_uri = ?").run(issuer, redirectUri);
}

export function connectionRoles(row: Pick<ConnectionRow, "roles">): ConnectionRole[] {
  try {
    const parsed = JSON.parse(row.roles) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((role): role is ConnectionRole => role === "lead" || role === "executor" || role === "reviewer");
  } catch {
    return [];
  }
}
