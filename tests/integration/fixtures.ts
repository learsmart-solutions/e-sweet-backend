import { integer, pgSchema, serial, text } from 'drizzle-orm/pg-core';
import type { Client } from 'pg';

/**
 * Test-only tables standing in for two modules' tables (an order and its outbox row) plus a row
 * with a status, until real module tables exist. They live in their own schema, created and
 * dropped by the test files, and are never part of the migrations.
 */
const harness = pgSchema('it_harness');

export const orders = harness.table('orders', {
  id: serial('id').primaryKey(),
  code: text('code').notNull(),
});

export const outbox = harness.table('outbox', {
  id: serial('id').primaryKey(),
  orderCode: text('order_code').notNull(),
});

export const jobs = harness.table('jobs', {
  id: integer('id').primaryKey(),
  status: text('status').notNull(),
});

export const ORDERS_CODE_KEY = 'orders_code_key';

export const createHarnessTables = async (client: Client): Promise<void> => {
  await client.query(`
    drop schema if exists it_harness cascade;
    create schema it_harness;
    create table it_harness.orders (
      id serial primary key,
      code text not null constraint ${ORDERS_CODE_KEY} unique
    );
    create table it_harness.outbox (id serial primary key, order_code text not null);
    create table it_harness.jobs (id integer primary key, status text not null);
  `);
};

export const dropHarnessTables = async (client: Client): Promise<void> => {
  await client.query('drop schema if exists it_harness cascade');
};

export const truncateHarnessTables = async (client: Client): Promise<void> => {
  await client.query(
    'truncate it_harness.orders, it_harness.outbox, it_harness.jobs restart identity cascade',
  );
};

/** Row counts as seen by `client`, i.e. only what has been committed if it is another connection. */
export const countRows = async (client: Client): Promise<{ orders: number; outbox: number }> => {
  const { rows } = await client.query<{ orders: number; outbox: number }>(`
    select (select count(*) from it_harness.orders)::int as orders,
           (select count(*) from it_harness.outbox)::int as outbox
  `);
  return rows[0]!;
};
