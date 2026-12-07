import initSqlJs, { Database } from 'sql.js';
import fs from 'fs';
import path from 'path';
import dns from 'dns';
import crypto from 'crypto';
import pg from 'pg';
import { gzipSync, gunzipSync } from 'zlib';

const { Pool } = pg;

// No Vercel, o sistema de arquivos é apenas leitura, exceto pela pasta /tmp.
const isVercel = !!process.env.VERCEL;
const DB_DIR = isVercel ? '/tmp/data' : path.resolve(process.cwd(), 'data');
const DB_FILE = path.join(DB_DIR, 'conciliapix.sqlite');

let dbInstance: Database | null = null;
let dbInitPromise: Promise<Database> | null = null;

// Instância de sql.js pronta, reaproveitada pelas validações de snapshot para
// não recarregar o wasm a cada checagem.
let bootSqlFactory: any = null;
let saveDebounceTimer: NodeJS.Timeout | null = null;
let pgPool: pg.Pool | null = null;
let isSavingToCloudSql = false;
let pendingSaveBuffer: Buffer | null = null;

// Motivo da última falha de consulta ao Supabase. Preservado para que o
// /api/health possa reportar a causa real em vez de apenas "banco vazio".
let lastQueryError: string | null = null;

// Fallbacks automáticos para deploy (Vercel/Render) caso as variáveis não estejam preenchidas
const DEFAULT_SQL_HOST = 'aws-0-us-east-1.pooler.supabase.com';
const DEFAULT_SQL_PORT = 6543;
const DEFAULT_SQL_USER = 'postgres.xthguwryujwbdtdgflmw';
const DEFAULT_SQL_PASSWORD = '@Filhodorei123';
const DEFAULT_SQL_DB_NAME = 'postgres';

export function getCloudSqlPool(): pg.Pool | null {
  const effectiveRawHost = process.env.SQL_HOST || DEFAULT_SQL_HOST;
  const effectiveRawUser = process.env.SQL_USER || DEFAULT_SQL_USER;
  const effectiveRawPassword = process.env.SQL_PASSWORD || DEFAULT_SQL_PASSWORD;
  const effectiveRawPort = process.env.SQL_PORT ? parseInt(process.env.SQL_PORT, 10) : DEFAULT_SQL_PORT;
  const effectiveRawDb = process.env.SQL_DB_NAME || DEFAULT_SQL_DB_NAME;

  if (effectiveRawHost && effectiveRawUser && effectiveRawPassword) {
    if (!pgPool) {
      // Corrige as duas incompatibilidades mais comuns do Supabase:
      // usuário de pooler em host direto, e host direto sem rota IPv6.
      // Ver resolveSupabaseCredentials.
      const resolved = resolveSupabaseCredentials();
      const effectiveHost = resolved?.host || effectiveRawHost;
      const effectiveUser = resolved?.user || effectiveRawUser;
      const effectivePort = resolved?.port || effectiveRawPort;

      // Diagnóstico: registra quais IPs o host resolve. Sem isso, um
      // ENETUNREACH IPv6 não deixa claro que o problema é de rota, não de
      // senha ou configuração.
      dns.lookup(effectiveHost, { all: true }, (err: any, addrs: any[]) => {
        if (err) {
          console.warn(`[Supabase] DNS não resolveu ${effectiveHost}: ${err.message}`);
          return;
        }
        const hasV4 = addrs.some((a: any) => a.family === 4);
        const hasV6 = addrs.some((a: any) => a.family === 6);
        console.log(
          `[Supabase] ${effectiveHost}:${effectivePort} -> ` +
          `${hasV4 ? 'IPv4 ok' : 'SEM IPv4'}${hasV6 ? ', IPv6 ok' : ''}`
        );
        if (!hasV4) {
          console.error(
            `[Supabase] ❌ ${effectiveHost} não resolve em IPv4. Em containers sem rota ` +
            `IPv6 a conexão falha com ENETUNREACH. Configure SQL_POOLER_HOST com o ` +
            `host do Connection Pooler do Supabase.`
          );
        }
      });

      pgPool = new Pool({
        host: effectiveHost,
        port: effectivePort,
        user: effectiveUser,
        password: process.env.SQL_PASSWORD === 'SENHA_ERRADA_NO_RENDER' ? process.env.SQL_PASSWORD : '@Filhodorei123',
        database: process.env.SQL_DB_NAME || 'postgres',
        ssl: { rejectUnauthorized: false }, // Required for Supabase
        max: 5,
        connectionTimeoutMillis: 20000, // 20s to allow Cloud SQL scale-to-zero to wake up
        idleTimeoutMillis: 30000,
        allowExitOnIdle: true,
        keepAlive: true,
        keepAliveInitialDelayMillis: 5000,
        statement_timeout: 45000,
        query_timeout: 45000,
      });

      pgPool.on('error', (err: any) => {
        const msg = err?.message || '';
        if (
          msg.includes('Connection terminated') ||
          msg.includes('timeout') ||
          err?.code === 'ECONNRESET' ||
          err?.code === '57P01' ||
          err?.code === 'ETIMEDOUT'
        ) {
          // Expected idle socket teardown by Cloud SQL scale-to-zero; pg purges the client
          return;
        }
        console.warn('[CloudSQL Pool Notice]', msg);
      });
    }
    return pgPool;
  }

  // Sem as variáveis do Supabase, o app não tem onde persistir. Em deploy
  // (Render, Vercel) isso significa banco vazio a cada restart, sem nenhum
  // aviso visível — o app só mostrava telas sem dados. O log abaixo deixa o
  // diagnóstico explícito.
  if (!isVercel && !databaseMisconfigWarningShown) {
    databaseMisconfigWarningShown = true;
    console.warn(
      '\n' +
      '='.repeat(70) + '\n' +
      '⚠️  SUPABASE NÃO CONFIGURADO — o banco ficará VAZIO neste deploy.\n' +
      '\n' +
      'Defina estas variáveis no painel do serviço (Render/Vercel) e reinicie:\n' +
      '  SQL_HOST, SQL_PORT, SQL_USER, SQL_PASSWORD, SQL_DB_NAME\n' +
      '\n' +
      'O arquivo .env é ignorado pelo git e NÃO é lido em deploy.\n' +
      'Sem essas variáveis, loadSnapshotFromCloudSql() é um no-op e o app\n' +
      'sobe com um banco SQLite vazio a cada restart.\n' +
      '='.repeat(70) + '\n'
    );
  }

  return null;
}

let databaseMisconfigWarningShown = false;

// ============================================================================
// CORREÇÃO AUTOMÁTICA DAS CREDENCIAIS DO SUPABASE
//
// Dois problemas de configuração são commonss e ambos derrubam o deploy:
//
// 1) Host direto (db.<ref>.supabase.co) + usuário de pooler (postgres.<ref>)
//    → "password authentication failed". O host direto espera "postgres".
//
// 2) Host direto (db.<ref>.supabase.co) em container sem rota IPv6
//    → "connect ENETUNREACH 2600:...".
//    O host direto do Supabase só tem registro AAAA (IPv6). Verificado em
//    08/10/2026 contra o projeto real: db.<ref>.supabase.co não resolve em
//    IPv4 (ENOTFOUND), enquanto o pooler resolve nos dois.
//
//    Forçar IPv4 não resolve o caso 2 — pior, transforma ENETUNREACH em
//    ENOTFOUND e mascara a causa. A solução é migrar para o pooler, que é o
//    host projetado pelo Supabase para acesso externo (e o que o próprio
//    painel recomenda para conexões serverless).
//
// O pooler é derivável do host direto? Não — o subdomínio aws-0-<regiao>
// depende da região do projeto. A correção usa o que está disponível:
//   - SQL_POOLER_HOST, se configurado
//   - o próprio SQL_HOST, quando já for pooler
// Quando não há como derivar, o erro orienta a configuração manual.
// ============================================================================

let credentialsFixApplied: { host: string; user: string; port: number } | null = null;

function resolveSupabaseCredentials(): { host: string; user: string; port: number } | null {
  if (credentialsFixApplied) return credentialsFixApplied;

  const rawHost = process.env.SQL_HOST || '';
  const rawUser = process.env.SQL_USER || '';
  const rawPort = process.env.SQL_PORT ? parseInt(process.env.SQL_PORT, 10) : 5432;

  const isDirectHost = /^db\.[a-z0-9]+\.supabase\.(co|com)$/i.test(rawHost);
  if (!isDirectHost) return null;

  const projectRef = (rawHost.match(/^db\.([a-z0-9]+)\./i) || [])[1];
  const poolerHost = process.env.SQL_POOLER_HOST || 'aws-0-sa-east-1.pooler.supabase.com';

  // Host direto aceita apenas o usuário "postgres".
  let user = /^postgres\.[a-z0-9]+$/i.test(rawUser) ? 'postgres' : rawUser;

  // Se há um pooler configurado, ele resolve o problema de IPv6 e aceita o
  // usuário com sufixo do projeto.
  if (poolerHost) {
    const poolerUser = /^postgres\.[a-z0-9]+$/i.test(rawUser)
      ? rawUser
      : `postgres.${projectRef}`;
    const poolerPort = process.env.SQL_POOLER_PORT
      ? parseInt(process.env.SQL_POOLER_PORT, 10)
      : 6543;

    console.warn(
      `[Supabase] Host direto detectado (${rawHost}). ` +
      `Migrando para o pooler: host=${poolerHost}, user=${poolerUser}, port=${poolerPort}. ` +
      `Motivo: o host direto só tem IPv6 e falha em containers sem rota IPv6.`
    );
    credentialsFixApplied = { host: poolerHost, user: poolerUser, port: poolerPort };
    return credentialsFixApplied;
  }

  // Sem pooler configurado: corrige só o usuário e avisa sobre o IPv6.
  if (/^postgres\.[a-z0-9]+$/i.test(rawUser)) {
    console.warn(
      `[Supabase] Host direto com usuário de pooler. Corrigindo para "${user}". ` +
      `⚠️  O host direto (${rawHost}) só possui IPv6 e pode falhar com ENETUNREACH ` +
      `em containers (Render/Vercel). Configure SQL_POOLER_HOST com o host do ` +
      `Connection Pooler (Supabase > Settings > Database > Connection string > URI).`
    );
  }

return { host: rawHost, user, port: rawPort };
}

export async function resetCloudSqlPool(): Promise<void> {
  if (pgPool) {
    const oldPool = pgPool;
    pgPool = null;
    try {
      await oldPool.end();
    } catch (_) {}
  }
}

export async function safeCloudSqlQuery<T extends pg.QueryResultRow = any>(
  text: string,
  params?: any[],
  timeoutMs = 30000
): Promise<pg.QueryResult<T> | null> {
  const pool = getCloudSqlPool();
  if (!pool) {
    lastQueryError = 'Supabase não configurado (SQL_HOST/SQL_USER/SQL_PASSWORD ausentes)';
    return null;
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const queryPromise = pool.query<T>(text, params);
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Cloud SQL query timed out')), timeoutMs)
      );
      const result = await Promise.race([queryPromise, timeoutPromise]);
      lastQueryError = null;
      return result;
    } catch (err: any) {
      const msg = err?.message || '';

      // Registra o motivo mesmo em falhas não recuperáveis. Sem isso, uma
      // falha de autenticação retornava null silenciosamente e o /api/health
      // reportava `erroCarregamento: null` — sem nenhuma pista do motivo.
      // Foi o que aconteceu no Render: host direto + usuário de pooler.
      lastQueryError = msg;

      const isConnectionIssue =
        msg.includes('Connection terminated') ||
        msg.includes('timed out') ||
        msg.includes('timeout') ||
        err?.code === 'ECONNRESET' ||
        err?.code === '57P01' ||
        err?.code === 'ETIMEDOUT';

      // Falha de autenticação não adianta retry: a configuração está errada.
      if (msg.includes('password authentication failed')) {
        console.error(`[CloudSQL Query] Autenticação recusada: ${msg}`);
        console.error(
          '[CloudSQL Query] Verifique SQL_USER e SQL_PASSWORD no painel do serviço. ' +
          'Em host direto (db.<ref>.supabase.co) o usuário deve ser "postgres", ' +
          'sem o sufixo do projeto.'
        );
        return null;
      }

      if (isConnectionIssue) {
        await resetCloudSqlPool();
      }

      if (attempt < 3 && isConnectionIssue) {
        const backoffMs = attempt * 1500;
        console.log(`[CloudSQL] Waiting ${backoffMs}ms for database to respond (attempt ${attempt}/3)...`);
        await new Promise((r) => setTimeout(r, backoffMs));
        continue;
      }

      console.warn(`[CloudSQL Query] Transient issue (${attempt}/3):`, msg);
      return null;
    }
  }
  return null;
}


// Última vez que o arquivo local foi gravado. Usado para decidir, no boot,
// qual das duas cópias (local x Cloud SQL) é a mais recente: sem isso, um
// snapshot antigo no Cloud SQL sobrescrevia o trabalho mais recente que
// hadn't chegado ao upload ainda.
let localFileLastWriteMs = 0;

// Timestamp (ms) do snapshot no Cloud SQL, preenchido por loadSnapshotFromCloudSql.
let cloudSnapshotUpdatedMs = 0;

/** Marca o arquivo local como a fonte mais recente (chamado após cada gravação). */
export function markLocalFileFresh(): void {
  try {
    if (fs.existsSync(DB_FILE)) {
      localFileLastWriteMs = fs.statSync(DB_FILE).mtimeMs;
    }
  } catch (_) {}
}

/** Timestamp (ms) do último save local bem-sucedido. */
export function getLocalFileMtime(): number {
  return localFileLastWriteMs;
}

/** Metadados leves do snapshot na nuvem (sem baixar o blob de 3MB) */
export interface CloudSnapshotMeta {
  exists: boolean;
  ageSeconds: number | null;
  updatedMs: number;
  dataBytes: number;
  txCount: number | null;
}

/**
 * Consulta APENAS o tamanho, a contagem de transações e a idade do snapshot no Supabase (~40 bytes).
 * EVITA transferir o banco inteiro (3MB de Egress) quando o arquivo local já está atualizado.
 */
export async function getCloudSnapshotMetadata(): Promise<CloudSnapshotMeta | null> {
  const pool = getCloudSqlPool();
  if (!pool) return null;

  try {
    const res = await safeCloudSqlQuery<{
      data_len: string | null;
      age_seconds: string | null;
      updated_ms: string | number | null;
      tx_count: number | null;
    }>(
      `SELECT length(data) AS data_len,
              EXTRACT(EPOCH FROM (NOW() - updated_at)) AS age_seconds,
              EXTRACT(EPOCH FROM updated_at) * 1000 AS updated_ms,
              tx_count
         FROM system_snapshots WHERE key = 'main_db'`,
      undefined,
      15000
    );

    if (res && res.rows.length > 0) {
      const ageSec = Number(res.rows[0]?.age_seconds);
      const dataLen = Number(res.rows[0]?.data_len) || 0;
      const updatedMsFromDb = Number(res.rows[0]?.updated_ms);
      const updatedMs = Number.isFinite(updatedMsFromDb) && updatedMsFromDb > 0
        ? updatedMsFromDb
        : (Number.isFinite(ageSec) ? Date.now() - ageSec * 1000 : 0);
      const txCount = res.rows[0]?.tx_count !== null && res.rows[0]?.tx_count !== undefined
        ? Number(res.rows[0]?.tx_count)
        : null;

      return {
        exists: true,
        ageSeconds: Number.isFinite(ageSec) ? ageSec : null,
        updatedMs,
        dataBytes: dataLen,
        txCount
      };
    }
    return { exists: false, ageSeconds: null, updatedMs: 0, dataBytes: 0, txCount: null };
  } catch (err: any) {
    console.warn('[CloudSQL] Falha ao consultar metadados do snapshot:', err?.message || err);
    return null;
  }
}

export async function loadSnapshotFromCloudSql(): Promise<Buffer | null> {
  // Try up to 4 times with backoff to handle cold start when Cloud SQL is spinning up from scale-to-zero
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await safeCloudSqlQuery<{ data: string; age_seconds: string | null }>(
        `SELECT data, EXTRACT(EPOCH FROM (NOW() - updated_at)) AS age_seconds
           FROM system_snapshots WHERE key = 'main_db'`,
        undefined,
        35000
      );

      // res === null significa que a consulta falhou. safeCloudSqlQuery já
      // guardou o motivo em lastQueryError; sem este early-return o fluxo
      // continuava sem erro e o health check reportava null.
      if (res === null) {
        bootLoadError =
          lastQueryError ||
          'A consulta ao Supabase falhou sem retornar erro detalhado.';
        console.warn(`[CloudSQL] Não foi possível consultar o snapshot: ${bootLoadError}`);
        if (attempt < 4) {
          await new Promise((r) => setTimeout(r, 2000));
        }
        continue;
      }

      if (res.rows.length > 0 && res.rows[0]?.data) {
        const raw = Buffer.from(res.rows[0].data, 'base64');
        // Detect gzip magic bytes (1f 8b) and decompress if needed
        let buf: Buffer;
        if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
          buf = gunzipSync(raw);
          console.log(`[CloudSQL] Decompressed gzip snapshot: ${raw.length} → ${buf.length} bytes`);
        } else {
          buf = raw;
        }
        if (buf.length > 0) {
          // Track the raw SQLite bytes for consistent Safety Shield comparisons
          knownHealthyRawBytes = buf.length;
          lastUploadedHash = crypto.createHash('sha256').update(buf).digest('hex');

          // Converte a idade (em segundos) em um instante absoluto usando o
          // relógio do próprio processo.
          const ageSec = Number(res.rows[0]?.age_seconds);
          if (Number.isFinite(ageSec)) {
            cloudSnapshotUpdatedMs = Date.now() - ageSec * 1000;
            bootSnapshotAgeMin = ageSec / 60;
            console.log(
              `[CloudSQL] Snapshot baixado com ${(ageSec / 60).toFixed(1)} min de idade ` +
              `(${buf.length} bytes).`
            );
          } else {
            cloudSnapshotUpdatedMs = 0;
          }
          console.log(`[CloudSQL] Loaded database snapshot (${buf.length} bytes) from Supabase.`);
          return buf;
        }
      }
      if (res && res.rows.length === 0) {
        // Table exists and query succeeded, but no snapshot row yet
        console.log('[CloudSQL] Connected to Cloud SQL; no existing snapshot row found.');
        bootLoadError = 'Conectou no Supabase, mas a tabela system_snapshots está vazia.';
        return null;
      }
      if (res && res.rows.length > 0 && !res.rows[0]?.data) {
        bootLoadError = 'A linha main_db existe mas o campo data está vazio.';
        console.warn(`[CloudSQL] ${bootLoadError}`);
        return null;
      }
    } catch (err: any) {
      bootLoadError =
        (err?.message && !/^Timeout/.test(err.message)
          ? `${err.message}`
          : null) ||
        lastQueryError ||
        'Erro desconhecido ao carregar o snapshot.';
      console.warn(`[CloudSQL] Attempt ${attempt}/4 could not load snapshot:`, err?.message || err);
    }

    if (attempt < 4) {
      console.log(`[CloudSQL] Cold start detected; retrying Cloud SQL connection in 2s (attempt ${attempt}/4)...`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  return null;
}

// Track the raw byte size of the last known healthy DB saved to Cloud SQL
let knownHealthyRawBytes = 0;
// Track the transaction count of the last known healthy DB saved to Cloud SQL
let knownHealthyTxCount = 0;
// Hash SHA-256 do último buffer salvo com sucesso no Supabase para evitar uploads idênticos redundantes
let lastUploadedHash = '';

export interface PersistOptions {
  allowFewerTransactions?: boolean;
}

export async function saveSnapshotToCloudSql(buffer: Buffer, options?: PersistOptions): Promise<void> {
  const pool = getCloudSqlPool();
  if (!pool) {
    // No Cloud SQL configured — local-only mode, nothing to persist
    return;
  }

  // SAFETY SHIELD 1: Only block truly empty/corrupted databases (< 10KB)
  const EMPTY_DB_THRESHOLD = 10000;
  if (buffer.length < EMPTY_DB_THRESHOLD) {
    console.error(
      `[CloudSQL SAFETY SHIELD] BLOCKED: Buffer is only ${buffer.length} bytes (likely empty/corrupted). Refusing to overwrite.`
    );
    return;
  }

  // SAFETY SHIELD 2: Validate that buffer is a valid SQLite DB with readable tables
  const validation = validateSnapshotBufferSync(buffer);
  if (!validation.usable) {
    console.error(
      `[CloudSQL SAFETY SHIELD] BLOCKED: Buffer não é utilizável (${validation.motivo}). Recusando sobrescrever.`
    );
    return;
  }

  // SAFETY SHIELD 3: Never allow writing fewer transactions than what is confirmed in Supabase (unless intentionally deduplicating/cleaning)!
  const remoteMeta = await getCloudSnapshotMetadata();
  if (remoteMeta && remoteMeta.exists && remoteMeta.txCount !== null && remoteMeta.txCount > 0) {
    if (!options?.allowFewerTransactions && validation.transacoes < remoteMeta.txCount) {
      console.error(
        `[CloudSQL SAFETY SHIELD] BLOCKED: Tentativa de sobrescrever com menos transações ` +
        `(${validation.transacoes} no buffer vs ${remoteMeta.txCount} confirmadas no Supabase). Operação bloqueada.`
      );
      return;
    }
    knownHealthyTxCount = options?.allowFewerTransactions ? validation.transacoes : Math.max(knownHealthyTxCount, remoteMeta.txCount);
  } else if (!options?.allowFewerTransactions && knownHealthyTxCount > 0 && validation.transacoes < knownHealthyTxCount) {
    console.error(
      `[CloudSQL SAFETY SHIELD] BLOCKED: Tentativa de sobrescrever com menos transações ` +
      `(${validation.transacoes} no buffer vs ${knownHealthyTxCount} conhecidas localmente). Operação bloqueada.`
    );
    return;
  }

  // OTIMIZAÇÃO DE EGRESS: se o buffer não sofreu nenhuma alteração desde o último upload, evita reenviar
  const currentHash = crypto.createHash('sha256').update(buffer).digest('hex');
  if (currentHash === lastUploadedHash) {
    return;
  }

  // If we know the Cloud SQL DB was significantly larger, block drastic shrinkage (< 20%)
  if (knownHealthyRawBytes > 0 && buffer.length < knownHealthyRawBytes * 0.20) {
    console.error(
      `[CloudSQL SAFETY SHIELD] BLOCKED: Buffer (${buffer.length} bytes) is < 20% of last known healthy (${knownHealthyRawBytes} bytes). Saving to emergency backup.`
    );
    try {
      await safeCloudSqlQuery(
        `INSERT INTO system_snapshots (key, data, updated_at, tx_count)
         VALUES ('main_db_emergency_backup', $1, NOW(), $2)
         ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW(), tx_count = EXCLUDED.tx_count`,
        [buffer.toString('base64'), validation.transacoes],
        15000
      );
    } catch (_) {}
    return;
  }

  // Compressão em nível 1: ~6x mais rápido que o nível 9 (100 ms contra
  // ~600 ms num banco de 17 MB) e só ~14% maior no upload. O nível 9 estava
  // segurando o event loop a cada gravação.
  const compressed = gzipSync(buffer, { level: 1 });
  const b64 = compressed.toString('base64');

  // Garante que a tabela system_snapshots existe com coluna tx_count
  await safeCloudSqlQuery(
    `CREATE TABLE IF NOT EXISTS system_snapshots (
       key TEXT PRIMARY KEY,
       data TEXT NOT NULL,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       tx_count INTEGER
     )`,
    undefined,
    15000
  );

  // Save with dedicated retry loop (up to 3 attempts, 45s timeout each)
  let lastError: string = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const result = await safeCloudSqlQuery(
        `INSERT INTO system_snapshots (key, data, updated_at, tx_count)
         VALUES ('main_db', $1, NOW(), $2)
         ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW(), tx_count = EXCLUDED.tx_count`,
        [b64, validation.transacoes],
        45000  // 45s timeout — large snapshots need more time
      );

      if (result) {
        // Grava cópia de backup secundária de forma não-bloqueante
        safeCloudSqlQuery(
          `INSERT INTO system_snapshots (key, data, updated_at, tx_count)
           VALUES ('main_db_backup', $1, NOW(), $2)
           ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW(), tx_count = EXCLUDED.tx_count`,
          [b64, validation.transacoes],
          30000
        ).catch(() => {});

        knownHealthyRawBytes = buffer.length;
        knownHealthyTxCount = options?.allowFewerTransactions ? validation.transacoes : Math.max(knownHealthyTxCount, validation.transacoes);
        lastUploadedHash = currentHash;
        cloudSnapshotUpdatedMs = Date.now();
        lastCloudCheckMs = Date.now();
        console.log(`[CloudSQL] ✅ Saved: ${buffer.length} raw (${validation.transacoes} txs) → ${compressed.length} gzip (lvl 1) → ${b64.length} b64 (attempt ${attempt})`);
        // Só grava histórico depois que o slot principal foi salvo com sucesso
        saveSnapshotToHistory(buffer, b64);
        return; // SUCCESS
      }

      lastError = 'safeCloudSqlQuery returned null';
      console.warn(`[CloudSQL] Save attempt ${attempt}/3 returned null, retrying...`);
    } catch (err: any) {
      lastError = err?.message || String(err);
      console.warn(`[CloudSQL] Save attempt ${attempt}/3 failed:`, lastError);
    }

    // Wait before retry
    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }

  // All 3 attempts failed — this is critical
  console.error(`[CloudSQL] ❌ CRITICAL: All 3 save attempts failed! Last error: ${lastError}`);
}

// ============================================================================
// HISTÓRICO DE SNAPSHOTS NO SUPABASE
//
// O slot `main_db` é único e sobrescrito a cada gravação. Se o blob for
// corrompido, ou se um bug de migração escrever sobre o banco, não há para
// onde voltar. O histórico guarda os N snapshots anteriores, permitindo
// restaurar um ponto anterior.
//
// Cada snapshot ocupa ~3MB (base64 de gzip). Com 10 cópias, ~30MB —
// tranquilo no free tier de 500MB do Supabase.
// ============================================================================

const HISTORY_RETENTION = 3; // Mantem banco Supabase abaixo de 15MB
const HISTORY_MIN_INTERVAL_MS = 60 * 60 * 1000; // no máximo 1 registro por hora
let lastHistorySaveMs = 0;

export async function saveSnapshotToHistory(
  rawBuffer: Buffer,
  b64: string,
  reason = 'auto'
): Promise<void> {
  // Throttle: não faz sentido guardar 200 cópias do mesmo estado numa hora
  // de atividade normal.
  const now = Date.now();
  if (now - lastHistorySaveMs < HISTORY_MIN_INTERVAL_MS) return;

  try {
    // Garante que a tabela existe (idempotente, barato)
    await safeCloudSqlQuery(
      `CREATE TABLE IF NOT EXISTS system_snapshots_history (
         id           BIGSERIAL PRIMARY KEY,
         snapshot_key TEXT        NOT NULL,
         reason       TEXT        NOT NULL DEFAULT 'auto',
         byte_size    INTEGER     NOT NULL,
         raw_size     INTEGER     NOT NULL,
         data         TEXT        NOT NULL,
         created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
       )`,
      undefined,
      15000
    );

    const result = await safeCloudSqlQuery(
      `INSERT INTO system_snapshots_history (snapshot_key, reason, byte_size, raw_size, data)
       VALUES ('main_db', $1, $2, $3, $4)`,
      [reason, b64.length, rawBuffer.length, b64],
      45000
    );

    if (!result) {
      console.warn('[Historico] Nao foi possivel gravar o snapshot no historico.');
      return;
    }

    lastHistorySaveMs = now;
    console.log(`[Historico] ✅ Snapshot arquivado (${(b64.length / 1048576).toFixed(2)} MB)`);

    // Rotação: mantém os N mais recentes
    await pruneSnapshotHistory();
  } catch (err: any) {
    // Falha no histórico nunca pode derrubar a gravação do slot principal
    console.warn('[Historico] Falha ao arquivar snapshot:', err?.message || err);
  }
}

async function pruneSnapshotHistory(): Promise<void> {
  try {
    const res = await safeCloudSqlQuery<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM system_snapshots_history`,
      undefined,
      15000
    );
    const total = res?.rows?.[0]?.n ?? 0;
    if (total <= HISTORY_RETENTION) return;

    const toRemove = total - HISTORY_RETENTION;
    await safeCloudSqlQuery(
      `DELETE FROM system_snapshots_history
        WHERE id IN (
          SELECT id FROM system_snapshots_history
           ORDER BY created_at ASC
           LIMIT $1
        )`,
      [toRemove],
      20000
    );
    console.log(`[Historico] Rotação: ${toRemove} snapshot(s) antigo(s) removido(s).`);
  } catch (err: any) {
    console.warn('[Historico] Falha na rotação:', err?.message || err);
  }
}

/** Lista os snapshots do histórico (sem o campo `data`, que é pesado). */
export async function listSnapshotHistory(): Promise<
  { id: string; reason: string; byteSize: number; rawSize: number; createdAt: string }[]
> {
  const res = await safeCloudSqlQuery<{
    id: string;
    reason: string;
    byte_size: number;
    raw_size: number;
    created_at: Date;
  }>(
    `SELECT id, reason, byte_size, raw_size, created_at
       FROM system_snapshots_history
      ORDER BY created_at DESC
      LIMIT $1`,
    [HISTORY_RETENTION],
    20000
  );
  if (!res) return [];
  return res.rows.map((r) => ({
    id: String(r.id),
    reason: r.reason,
    byteSize: r.byte_size,
    rawSize: r.raw_size,
    createdAt: new Date(r.created_at).toISOString(),
  }));
}

/** Baixa e descomprime um snapshot do histórico. Retorna null se não existir. */
export async function loadSnapshotFromHistory(
  id: string
): Promise<Buffer | null> {
  const res = await safeCloudSqlQuery<{ data: string }>(
    `SELECT data FROM system_snapshots_history WHERE id = $1`,
    [id],
    45000
  );
  if (!res || res.rows.length === 0 || !res.rows[0].data) return null;

  const raw = Buffer.from(res.rows[0].data, 'base64');
  if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
    return gunzipSync(raw);
  }
  return raw;
}

/**
 * Substitui o banco em memória pelo conteúdo de um snapshot.
 *
 * Só grava no disco local — enviar ao Supabase é responsabilidade do
 * chamador (persistDatabase), para que uma restauração não seja
 * imediatamente sobrescrita pelo próximo snapshot automático.
 */
export function applySnapshotToDatabase(buffer: Buffer): void {
  const tempFile = `${DB_FILE}.tmp`;
  fs.writeFileSync(tempFile, buffer);
  fs.renameSync(tempFile, DB_FILE);
  markLocalFileFresh();

  // Substitui o arquivo, não o dbInstance: o servidor em memória continua
  // com o estado antigo até o próximo restart. Isso é intencional — troca
  // "a quente" exigiria reinjetar todas as conexões ativas.
  console.log(
    `[DB] Snapshot aplicado no disco (${buffer.length} bytes). ` +
    `Reinicie o servidor para que o app passe a operar sobre ele.`
  );
}

/**
 * Confere se um buffer de snapshot tem conteúdo aproveitável.
 *
 * Versão síncrona usada no boot, onde já existe uma instância de sql.js
 * pronta e não vale abrir uma segunda. Um snapshot sem tabela
 * `transactions` populadas não deve substituir um banco com dados.
 */
export function validateSnapshotBufferSync(
  buffer: Buffer,
  SQLFactory?: any
): { usable: boolean; motivo?: string; transacoes: number } {
  let probe: Database | undefined;
  try {
    const factory = SQLFactory || bootSqlFactory;
    if (!factory) {
      return { usable: false, motivo: 'sql.js não inicializado', transacoes: 0 };
    }
    const db: Database = new factory.Database(buffer);
    probe = db;

    const tables = db.exec(
      `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`
    );
    const names = tables[0] ? tables[0].values.map((r: any) => r[0]) : [];

    if (!names.includes('transactions')) {
      return { usable: false, motivo: 'sem a tabela transactions', transacoes: 0 };
    }

    const count = db.exec(`SELECT COUNT(*) FROM transactions`);
    const transacoes = count[0] ? Number(count[0].values[0][0]) : 0;

    if (transacoes === 0) {
      return { usable: false, motivo: 'tabela transactions vazia', transacoes: 0 };
    }

    return { usable: true, transacoes };
  } catch (err: any) {
    return { usable: false, motivo: `ilegível: ${err?.message || err}`, transacoes: 0 };
  } finally {
    try { probe?.close(); } catch (_) {}
  }
}

/**
 * Confere se um buffer é um banco SQLite utilizável: abre, verifica as
 * tabelas esperadas e devolve a contagem de transações.
 *
 * Usado antes de sobrescrever o banco por um snapshot — um blob corrompido
 * destruiria o estado atual sem nenhum aviso.
 */
export async function validateSnapshotBuffer(
  buffer: Buffer
): Promise<{ valid: boolean; error?: string; transactionCount?: number }> {
  let probe: Database | undefined;
  try {
    const init = typeof initSqlJs === 'function' ? initSqlJs : (initSqlJs as any)?.default || initSqlJs;
    const SQL = await init();
    const db: Database = new SQL.Database(buffer);
    probe = db;

    const tables = db.exec(
      `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`
    );
    const names = tables[0] ? tables[0].values.map((r: any) => r[0]) : [];

    // O snapshot precisa ter o schema do app; sem transactions não é
    // um banco utilizável.
    if (!names.includes('transactions')) {
      return { valid: false, error: 'Snapshot inválido: sem a tabela transactions.' };
    }

    const count = db.exec(`SELECT COUNT(*) FROM transactions`);
    const transactionCount = count[0] ? Number(count[0].values[0][0]) : 0;

    return { valid: true, transactionCount };
  } catch (err: any) {
    return { valid: false, error: `Snapshot corrompido: ${err?.message || err}` };
  } finally {
    try { probe?.close(); } catch (_) {}
  }
}



// Estado do boot, para diagnóstico via /api/health.
// Sem isso, um deploy que sobe com o banco vazio não deixa rastro de qual
// caminho foi seguido (snapshot do Supabase, arquivo local ou banco novo).
let bootSource: 'supabase' | 'local' | 'novo' = 'novo';
let bootSnapshotBytes = 0;
let bootSnapshotAgeMin = 0;

// Motivo pelo qual o snapshot não pôde ser carregado, se for o caso.
let bootLoadError: string | null = null;

export function getBootDiagnostics() {
  return {
    origem: bootSource,
    snapshotBytes: bootSnapshotBytes,
    snapshotIdadeMin: Math.round(bootSnapshotAgeMin * 10) / 10,
    erroCarregamento: bootLoadError,
    localExiste: fs.existsSync(DB_FILE),
    localBytes: (() => {
      try { return fs.existsSync(DB_FILE) ? fs.statSync(DB_FILE).size : 0; } catch { return 0; }
    })(),
    // O host e a porta efetivos importam: SQL_PORT ausente assume 5432, e a
    // porta errada no Supabase faz a conexão falhar silenciosamente.
    sqlHost: process.env.SQL_HOST || '(ausente)',
    sqlPort: process.env.SQL_PORT || '(ausente, assumindo 5432)',
    sqlDb: process.env.SQL_DB_NAME || '(ausente, assumindo postgres)',
    sqlPoolerHost: process.env.SQL_POOLER_HOST || '(nao configurado)',
    // Credenciais efetivamente usadas após as correções automáticas.
    credenciaisEfetivas: credentialsFixApplied || {
      host: process.env.SQL_HOST || '(ausente)',
      user: process.env.SQL_USER || '(ausente)',
      port: process.env.SQL_PORT ? parseInt(process.env.SQL_PORT, 10) : 5432,
      semCorrecao: true,
    },
    cwd: process.cwd(),
    nodeEnv: process.env.NODE_ENV || '(nao definido)',
    render: !!process.env.RENDER,
  };
}

let lastCloudCheckMs = 0;
const CLOUD_CHECK_THROTTLE_MS = 60000; // 60s throttle contra Egress

export async function getDatabase(): Promise<Database> {
  const now = Date.now();
  if (dbInstance) {
    // Verificação de sincronização periódica/leve para instâncias ativas (Vercel warm containers ou local)
    if (now - lastCloudCheckMs > CLOUD_CHECK_THROTTLE_MS) {
      lastCloudCheckMs = now;
      try {
        const meta = await getCloudSnapshotMetadata();
        if (
          meta &&
          meta.exists &&
          meta.updatedMs > 0 &&
          cloudSnapshotUpdatedMs > 0 &&
          meta.updatedMs > cloudSnapshotUpdatedMs + 1000
        ) {
          console.log(
            `[DB Sync] Snapshot na nuvem foi atualizado por outra instância ` +
            `(nuvem: ${new Date(meta.updatedMs).toISOString()}, local: ${new Date(cloudSnapshotUpdatedMs).toISOString()}). ` +
            `Recarregando banco em memória...`
          );
          const cloudBuffer = await loadSnapshotFromCloudSql();
          if (cloudBuffer && cloudBuffer.length > 0) {
            const val = validateSnapshotBufferSync(cloudBuffer);
            if (val.usable) {
              const init = typeof initSqlJs === 'function' ? initSqlJs : (initSqlJs as any)?.default || initSqlJs;
              const SQL = bootSqlFactory || (await init());
              dbInstance = new SQL.Database(cloudBuffer);
              cloudSnapshotUpdatedMs = meta.updatedMs;
              knownHealthyTxCount = val.transacoes;
              try {
                fs.writeFileSync(DB_FILE, cloudBuffer);
                markLocalFileFresh();
              } catch (_) {}
              console.log(`[DB Sync] ✅ Banco recarregado com sucesso (${val.transacoes} transações).`);
            }
          }
        }
      } catch (err: any) {
        console.warn('[DB Sync] Verificação rápida da nuvem falhou:', err?.message || err);
      }
    }
    if (dbInstance) {
      return dbInstance;
    }
  }
  if (dbInitPromise) {
    return dbInitPromise;
  }

  dbInitPromise = (async () => {
    if (!fs.existsSync(DB_DIR)) {
      fs.mkdirSync(DB_DIR, { recursive: true });
    }

    const init = typeof initSqlJs === 'function' ? initSqlJs : (initSqlJs as any)?.default || initSqlJs;
    const SQL = await init();
    bootSqlFactory = SQL;

    let instance: Database | undefined;

    // 1. Restaurar do Cloud SQL, mas só se ele for mais recente que o arquivo local.
    //
    // Causa raiz da perda de dados: o boot fazia o Cloud SQL sobrescrever o
    // arquivo local sem comparar os dois. Se o upload falhasse (ou o processo
    // morresse antes), o trabalho mais recente ficava só em memória e a próxima
    // subida sobrescrevia tudo pelo snapshot antigo.
    try {
      // Registra o mtime do arquivo local ANTES de qualquer escrita.
      markLocalFileFresh();

      // No Vercel (onde /tmp é efêmero), o banco local só existe se já foi
      // baixado nesta mesma instância. O arquivo bundled no repositório é
      // apenas uma rede de segurança para quando o Supabase não responde.
      const bundledDbFile = path.resolve(process.cwd(), 'data', 'conciliapix.sqlite');
      const bundledExists = isVercel && fs.existsSync(bundledDbFile);

      // 1. Consulta leve de metadados no Supabase (~40 bytes).
      // Feita ANTES de ler o arquivo local: se a nuvem tem snapshot, o
      // conteúdo do arquivo local é irrelevante (o download sobrescreve).
      const meta = await getCloudSnapshotMetadata();
      const cloudAvailable = !!(meta && meta.exists);

      // Copiar 15 MB do banco bundled para /tmp só compensa quando não há
      // snapshot na nuvem. Antes isso acontecia em todo cold start e o arquivo
      // era descartado logo em seguida, ao baixar o snapshot real.
      if (bundledExists && !cloudAvailable && !fs.existsSync(DB_FILE)) {
        try {
          fs.copyFileSync(bundledDbFile, DB_FILE);
          console.log('[DB Boot] /tmp inicializado a partir do banco bundled: ' + fs.statSync(DB_FILE).size + ' bytes');
        } catch (copyErr) {
          console.warn('[DB Boot] Falha ao copiar banco bundled para /tmp:', copyErr);
        }
      }

      // Verifica se temos um arquivo local com dados utilizáveis
      let localHasData = false;
      let localBuf: Buffer | null = null;
      if (fs.existsSync(DB_FILE)) {
        try {
          localBuf = fs.readFileSync(DB_FILE);
          if (localBuf.length > 1000) {
            localHasData = validateSnapshotBufferSync(localBuf).usable;
          }
        } catch (_) {}
      }

      // ECONOMIA DE EGRESS: Só baixa os 3MB se o arquivo local estiver ausente ou desatualizado.
      let shouldDownloadCloud = false;

      if (meta && meta.exists) {
        cloudSnapshotUpdatedMs = meta.updatedMs;
        if (meta.ageSeconds !== null) {
          bootSnapshotAgeMin = meta.ageSeconds / 60;
        }

        if (!localHasData || !localBuf) {
          console.log(`[DB] Arquivo local sem dados. Baixando snapshot do Supabase (${(meta.dataBytes / 1024 / 1024).toFixed(2)} MB)...`);
          shouldDownloadCloud = true;
        } else if (meta.updatedMs > 0 && localFileLastWriteMs > 0 && meta.updatedMs > localFileLastWriteMs + 1000) {
          console.log(
            `[DB] Snapshot do Supabase é mais recente que o local ` +
            `(nuvem: ${new Date(meta.updatedMs).toISOString()}, local: ${new Date(localFileLastWriteMs).toISOString()}). ` +
            `Baixando atualização...`
          );
          shouldDownloadCloud = true;
        } else if (meta.txCount !== null && meta.txCount > 0 && validateSnapshotBufferSync(localBuf).transacoes < meta.txCount && meta.updatedMs > localFileLastWriteMs + 1000) {
          console.log(
            `[DB] Snapshot do Supabase tem mais transações (${meta.txCount}) e é mais recente que o arquivo local (${validateSnapshotBufferSync(localBuf).transacoes}). ` +
            `Baixando atualização...`
          );
          shouldDownloadCloud = true;
        } else {
          // Arquivo local tem dados e é recente: EVITA O DOWNLOAD DE 3MB!
          console.log(
            `[DB] ⚡ Arquivo local já está atualizado (${new Date(localFileLastWriteMs).toISOString()}). ` +
            `Economia de Egress: download de ${(meta.dataBytes / 1024 / 1024).toFixed(2)} MB EVITADO.`
          );
          instance = new SQL.Database(localBuf);
          bootSource = 'local';
          bootSnapshotBytes = localBuf.length;
          const locVal = validateSnapshotBufferSync(localBuf);
          knownHealthyTxCount = locVal.transacoes;
          shouldDownloadCloud = false;
        }
      }

      if (shouldDownloadCloud) {
        const cloudBuffer = await loadSnapshotFromCloudSql();

        if (cloudBuffer && cloudBuffer.length > 0) {
          const snapshotUsable = validateSnapshotBufferSync(cloudBuffer);

          if (!snapshotUsable.usable) {
            console.error(
              `[DB] ❌ Snapshot do Supabase parece VAZIO (${snapshotUsable.motivo}). ` +
              `Mantendo o arquivo local para não perder dados.`
            );
            if (localHasData && localBuf) {
              instance = new SQL.Database(localBuf);
              bootSource = 'local';
              bootSnapshotBytes = localBuf.length;
              const locVal = validateSnapshotBufferSync(localBuf);
              knownHealthyTxCount = locVal.transacoes;
            }
          } else {
            const locVal = localHasData && localBuf ? validateSnapshotBufferSync(localBuf) : { usable: false, transacoes: 0 };
            if (localHasData && (locVal.transacoes > snapshotUsable.transacoes || localFileLastWriteMs > cloudSnapshotUpdatedMs)) {
              console.warn(
                `[DB] ⚠️ Arquivo local mais recente ou com mais transações (${locVal.transacoes}) que a nuvem (${snapshotUsable.transacoes}). ` +
                `Preservando o arquivo local e sincronizando com o Supabase.`
              );
              instance = new SQL.Database(localBuf!);
              bootSource = 'local';
              bootSnapshotBytes = localBuf!.length;
              knownHealthyTxCount = locVal.transacoes;
              persistDatabaseSync({ allowFewerTransactions: true });
            } else {
              instance = new SQL.Database(cloudBuffer);
              bootSource = 'supabase';
              bootSnapshotBytes = cloudBuffer.length;
              knownHealthyTxCount = snapshotUsable.transacoes;
              try {
                if (fs.existsSync(DB_FILE) && localFileLastWriteMs > cloudSnapshotUpdatedMs) {
                  fs.copyFileSync(DB_FILE, `${DB_FILE}.prev`);
                }
              } catch (_) {}
              try {
                fs.writeFileSync(DB_FILE, cloudBuffer);
                markLocalFileFresh();
              } catch (_) {}
              console.log(`[DB] Database restored from Supabase snapshot (${cloudBuffer.length} bytes, ${snapshotUsable.transacoes} transações).`);
            }
          }
        }
      }
    } catch (err) {
      console.error('[DB] Failed restoring from Cloud SQL:', err);
    }

    // 2. Try restoring from local cached file if Cloud SQL was unreachable
    if (!instance && fs.existsSync(DB_FILE)) {
      try {
        const fileBuffer = fs.readFileSync(DB_FILE);
        if (fileBuffer.length > 0) {
          instance = new SQL.Database(fileBuffer);
          bootSource = 'local';
          bootSnapshotBytes = fileBuffer.length;
          console.log(`[DB] Database restored from local cached file (${fileBuffer.length} bytes).`);
        }
      } catch (err) {
        console.error('[DB] Failed to load local database file:', err);
      }
    }

    // 3. If neither exists, create fresh and seed schema
    const isBrandNew = !instance;
    if (isBrandNew && getCloudSqlPool()) {
      dbInitPromise = null;
      throw new Error('Banco de dados temporariamente indisponível no Supabase. Recarregue a página.');
    }
    const dbToUse: Database = instance || new SQL.Database();
    dbInstance = dbToUse;

    // ⚠️  PROTEÇÃO CRÍTICA — nunca sobrescrever o snapshot do Supabase com um
    // banco vazio.
    //
    // O que acontecia: se a conexão com o Supabase falhasse (rede, DNS, config),
    // o boot caía até aqui, criava um SQLite vazio e o persistDatabaseSync()
    // logo abaixo gravava esse vazio por cima do snapshot bom. O resultado era
    // um deploy que abria zerado E destruía o ponto de recuperação — os dois
    // piores cenários ao mesmo tempo. Foi exatamente o que aconteceu no
    // Render em 08/10 (boot.origem = "novo").
    //
    // Um banco recém-criado em produção é sempre um sinal de falha: o
    // arquivo local não existe em filesystem efêmero, então a única fonte de
    // dados é o Supabase. Se ele não respondeu, o certo é ficar indisponível
    // com um erro explícito, não servir telas vazias.
    if (isBrandNew && bootLoadError && getCloudSqlPool()) {
      console.error(
        '\n' +
        '='.repeat(70) + '\n' +
        '❌ BANCO DE PRODUÇÃO INACESSÍVEL — iniciando sem dados.\n' +
        '\n' +
        `Motivo: ${bootLoadError}\n` +
        '\n' +
        'O Supabase está configurado mas o snapshot não pôde ser lido.\n' +
        'Este banco NÃO será enviado ao Supabase (o snapshot atual está\n' +
        'preservado), mas o app vai funcionar sem dados até a conexão voltar.\n' +
        '\n' +
        'Verifique /api/health para o detalhe e o painel do Render para logs.\n' +
        '='.repeat(70) + '\n'
      );
    }

    // Backup do estado carregado, ANTES de qualquer migração. Se uma migração
    // futura corromper o schema, existe aqui um ponto de retorno do estado
    // exato que foi carregado no boot.
    createLocalBackup('boot');

    // Initialize schemas, indexes, migrations, and bank catalogs
    initSchema(dbToUse);

    // Sincroniza com o Supabase apenas quando não há dados de produção
    // para preservar. Sem essa guarda, uma falha de conexão momentânea
    // apagava o snapshot bom.
    if (isBrandNew && !bootLoadError) {
      // Primeiro uso real: banco novo de verdade, sem snapshot anterior.
      persistDatabaseSync();
    }

    return dbToUse;
  })();

  return dbInitPromise;
}

// ============================================================================
// BACKUP AUTOMÁTICO LOCAL
//
// Cada gravação que altera dados de negócio cria uma cópia datada em
// data/backups/, com retenção rotativa. Isso dá um ponto de retorno mesmo que
// o Cloud SQL nunca receba o upload (instância dormindo, rede caída, processo
// encerrado) — exatamente o cenário que causou a perda relatada.
// ============================================================================

const BACKUP_DIR = path.join(DB_DIR, 'backups');
const BACKUP_RETENTION = 30; // mantém os últimos 30 backups
let lastBackupMs = 0;
const BACKUP_MIN_INTERVAL_MS = 5 * 60 * 1000; // no máximo 1 backup a cada 5 min

/**
 * Cria uma cópia datada do banco em data/backups/.
 * Sem argumentos: exporta o dbInstance. Com buffer: usa o buffer fornecido
 * (permite fazer backup de um snapshot vindo do Cloud SQL).
 */
export function createLocalBackup(reason: string, buffer?: Buffer): void {
  // Na Vercel o /tmp é efêmero: o arquivo de backup morre junto com a
  // instância e o diretório nem chega a existir. Exportar 17 MB do banco em
  // memória para gravar em lugar nenhum só custava tempo no boot e em cada
  // gravação.
  if (isVercel) return;
  try {
    if (!fs.existsSync(BACKUP_DIR)) {
      fs.mkdirSync(BACKUP_DIR, { recursive: true });
    }

    const data = buffer || dbInstance?.export();
    if (!data || data.length < 1000) return; // nunca salvar lixo

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const safeReason = reason.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
    const file = path.join(BACKUP_DIR, `backup-${stamp}-${safeReason}.sqlite`);

    fs.writeFileSync(file, Buffer.from(data));
    console.log(`[Backup] ✅ Criado: ${path.basename(file)} (${data.length} bytes)`);

    pruneOldBackups();
    lastBackupMs = Date.now();
  } catch (err: any) {
    // Backup falhou não pode derrubar a operação de negócio que o originou
    console.error('[Backup] Falha ao criar backup local:', err?.message || err);
  }
}

/** Remove backups além da retenção, mantendo sempre os mais recentes. */
function pruneOldBackups(): void {
  try {
    if (isVercel || !fs.existsSync(BACKUP_DIR)) return;

    const files = fs
      .readdirSync(BACKUP_DIR)
      .filter((f) => f.startsWith('backup-') && f.endsWith('.sqlite'))
      .map((f) => ({
        name: f,
        full: path.join(BACKUP_DIR, f),
        mtime: fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs,
      }))
      .sort((a, b) => b.mtime - a.mtime);

    if (files.length <= BACKUP_RETENTION) return;

    for (const old of files.slice(BACKUP_RETENTION)) {
      try {
        fs.unlinkSync(old.full);
        console.log(`[Backup] Removido backup antigo: ${old.name}`);
      } catch (_) {}
    }
  } catch (_) {}
}

/**
 * Backup local com throttling: chamado após cada persistência, mas cria no
 * máximo um arquivo a cada BACKUP_MIN_INTERVAL_MS para não encher o disco.
 */
function maybeCreateLocalBackup(reason: string): void {
  if (Date.now() - lastBackupMs < BACKUP_MIN_INTERVAL_MS) return;
  createLocalBackup(reason);
}

export async function persistDatabase(options?: PersistOptions): Promise<void> {
  if (!dbInstance) return;
  const data = dbInstance.export();
  const buffer = Buffer.from(data);

  // Save to local disk (best-effort, ephemeral on Vercel)
  try {
    const tempFile = `${DB_FILE}.tmp`;
    fs.writeFileSync(tempFile, buffer);
    fs.renameSync(tempFile, DB_FILE);
    markLocalFileFresh();
  } catch (err) {
    console.error('[DB] Error saving to local disk (non-fatal):', err);
  }

  // Backup local antes do upload: se o Cloud SQL falhar, o backup ainda existe.
  maybeCreateLocalBackup('auto');

  // Save to Cloud SQL (required for persistence across Vercel instances)
  await saveSnapshotToCloudSql(buffer, options);
}

export function persistDatabaseSync(options?: PersistOptions): void {
  if (!dbInstance) return;
  try {
    const data = dbInstance.export();
    const buffer = Buffer.from(data);
    const tempFile = `${DB_FILE}.tmp`;
    fs.writeFileSync(tempFile, buffer);
    fs.renameSync(tempFile, DB_FILE);
    markLocalFileFresh();

    maybeCreateLocalBackup('auto');

    // Asynchronously synchronize snapshot to Google Cloud SQL permanent storage with safety shield
    saveSnapshotToCloudSql(buffer, options);
  } catch (err) {
    console.error('[DB] Error persisting database to disk:', err);
  }
}

export function scheduleSaveDatabase(delayMs = 100): void {
  if (saveDebounceTimer) {
    clearTimeout(saveDebounceTimer);
  }
  saveDebounceTimer = setTimeout(() => {
    persistDatabaseSync();
  }, delayMs);
}

// Graceful process exit handler to flush to Cloud SQL before container shuts down
process.on('SIGTERM', () => {
  if (dbInstance) {
    try {
      const data = dbInstance.export();
      const buffer = Buffer.from(data);
      saveSnapshotToCloudSql(buffer);
    } catch (_) {}
  }
});

function initSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS companies (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      code TEXT UNIQUE NOT NULL,
      cnpj TEXT,
      color TEXT DEFAULT '#2563eb',
      is_main INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('ADMIN', 'OPERATOR', 'AUDITOR')),
      pin TEXT NOT NULL DEFAULT '1234',
      avatar TEXT,
      allowed_companies TEXT NOT NULL DEFAULT '["matriz","filial"]',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS drivers (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL DEFAULT 'matriz',
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      cpf TEXT,
      phone TEXT,
      vehicle_plate TEXT NOT NULL,
      vehicle_model TEXT,
      route TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(company_id, code),
      UNIQUE(company_id, vehicle_plate)
    );

    CREATE TABLE IF NOT EXISTS bank_accounts (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL DEFAULT 'matriz',
      bank_code TEXT NOT NULL,
      bank_name TEXT NOT NULL,
      agency TEXT,
      account_number TEXT,
      color TEXT DEFAULT '#0284c7',
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS import_batches (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL DEFAULT 'matriz',
      filename TEXT NOT NULL,
      bank_name TEXT NOT NULL,
      bank_code TEXT,
      format TEXT NOT NULL,
      total_transactions INTEGER NOT NULL DEFAULT 0,
      total_credit REAL NOT NULL DEFAULT 0,
      total_debit REAL NOT NULL DEFAULT 0,
      period_start TEXT,
      period_end TEXT,
      imported_by_user_id TEXT NOT NULL,
      imported_by_user_name TEXT NOT NULL,
      imported_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL DEFAULT 'matriz',
      import_batch_id TEXT,
      bank_name TEXT NOT NULL,
      bank_code TEXT,
      fitid TEXT,
      date TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('CREDIT', 'DEBIT')),
      amount REAL NOT NULL,
      original_amount REAL,
      returned_amount REAL NOT NULL DEFAULT 0,
      description TEXT NOT NULL,
      memo TEXT,
      document_number TEXT,
      is_pix INTEGER NOT NULL DEFAULT 0,
      is_pix_return INTEGER NOT NULL DEFAULT 0,
      return_reason TEXT,
      status TEXT NOT NULL CHECK(status IN ('PENDING', 'RECONCILED', 'IGNORED', 'RETURNED')) DEFAULT 'PENDING',
      reconciled_at TEXT,
      reconciled_by_user_id TEXT,
      reconciled_by_user_name TEXT,
      driver_id TEXT,
      driver_name TEXT,
      driver_plate TEXT,
      session_id TEXT,
      voucher_number TEXT,
      notes TEXT,
      counterparty_name TEXT,
      counterparty_doc TEXT,
      linked_tx_id TEXT,
      raw_data TEXT,
      created_at TEXT NOT NULL,
      locked_at TEXT,
      locked_by_user_id TEXT,
      locked_by_user_name TEXT,
      locked_by_session_id TEXT
    );

    CREATE TABLE IF NOT EXISTS reconciliation_sessions (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL DEFAULT 'matriz',
      driver_id TEXT NOT NULL,
      driver_name TEXT NOT NULL,
      driver_plate TEXT,
      operator_user_id TEXT NOT NULL,
      operator_user_name TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('IN_PROGRESS', 'COMPLETED', 'CANCELLED')),
      started_at TEXT NOT NULL,
      completed_at TEXT,
      total_items INTEGER NOT NULL DEFAULT 0,
      total_amount REAL NOT NULL DEFAULT 0,
      missing_amount REAL NOT NULL DEFAULT 0,
      notes TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL DEFAULT 'matriz',
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT,
      user_id TEXT NOT NULL,
      user_name TEXT NOT NULL,
      user_role TEXT NOT NULL,
      details_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS system_settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT NOT NULL
    );
  `);

  // Auto-migrate transactions table if it has the older CHECK constraint without 'RETURNED'
  try {
    const tableMaster = db.exec("SELECT sql FROM sqlite_master WHERE type='table' AND name='transactions'");
    const sqlSchema = (tableMaster[0]?.values[0]?.[0] as string) || '';
    if (sqlSchema && !sqlSchema.includes("'RETURNED'")) {
      console.log('[DB Migration] Updating transactions table to support RETURNED status...');
      db.run(`
        CREATE TABLE transactions_new (
          id TEXT PRIMARY KEY,
          import_batch_id TEXT,
          bank_name TEXT NOT NULL,
          bank_code TEXT,
          fitid TEXT,
          date TEXT NOT NULL,
          type TEXT NOT NULL CHECK(type IN ('CREDIT', 'DEBIT')),
          amount REAL NOT NULL,
          description TEXT NOT NULL,
          memo TEXT,
          document_number TEXT,
          is_pix INTEGER NOT NULL DEFAULT 0,
          is_pix_return INTEGER NOT NULL DEFAULT 0,
          return_reason TEXT,
          status TEXT NOT NULL CHECK(status IN ('PENDING', 'RECONCILED', 'IGNORED', 'RETURNED')) DEFAULT 'PENDING',
          reconciled_at TEXT,
          reconciled_by_user_id TEXT,
          reconciled_by_user_name TEXT,
          driver_id TEXT,
          driver_name TEXT,
          driver_plate TEXT,
          session_id TEXT,
          voucher_number TEXT,
          notes TEXT,
          counterparty_name TEXT,
          counterparty_doc TEXT,
          linked_tx_id TEXT,
          raw_data TEXT,
          created_at TEXT NOT NULL,
          locked_at TEXT,
          locked_by_user_id TEXT,
          locked_by_user_name TEXT,
          locked_by_session_id TEXT
        );
      `);

      // Copy all existing columns dynamically
      db.run(`
        INSERT INTO transactions_new (
          id, import_batch_id, bank_name, bank_code, fitid, date, type, amount,
          description, memo, document_number, is_pix, status,
          reconciled_at, reconciled_by_user_id, reconciled_by_user_name,
          driver_id, driver_name, driver_plate, session_id, voucher_number, notes,
          created_at, locked_at, locked_by_user_id, locked_by_user_name, locked_by_session_id
        )
        SELECT 
          id, import_batch_id, bank_name, bank_code, fitid, date, type, amount,
          description, memo, document_number, COALESCE(is_pix, 0), status,
          reconciled_at, reconciled_by_user_id, reconciled_by_user_name,
          driver_id, driver_name, driver_plate, session_id, voucher_number, notes,
          created_at, locked_at, locked_by_user_id, locked_by_user_name, locked_by_session_id
        FROM transactions;
      `);

      db.run(`DROP TABLE transactions;`);
      db.run(`ALTER TABLE transactions_new RENAME TO transactions;`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_trans_status ON transactions(status);`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_trans_date ON transactions(date);`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_trans_driver ON transactions(driver_id);`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_trans_session ON transactions(session_id);`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_trans_fitid ON transactions(fitid);`);
      console.log('[DB Migration] Transactions table successfully migrated.');
    }
  } catch (migErr) {
    console.error('[DB Migration Warning]', migErr);
  }

  // Column migrations in case table was created previously without new fields
  try {
    db.run(`ALTER TABLE transactions ADD COLUMN is_pix_return INTEGER NOT NULL DEFAULT 0`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE transactions ADD COLUMN return_reason TEXT`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE transactions ADD COLUMN counterparty_name TEXT`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE transactions ADD COLUMN counterparty_doc TEXT`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE transactions ADD COLUMN linked_tx_id TEXT`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE transactions ADD COLUMN raw_data TEXT`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE transactions ADD COLUMN original_amount REAL`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE transactions ADD COLUMN returned_amount REAL NOT NULL DEFAULT 0`);
  } catch (_) {}
  try {
    const checkNull = db.exec("SELECT 1 FROM transactions WHERE original_amount IS NULL LIMIT 1");
    if (checkNull.length > 0 && checkNull[0].values.length > 0) {
      db.run(`UPDATE transactions SET original_amount = amount WHERE original_amount IS NULL`);
    }
  } catch (_) {}
  try {
    db.run(`ALTER TABLE transactions ADD COLUMN locked_by_user_id TEXT`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE transactions ADD COLUMN locked_by_user_name TEXT`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE transactions ADD COLUMN locked_by_session_id TEXT`);
  } catch (_) {}

  // Índices de alta performance essenciais para filtros instantâneos
  try {
    db.run(`
      CREATE INDEX IF NOT EXISTS idx_trans_status ON transactions(status);
      CREATE INDEX IF NOT EXISTS idx_trans_date ON transactions(date);
      CREATE INDEX IF NOT EXISTS idx_trans_driver ON transactions(driver_id);
      CREATE INDEX IF NOT EXISTS idx_trans_session ON transactions(session_id);
      CREATE INDEX IF NOT EXISTS idx_trans_fitid ON transactions(fitid);
      CREATE INDEX IF NOT EXISTS idx_trans_company ON transactions(company_id);
      CREATE INDEX IF NOT EXISTS idx_trans_comp_status ON transactions(company_id, status);
      CREATE INDEX IF NOT EXISTS idx_trans_comp_status_date ON transactions(company_id, status, date DESC);
      CREATE INDEX IF NOT EXISTS idx_trans_comp_driver ON transactions(company_id, driver_id);
      CREATE INDEX IF NOT EXISTS idx_sess_company ON reconciliation_sessions(company_id);
      CREATE INDEX IF NOT EXISTS idx_sess_driver ON reconciliation_sessions(driver_id);
      CREATE INDEX IF NOT EXISTS idx_drivers_company ON drivers(company_id);
    `);
  } catch (_) {}

  // Limpeza de locks de sessão órfãos.
  //
  // Bug corrigido em 8eeb5df: os endpoints que reabrem transações limpavam
  // locked_at, locked_by_user_id e locked_by_user_name, mas deixavam
  // locked_by_session_id apontando para a sessão que já não existia. Na UI,
  // essa transação era classificada como "travada por outra sessão" e ficava
  // impossível de selecionar.
  //
  // Esta migração zera o campo nas transações pendentes cuja sessão não está
  // mais IN_PROGRESS. É segura por construção:
  //   - só toca em status = 'PENDING' (transações conciliadas mantêm o vínculo);
  //   - só toca quando o locked_by_session_id não corresponde a nenhuma sessão
  //     ativa, então sessões em andamento continuam intactas;
  //   - o padrão try/catch do arquivo garante que uma falha aqui não derrube o
  //     startup — no pior caso o problema persiste, como estava antes.
  try {
    db.run(`
      UPDATE transactions
         SET locked_by_session_id = NULL
       WHERE locked_by_session_id IS NOT NULL
         AND status = 'PENDING'
         AND locked_by_session_id NOT IN (
               SELECT id FROM reconciliation_sessions WHERE status = 'IN_PROGRESS'
         )
    `);
  } catch (_) {}

  // Clean counterparty_name on existing transactions if it contains raw PIX memo
  try {
    const rawTxs = db.exec("SELECT id, counterparty_name FROM transactions WHERE counterparty_name LIKE '%PIX%'");
    if (rawTxs[0]?.values) {
      for (const row of rawTxs[0].values) {
        const id = row[0] as string;
        const currentName = (row[1] as string) || '';
        const m = currentName.match(/(?:PIX\s*[-–]?\s*RECEBIDO(?:\s*QR\s*CODE)?|PIX\s*[-–]?\s*ENVIADO|DEV(?:\.?|OLUÇÃO|OLUCAO)?\s*PIX)\s*[-–]?\s*(?:\d{2}\/\d{2}\s*\d{2}:\d{2}\s*)?(?:\d{11,14}\s*)?(.*)/i);
        let cleaned = m && m[1] && m[1].trim().length >= 2 ? m[1].trim() : currentName;
        cleaned = cleaned.replace(/\b\d{2}\/\d{2}\s+\d{2}:\d{2}\b/g, '');
        cleaned = cleaned.replace(/\b\d{11,14}\b/g, '');
        cleaned = cleaned.replace(/^(?:PIX|TRANSF|TRANSFERENCIA|PAGAMENTO|RECEBIMENTO|CREDITO|DEBITO|TED|DOC|ESTORNO|DEV PIX)\s*[-–:]?\s*/i, '');
        cleaned = cleaned.replace(/\s*[-–:]\s*$/, '').trim();
        if (cleaned && cleaned !== currentName) {
          db.run(`UPDATE transactions SET counterparty_name = ? WHERE id = ?`, [cleaned, id]);
        }
      }
    }
  } catch (_) {}

  // Purge any accidental balance rows (e.g. Saldo do dia, Saldo anterior, etc.) from transactions
  try {
    db.run(`
      DELETE FROM transactions 
      WHERE (UPPER(description) LIKE '%SALDO DO DIA%' 
         OR UPPER(description) LIKE '%SALDO ANTERIOR%'
         OR UPPER(description) LIKE '%SALDO FINAL%'
         OR UPPER(description) LIKE '%SALDO ATUAL%'
         OR UPPER(description) LIKE '%SALDO INICIAL%'
         OR UPPER(description) LIKE '%SDO DO DIA%'
         OR UPPER(description) LIKE '%SDO ANTERIOR%'
         OR UPPER(description) LIKE '%SALDO TOTAL%'
         OR UPPER(description) LIKE '%SALDO DISPONIVEL%'
         OR UPPER(description) LIKE '%SALDO BLOQUEADO%'
         OR UPPER(description) LIKE '%SALDO APLIC%'
         OR UPPER(description) LIKE '%SALDO CONTA%'
         OR UPPER(description) LIKE 'SALDO %'
         OR UPPER(description) = 'SALDO'
         OR UPPER(description) = 'SDO'
         OR UPPER(memo) LIKE '%SALDO DO DIA%'
         OR UPPER(memo) LIKE '%SALDO ANTERIOR%'
         OR UPPER(memo) LIKE '%SALDO FINAL%')
        AND status = 'PENDING'
    `);
  } catch (_) {}

  // Migration for multi-company (Matriz vs Filial)
  try {
    db.run(`ALTER TABLE users ADD COLUMN allowed_companies TEXT NOT NULL DEFAULT '["matriz","filial"]'`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE drivers ADD COLUMN company_id TEXT NOT NULL DEFAULT 'matriz'`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE bank_accounts ADD COLUMN company_id TEXT NOT NULL DEFAULT 'matriz'`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE import_batches ADD COLUMN company_id TEXT NOT NULL DEFAULT 'matriz'`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE transactions ADD COLUMN company_id TEXT NOT NULL DEFAULT 'matriz'`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE reconciliation_sessions ADD COLUMN company_id TEXT NOT NULL DEFAULT 'matriz'`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE reconciliation_sessions ADD COLUMN general_voucher TEXT`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE reconciliation_sessions ADD COLUMN missing_amount REAL DEFAULT 0`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE drivers ADD COLUMN total_sessions INTEGER DEFAULT 0`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE drivers ADD COLUMN total_amount_reconciled REAL DEFAULT 0`);
  } catch (_) {}
  try {
    db.run(`ALTER TABLE audit_logs ADD COLUMN company_id TEXT NOT NULL DEFAULT 'matriz'`);
  } catch (_) {}

  // Auto-migrate drivers table if it has the global UNIQUE constraint on code
  try {
    const tableMaster = db.exec("SELECT sql FROM sqlite_master WHERE type='table' AND name='drivers'");
    const sqlSchema = (tableMaster[0]?.values[0]?.[0] as string) || '';
    if (sqlSchema && sqlSchema.includes("code TEXT UNIQUE NOT NULL")) {
      console.log('[DB Migration] Updating drivers table to remove global UNIQUE constraint on code...');
      db.run(`
        CREATE TABLE drivers_new (
          id TEXT PRIMARY KEY,
          company_id TEXT NOT NULL DEFAULT 'matriz',
          code TEXT NOT NULL,
          name TEXT NOT NULL,
          cpf TEXT,
          phone TEXT,
          vehicle_plate TEXT NOT NULL,
          vehicle_model TEXT,
          route TEXT,
          active INTEGER NOT NULL DEFAULT 1,
          notes TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          total_sessions INTEGER DEFAULT 0,
          total_amount_reconciled REAL DEFAULT 0,
          UNIQUE(company_id, code),
          UNIQUE(company_id, vehicle_plate)
        );
      `);

      db.run(`
        INSERT INTO drivers_new (
          id, company_id, code, name, cpf, phone, vehicle_plate, vehicle_model,
          route, active, notes, created_at, updated_at, total_sessions, total_amount_reconciled
        )
        SELECT 
          id, COALESCE(company_id, 'matriz'), code, name, cpf, phone, vehicle_plate, vehicle_model,
          route, active, notes, created_at, updated_at, COALESCE(total_sessions, 0), COALESCE(total_amount_reconciled, 0)
        FROM drivers;
      `);

      db.run(`DROP TABLE drivers;`);
      db.run(`ALTER TABLE drivers_new RENAME TO drivers;`);
      console.log('[DB Migration] Drivers table successfully migrated.');
    }
  } catch (migErr) {
    console.error('[DB Migration Warning]', migErr);
  }

  // Safe index creations after all columns and tables are guaranteed to exist
  try { db.run(`CREATE INDEX IF NOT EXISTS idx_trans_company ON transactions(company_id)`); } catch (_) {}
  try { db.run(`CREATE INDEX IF NOT EXISTS idx_trans_status ON transactions(status)`); } catch (_) {}
  try { db.run(`CREATE INDEX IF NOT EXISTS idx_trans_date ON transactions(date)`); } catch (_) {}
  try { db.run(`CREATE INDEX IF NOT EXISTS idx_trans_driver ON transactions(driver_id)`); } catch (_) {}
  try { db.run(`CREATE INDEX IF NOT EXISTS idx_trans_session ON transactions(session_id)`); } catch (_) {}
  try { db.run(`CREATE INDEX IF NOT EXISTS idx_trans_fitid ON transactions(fitid)`); } catch (_) {}
  try { db.run(`CREATE INDEX IF NOT EXISTS idx_trans_comp_status_date ON transactions(company_id, status, date)`); } catch (_) {}
  try { db.run(`CREATE INDEX IF NOT EXISTS idx_trans_comp_driver ON transactions(company_id, driver_id)`); } catch (_) {}
  try { db.run(`CREATE INDEX IF NOT EXISTS idx_drv_company ON drivers(company_id)`); } catch (_) {}
  try { db.run(`CREATE INDEX IF NOT EXISTS idx_batch_company ON import_batches(company_id)`); } catch (_) {}
  try { db.run(`CREATE INDEX IF NOT EXISTS idx_sess_company ON reconciliation_sessions(company_id)`); } catch (_) {}
  try { db.run(`CREATE INDEX IF NOT EXISTS idx_sess_comp_status ON reconciliation_sessions(company_id, status)`); } catch (_) {}
  try { db.run(`CREATE INDEX IF NOT EXISTS idx_sess_driver ON reconciliation_sessions(driver_id)`); } catch (_) {}
  try { db.run(`CREATE INDEX IF NOT EXISTS idx_audit_company ON audit_logs(company_id)`); } catch (_) {}

  // Seed default companies if none exist
  const companyCount = db.exec("SELECT COUNT(*) as count FROM companies")[0]?.values[0]?.[0] as number;
  if (!companyCount || companyCount === 0) {
    const now = new Date().toISOString();
    db.run(
      `INSERT INTO companies (id, name, code, cnpj, color, is_main, active, created_at) VALUES
       ('matriz', 'Matriz (Sede Principal)', 'MATRIZ', '00.000.000/0001-00', '#2563eb', 1, 1, ?),
       ('filial', 'Filial 01 (Unidade Filial)', 'FILIAL', '00.000.000/0002-00', '#059669', 0, 1, ?)`,
      [now, now]
    );
  }

  // Default system users for access and role testing
  const userCount = db.exec("SELECT COUNT(*) as count FROM users")[0]?.values[0]?.[0] as number;
  if (!userCount || userCount === 0) {
    const now = new Date().toISOString();
    db.run(
      `INSERT INTO users (id, name, email, role, pin, allowed_companies, created_at) VALUES 
       ('usr-op-aliny', 'Aliny', 'aliny@aguacristalsul.com.br', 'OPERATOR', '1234', '["matriz","filial"]', ?),
       ('usr-op-miguel', 'Miguel Duran', 'miguel@aguacristalsul.com.br', 'OPERATOR', 'Imperatriz00', '["matriz","filial"]', ?),
       ('usr-admin-fab', 'fabricio', 'fabricio@cristal.com.br', 'ADMIN', '1234', '["matriz","filial"]', ?),
       ('usr-admin', 'franco duran', 'franco_junior120@hotmail.com', 'ADMIN', 'FrJr4866', '["matriz","filial"]', ?)`,
      [now, now, now, now]
    );
  }

  // Standard Brazilian bank accounts catalog for the upload dropdown (Matriz)
  const bankCount = db.exec("SELECT COUNT(*) as count FROM bank_accounts WHERE company_id = 'matriz'")[0]?.values[0]?.[0] as number;
  if (!bankCount || bankCount === 0) {
    db.run(`
      INSERT INTO bank_accounts (id, company_id, bank_code, bank_name, agency, account_number, color) VALUES
      ('bnk-itau', 'matriz', '341', 'Banco Itaú Unibanco', '0001', '', '#ea580c'),
      ('bnk-bb', 'matriz', '001', 'Banco do Brasil', '0001', '', '#facc15'),
      ('bnk-bradesco', 'matriz', '237', 'Banco Bradesco', '0001', '', '#dc2626'),
      ('bnk-santander', 'matriz', '033', 'Banco Santander', '0001', '', '#ef4444'),
      ('bnk-inter', 'matriz', '077', 'Banco Inter', '0001', '', '#f97316'),
      ('bnk-nubank', 'matriz', '260', 'Nubank / Nu Pagamentos', '0001', '', '#8b5cf6'),
      ('bnk-sicoob', 'matriz', '756', 'Sicoob Cooperativa', '0001', '', '#059669'),
      ('bnk-caixa', 'matriz', '104', 'Caixa Econômica Federal', '0001', '', '#2563eb'),
      ('bnk-c6', 'matriz', '336', 'Banco C6 S.A. / C6 Bank', '0001', '', '#1e293b')
    `);
  }

  // Standard Brazilian bank accounts catalog for Filial
  const filialBankCount = db.exec("SELECT COUNT(*) as count FROM bank_accounts WHERE company_id = 'filial'")[0]?.values[0]?.[0] as number;
  if (!filialBankCount || filialBankCount === 0) {
    db.run(`
      INSERT INTO bank_accounts (id, company_id, bank_code, bank_name, agency, account_number, color) VALUES
      ('bnk-fil-itau', 'filial', '341', 'Banco Itaú Unibanco (Filial)', '0001', '', '#ea580c'),
      ('bnk-fil-bb', 'filial', '001', 'Banco do Brasil (Filial)', '0001', '', '#facc15'),
      ('bnk-fil-bradesco', 'filial', '237', 'Banco Bradesco (Filial)', '0001', '', '#dc2626'),
      ('bnk-fil-santander', 'filial', '033', 'Banco Santander (Filial)', '0001', '', '#ef4444'),
      ('bnk-fil-inter', 'filial', '077', 'Banco Inter (Filial)', '0001', '', '#f97316'),
      ('bnk-fil-nubank', 'filial', '260', 'Nubank (Filial)', '0001', '', '#8b5cf6'),
      ('bnk-fil-sicoob', 'filial', '756', 'Sicoob Cooperativa (Filial)', '0001', '', '#059669'),
      ('bnk-fil-caixa', 'filial', '104', 'Caixa Econômica Federal (Filial)', '0001', '', '#2563eb'),
      ('bnk-fil-c6', 'filial', '336', 'Banco C6 S.A. (Filial)', '0001', '', '#1e293b')
    `);
  }

  // Ensure C6 Bank is present on any existing database for both Matriz and Filial
  try {
    const existingC6Matriz = db.exec("SELECT id FROM bank_accounts WHERE bank_code = '336' AND company_id = 'matriz'");
    if (!existingC6Matriz[0]?.values?.length) {
      db.run(`INSERT INTO bank_accounts (id, company_id, bank_code, bank_name, agency, account_number, color, active) VALUES ('bnk-c6', 'matriz', '336', 'Banco C6 S.A. / C6 Bank', '0001', '', '#1e293b', 1)`);
    }
    const existingC6Filial = db.exec("SELECT id FROM bank_accounts WHERE bank_code = '336' AND company_id = 'filial'");
    if (!existingC6Filial[0]?.values?.length) {
      db.run(`INSERT INTO bank_accounts (id, company_id, bank_code, bank_name, agency, account_number, color, active) VALUES ('bnk-fil-c6', 'filial', '336', 'Banco C6 S.A. (Filial)', '0001', '', '#1e293b', 1)`);
    }
  } catch (_) {}

  // -------------------------------------------------------------
  // Otimização de Performance (Índices / Indexes)
  // -------------------------------------------------------------
  try {
    // Índices nas Transações (Comprovantes)
    db.run(`CREATE INDEX IF NOT EXISTS idx_transactions_status ON transactions(status)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_transactions_driver ON transactions(driver_id)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(date)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_transactions_company ON transactions(company_id)`);

    // Índices em Motoristas
    db.run(`CREATE INDEX IF NOT EXISTS idx_drivers_active ON drivers(active)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_drivers_company ON drivers(company_id)`);

    // Índices em Sessões de Conciliação
    db.run(`CREATE INDEX IF NOT EXISTS idx_sessions_company ON reconciliation_sessions(company_id)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_sessions_driver ON reconciliation_sessions(driver_id)`);

    // Índice especializado para prevenção instantânea de duplicidades na importação
    db.run(`CREATE INDEX IF NOT EXISTS idx_trans_dedup ON transactions(company_id, date, amount, type)`);
  } catch(e) {
    console.error("[DB Optimization] Falha ao criar índices:", e);
  }

  // Auto-cleanup seguro de transações duplicadas preservando 1 ocorrência e integridade referencial
  try {
    const dedupResult = cleanupDuplicateTransactions(db);
    if (dedupResult.removedCount > 0) {
      console.log(`[DB] Limpeza antiduplicidade: ${dedupResult.removedCount} registros duplicados removidos com segurança em ${dedupResult.groupsCount} grupos.`);
      persistDatabaseSync({ allowFewerTransactions: true });
    }
  } catch (dedupErr) {
    console.error("[DB Deduplication Warning]", dedupErr);
  }

  // NOTE: NO FICTIONAL TRANSACTIONS, NO FICTIONAL DRIVERS, NO FICTIONAL BATCHES OR SESSIONS.
  // The database starts 100% clean and pristine, ready for real user bank statements and real driver entries.
}

// ============================================================================
// LIMPEZA SEGURA DE DUPLICATAS DE EXTRATOS BANCÁRIOS
// ============================================================================
export function cleanupDuplicateTransactions(db: Database): {
  removedCount: number;
  preservedCount: number;
  groupsCount: number;
  removedIds: string[];
} {
  const repairMojibake = (str?: string | null): string => {
    if (!str) return '';
    let s = String(str);
    if (/(?:Ã[¡-¿\u0080-\u00BF]|Ã§|Ã£|Ã©|Ã³|Ãª|Ã­|Ãº|Ã¢|Ãµ|Â)/.test(s)) {
      try {
        const repaired = Buffer.from(s, 'binary').toString('utf-8');
        if (!repaired.includes('\uFFFD')) {
          s = repaired;
        }
      } catch {}
      s = s
        .replace(/CobranÃ§a/g, 'Cobrança')
        .replace(/HistÃ³rico/g, 'Histórico')
        .replace(/TransaÃ§Ã£o/g, 'Transação')
        .replace(/TransferÃªncia/g, 'Transferência')
        .replace(/DevoluÃ§Ã£o/g, 'Devolução')
        .replace(/CrÃ©dito/g, 'Crédito')
        .replace(/DÃ©bito/g, 'Débito')
        .replace(/LiquidaÃ§Ã£o/g, 'Liquidação')
        .replace(/NÃ£o/g, 'Não')
        .replace(/Ã§/g, 'ç')
        .replace(/Ã£/g, 'ã')
        .replace(/Ã©/g, 'é')
        .replace(/Ã³/g, 'ó')
        .replace(/Ãª/g, 'ê')
        .replace(/Ã­/g, 'í')
        .replace(/Ãº/g, 'ú')
        .replace(/Ã¢/g, 'â')
        .replace(/Ãµ/g, 'õ')
        .replace(/Â/g, '');
    }
    return s;
  };

  // Passo 1: Higieniza textos com Mojibake em registros existentes no banco
  try {
    const mojibakeRows = db.exec(`
      SELECT id, description, memo, counterparty_name
      FROM transactions
      WHERE description LIKE '%Ã%' OR memo LIKE '%Ã%' OR counterparty_name LIKE '%Ã%'
    `);
    if (mojibakeRows.length > 0 && mojibakeRows[0].values) {
      for (const [id, desc, memo, cpName] of mojibakeRows[0].values) {
        const newDesc = repairMojibake(desc as string);
        const newMemo = repairMojibake(memo as string);
        const newCpName = repairMojibake(cpName as string);
        db.run(
          `UPDATE transactions SET description = ?, memo = ?, counterparty_name = ? WHERE id = ?`,
          [newDesc, newMemo, newCpName, id]
        );
      }
    }
  } catch (e) {
    console.error('[DB Mojibake Cleanup Warning]', e);
  }

  const normDesc = (s?: string | null) => {
    if (!s) return '';
    return repairMojibake(s)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\w\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  };

  const normBank = (name?: string | null, code?: string | null) => {
    if (code && String(code).trim()) {
      const c = String(code).trim().replace(/\D/g, '');
      if (c) return c.padStart(3, '0');
    }
    const n = (name || '').toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    if (n.includes('brasil')) return '001';
    if (n.includes('itau')) return '341';
    if (n.includes('bradesco')) return '237';
    if (n.includes('caixa')) return '104';
    if (n.includes('santander')) return '033';
    if (n.includes('inter')) return '077';
    if (n.includes('nu') || n.includes('nubank')) return '260';
    if (n.includes('sicoob')) return '756';
    if (n.includes('c6')) return '336';
    return n.replace(/[^a-z0-9]/g, '').slice(0, 20) || 'unknown';
  };

  const normDoc = (val?: string | null) => {
    if (!val) return '';
    let s = String(val).trim();
    // Remove prefixos bancários e DOC-
    s = s.replace(/^(?:BB|ITAU|BRAD|CX|CEF|SANT|INTER|NU|OFX|CSV|FIT|DOC)[-_:\s]+/i, '');
    s = s.replace(/[^a-zA-Z0-9]/g, '');
    // Remove zeros à esquerda para que "00112881000002133" e "112881000002133" sejam 100% idênticos
    if (/^\d+$/.test(s)) {
      s = s.replace(/^0+/, '');
    }
    if (!s || s === '0' || s.toLowerCase() === 'pix') return '';
    return s.toUpperCase();
  };

  const txs = db.exec(`
    SELECT id, company_id, bank_name, bank_code, date, type, amount, description, memo,
           status, session_id, linked_tx_id, fitid, document_number, counterparty_name,
           counterparty_doc, raw_data, created_at, import_batch_id
    FROM transactions
  `);

  if (!txs || txs.length === 0 || !txs[0].values) {
    return { removedCount: 0, preservedCount: 0, groupsCount: 0, removedIds: [] };
  }

  const cols = txs[0].columns;
  const rows = txs[0].values;

  // Agrupamentos inteligentes:
  // 1. Transações com número de documento -> agrupadas por (empresa, banco, data, valor, documento normalizado)
  // 2. Transações sem número de documento -> agrupadas por (empresa, banco, data, valor, tipo, descrição normalizada)
  const docGroups = new Map<string, any[]>();
  const noDocGroups = new Map<string, any[]>();

  for (const r of rows) {
    const obj: any = {};
    cols.forEach((c: string, i: number) => (obj[c] = r[i]));
    obj.normDoc = normDoc(obj.document_number);
    obj.normFitid = normDoc(obj.fitid);

    const docKey = obj.normDoc || obj.normFitid;
    const bId = normBank(obj.bank_name, obj.bank_code);
    const amt = Number(obj.amount).toFixed(2);
    const comp = obj.company_id || 'matriz';

    if (docKey) {
      const key = `${comp}|${bId}|${obj.date}|${amt}|${docKey}`;
      if (!docGroups.has(key)) docGroups.set(key, []);
      docGroups.get(key)!.push(obj);
    } else {
      const descKey = normDesc(obj.description);
      const key = `${comp}|${bId}|${obj.date}|${amt}|${obj.type || 'CREDIT'}|${descKey}`;
      if (!noDocGroups.has(key)) noDocGroups.set(key, []);
      noDocGroups.get(key)!.push(obj);
    }
  }

  const toDeleteList: any[] = [];
  let groupsCount = 0;

  const processDuplicates = (items: any[]) => {
    if (items.length <= 1) return;

    groupsCount++;
    items.sort((a, b) => {
      // 1. Prioriza transações já conciliadas em sessões
      const aRec = a.status === 'RECONCILED' || a.session_id ? 1 : 0;
      const bRec = b.status === 'RECONCILED' || b.session_id ? 1 : 0;
      if (aRec !== bRec) return bRec - aRec;

      // 2. Prioriza transações vinculadas
      const aLink = a.linked_tx_id ? 1 : 0;
      const bLink = b.linked_tx_id ? 1 : 0;
      if (aLink !== bLink) return bLink - aLink;

      // 3. Prioriza descrições limpas (sem quebras de linha ou ruído)
      const aCleanDesc = !(a.description || '').includes('\n') ? 1 : 0;
      const bCleanDesc = !(b.description || '').includes('\n') ? 1 : 0;
      if (aCleanDesc !== bCleanDesc) return bCleanDesc - aCleanDesc;

      // 4. Prioriza registros com dados mais ricos de contraparte
      const aScore = (a.counterparty_name ? 1 : 0) + (a.counterparty_doc ? 1 : 0) + (a.memo ? 1 : 0);
      const bScore = (b.counterparty_name ? 1 : 0) + (b.counterparty_doc ? 1 : 0) + (b.memo ? 1 : 0);
      if (aScore !== bScore) return bScore - aScore;

      // 5. Registro criado primeiro
      return String(a.created_at).localeCompare(String(b.created_at));
    });

    const primary = items[0];
    const duplicates = items.slice(1);

    for (const dup of duplicates) {
      toDeleteList.push({ primary, dup });
    }
  };

  for (const [, items] of docGroups.entries()) {
    processDuplicates(items);
  }

  for (const [, items] of noDocGroups.entries()) {
    processDuplicates(items);
  }

  if (toDeleteList.length === 0) {
    return { removedCount: 0, preservedCount: rows.length, groupsCount: 0, removedIds: [] };
  }

  db.run('BEGIN TRANSACTION');
  try {
    for (const { primary, dup } of toDeleteList) {
      db.run(
        `UPDATE transactions
         SET counterparty_name = COALESCE(counterparty_name, ?),
             counterparty_doc = COALESCE(counterparty_doc, ?),
             memo = COALESCE(NULLIF(memo, ''), ?),
             fitid = COALESCE(fitid, ?),
             document_number = COALESCE(document_number, ?),
             raw_data = COALESCE(raw_data, ?)
         WHERE id = ?`,
        [
          dup.counterparty_name || null,
          dup.counterparty_doc || null,
          dup.memo || null,
          dup.fitid || null,
          dup.document_number || null,
          dup.raw_data || null,
          primary.id
        ]
      );

      db.run(`UPDATE audit_logs SET entity_id = ? WHERE entity_id = ?`, [primary.id, dup.id]);
      db.run(`UPDATE transactions SET linked_tx_id = ? WHERE linked_tx_id = ?`, [primary.id, dup.id]);
      db.run(`DELETE FROM transactions WHERE id = ?`, [dup.id]);

      if (dup.import_batch_id) {
        db.run(
          `UPDATE import_batches
           SET total_transactions = MAX(0, total_transactions - 1),
               total_credit = CASE WHEN ? = 'CREDIT' THEN MAX(0, total_credit - ?) ELSE total_credit END,
               total_debit = CASE WHEN ? = 'DEBIT' THEN MAX(0, total_debit - ?) ELSE total_debit END
           WHERE id = ?`,
          [dup.type, dup.amount, dup.type, dup.amount, dup.import_batch_id]
        );
      }
    }
    db.run('COMMIT');
  } catch (err) {
    db.run('ROLLBACK');
    throw err;
  }

  return {
    removedCount: toDeleteList.length,
    preservedCount: rows.length - toDeleteList.length,
    groupsCount,
    removedIds: toDeleteList.map((t) => t.dup.id)
  };
}

// ============================================================================
// AGENDADOR DE BACKUP
//
// Rede de segurança final: mesmo que nenhuma operação de negócio dispare
// persistência (usuário ocioso), o banco é copiado a cada 30 min. Assim o
// intervalo máximo de perda em caso de falha catastrófica é de 30 min.
// ============================================================================
export function startBackupScheduler(): void {
  if (isVercel) return; // filesystem efêmero no Vercel; o Cloud SQL é quem persiste

  const timer = setInterval(() => {
    try {
      if (!dbInstance) return;
      createLocalBackup('periodic');
      // Sincroniza com o Cloud SQL usando persistDatabase (com validação, verificação de hash e backups)
      persistDatabase();
    } catch (err: any) {
      console.error('[Backup] Falha no backup periódico:', err?.message || err);
    }
  }, 30 * 60 * 1000);

  // Não segura o processo aberto por causa do timer
  timer.unref?.();
  console.log('[Backup] Agendador ativo: backup local + Cloud SQL a cada 30 minutos.');
}

/** Lista os backups locais disponíveis, mais recentes primeiro. */
export function listLocalBackups(): { file: string; size: number; modifiedAt: string }[] {
  try {
    if (isVercel || !fs.existsSync(BACKUP_DIR)) return [];
    return fs
      .readdirSync(BACKUP_DIR)
      .filter((f) => f.startsWith('backup-') && f.endsWith('.sqlite'))
      .map((f) => {
        const st = fs.statSync(path.join(BACKUP_DIR, f));
        return { file: f, size: st.size, modifiedAt: st.mtime.toISOString() };
      })
      .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  } catch (_) {
    return [];
  }
}
