create extension if not exists pg_trgm;

-- Row level security is switched on for every table with no policies. The bot connects as the table
-- owner, which is not restricted, while hosted-Postgres "public" API roles can read nothing.

create table categories (
  id         integer generated always as identity primary key,
  parent_id  integer references categories (id) on delete restrict,
  name       text not null check (length(btrim(name)) between 1 and 60),
  name_key   text generated always as (lower(regexp_replace(btrim(name), '\s+', ' ', 'g'))) stored,
  created_at timestamptz not null default now(),
  unique nulls not distinct (parent_id, name_key),
  unique (id, parent_id)
);

create table products (
  id             integer generated always as identity (start with 1001) primary key,
  name           text not null check (length(btrim(name)) between 1 and 120),
  -- Letters and digits only, so "T-Shirt" and "t shirt" count as the same name.
  name_key       text generated always as (lower(regexp_replace(name, '[\s\-_.,''"!?()/]+', '', 'g'))) stored,
  price          numeric(12, 2) not null check (price > 0),
  previous_price numeric(12, 2) check (previous_price > price),
  category_id    integer references categories (id) on delete restrict,
  subcategory_id integer,
  description    text not null default '' check (length(description) <= 3000),
  sizes          text[] not null default '{}',
  colors         text[] not null default '{}',
  stock          integer check (stock >= 0),              -- null: not tracked
  featured       boolean not null default false,
  new_arrival    boolean not null default false,
  status         text not null default 'draft' check (status in ('draft', 'published', 'hidden')),
  created_by     text not null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  deleted_at     timestamptz,
  foreign key (subcategory_id, category_id) references categories (id, parent_id),
  check (subcategory_id is null or category_id is not null),
  check (status <> 'published' or category_id is not null or deleted_at is not null)
);
create unique index products_name_unique on products (name_key) where deleted_at is null;
create index products_category on products (category_id) where deleted_at is null;
create index products_created on products (created_at desc) where deleted_at is null;
create index products_name_trgm on products using gin (name gin_trgm_ops);

create table product_images (
  id               uuid primary key default gen_random_uuid(),
  product_id       integer references products (id) on delete cascade,  -- null while the product is still a draft in chat
  storage_key      text not null unique,
  mime             text not null,
  bytes            integer not null,
  sha256           text not null,
  telegram_file_id text,
  position         integer not null default 0,
  created_at       timestamptz not null default now(),
  deleted_at       timestamptz
);
create index product_images_product on product_images (product_id, position);

-- Who changed what. Also what "Undo" restores from.
create table product_changes (
  id         bigint generated always as identity primary key,
  product_id integer not null references products (id) on delete cascade,
  actor      text not null,
  action     text not null check (action in ('create', 'update', 'delete', 'undo')),
  before     jsonb,
  after      jsonb,
  created_at timestamptz not null default now()
);
create index product_changes_product on product_changes (product_id, id desc);

create table conversations (
  user_id    bigint primary key,
  state      jsonb not null default '{}',
  updated_at timestamptz not null default now()
);

-- Telegram repeats an update when it gets no answer in time. Each one is handled once.
create table processed_updates (
  update_id    bigint primary key,
  processed_at timestamptz not null default now()
);

create table app_meta (
  key        text primary key,
  value      text not null,
  updated_at timestamptz not null default now()
);

alter table categories enable row level security;
alter table products enable row level security;
alter table product_images enable row level security;
alter table product_changes enable row level security;
alter table conversations enable row level security;
alter table processed_updates enable row level security;
alter table app_meta enable row level security;
