/** Database access as the access_lock_api role.
 *
 * Every tenant-scoped query runs inside withTenant(), which opens a transaction and sets the
 * tenant first. Row-level security then limits each statement to that tenant, and the setting
 * ends with the transaction, so it can never leak to another request on a pooled connection.
 */
import postgres from 'postgres';

export type Sql = postgres.Sql;
export type Tx = postgres.TransactionSql;
/** A query fragment, such as a WHERE condition built with tx`...`. */
export type Fragment = postgres.Fragment;

export function connect(connectionString: string): Sql {
  return postgres(connectionString, {
    max: 5,
    // Hyperdrive and the test database both serve the standard types; skip the type lookup.
    fetch_types: false,
    connect_timeout: 10,
    query_timeout: 15,
    onnotice: () => {},
    connection: {application_name: 'access-lock-api'},
  });
}

export function withTenant<T>(sql: Sql, tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return sql.begin(async tx => {
    await tx`select access_lock.set_tenant(${tenantId}::uuid)`;
    return fn(tx);
  }) as Promise<T>;
}

/** PostgreSQL error with its SQLSTATE and constraint, as postgres.js reports it. */
export function pgError(error: unknown): {code: string; constraint: string} | null {
  if (error && typeof error === 'object' && 'code' in error && typeof (error as {code: unknown}).code === 'string') {
    const {code, constraint_name: constraint} = error as {code: string; constraint_name?: string};
    return {code, constraint: constraint ?? ''};
  }
  return null;
}
