import type { TestContext } from 'node:test';
import { supabase } from '../../src/lib/supabase';

type Db = { rentals?: any[]; rental_payments?: any[]; leads?: any[]; project_payments?: any[] };

const comparable = (value: any) => (typeof value === 'string' && value.includes('T') ? Date.parse(value) : value);

/** Supabase de solo lectura en memoria: aplica los filtros y la paginación que usan los adaptadores. */
export const mockDb = (t: TestContext, db: Db) => {
  t.mock.method(supabase, 'from', (table: string) => {
    const filters: ((row: any) => boolean)[] = [];
    let slice: [number, number?] = [0];
    const compare = (column: string, value: any, test: (a: any, b: any) => boolean) => {
      filters.push(row => row[column] != null && test(comparable(row[column]), comparable(value)));
      return query;
    };
    const query: any = {
      select: () => query,
      order: () => query,
      range: (from: number, to: number) => { slice = [from, to + 1]; return query; },
      eq: (c: string, v: any) => { filters.push(row => row[c] === v); return query; },
      is: (c: string, v: null) => { filters.push(row => (row[c] ?? null) === v); return query; },
      in: (c: string, v: any[]) => { filters.push(row => v.includes(row[c])); return query; },
      gte: (c: string, v: any) => compare(c, v, (a, b) => a >= b),
      lte: (c: string, v: any) => compare(c, v, (a, b) => a <= b),
      lt: (c: string, v: any) => compare(c, v, (a, b) => a < b),
      then: (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => Promise.resolve({
        data: ((db as any)[table] || []).filter((row: any) => filters.every(filter => filter(row))).slice(...slice), error: null,
      }).then(resolve, reject),
    };
    return query;
  });
};
