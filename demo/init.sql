-- pg-guard-mcp demo database. Synthetic data only.

CREATE SCHEMA sales;

CREATE TABLE public.customers (
  id integer PRIMARY KEY,
  country text,
  created_at timestamptz,
  email text,
  ssn text,
  meta jsonb
);

CREATE TABLE public.orders (
  id integer PRIMARY KEY,
  customer_id integer REFERENCES public.customers (id),
  total numeric
);

CREATE TABLE public.products (
  id integer PRIMARY KEY,
  name text,
  price numeric
);

CREATE TABLE public.line_items (
  id integer PRIMARY KEY,
  order_id integer REFERENCES public.orders (id),
  quantity integer
);

CREATE TABLE sales.regions (
  id integer PRIMARY KEY,
  code text
);

INSERT INTO public.customers (id, country, created_at, email, ssn, meta) VALUES
  (1, 'NL', '2024-01-01T00:00:00Z', 'alice@example.com', '000-00-0001', '[1, 2]'),
  (2, 'DE', '2024-01-02T00:00:00Z', 'bob@example.com', '000-00-0002', '[3]'),
  (3, 'FR', '2024-01-03T00:00:00Z', 'carol@example.com', '000-00-0003', '[1, 2]'),
  (4, 'US', '2024-01-04T00:00:00Z', 'dave@example.org', '000-00-0004', '[3]'),
  (5, 'BE', '2024-01-05T00:00:00Z', 'erin@example.org', '000-00-0005', '[1, 2]');

INSERT INTO public.orders (id, customer_id, total) VALUES
  (1, 1, 10.5),
  (2, 1, 4.0),
  (3, 2, 20),
  (4, 3, 7.25),
  (5, 4, 99.99),
  (6, 5, 12);

INSERT INTO public.products (id, name, price) VALUES
  (1, 'starter kit', 10.0),
  (2, 'pro kit', 25.0),
  (3, 'cable', 2.5);

INSERT INTO public.line_items (id, order_id, quantity) VALUES
  (1, 1, 1),
  (2, 2, 2),
  (3, 3, 1),
  (4, 4, 3),
  (5, 5, 1),
  (6, 6, 4);

INSERT INTO sales.regions (id, code) VALUES
  (1, 'north'),
  (2, 'south');
