import { z } from 'zod';
import type { Knex } from 'knex';

export const pageQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export async function paginate<T>(
  query: Knex.QueryBuilder,
  { page, pageSize }: { page: number; pageSize: number },
): Promise<{ data: T[]; page: number; pageSize: number; total: number }> {
  const countRow = await query
    .clone()
    .clearSelect()
    .clearOrder()
    .count<{ total: number }[]>({ total: '*' })
    .first();
  const data = (await query.limit(pageSize).offset((page - 1) * pageSize)) as T[];
  return { data, page, pageSize, total: Number(countRow?.total ?? 0) };
}
