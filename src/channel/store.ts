/**
 * R1-W3-4（ISOLATED）：合成 Store —— receive ledger 与 Ticket 账本的 SQLite 持久化。
 *
 * 只落最小事实：事件 key、payload 摘要、接收记录、Ticket/owner 引用。
 * 不是产品 Store，也不冒充 durable Outbox；用于隔离宿主上验证"重启后去重与 owner 仍在"。
 */
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { AudienceV1, ExecutionRefV1 } from '../contract/schema-v1.ts'
import type { ReceiveRecord, ReceiveStore } from '../router/accept.ts'

export interface ChannelTicketRecord {
  ticket_id: string
  assignment_id: string
  owner_epoch: number
  event_key: string
  audience: AudienceV1
  created_at_ms: number
}

function digest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 合成 SQLite Store：receive 幂等表与 Ticket/owner 表；跨重启保持。 */
export class SqliteChannelStore implements ReceiveStore {
  readonly #db: DatabaseSync

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true })
    this.#db = new DatabaseSync(path)
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS r1_receive (
        event_key TEXT PRIMARY KEY,
        receive_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS r1_ticket (
        event_key TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL UNIQUE,
        assignment_id TEXT NOT NULL,
        owner_epoch INTEGER NOT NULL,
        audience_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS r1_owner (
        ticket_id TEXT PRIMARY KEY,
        assignment_id TEXT NOT NULL,
        owner_epoch INTEGER NOT NULL,
        terminal INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS r1_outbox (
        intent_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        may_have_submitted INTEGER NOT NULL
      );
    `)
    this.#ensureColumn('r1_ticket', 'terminal', 'INTEGER NOT NULL DEFAULT 0')
    this.#reconcile()
  }

  /** 启动恢复：旧 ticket 回填 owner；残留 sending 一律收敛为 unknown（可能已提交）。 */
  #reconcile(): void {
    this.#db.exec(`
      INSERT INTO r1_owner (ticket_id, assignment_id, owner_epoch, terminal)
      SELECT ticket_id, assignment_id, owner_epoch, COALESCE(terminal, 0) FROM r1_ticket
      WHERE ticket_id NOT IN (SELECT ticket_id FROM r1_owner);
      UPDATE r1_outbox SET state = 'unknown', may_have_submitted = 1 WHERE state = 'sending';
    `)
  }

  #ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.#db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    if (!columns.some(entry => entry.name === column)) {
      this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
    }
  }

  load(eventKey: string): ReceiveRecord | undefined {
    const row = this.#db.prepare('SELECT receive_json FROM r1_receive WHERE event_key = ?').get(eventKey as SQLInputValue) as
      | { receive_json: string }
      | undefined
    return row === undefined ? undefined : JSON.parse(row.receive_json) as ReceiveRecord
  }

  save(record: ReceiveRecord): void {
    this.#db.prepare('INSERT INTO r1_receive (event_key, receive_json) VALUES (?, ?) ON CONFLICT(event_key) DO NOTHING')
      .run(record.event_key as SQLInputValue, JSON.stringify(record) as SQLInputValue)
  }

  /** 同一 event_key 至多一张 Ticket；重复调用返回既有 owner 引用。 */
  createTicket(input: { event_key: string; audience: AudienceV1 }): { execution: ExecutionRefV1 } | null {
    const ticketId = `tkt-${digest(`ticket:${input.event_key}`).slice(0, 16)}`
    const assignmentId = `asg-${digest(`owner:${input.event_key}`).slice(0, 16)}`
    this.#db.prepare(`INSERT INTO r1_ticket (event_key, ticket_id, assignment_id, owner_epoch, audience_json, created_at_ms)
      VALUES (?, ?, ?, 1, ?, ?) ON CONFLICT(event_key) DO NOTHING`)
      .run(input.event_key as SQLInputValue, ticketId as SQLInputValue, assignmentId as SQLInputValue,
        JSON.stringify(input.audience) as SQLInputValue, Date.now() as SQLInputValue)
    const row = this.#db.prepare('SELECT ticket_id, assignment_id, owner_epoch FROM r1_ticket WHERE event_key = ?')
      .get(input.event_key as SQLInputValue) as { ticket_id: string; assignment_id: string; owner_epoch: number } | undefined
    if (row === undefined) return null
    this.#db.prepare('INSERT INTO r1_owner (ticket_id, assignment_id, owner_epoch, terminal) VALUES (?, ?, ?, 0) ON CONFLICT(ticket_id) DO NOTHING')
      .run(row.ticket_id as SQLInputValue, row.assignment_id as SQLInputValue, row.owner_epoch as SQLInputValue)
    return { execution: { ticket_id: row.ticket_id, assignment_id: row.assignment_id, owner_epoch: row.owner_epoch } }
  }

  /** 唯一 owner 围栏的持久面：ticket 行即当前 owner，terminal 不可复活。 */
  ownerOf(ticketId: string): { assignment_id: string; owner_epoch: number; terminal: boolean } | undefined {
    const row = this.#db.prepare('SELECT assignment_id, owner_epoch, terminal FROM r1_owner WHERE ticket_id = ?')
      .get(ticketId as SQLInputValue) as { assignment_id: string; owner_epoch: number; terminal: number } | undefined
    return row === undefined ? undefined : { assignment_id: row.assignment_id, owner_epoch: row.owner_epoch, terminal: row.terminal === 1 }
  }

  markTerminal(ticketId: string, assignmentId: string, epoch: number): void {
    this.#db.prepare('UPDATE r1_owner SET terminal = 1 WHERE ticket_id = ? AND assignment_id = ? AND owner_epoch = ?')
      .run(ticketId as SQLInputValue, assignmentId as SQLInputValue, epoch as SQLInputValue)
    this.#db.prepare('UPDATE r1_ticket SET terminal = 1 WHERE ticket_id = ?')
      .run(ticketId as SQLInputValue)
  }

  outboxGet(intentId: string): { state: string; attempts: number; may_have_submitted: boolean } | undefined {
    const row = this.#db.prepare('SELECT state, attempts, may_have_submitted FROM r1_outbox WHERE intent_id = ?')
      .get(intentId as SQLInputValue) as { state: string; attempts: number; may_have_submitted: number } | undefined
    return row === undefined ? undefined : { state: row.state, attempts: row.attempts, may_have_submitted: row.may_have_submitted === 1 }
  }

  outboxPut(intentId: string, state: string, attempts: number, mayHaveSubmitted: boolean): void {
    this.#db.prepare(`INSERT INTO r1_outbox (intent_id, state, attempts, may_have_submitted) VALUES (?, ?, ?, ?)
      ON CONFLICT(intent_id) DO UPDATE SET state = excluded.state, attempts = excluded.attempts,
        may_have_submitted = excluded.may_have_submitted`)
      .run(intentId as SQLInputValue, state as SQLInputValue, attempts as SQLInputValue, (mayHaveSubmitted ? 1 : 0) as SQLInputValue)
  }

  tickets(): ChannelTicketRecord[] {
    const rows = this.#db.prepare('SELECT * FROM r1_ticket ORDER BY created_at_ms, ticket_id').all() as Array<{
      event_key: string; ticket_id: string; assignment_id: string; owner_epoch: number; audience_json: string; created_at_ms: number
    }>
    return rows.map(row => ({
      event_key: row.event_key,
      ticket_id: row.ticket_id,
      assignment_id: row.assignment_id,
      owner_epoch: row.owner_epoch,
      audience: JSON.parse(row.audience_json) as AudienceV1,
      created_at_ms: row.created_at_ms,
    }))
  }

  close(): void {
    this.#db.close()
  }
}

export function channelDbPath(stateDir: string): string {
  return join(stateDir, 'channel.sqlite')
}
